import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../config.js';

// bigint ids come back as numbers (safe: far below 2^53 for this app)
pg.types.setTypeParser(20, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
pool.on('error', (e) => console.error('[pg] idle client error', e.message));

export type Db = pg.Pool | pg.PoolClient;

/** Run fn in a transaction; retries on serialization failures / deadlocks (fn must be idempotent). */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      const code = (e as { code?: string }).code;
      if ((code === '40001' || code === '40P01') && attempt < retries) continue;
      throw e;
    } finally {
      c.release();
    }
  }
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public body?: Record<string, unknown>) {
    super(message);
  }
}

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Idempotent; safe when api and worker boot concurrently (advisory lock). */
export async function migrate(): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(7262001)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      await c.query('BEGIN');
      try {
        await c.query(readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
        await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await c.query('COMMIT');
        console.log(`[db] applied ${file}`);
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock(7262001)').catch(() => {});
    c.release();
  }
}

/** Wait for Postgres at boot instead of crashing (compose start order, restarts). */
export async function waitForDb(label: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (e) {
      if (i % 5 === 0) console.log(`[${label}] waiting for Postgres: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
