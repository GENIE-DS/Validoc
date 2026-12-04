import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { api, FIELD_LABEL, type Value } from '../api';

interface Props {
  v: Value;
  readOnly: boolean;
  active: boolean;
  onFocus: () => void;
  onDone: () => void;
  onError: (e: Error) => void;
  observeRef?: (el: HTMLElement | null) => void;
}

const STATE_BADGE: Record<Value['state'], [string, string]> = {
  pending: ['Pending', 'tag-attn'],
  missing_context: ['Missing context', 'tag-bad'],
  approved: ['Approved', 'tag-ok'],
  corrected: ['Corrected', 'tag-ok'],
  carried_over: ['Carried over', 'tag-carry'],
};

function reviewText(action: 'approve' | 'correct' | null, value: string | null, isGap: boolean) {
  if (!action) return 'not reviewed';
  if (action === 'approve') return isGap ? 'confirmed absent' : 'approved';
  return `corrected to “${value}”`;
}

export function ValueCard({ v, readOnly, active, onFocus, onDone, onError, observeRef }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');

  const review = useMutation({
    mutationFn: (body: { action: 'approve' | 'correct'; value?: string; note?: string }) =>
      api.review(v.id, { ...body, expected_review_id: v.current_review_id }),
    onSuccess: () => { setEditing(false); onDone(); },
    onError,
  });

  const [label, cls] = STATE_BADGE[v.state];
  const mc = v.state === 'missing_context';
  const startEdit = () => { setDraft(v.effective_value ?? ''); setNote(''); setEditing(true); };

  return (
    <article ref={observeRef} data-value-id={v.id} className={`vcard vcard-${v.state} ${active ? 'is-active' : ''}`} onClick={onFocus}>
      <header className="vcard-head">
        <span className="vcard-field">{FIELD_LABEL(v.field)}</span>
        <span className="muted small">{v.field_type}</span>
        <span className="spacer" />
        {v.change_kind === 'changed' && v.previous && <span className="tag tag-change">Changed since v{v.previous.version_no}</span>}
        {v.is_gap && <span className="tag tag-gap">Gap</span>}
        <span className={`tag ${cls}`}>{label}</span>
      </header>

      {mc ? (
        <div className="mc">
          <strong>Missing context — can't verify.</strong> {v.missing_context_reason}. The value is hidden; enter it manually if you know it.
        </div>
      ) : v.is_gap ? (
        <div className="gap">
          <div className="value value-gap">Not found</div>
          <div className="small">{v.gap_reason}</div>
        </div>
      ) : (
        <>
          <div className="value">
            {v.review?.action === 'correct' ? (
              <><span>{v.effective_value}</span> <s className="muted small" title="extracted value">{v.value}</s></>
            ) : v.value}
          </div>
          {v.evidence && (
            <blockquote className="evidence" title="Exact passage from the document — click to locate">
              “{v.evidence}”
            </blockquote>
          )}
        </>
      )}

      {v.previous && v.change_kind === 'changed' && (
        <div className="previous">
          <span className="muted small">Before (v{v.previous.version_no}):</span>{' '}
          <strong>{v.previous.is_gap ? 'not found' : v.previous.value}</strong>{' '}
          <span className="muted small">— {reviewText(v.previous.review_action, v.previous.review_value, v.previous.is_gap)}
            {v.previous.review_note ? ` (“${v.previous.review_note}”)` : ''}</span>
        </div>
      )}

      {v.review && (
        <div className="review-line small">
          {v.review.carried_from_version != null
            ? <>Carried over from v{v.review.carried_from_version}: {reviewText(v.review.action, v.review.corrected_value, v.is_gap)}</>
            : <>{reviewText(v.review.action, v.review.corrected_value, v.is_gap)}</>}
          {v.review.note && <> · “{v.review.note}”</>}
        </div>
      )}

      {!readOnly && !editing && (
        <div className="actions">
          {!mc && v.state !== 'approved' && (
            <button className="btn btn-primary btn-sm" disabled={review.isPending} onClick={(e) => { e.stopPropagation(); review.mutate({ action: 'approve' }); }}>
              {v.is_gap ? 'Confirm absent' : v.state === 'carried_over' ? 'Re-approve' : 'Approve'}
            </button>
          )}
          <button className="btn btn-sm" disabled={review.isPending} onClick={(e) => { e.stopPropagation(); startEdit(); }}>
            {v.is_gap || mc ? 'Enter value' : 'Edit'}
          </button>
        </div>
      )}

      {editing && (
        <form className="edit" onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => { e.preventDefault(); review.mutate({ action: 'correct', value: draft, note }); }}>
          <label className="small">Correct value ({v.field_type})
            <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} required
              placeholder={v.field_type === 'date' ? 'YYYY-MM-DD' : v.field_type === 'money' ? '1234.56' : ''} />
          </label>
          <label className="small">Note (optional)
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why is it different?" />
          </label>
          <div className="actions">
            <button className="btn btn-primary btn-sm" disabled={review.isPending || !draft.trim()}>Save correction</button>
            <button type="button" className="btn btn-sm" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      )}
    </article>
  );
}
