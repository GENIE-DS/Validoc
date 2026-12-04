import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { DOC_TYPES } from '../core/fields.js';
import { HttpError, migrate, pool, waitForDb } from '../db/db.js';
import { addVersion, createDocument, retryDocument } from '../services/documents.js';
import { documentEtag, getDocument, getProgress, getRun, listDocuments, listEtag } from '../services/read.js';
import { approveAll, reviewValue } from '../services/reviews.js';

await waitForDb('api');
await migrate();

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });

app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) => {
  if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, ...err.body });
  if (err.code === 'FST_REQ_FILE_TOO_LARGE') return reply.status(413).send({ error: 'file too large (max 20 MB)' });
  // Postgres unreachable => tell the client to retry; uploads are idempotent via sha256.
  if (['ECONNREFUSED', '57P01', '57P03', 'ETIMEDOUT'].includes(err.code ?? ''))
    return reply.status(503).send({ error: 'database unavailable, please retry' });
  if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
  app.log.error(err);
  return reply.status(500).send({ error: 'internal error' });
});

async function readUpload(req: FastifyRequest) {
  const fields: Record<string, string> = {};
  let bytes: Buffer | null = null;
  let filename: string | undefined;
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      bytes = await part.toBuffer();
      filename = part.filename;
    } else fields[part.fieldname] = String(part.value ?? '');
  }
  if (!bytes) throw new HttpError(400, 'missing file');
  return { bytes, fields, filename };
}

async function withEtag(req: FastifyRequest, reply: FastifyReply, etag: string | null, body: () => Promise<unknown>) {
  if (etag) {
    reply.header('ETag', etag).header('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === etag) return reply.status(304).send();
  }
  return reply.send(await body());
}

app.get('/health', async () => {
  await pool.query('SELECT 1');
  return { ok: true };
});

app.get('/meta', async () => ({ doc_types: DOC_TYPES, llm_provider: config.llmProvider }));

app.post('/documents', async (req, reply) => {
  const { bytes, fields, filename } = await readUpload(req);
  const out = await createDocument({ bytes, type: fields.type, title: fields.title, id: fields.id, filename });
  return reply.status(out.duplicate ? 200 : 202).send(out);
});

app.post<{ Params: { id: string } }>('/documents/:id/versions', async (req, reply) => {
  const { bytes } = await readUpload(req);
  const out = await addVersion(req.params.id, bytes);
  return reply.status(out.duplicate ? 200 : 202).send(out);
});

app.get('/documents', async (req, reply) => withEtag(req, reply, await listEtag(), listDocuments));

app.get<{ Params: { id: string }; Querystring: { version?: string } }>('/documents/:id', async (req, reply) => {
  const v = req.query.version;
  const versionNo = v ? Number(v) : undefined;
  if (v && !Number.isInteger(versionNo)) throw new HttpError(400, 'version must be an integer');
  const etag = await documentEtag(req.params.id, v);
  if (!etag) throw new HttpError(404, 'document not found');
  return withEtag(req, reply, etag, () => getDocument(req.params.id, versionNo));
});

app.get<{ Params: { id: string } }>('/documents/:id/progress', async (req) => getProgress(req.params.id));

app.post<{ Params: { id: string } }>('/documents/:id/retry', async (req, reply) =>
  reply.status(202).send(await retryDocument(req.params.id)));

app.post<{ Params: { id: string }; Body: { action: 'approve' | 'correct'; value?: string; note?: string; expected_review_id?: number | null } }>(
  '/values/:id/review',
  async (req) => reviewValue(Number(req.params.id), req.body ?? ({} as never)),
);

app.post<{ Params: { id: string }; Body: { values: Array<{ id: number; expected_review_id: number | null }> } }>(
  '/versions/:id/approve-all',
  async (req) => approveAll(Number(req.params.id), req.body?.values),
);

app.get<{ Params: { id: string } }>('/runs/:id', async (req) => getRun(Number(req.params.id)));

// Serve the built UI (single origin in production). UI routes live under /doc/* to avoid clashing with the API.
const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../web/dist');
if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist, wildcard: false });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/doc/'))) return reply.sendFile('index.html');
    return reply.status(404).send({ error: 'not found' });
  });
}

await app.listen({ port: config.port, host: '0.0.0.0' });

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, async () => {
    await app.close();
    await pool.end().catch(() => {});
    process.exit(0);
  });
