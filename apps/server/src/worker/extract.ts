import type { PoolClient } from 'pg';
import { config } from '../config.js';
import { planCarryOver, type PriorVersion } from '../core/carryover.js';
import { buildValues, LlmResultSchema, type ValueDraft } from '../core/evidence.js';
import { fieldsFor } from '../core/fields.js';
import { PermanentError, pdfToText } from '../core/pdf.js';
import { sha256 } from '../core/text.js';
import { pool, tx } from '../db/db.js';
import { buildUserPrompt, PROMPT_VERSION, SYSTEM_PROMPT, type LlmProvider } from '../llm/provider.js';

interface Claimed {
  run_id: number;
  lease_token: string;
  attempts: number;
  max_attempts: number;
  version_id: number;
  version_no: number;
  document_id: string;
  doc_type: string;
  parsed_text: string | null;
  bytes: Buffer;
}

export type Outcome = 'extracted' | 'failed' | 'retry_scheduled' | 'skipped' | 'lost_lease';

class LeaseLost extends Error {}

/**
 * Claim = one atomic statement that takes the lease (fencing token) AND loads
 * every input the job needs. Zero rows => someone else owns it / it's done /
 * superseded => drop the job.
 */
async function claim(runId: number): Promise<Claimed | null> {
  const { rows } = await pool.query<Claimed>(
    `WITH c AS (
       UPDATE extraction_runs
          SET status = 'extracting', attempts = attempts + 1, lease_token = gen_random_uuid(),
              lease_expires_at = now() + make_interval(secs => $2), started_at = coalesce(started_at, now())
        WHERE id = $1
          AND attempts < max_attempts
          AND (status = 'queued' OR (status = 'extracting' AND lease_expires_at < now()))
        RETURNING id, version_id, lease_token, attempts, max_attempts
     ), v AS (
       UPDATE document_versions SET status = 'extracting', error = NULL
        WHERE id = (SELECT version_id FROM c) AND status IN ('queued', 'extracting', 'failed')
        RETURNING id, document_id, version_no, parsed_text, file_sha256
     )
     SELECT c.id AS run_id, c.lease_token, c.attempts, c.max_attempts, v.id AS version_id, v.version_no,
            v.document_id, d.type AS doc_type, v.parsed_text, f.bytes
       FROM c JOIN v ON v.id = c.version_id
       JOIN documents d ON d.id = v.document_id
       JOIN files f ON f.sha256 = v.file_sha256`,
    [runId, config.leaseSeconds],
  );
  return rows[0] ?? null;
}

/** Runs that can't be claimed because their attempt budget is spent become visibly failed. */
async function failIfExhausted(runId: number) {
  await pool.query(
    `WITH r AS (
       UPDATE extraction_runs SET status = 'failed', finished_at = now(), lease_token = NULL,
              error = coalesce(error, 'attempt budget exhausted')
        WHERE id = $1 AND attempts >= max_attempts
          AND (status = 'queued' OR (status = 'extracting' AND lease_expires_at < now()))
        RETURNING version_id, error
     )
     UPDATE document_versions v SET status = 'failed', error = r.error FROM r
      WHERE v.id = r.version_id AND v.status IN ('queued', 'extracting')`,
    [runId],
  );
}

async function guarded(c: PoolClient | typeof pool, sql: string, params: unknown[]) {
  const r = await c.query(sql, params);
  if (r.rowCount === 0) throw new LeaseLost();
  return r;
}

async function markFailed(run: Claimed, error: string) {
  await tx(async (c) => {
    const r = await c.query(
      `UPDATE extraction_runs SET status = 'failed', error = $3, finished_at = now(), lease_token = NULL
        WHERE id = $1 AND lease_token = $2 AND status = 'extracting'`,
      [run.run_id, run.lease_token, error],
    );
    if (r.rowCount)
      await c.query(`UPDATE document_versions SET status = 'failed', error = $2 WHERE id = $1 AND status = 'extracting'`, [run.version_id, error]);
  });
}

/** Transient failure: release the lease and schedule the retry in Postgres (not Redis). */
async function scheduleRetry(run: Claimed, error: string) {
  const delay = Math.min(60, 2 ** run.attempts * 2);
  await pool.query(
    `WITH r AS (
       UPDATE extraction_runs SET status = 'queued', error = $3, lease_token = NULL
        WHERE id = $1 AND lease_token = $2 AND status = 'extracting' RETURNING id
     )
     INSERT INTO outbox (run_id, available_at) SELECT id, now() + make_interval(secs => $4) FROM r`,
    [run.run_id, run.lease_token, error, delay],
  );
}

