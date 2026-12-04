import { missingContextReason } from '../core/evidence.js';
import { fieldsFor } from '../core/fields.js';
import { HttpError, pool } from '../db/db.js';

export type ValueState = 'pending' | 'approved' | 'corrected' | 'carried_over' | 'missing_context';

export interface ValueDto {
  id: number;
  field: string;
  field_type: string;
  state: ValueState;
  is_gap: boolean;
  gap_reason: string | null;
  missing_context_reason: string | null;
  /** extracted value (null for gaps and for missing context — never shown unverified) */
  value: string | null;
  raw_value: string | null;
  /** what the reviewer signed off on: correction ?? extracted value */
  effective_value: string | null;
  evidence: string | null;
  evidence_start: number | null;
  evidence_end: number | null;
  change_kind: 'new' | 'unchanged' | 'changed';
  current_review_id: number | null;
  review: null | {
    id: number;
    action: 'approve' | 'correct';
    corrected_value: string | null;
    note: string | null;
    created_at: string;
    carried_from_version: number | null;
  };
  previous: null | {
    version_no: number;
    value: string | null;
    is_gap: boolean;
    gap_reason: string | null;
    review_action: 'approve' | 'correct' | null;
    review_value: string | null;
    review_note: string | null;
  };
}

export interface Progress {
  pending: number;
  approved: number;
  corrected: number;
  carried_over: number;
  gaps: number;
  missing_context: number;
  total: number;
}

export function progressOf(values: Pick<ValueDto, 'state' | 'is_gap'>[]): Progress {
  const p: Progress = { pending: 0, approved: 0, corrected: 0, carried_over: 0, gaps: 0, missing_context: 0, total: values.length };
  for (const v of values) {
    if (v.state === 'missing_context') {
      p.missing_context++;
      p.pending++;
    } else p[v.state]++;
    if (v.is_gap && v.state === 'pending') p.gaps++;
  }
  return p;
}

/** One query for the whole list (+ one cheap query for the ETag, done by the route). */
export async function listDocuments() {
  const { rows } = await pool.query(
    `SELECT d.id, d.type, d.title, d.possible_duplicate_of, d.created_at, d.updated_at,
            lv.version_no AS latest_version, lv.status AS latest_status, lv.error AS latest_error,
            rv.version_no AS reviewable_version,
            coalesce(c.pending, 0) AS pending, coalesce(c.approved, 0) AS approved,
            coalesce(c.corrected, 0) AS corrected, coalesce(c.carried_over, 0) AS carried_over,
            coalesce(c.gaps, 0) AS gaps, coalesce(c.total, 0) AS total
       FROM documents d
       LEFT JOIN LATERAL (SELECT version_no, status, error FROM document_versions
                           WHERE document_id = d.id ORDER BY version_no DESC LIMIT 1) lv ON true
       LEFT JOIN LATERAL (SELECT id, version_no FROM document_versions
                           WHERE document_id = d.id AND status = 'extracted' ORDER BY version_no DESC LIMIT 1) rv ON true
       LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE review_state = 'pending')::int AS pending,
                                 count(*) FILTER (WHERE review_state = 'approved')::int AS approved,
                                 count(*) FILTER (WHERE review_state = 'corrected')::int AS corrected,
                                 count(*) FILTER (WHERE review_state = 'carried_over')::int AS carried_over,
                                 count(*) FILTER (WHERE review_state = 'pending' AND normalized_value IS NULL)::int AS gaps,
                                 count(*)::int AS total
                            FROM extracted_values WHERE version_id = rv.id) c ON true
      ORDER BY d.created_at, d.id`,
  );
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    possible_duplicate_of: r.possible_duplicate_of,
    created_at: r.created_at,
    latest_version: r.latest_version,
    latest_status: r.latest_status,
    latest_error: r.latest_error,
    reviewable_version: r.reviewable_version,
    progress: { pending: r.pending, approved: r.approved, corrected: r.corrected, carried_over: r.carried_over, gaps: r.gaps, total: r.total },
  }));
}

export async function listEtag(): Promise<string> {
  const { rows } = await pool.query(`SELECT coalesce(extract(epoch FROM max(updated_at))::text, '0') AS m, count(*)::int AS n FROM documents`);
  return `"l-${rows[0].n}-${rows[0].m}"`;
}

export async function documentEtag(id: string, version: string | undefined): Promise<string | null> {
  const { rows } = await pool.query(`SELECT extract(epoch FROM updated_at)::text AS u FROM documents WHERE id = $1`, [id]);
  return rows[0] ? `"d-${id}-${version ?? 'r'}-${rows[0].u}"` : null;
}

