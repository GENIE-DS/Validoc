import { AnthropicProvider } from './llm/anthropic.js';
import { FakeProvider } from './llm/fake.js';
import type { LlmProvider } from './llm/provider.js';

const env = process.env;

export const config = {
  databaseUrl: env.DATABASE_URL ?? 'postgres://validoc:validoc@localhost:5432/validoc',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
  port: Number(env.PORT ?? 3001),
  llmProvider: env.LLM_PROVIDER ?? (env.ANTHROPIC_API_KEY ? 'anthropic' : 'fake'),
  anthropicModel: env.ANTHROPIC_MODEL ?? 'claude-opus-5-5',
  leaseSeconds: Number(env.LEASE_SECONDS ?? 60),
  heartbeatMs: Number(env.HEARTBEAT_MS ?? 20_000),
  sweepMs: Number(env.SWEEP_MS ?? 15_000),
  relayPollMs: Number(env.RELAY_POLL_MS ?? 5_000),
  stuckQueuedSeconds: Number(env.STUCK_QUEUED_SECONDS ?? 120),
  maxAttempts: Number(env.MAX_ATTEMPTS ?? 3),
  workerConcurrency: Number(env.WORKER_CONCURRENCY ?? 2),
  maxUploadBytes: 20 * 1024 * 1024,
  queueName: 'extract',
};

export function makeProvider(): LlmProvider {
  if (config.llmProvider === 'anthropic') return new AnthropicProvider(config.anthropicModel);
  return new FakeProvider();
}

export function redisConnection() {
  const u = new URL(config.redisUrl);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    password: u.password || undefined,
    username: u.username || undefined,
    maxRetriesPerRequest: null as null,
  };
}