export async function processRun(runId: number, provider: LlmProvider): Promise<Outcome> {
  const run = await claim(runId);
  if (!run) {
    await failIfExhausted(runId);
    return 'skipped';
  }

  // Heartbeat: keeps the lease alive during slow LLM calls; aborts if we lost it (superseded/stolen).
  const abort = new AbortController();
  const hb = setInterval(async () => {
    try {
      const r = await pool.query(
        `UPDATE extraction_runs SET lease_expires_at = now() + make_interval(secs => $3)
          WHERE id = $1 AND lease_token = $2 AND status = 'extracting'`,
        [run.run_id, run.lease_token, config.leaseSeconds],
      );
      if (r.rowCount === 0) abort.abort();
    } catch {/* PG blip: lease may expire, sweeper will recover */}
  }, config.heartbeatMs);

  try {
    // 1. Parse (once per version; stored so vN's evidence always checks against vN's text)
    let text = run.parsed_text;
    if (text == null) {
      text = await pdfToText(run.bytes);
      await pool.query(
        `UPDATE document_versions SET parsed_text = $2, text_sha256 = $3 WHERE id = $1 AND parsed_text IS NULL`,
        [run.version_id, text, sha256(text)],
      );
    }
    const textSha = sha256(text);
    const fields = fieldsFor(run.doc_type);

    // A *new* document whose text matches another document: flag it (not merged — the user chose a new doc).
    if (run.version_no === 1)
      await pool.query(
        `UPDATE documents d SET possible_duplicate_of = o.document_id
           FROM (SELECT document_id FROM document_versions
                  WHERE text_sha256 = $2 AND document_id <> $1 ORDER BY id LIMIT 1) o
          WHERE d.id = $1 AND d.possible_duplicate_of IS NULL`,
        [run.document_id, textSha],
      );

    // 2. Text-identical to an earlier extracted version (e.g. re-exported PDF)? Reuse it — no LLM call.
    const cached = await pool.query(
      `SELECT v.id AS version_id, v.version_no
         FROM document_versions v
         JOIN extraction_runs r ON r.version_id = v.id AND r.status = 'extracted' AND r.prompt_version = $3
        WHERE v.document_id = $1 AND v.text_sha256 = $2 AND v.status = 'extracted' AND v.id <> $4
        ORDER BY v.version_no DESC LIMIT 1`,
      [run.document_id, textSha, PROMPT_VERSION, run.version_id],
    );

    let drafts: ValueDraft[];
    let source: 'llm' | 'text_cache';
    if (cached.rowCount) {
      const src = await pool.query(
        `SELECT field, field_type, raw_value, normalized_value, evidence, evidence_start, evidence_end, context, context_hash, gap_reason
           FROM extracted_values WHERE version_id = $1`,
        [cached.rows[0].version_id],
      );
      drafts = fields.map((f) => src.rows.find((r) => r.field === f.field)).filter(Boolean) as ValueDraft[];
      if (drafts.length !== fields.length) throw new Error('text cache incomplete');
      source = 'text_cache';
      await guarded(pool,
        `UPDATE extraction_runs SET source = 'text_cache', prompt_version = $3, model = NULL,
                prompt = $4, raw_response = $4 WHERE id = $1 AND lease_token = $2`,
        [run.run_id, run.lease_token, PROMPT_VERSION, `reused extraction of v${cached.rows[0].version_no} (identical text)`]);
    } else {
      // 3. LLM. No DB transaction is held while waiting on it.
      //    Prompt stored first, so even a failed call is debuggable.
      await guarded(pool,
        `UPDATE extraction_runs SET prompt = $3, prompt_version = $4 WHERE id = $1 AND lease_token = $2`,
        [run.run_id, run.lease_token,
         JSON.stringify({ system: SYSTEM_PROMPT, user: buildUserPrompt({ docType: run.doc_type, fields, text }) }, null, 2),
         PROMPT_VERSION]);
      let out;
      try {
        out = await provider.extract({ docType: run.doc_type, fields, text, signal: abort.signal });
      } catch (e) {
        const extra = e as { prompt?: string; rawResponse?: string };
        if (extra.prompt)
          await pool.query(`UPDATE extraction_runs SET prompt = $3, raw_response = $4 WHERE id = $1 AND lease_token = $2`,
            [run.run_id, run.lease_token, extra.prompt, extra.rawResponse ?? null]);
        throw e;
      }
      if (abort.signal.aborted) throw new LeaseLost();
      // Stored BEFORE validation, so every extraction is debuggable even if later steps fail.
      await guarded(pool,
        `UPDATE extraction_runs SET source = 'llm', model = $3, prompt_version = $4, prompt = $5, raw_response = $6
          WHERE id = $1 AND lease_token = $2 AND status = 'extracting'`,
        [run.run_id, run.lease_token, out.model, PROMPT_VERSION, out.prompt, out.rawResponse]);
      const parsed = LlmResultSchema.safeParse(out.json);
      if (!parsed.success) throw new Error('LLM response did not match the expected schema');
      drafts = buildValues(text, fields, parsed.data, run.version_no);
      source = 'llm';
    }

    // 4. Commit: values + carry-over + status, atomically, only if we still hold the lease.
    await commit(run, text, drafts);
    console.log(`[worker] run ${run.run_id} ${run.document_id} v${run.version_no} extracted (${source})`);
    return 'extracted';
  } catch (e) {
    if (e instanceof LeaseLost || abort.signal.aborted) {
      console.log(`[worker] run ${run.run_id} lost its lease (superseded or taken over) — dropping`);
      return 'lost_lease';
    }
    const msg = (e as Error).message;
    if (e instanceof PermanentError || run.attempts >= run.max_attempts) {
      await markFailed(run, msg);
      console.warn(`[worker] run ${run.run_id} failed: ${msg}`);
      return 'failed';
    }
    await scheduleRetry(run, msg);
    console.warn(`[worker] run ${run.run_id} attempt ${run.attempts} failed, retry scheduled: ${msg}`);
    return 'retry_scheduled';
  } finally {
    clearInterval(hb);
  }
}