async function loadValues(versionId: number, docType: string, text: string | null): Promise<ValueDto[]> {
  const { rows } = await pool.query(
    `SELECT ev.id, ev.field, ev.field_type, ev.raw_value, ev.normalized_value, ev.evidence, ev.evidence_start,
            ev.evidence_end, ev.gap_reason, ev.change_kind, ev.review_state, ev.current_review_id,
            r.id AS r_id, r.action AS r_action, r.corrected_value AS r_value, r.note AS r_note, r.created_at AS r_at,
            srcdv.version_no AS r_from_version,
            pvv.version_no AS p_version, pv.normalized_value AS p_value, pv.gap_reason AS p_gap,
            pr.action AS p_action, pr.corrected_value AS p_corrected, pr.note AS p_note
       FROM extracted_values ev
       LEFT JOIN reviews r ON r.id = ev.current_review_id
       LEFT JOIN reviews srcr ON srcr.id = r.carried_from_review_id
       LEFT JOIN extracted_values srcv ON srcv.id = srcr.value_id
       LEFT JOIN document_versions srcdv ON srcdv.id = srcv.version_id
       LEFT JOIN extracted_values pv ON pv.id = ev.previous_value_id
       LEFT JOIN document_versions pvv ON pvv.id = pv.version_id
       LEFT JOIN reviews pr ON pr.id = pv.current_review_id
      WHERE ev.version_id = $1`,
    [versionId],
  );
  const order = fieldsFor(docType).map((f) => f.field);
  rows.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));

  return rows.map((r): ValueDto => {
    const isGap = r.normalized_value == null;
    const mc = missingContextReason(text, r);
    const state: ValueState = mc && r.review_state === 'pending' ? 'missing_context' : r.review_state;
    const review = r.r_id
      ? { id: r.r_id, action: r.r_action, corrected_value: r.r_value, note: r.r_note, created_at: r.r_at, carried_from_version: r.r_from_version ?? null }
      : null;
    const shownValue = isGap || mc ? null : r.normalized_value;
    return {
      id: r.id,
      field: r.field,
      field_type: r.field_type,
      state,
      is_gap: isGap,
      gap_reason: r.gap_reason,
      missing_context_reason: mc,
      value: shownValue,
      raw_value: isGap || mc ? null : r.raw_value,
      effective_value: review?.action === 'correct' ? review.corrected_value : shownValue,
      evidence: isGap || mc ? null : r.evidence,
      evidence_start: isGap || mc ? null : r.evidence_start,
      evidence_end: isGap || mc ? null : r.evidence_end,
      change_kind: r.change_kind,
      current_review_id: r.current_review_id,
      review,
      previous: r.p_version
        ? { version_no: r.p_version, value: r.p_value, is_gap: r.p_value == null, gap_reason: r.p_gap, review_action: r.p_action ?? null, review_value: r.p_corrected ?? null, review_note: r.p_note ?? null }
        : null,
    };
  });
}

export async function getDocument(id: string, versionNo?: number) {
  const { rows } = await pool.query(
    `SELECT d.id, d.type, d.title, d.possible_duplicate_of, d.created_at,
            coalesce((SELECT json_agg(json_build_object(
                'id', v.id, 'version_no', v.version_no, 'status', v.status, 'error', v.error,
                'created_at', v.created_at, 'run_id', lr.id, 'source', lr.source, 'attempts', lr.attempts,
                'has_text', v.parsed_text IS NOT NULL) ORDER BY v.version_no)
               FROM document_versions v
               LEFT JOIN LATERAL (SELECT id, source, attempts FROM extraction_runs WHERE version_id = v.id ORDER BY id DESC LIMIT 1) lr ON true
              WHERE v.document_id = d.id), '[]') AS versions
       FROM documents d WHERE d.id = $1`,
    [id],
  );
  const d = rows[0];
  if (!d) throw new HttpError(404, 'document not found');
  const versions = d.versions as Array<{ id: number; version_no: number; status: string; error: string | null }>;
  const latest = versions[versions.length - 1] ?? null;
  const reviewable = [...versions].reverse().find((v) => v.status === 'extracted') ?? null;
  const selected = versionNo != null ? versions.find((v) => v.version_no === versionNo) : (reviewable ?? latest);
  if (versionNo != null && !selected) throw new HttpError(404, `version ${versionNo} not found`);

  let values: ValueDto[] = [];
  let text: string | null = null;
  if (selected) {
    text = (await pool.query(`SELECT parsed_text FROM document_versions WHERE id = $1`, [selected.id])).rows[0].parsed_text;
    if (selected.status === 'extracted') values = await loadValues(selected.id, d.type, text);
  }
  return {
    id: d.id,
    type: d.type,
    title: d.title,
    possible_duplicate_of: d.possible_duplicate_of,
    created_at: d.created_at,
    current_version: latest?.version_no ?? null,
    status: latest?.status ?? null,
    reviewable_version: reviewable?.version_no ?? null,
    versions,
    selected: selected
      ? {
          version_no: selected.version_no,
          version_id: selected.id,
          status: selected.status,
          read_only: selected.id !== reviewable?.id,
          text,
          values,
          progress: progressOf(values),
        }
      : null,
  };
}

export async function getProgress(id: string) {
  const doc = await getDocument(id);
  const empty = progressOf([]);
  return {
    document_id: id,
    version_no: doc.reviewable_version,
    status: doc.status,
    ...(doc.selected && !doc.selected.read_only ? doc.selected.progress : empty),
  };
}

export async function getRun(runId: number) {
  const { rows } = await pool.query(
    `SELECT r.id, r.status, r.attempts, r.max_attempts, r.source, r.model, r.prompt_version, r.prompt, r.raw_response,
            r.error, r.created_at, r.started_at, r.finished_at, v.document_id, v.version_no
       FROM extraction_runs r JOIN document_versions v ON v.id = r.version_id WHERE r.id = $1`,
    [runId],
  );
  if (!rows[0]) throw new HttpError(404, 'run not found');
  return rows[0];
}
