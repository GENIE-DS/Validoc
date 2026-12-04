import type { ValueDraft } from './evidence.js';
import { normalize } from './text.js';

export interface PriorValue {
  id: number;
  field: string;
  normalized_value: string | null;
  context: string | null;
  context_hash: string | null;
  current_review_id: number | null;
}
export interface PriorVersion {
  version_no: number;
  text: string;
  values: PriorValue[];
}

export interface CarryPlan {
  field: string;
  change_kind: 'new' | 'unchanged' | 'changed';
  previous_value_id: number | null;
  /** review to carry over (copied as a new review row on the new value) */
  carry_review_id: number | null;
}

interface Comparable {
  normalized_value: string | null;
  context: string | null;
  context_hash: string | null;
}

/**
 * "Unchanged" means: same value AND the evidence passage is still there.
 *  - fast path: identical evidence line context (hash)
 *  - fallback (model quoted a different span this time): each side's context
 *    still appears verbatim in the other version's text
 * Content search, never offsets — so moved/inserted lines don't matter.
 * When unsure it says "changed" (costs one extra review, never a wrong approval).
 */
export function isUnchanged(o: Comparable, oText: string, n: Comparable, nText: string): boolean {
  const oGap = o.normalized_value == null;
  const nGap = n.normalized_value == null;
  if (oGap || nGap) return oGap && nGap;
  if (o.normalized_value !== n.normalized_value) return false;
  if (!o.context || !n.context || !o.context_hash || !n.context_hash) return false; // missing context => never carry
  if (o.context_hash === n.context_hash) return true;
  return normalize(nText).includes(o.context) && normalize(oText).includes(n.context);
}

/** priors must be ordered newest first and contain only *extracted* versions. */
export function planCarryOver(drafts: ValueDraft[], newText: string, priors: PriorVersion[]): CarryPlan[] {
  return drafts.map((d) => {
    const predecessor = priors[0]?.values.find((v) => v.field === d.field) ?? null;
    let change_kind: CarryPlan['change_kind'] = 'new';
    if (predecessor) change_kind = isUnchanged(predecessor, priors[0].text, d, newText) ? 'unchanged' : 'changed';

    // Review memory: the most recent prior value whose evidence matches and that a human reviewed.
    let carry_review_id: number | null = null;
    for (const pv of priors) {
      const v = pv.values.find((x) => x.field === d.field);
      if (v && v.current_review_id != null && isUnchanged(v, pv.text, d, newText)) {
        carry_review_id = v.current_review_id;
        break;
      }
    }
    return { field: d.field, change_kind, previous_value_id: predecessor?.id ?? null, carry_review_id };
  });
}