async function commit(run: Claimed, text: string, drafts: ValueDraft[]) {
  await tx(async (c) => {
    // Same lock the review endpoint takes: carry-over sees every committed review, and
    // any later review on the old version is rejected (409) instead of silently lost.
    await c.query(`SELECT 1 FROM documents WHERE id = $1 FOR UPDATE`, [run.document_id]);
    const own = await c.query(
      `SELECT 1 FROM extraction_runs r JOIN document_versions v ON v.id = r.version_id
        WHERE r.id = $1 AND r.lease_token = $2 AND r.status = 'extracting' AND v.status = 'extracting'`,
      [run.run_id, run.lease_token],
    );
    if (!own.rowCount) throw new LeaseLost();

    // Prior extracted versions (newest first) with their values and current reviews.
    const { rows: priorRows } = await c.query(
      `SELECT v.version_no, v.parsed_text AS text,
              coalesce(json_agg(json_build_object(
                'id', ev.id, 'field', ev.field, 'normalized_value', ev.normalized_value,
                'context', ev.context, 'context_hash', ev.context_hash,
                'current_review_id', ev.current_review_id)) FILTER (WHERE ev.id IS NOT NULL), '[]') AS values
         FROM document_versions v LEFT JOIN extracted_values ev ON ev.version_id = v.id
        WHERE v.document_id = $1 AND v.status = 'extracted' AND v.version_no < $2 AND v.parsed_text IS NOT NULL
        GROUP BY v.id ORDER BY v.version_no DESC`,
      [run.document_id, run.version_no],
    );
    const plan = planCarryOver(drafts, text, priorRows as PriorVersion[]);
    const rows = drafts.map((d, i) => ({ ...d, change_kind: plan[i].change_kind, previous_value_id: plan[i].previous_value_id, carry_review_id: plan[i].carry_review_id }));

    // All values in one statement. UNIQUE(version_id, field) makes duplicates impossible.
    const json = JSON.stringify(rows);
    await c.query(
      `INSERT INTO extracted_values (version_id, document_id, run_id, field, field_type, raw_value, normalized_value,
              evidence, evidence_start, evidence_end, context, context_hash, gap_reason, change_kind, previous_value_id)
       SELECT $1, $2, $3, x.field, x.field_type, x.raw_value, x.normalized_value, x.evidence, x.evidence_start,
              x.evidence_end, x.context, x.context_hash, x.gap_reason, x.change_kind, x.previous_value_id
         FROM jsonb_to_recordset($4::jsonb) AS x(field text, field_type text, raw_value text, normalized_value text,
              evidence text, evidence_start int, evidence_end int, context text, context_hash text, gap_reason text,
              change_kind text, previous_value_id bigint)`,
      [run.version_id, run.document_id, run.run_id, json],
    );
    // Carried reviews are NEW rows on the new value; the old review is never touched.
    await c.query(
      `WITH carried AS (
         INSERT INTO reviews (value_id, action, corrected_value, note, carried_from_review_id)
         SELECT ev.id, src.action, src.corrected_value, src.note, src.id
           FROM jsonb_to_recordset($2::jsonb) AS x(field text, carry_review_id bigint)
           JOIN extracted_values ev ON ev.version_id = $1 AND ev.field = x.field
           JOIN reviews src ON src.id = x.carry_review_id
         RETURNING id, value_id
       )
       UPDATE extracted_values ev SET current_review_id = carried.id, review_state = 'carried_over'
         FROM carried WHERE ev.id = carried.value_id`,
      [run.version_id, json],
    );
    await c.query(
      `UPDATE extraction_runs SET status = 'extracted', finished_at = now(), lease_token = NULL, error = NULL WHERE id = $1`,
      [run.run_id],
    );
    await c.query(`UPDATE document_versions SET status = 'extracted', error = NULL WHERE id = $1`, [run.version_id]);
  });
}
