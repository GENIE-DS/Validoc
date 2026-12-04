import type { Queue } from 'bullmq';
import pg from 'pg';
import { config } from '../config.js';
import { pool } from '../db/db.js';

// Never hold the Postgres transaction (and its row locks) hostage to a hung Redis call.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Redis did not answer within ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export const jobIdFor = (runId: number, outboxId: number) => `run-${runId}-o${outboxId}`;

/**
 * Outbox relay: Postgres -> Redis. At-least-once; the consumer is idempotent
 * (fenced claim + UNIQUE(version_id, field)), so duplicates are harmless.
 * Many relays may run at once: FOR UPDATE SKIP LOCKED partitions the rows.
 */
export async function relayOnce(queue: Queue): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query<{ id: number; run_id: number }>(
      `SELECT id, run_id FROM outbox
        WHERE dispatched_at IS NULL AND available_at <= now()
        ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`,
    );
    if (!rows.length) {
      await c.query('COMMIT');
      return 0;
    }
    try {
      await withTimeout(queue.addBulk(
        rows.map((r) => ({
          name: 'extract',
          data: { runId: r.run_id },
          opts: { jobId: jobIdFor(r.run_id, r.id), attempts: 1, removeOnComplete: true, removeOnFail: { age: 3600 } },
        })),
      ), 5000);
      await c.query(`UPDATE outbox SET dispatched_at = now(), attempts = attempts + 1 WHERE id = ANY($1)`, [rows.map((r) => r.id)]);
    } catch (e) {
      // Redis is down: keep the rows, back off. They flush automatically when Redis returns.
      await c.query(
        `UPDATE outbox SET attempts = attempts + 1, last_error = $2,
                available_at = now() + make_interval(secs => least(30, power(2, attempts)))
          WHERE id = ANY($1)`,
        [rows.map((r) => r.id), (e as Error).message],
      );
      console.warn(`[relay] enqueue failed for ${rows.length} job(s), will retry: ${(e as Error).message}`);
    }
    await c.query('COMMIT');
    return rows.length;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** LISTEN for instant wake-ups + poll as a fallback (missed notifications, reconnects). */
export function startRelay(queue: Queue): () => Promise<void> {
  let stopped = false;
  let running = false;
  let again = false;
  let listener: pg.Client | null = null;

  const kick = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        while ((await relayOnce(queue)) === 100) {/* drain */}
      } while (again && !stopped);
    } catch (e) {
      console.warn(`[relay] ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };

  const listen = async () => {
    try {
      listener = new pg.Client({ connectionString: config.databaseUrl });
      listener.on('error', () => {
        listener = null;
        if (!stopped) setTimeout(listen, 2000);
      });
      await listener.connect();
      listener.on('notification', () => void kick());
      await listener.query('LISTEN outbox');
    } catch {
      listener = null;
      if (!stopped) setTimeout(listen, 2000);
    }
  };

  void listen();
  void kick();
  const timer = setInterval(() => void kick(), config.relayPollMs);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await listener?.end().catch(() => {});
  };
}
