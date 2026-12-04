import type { PoolClient } from 'pg';
import { missingContextReason } from '../core/evidence.js';
import { canonicalize, type FieldType } from '../core/fields.js';
import { HttpError, tx } from '../db/db.js';

export interface ReviewInput {
  action: 'approve' | 'correct';
  value?: string;
  note?: string;
  /** the review the client saw (null = none). Omit to skip the stale check. */
  expected_review_id?: number | null;
}

/** Lock the document (same lock as the extraction commit) and return the reviewable version id. */
async function lockReviewable(c: PoolClient, documentId: string) {
  await c.query(`SELECT 1 FROM documents WHERE id = $1 FOR UPDATE`, [documentId]);
  const { rows } = await c.query(
    `SELECT id, version_no FROM document_versions WHERE document_id = $1 AND status = 'extracted'
      ORDER BY version_no DESC LIMIT 1`,
    [documentId],
  );
  return rows[0] as { id: number; version_no: number } | undefined;
}

const VALUE_SQL = `
  SELECT ev.*, dv.parsed_text, dv.version_no, r.action AS r_action, r.corrected_value AS r_value
    FROM extracted_values ev
    JOIN document_versions dv ON dv.id = ev.version_id
    LEFT JOIN reviews r ON r.id = ev.current_review_id`;

export async function reviewValue(valueId: number, input: ReviewInput) {
  if (input.action !== 'approve' && input.action !== 'correct') throw new HttpError(400, 'action must be approve or correct');
  const note = input.note?.trim() || null;

  return tx(async (c) => {
    const head = await c.query(`SELECT document_id FROM extracted_values WHERE id = $1`, [valueId]);
    if (!head.rowCount) throw new HttpError(404, 'value not found');
    const reviewable = await lockReviewable(c, head.rows[0].document_id);
    const v = (await c.query(`${VALUE_SQL} WHERE ev.id = $1`, [valueId])).rows[0];

    if (!reviewable || reviewable.id !== v.version_id)
      throw new HttpError(409, `v${v.version_no} is read-only; review v${reviewable?.version_no ?? '?'} instead`, { current_version: reviewable?.version_no ?? null });

    let corrected: string | null = null;
    if (input.action === 'correct') {
      corrected = canonicalize(v.field_type as FieldType, input.value);
      if (corrected == null) throw new HttpError(400, `"${input.value ?? ''}" is not a valid ${v.field_type}`);
    }

    // Stale / double-click protection.
    if (input.expected_review_id !== undefined && (v.current_review_id ?? null) !== (input.expected_review_id ?? null)) {
      const same = v.r_action === input.action && (input.action === 'approve' || v.r_value === corrected);
      if (same) return { value_id: valueId, review_id: v.current_review_id, state: v.review_state, idempotent: true };
      throw new HttpError(409, 'this value was reviewed by someone else since you loaded it — reload to see the latest', { current_review_id: v.current_review_id });
    }

    // Never approve something whose context can't be verified (gaps: approve = "confirm absent").
    if (input.action === 'approve') {
      const mc = missingContextReason(v.parsed_text, v);
      if (mc) throw new HttpError(422, `cannot approve: missing context (${mc}). Enter the value manually instead.`);
    }

    const r = await c.query(
      `INSERT INTO reviews (value_id, action, corrected_value, note) VALUES ($1, $2, $3, $4) RETURNING id`,
      [valueId, input.action, corrected, note],
    );
    const state = input.action === 'approve' ? 'approved' : 'corrected';
    await c.query(`UPDATE extracted_values SET current_review_id = $2, review_state = $3 WHERE id = $1`, [valueId, r.rows[0].id, state]);
    return { value_id: valueId, review_id: r.rows[0].id as number, state, idempotent: false };
  });
}

/**
 * Approve exactly what the reviewer saw, in one transaction. All-or-nothing:
 * if anything changed since the page was rendered, nothing is approved (409).
 * Gaps and missing-context values are skipped — they need an explicit decision.
 */
export async function approveAll(versionId: number, items: Array<{ id: number; expected_review_id: number | null }>) {
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'values must be a non-empty array');
  return tx(async (c) => {
    const head = await c.query(`SELECT document_id, version_no FROM document_versions WHERE id = $1`, [versionId]);
    if (!head.rowCount) throw new HttpError(404, 'version not found');
    const reviewable = await lockReviewable(c, head.rows[0].document_id);
    if (!reviewable || reviewable.id !== versionId)
      throw new HttpError(409, `v${head.rows[0].version_no} is read-only`, { current_version: reviewable?.version_no ?? null });

    const ids = items.map((i) => Number(i.id));
    const { rows } = await c.query(`${VALUE_SQL} WHERE ev.version_id = $1 AND ev.id = ANY($2)`, [versionId, ids]);
    if (rows.length !== ids.length) throw new HttpError(400, 'some values do not belong to this version');

    const toApprove: number[] = [];
    let skipped = 0;
    for (const item of items) {
      const v = rows.find((r) => r.id === Number(item.id))!;
      if ((v.current_review_id ?? null) !== (item.expected_review_id ?? null))
        throw new HttpError(409, `"${v.field}" changed since you loaded the page — reload and try again`);
      if (v.review_state !== 'pending' || v.normalized_value == null || missingContextReason(v.parsed_text, v)) {
        skipped++;
        continue;
      }
      toApprove.push(v.id);
    }
    if (toApprove.length) {
      await c.query(
        `WITH r AS (
           INSERT INTO reviews (value_id, action, note) SELECT unnest($1::bigint[]), 'approve', 'approved via "approve all"'
           RETURNING id, value_id
         )
         UPDATE extracted_values ev SET current_review_id = r.id, review_state = 'approved' FROM r WHERE ev.id = r.value_id`,
        [toApprove],
      );
    }
    return { approved: toApprove.length, skipped };
  });
}
