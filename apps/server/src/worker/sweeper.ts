import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { config } from '../config.js';
import { pool } from '../db/db.js';

const EPOCH_KEY = 'validoc:epoch';

/**
 * Redis-loss detection. A sentinel key in Redis mirrors a value in Postgres.
 * If Redis was flushed (or restarted empty) the key is gone -> every unfinished
 * run is re-dispatched from Postgres within one sweep.
 */
async function checkRedisEpoch(redis: Redis): Promise<number> {
  const [inRedis, inPg] = await Promise.all([
    redis.get(EPOCH_KEY),
    pool.query(`SELECT value FROM system_state WHERE key = 'redis_epoch'`).then((r) => r.rows[0]?.value as string | undefined),
  ]);
  if (inRedis && inRedis === inPg) return 0;

  const epoch = randomUUID();
  const { rows } = await pool.query(
    `WITH re AS (
       INSERT INTO outbox (run_id)
       SELECT id FROM extraction_runs WHERE status IN ('queued', 'extracting')
       RETURNING id
     ), st AS (
       INSERT INTO system_state (key, value) VALUES ('redis_epoch', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
     )
     SELECT count(*)::int AS n, pg_notify('outbox', '') FROM re`,
    [epoch],
  );
  await redis.set(EPOCH_KEY, epoch);
  const n = rows[0].n as number;
  if (inPg) console.warn(`[sweeper] Redis lost its state (flush/restart) — re-dispatched ${n} unfinished run(s) from Postgres`);
  return n;
}

/**
 * Worker died mid-run (lease expired): re-queue, or mark failed if the attempt
 * budget is spent — never leave a run stuck in 'extracting'.
 */
export async function recoverStaleLeases(): Promise<{ requeued: number; failed: number }> {
  const { rows } = await pool.query(
    `WITH stale AS (
       SELECT id, version_id, attempts >= max_attempts AS exhausted
         FROM extraction_runs
        WHERE status = 'extracting' AND lease_expires_at < now()
        FOR UPDATE SKIP LOCKED
     ), failed AS (
       UPDATE extraction_runs r SET status = 'failed', lease_token = NULL, finished_at = now(),
              error = coalesce(r.error, 'worker lost the job ' || r.attempts || ' times (crash/restart)')
         FROM stale s WHERE r.id = s.id AND s.exhausted RETURNING r.id, r.version_id, r.error
     ), failed_v AS (
       UPDATE document_versions v SET status = 'failed', error = f.error
         FROM failed f WHERE v.id = f.version_id AND v.status = 'extracting' RETURNING v.id
     ), requeued AS (
       UPDATE extraction_runs r SET status = 'queued', lease_token = NULL
         FROM stale s WHERE r.id = s.id AND NOT s.exhausted RETURNING r.id
     ), ob AS (
       INSERT INTO outbox (run_id) SELECT id FROM requeued RETURNING id
     )
     SELECT (SELECT count(*) FROM requeued)::int AS requeued, (SELECT count(*) FROM failed)::int AS failed,
            (SELECT count(*) FROM ob)::int AS ob, (SELECT count(*) FROM failed_v)::int AS fv, pg_notify('outbox', '')`,
  );
  return rows[0];
}

/** Belt and braces: queued runs whose job vanished and that have no pending outbox row. */
async function recoverStuckQueued(): Promise<number> {
  const { rows } = await pool.query(
    `WITH stuck AS (
       SELECT r.id FROM extraction_runs r
        WHERE r.status = 'queued'
          AND r.created_at < now() - make_interval(secs => $1)
          AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.run_id = r.id
                           AND (o.dispatched_at IS NULL OR o.dispatched_at > now() - make_interval(secs => $1)))
     ), ob AS (INSERT INTO outbox (run_id) SELECT id FROM stuck RETURNING id)
     SELECT count(*)::int AS n, pg_notify('outbox', '') FROM ob`,
    [config.stuckQueuedSeconds],
  );
  return rows[0].n;
}

async function pruneOutbox() {
  await pool.query(`DELETE FROM outbox WHERE dispatched_at < now() - interval '7 days'`);
}

export async function sweepOnce(redis: Redis) {
  const out = { epoch: 0, stale: { requeued: 0, failed: 0 }, stuck: 0 };
  // Each step independent: a Redis outage must not stop lease recovery, and vice versa.
  try { out.epoch = await checkRedisEpoch(redis); } catch (e) { console.warn(`[sweeper] epoch check skipped: ${(e as Error).message}`); }
  try { out.stale = await recoverStaleLeases(); } catch (e) { console.warn(`[sweeper] lease recovery failed: ${(e as Error).message}`); }
  try { out.stuck = await recoverStuckQueued(); } catch (e) { console.warn(`[sweeper] stuck-queued check failed: ${(e as Error).message}`); }
  try { await pruneOutbox(); } catch {/* best effort */}
  if (out.stale.requeued || out.stale.failed || out.stuck)
    console.log(`[sweeper] requeued=${out.stale.requeued} failed=${out.stale.failed} stuck=${out.stuck}`);
  return out;
}

export function startSweeper(redis: Redis): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await sweepOnce(redis); } finally { busy = false; }
  };
  void tick();
  const t = setInterval(() => void tick(), config.sweepMs);
  return () => clearInterval(t);
}
