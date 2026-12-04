import { z } from 'zod';
import { canonicalize, type FieldDef } from './fields.js';
import { lineContext, locate, normalize, sha256 } from './text.js';

/** Exactly what the LLM must return (also the JSON schema sent to it). */
export const LlmFieldSchema = z.object({
  field: z.string(),
  found: z.boolean(),
  raw_value: z.string().nullable(),
  normalized_value: z.string().nullable(),
  evidence: z.string().nullable(),
  reason: z.string().nullable(),
});
export const LlmResultSchema = z.object({ fields: z.array(LlmFieldSchema) });
export type LlmField = z.infer<typeof LlmFieldSchema>;
export type LlmResult = z.infer<typeof LlmResultSchema>;

/** A value ready to be inserted. Either a verified value or a gap — never a guess. */
export interface ValueDraft {
  field: string;
  field_type: FieldDef['type'];
  raw_value: string | null;
  normalized_value: string | null;
  evidence: string | null;
  evidence_start: number | null;
  evidence_end: number | null;
  context: string | null;
  context_hash: string | null;
  gap_reason: string | null;
}

const gap = (def: FieldDef, reason: string, item?: LlmField): ValueDraft => ({
  field: def.field,
  field_type: def.type,
  // keep what the model claimed for debugging, but it is never shown as a value
  raw_value: item?.raw_value ?? null,
  normalized_value: null,
  evidence: item?.evidence ?? null,
  evidence_start: null,
  evidence_end: null,
  context: null,
  context_hash: null,
  gap_reason: reason,
});

/**
 * Hallucination defense. The model is never trusted:
 *  1. evidence must appear verbatim (whitespace-insensitive) in THIS version's text
 *  2. raw_value must appear inside the evidence
 *  3. normalized_value must be valid for the field type
 * Anything failing becomes a gap with a reason.
 */
export function buildValues(text: string, fields: FieldDef[], result: LlmResult, versionNo: number): ValueDraft[] {
  const byField = new Map<string, LlmField>();
  for (const f of result.fields) if (!byField.has(f.field)) byField.set(f.field, f);

  return fields.map((def) => {
    const item = byField.get(def.field);
    if (!item) return gap(def, 'model returned nothing for this field');
    if (!item.found) return gap(def, item.reason?.trim() || 'not found in the document', item);
    if (!item.evidence || !normalize(item.evidence))
      return gap(def, 'model gave a value without evidence', item);

    const loc = locate(text, item.evidence);
    if (!loc) return gap(def, `quoted evidence does not appear verbatim in v${versionNo}`, item);

    const rawValue = item.raw_value?.trim() ?? '';
    if (!rawValue || !normalize(item.evidence).includes(normalize(rawValue)))
      return gap(def, 'value is not supported by its own evidence quote', item);

    const canonical = canonicalize(def.type, item.normalized_value);
    if (canonical == null)
      return gap(def, `normalized value "${item.normalized_value ?? ''}" is not a valid ${def.type}`, item);

    const context = lineContext(text, loc.start, loc.end);
    return {
      field: def.field,
      field_type: def.type,
      raw_value: rawValue,
      normalized_value: canonical,
      evidence: item.evidence,
      evidence_start: loc.start,
      evidence_end: loc.end,
      context,
      context_hash: sha256(context),
      gap_reason: null,
    };
  });
}

export interface StoredValueForCheck {
  normalized_value: string | null;
  raw_value: string | null;
  evidence: string | null;
  evidence_start: number | null;
  evidence_end: number | null;
}

/**
 * Read/review-time re-verification. Returns null when the value's context is
 * intact, otherwise a reason — the value must then NOT be shown as approvable.
 */
export function missingContextReason(text: string | null, v: StoredValueForCheck): string | null {
  if (v.normalized_value == null) return null; // gaps carry their own reason
  if (text == null) return 'parsed text for this version is missing';
  if (!v.evidence || v.evidence_start == null || v.evidence_end == null)
    return 'evidence quote is missing';
  if (v.evidence_start < 0 || v.evidence_end > text.length || v.evidence_end <= v.evidence_start)
    return 'evidence position is outside the document text';
  if (normalize(text.slice(v.evidence_start, v.evidence_end)) !== normalize(v.evidence))
    return 'evidence no longer matches the document text';
  if (!v.raw_value || !normalize(v.evidence).includes(normalize(v.raw_value)))
    return 'value is not contained in its evidence';
  return null;
}
