import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { DOC_TYPES } from '../core/fields.js';
import { sha256 } from '../core/text.js';
import { HttpError, tx } from '../db/db.js';

export interface UploadResult {
  duplicate: boolean;
  document_id: string;
  version_no: number;
  status: string;
  superseded_version_no?: number | null;
  note?: string;
}

export function assertPdf(bytes: Buffer) {
  if (bytes.length === 0) throw new HttpError(400, 'empty file');
  if (bytes.length > config.maxUploadBytes) throw new HttpError(413, 'file too large (max 20 MB)');
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new HttpError(415, 'file is not a PDF');
}

/**
 * New version row + extraction run + outbox row + NOTIFY — all in the caller's
 * transaction. The NOTIFY is only delivered on COMMIT, so the relay never sees
 * uncommitted work, and the API never has to talk to Redis.
 */
async function insertVersionAndEnqueue(c: PoolClient, documentId: string, versionNo: number, fileSha: string) {
  const { rows } = await c.query(
    `WITH v AS (
       INSERT INTO document_versions (document_id, version_no, file_sha256) VALUES ($1, $2, $3) RETURNING id
     ), r AS (
       INSERT INTO extraction_runs (version_id, max_attempts) SELECT id, $4 FROM v RETURNING id
     ), o AS (
       INSERT INTO outbox (run_id) SELECT id FROM r RETURNING id
     )
     SELECT (SELECT id FROM v) AS version_id, (SELECT id FROM r) AS run_id, pg_notify('outbox', '')`,
    [documentId, versionNo, fileSha, config.maxAttempts],
  );
  return rows[0] as { version_id: number; run_id: number };
}

export async function createDocument(input: { bytes: Buffer; type: string; title?: string; id?: string; filename?: string }): Promise<UploadResult> {
  assertPdf(input.bytes);
  if (!DOC_TYPES.includes(input.type)) throw new HttpError(400, `type must be one of: ${DOC_TYPES.join(', ')}`);
  const sha = sha256(input.bytes);

  return tx(async (c) => {
    // Byte-identical file already known anywhere? Point at it instead of creating a duplicate.
    const dup = await c.query(
      `SELECT document_id, version_no, status FROM document_versions WHERE file_sha256 = $1 ORDER BY id LIMIT 1`,
      [sha],
    );
    if (dup.rowCount) {
      const d = dup.rows[0];
      return { duplicate: true, document_id: d.document_id, version_no: d.version_no, status: d.status, note: 'This exact file was already uploaded.' };
    }

    await c.query(
      `INSERT INTO files (sha256, bytes, size) VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING`,
      [sha, input.bytes, input.bytes.length],
    );
    const id = input.id?.trim() || `doc-${randomUUID().slice(0, 8)}`;
    const title = input.title?.trim() || input.filename?.replace(/\.pdf$/i, '') || id;
    const ins = await c.query(
      `INSERT INTO documents (id, type, title, source_sha256) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING id`,
      [id, input.type, title, sha],
    );
    if (!ins.rowCount) {
      // Lost a race with an identical concurrent upload, or the id is taken.
      const same = await c.query(`SELECT id FROM documents WHERE source_sha256 = $1`, [sha]);
      if (same.rowCount) return { duplicate: true, document_id: same.rows[0].id, version_no: 1, status: 'queued', note: 'This exact file was already uploaded.' };
      throw new HttpError(409, `document id "${id}" already exists`);
    }
    await insertVersionAndEnqueue(c, id, 1, sha);
    return { duplicate: false, document_id: id, version_no: 1, status: 'queued' };
  });
}

export async function addVersion(documentId: string, bytes: Buffer): Promise<UploadResult> {
  assertPdf(bytes);
  const sha = sha256(bytes);
  return tx(async (c) => {
    // Serialises version numbering, supersede, reviews and carry-over for this document.
    const doc = await c.query(`SELECT id FROM documents WHERE id = $1 FOR UPDATE`, [documentId]);
    if (!doc.rowCount) throw new HttpError(404, 'document not found');

    const latest = await c.query(
      `SELECT version_no, file_sha256, status FROM document_versions WHERE document_id = $1 ORDER BY version_no DESC LIMIT 1`,
      [documentId],
    );
    const l = latest.rows[0];
    if (l && l.file_sha256 === sha && l.status !== 'superseded') {
      return { duplicate: true, document_id: documentId, version_no: l.version_no, status: l.status, note: `Identical to v${l.version_no} — no new version created.` };
    }

    await c.query(
      `INSERT INTO files (sha256, bytes, size) VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING`,
      [sha, bytes, bytes.length],
    );

    // A newer version supersedes any version still waiting for / in extraction.
    const sup = await c.query(
      `WITH v AS (
         UPDATE document_versions SET status = 'superseded'
          WHERE document_id = $1 AND status IN ('queued', 'extracting') RETURNING id, version_no
       ), r AS (
         UPDATE extraction_runs SET status = 'superseded', finished_at = now(), lease_token = NULL
          WHERE version_id IN (SELECT id FROM v) AND status IN ('queued', 'extracting') RETURNING id
       )
       SELECT max(version_no) AS superseded FROM v`,
      [documentId],
    );
    const versionNo = (l?.version_no ?? 0) + 1;
    await insertVersionAndEnqueue(c, documentId, versionNo, sha);
    return { duplicate: false, document_id: documentId, version_no: versionNo, status: 'queued', superseded_version_no: sup.rows[0].superseded ?? null };
  });
}

/** Manual retry of a failed latest version: a NEW run row (fresh attempt budget, fresh job id). */
export async function retryDocument(documentId: string) {
  return tx(async (c) => {
    const doc = await c.query(`SELECT id FROM documents WHERE id = $1 FOR UPDATE`, [documentId]);
    if (!doc.rowCount) throw new HttpError(404, 'document not found');
    const { rows } = await c.query(
      `SELECT id, version_no, status FROM document_versions WHERE document_id = $1 ORDER BY version_no DESC LIMIT 1`,
      [documentId],
    );
    const v = rows[0];
    if (!v || v.status !== 'failed') throw new HttpError(409, `latest version is ${v?.status ?? 'missing'}, only failed versions can be retried`);
    await c.query(`UPDATE document_versions SET status = 'queued', error = NULL WHERE id = $1`, [v.id]);
    await c.query(
      `WITH r AS (INSERT INTO extraction_runs (version_id, max_attempts) VALUES ($1, $2) RETURNING id)
       INSERT INTO outbox (run_id) SELECT id FROM r`,
      [v.id, config.maxAttempts],
    );
    await c.query(`SELECT pg_notify('outbox', '')`);
    return { document_id: documentId, version_no: v.version_no, status: 'queued' };
  });
}
