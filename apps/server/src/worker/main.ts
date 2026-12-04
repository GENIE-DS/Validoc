import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { config, makeProvider, redisConnection } from '../config.js';
import { migrate, pool, waitForDb } from '../db/db.js';
import { processRun } from './extract.js';
import { startRelay } from './relay.js';
import { startSweeper } from './sweeper.js';

await waitForDb('worker');
await migrate();

const provider = makeProvider();
console.log(`[worker] LLM provider: ${provider.name}${provider.name === 'anthropic' ? ` (${config.anthropicModel})` : ''}`);

const connection = redisConnection();
// Producer fails fast when Redis is down (no offline queue) so the relay backs off instead of hanging.
const queue = new Queue(config.queueName, { connection: { ...connection, enableOfflineQueue: false, maxRetriesPerRequest: 1 } });
queue.on('error', (e) => console.warn(`[queue] ${e.message}`));
const redis = new Redis({ ...connection, lazyConnect: false });
redis.on('error', () => {/* logged by sweeper/relay when it matters */});

// Redis is only a doorbell. The job payload is just a run id; the truth is in Postgres.
const worker = new Worker(
  config.queueName,
  async (job) => processRun(Number(job.data.runId), provider),
  { connection, concurrency: config.workerConcurrency },
);
// e.g. after FLUSHALL BullMQ can't ack a job it no longer knows about: harmless, Postgres has the outcome.
worker.on('error', (e) => console.warn(`[bullmq] ${e.message}`));

const stopRelay = startRelay(queue);
const stopSweeper = startSweeper(redis);
console.log('[worker] started: consumer + outbox relay + sweeper');

let shuttingDown = false;
async function shutdown(sig: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[worker] ${sig}: draining in-flight jobs (unfinished leases will be recovered by the sweeper)`);
  stopSweeper();
  await stopRelay();
  await Promise.race([worker.close(), new Promise((r) => setTimeout(r, 15_000))]);
  await queue.close().catch(() => {});
  redis.disconnect();
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
