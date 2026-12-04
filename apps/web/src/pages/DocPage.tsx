import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError, isActive, type DocDetail, type Value } from '../api';
import { DocText } from '../components/DocText';
import { StatusPill } from '../components/StatusPill';
import { useToast } from '../components/Toast';
import { ValueCard } from '../components/ValueCard';

const needsReview = (v: Value) => v.state === 'pending' || v.state === 'missing_context';
const approvable = (v: Value) => v.state === 'pending' && !v.is_gap;
// changed first, then gaps, then missing context, then the rest
const urgency = (v: Value) => (v.change_kind === 'changed' ? 0 : v.is_gap ? 1 : v.state === 'missing_context' ? 2 : 3);

export function DocPage() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const versionParam = params.get('v') ? Number(params.get('v')) : undefined;
  const qc = useQueryClient();
  const toast = useToast();
  const [active, setActive] = useState<number | null>(null);

  const q = useQuery({
    queryKey: ['doc', id, versionParam ?? 'current'],
    queryFn: () => api.get(id, versionParam),
    refetchInterval: (query) => (query.state.data?.versions.some((v) => isActive(v.status)) ? 2000 : false),
  });
  const doc = q.data;
  const sel = doc?.selected ?? null;

  const refresh = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['doc', id] });
    qc.invalidateQueries({ queryKey: ['docs'] });
  }, [qc, id]);

  const onApiError = useCallback(
    (e: Error) => {
      toast(e.message, 'error');
      if (e instanceof ApiError && (e.status === 409 || e.status === 422)) refresh();
    },
    [toast, refresh],
  );

  // ---- upload new version ----
  const fileRef = useRef<HTMLInputElement>(null);
  const uploadVersion = useMutation({
    mutationFn: (f: File) => api.uploadVersion(id, f),
    onSuccess: (r) => {
      if (r.duplicate) toast(r.note ?? 'Identical file — nothing to do.', 'info');
      else {
        toast(`v${r.version_no} uploaded — extracting.${r.superseded_version_no ? ` v${r.superseded_version_no} was superseded.` : ''}`, 'success');
        setParams({});
      }
      refresh();
    },
    onError: onApiError,
    onSettled: () => { if (fileRef.current) fileRef.current.value = ''; },
  });
  const retry = useMutation({ mutationFn: () => api.retry(id), onSuccess: () => { toast('Retrying extraction.', 'info'); refresh(); }, onError: onApiError });

  // ---- grouping ----
  const values = sel?.values ?? [];
  const groups = useMemo(() => ({
    review: values.filter(needsReview).sort((a, b) => urgency(a) - urgency(b)),
    carried: values.filter((v) => v.state === 'carried_over'),
    done: values.filter((v) => v.state === 'approved' || v.state === 'corrected'),
  }), [values]);

  // ---- "approve all" only after every approvable pending card has been on screen ----
  const [seen, setSeen] = useState<Set<number>>(new Set());
  useEffect(() => setSeen(new Set()), [sel?.version_id]);
  const observer = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    observer.current = new IntersectionObserver((entries) => {
      const ids = entries.filter((e) => e.isIntersecting).map((e) => Number((e.target as HTMLElement).dataset.valueId));
      if (ids.length) setSeen((s) => (ids.every((i) => s.has(i)) ? s : new Set([...s, ...ids])));
    }, { threshold: 0.6 });
    return () => observer.current?.disconnect();
  }, []);
  const observe = useCallback((el: HTMLElement | null) => { if (el) observer.current?.observe(el); }, []);
  const toApprove = groups.review.filter(approvable);
  const unseen = toApprove.filter((v) => !seen.has(v.id)).length;

  const approveAll = useMutation({
    mutationFn: () => api.approveAll(sel!.version_id, toApprove.map((v) => ({ id: v.id, expected_review_id: v.current_review_id }))),
    onSuccess: (r) => { toast(`Approved ${r.approved} value${r.approved === 1 ? '' : 's'}.`, 'success'); refresh(); },
    onError: onApiError,
  });

  if (q.isLoading) return <p className="muted">Loading…</p>;
  if (q.error || !doc) return <p className="error">{(q.error as Error)?.message ?? 'Not found'} — <Link to="/">back</Link></p>;

  const latest = doc.versions[doc.versions.length - 1];
  const readOnly = sel?.read_only ?? true;

  return (
    <div className="doc-page">
      <div className="doc-header">
        <div>
          <Link to="/" className="muted small">← All documents</Link>
          <h1>{doc.title}</h1>
          <div className="muted small">{doc.type.replace('_', ' ')} · {doc.id}</div>
        </div>
        <div className="header-actions">
          <input ref={fileRef} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadVersion.mutate(f); }} />
          <button className="btn" onClick={() => fileRef.current?.click()} disabled={uploadVersion.isPending}>
            {uploadVersion.isPending ? 'Uploading…' : 'Upload new version'}
          </button>
        </div>
      </div>

      <VersionSwitcher doc={doc} selected={sel?.version_no ?? null} onSelect={(n) => setParams(n === doc.reviewable_version ? {} : { v: String(n) })} />

      <Banners doc={doc} latest={latest} selectedNo={sel?.version_no ?? null} onRetry={() => retry.mutate()} retrying={retry.isPending} />

      {sel && sel.status === 'extracted' && (
        <>
          <div className="summary">
            <div className="summary-counts">
              {groups.review.length > 0
                ? <strong className="attn">{groups.review.length} need{groups.review.length === 1 ? 's' : ''} your review</strong>
                : <strong className="ok">{readOnly ? 'Historical version' : 'All values reviewed ✓'}</strong>}
              <span className="muted"> · {groups.carried.length} carried over · {groups.done.length} done</span>
              {readOnly && <span className="tag">read only</span>}
            </div>
            {!readOnly && toApprove.length > 0 && (
              <button
                className="btn btn-primary"
                disabled={unseen > 0 || approveAll.isPending}
                title={unseen > 0 ? 'Scroll through every pending value first' : undefined}
                onClick={() => {
                  if (confirm(`Approve these ${toApprove.length} value(s)?\n\n${toApprove.map((v) => `• ${v.field}: ${v.effective_value}`).join('\n')}\n\nGaps and missing-context values are not included.`))
                    approveAll.mutate();
                }}
              >
                {unseen > 0 ? `Read ${unseen} more to approve all` : `Approve all remaining (${toApprove.length})`}
              </button>
            )}
          </div>

          <div className="review-grid">
            <div className="cards">
              {groups.review.length > 0 && <h3 className="group-title">Needs review</h3>}
              {groups.review.map((v) => (
                <ValueCard key={v.id} v={v} readOnly={readOnly} active={active === v.id} onFocus={() => setActive(v.id)}
                  observeRef={approvable(v) ? observe : undefined} onDone={refresh} onError={onApiError} />
              ))}
              {groups.carried.length > 0 && (
                <details className="group" open={groups.review.length === 0}>
                  <summary className="group-title">Carried over ({groups.carried.length}) — evidence unchanged, earlier review kept</summary>
                  {groups.carried.map((v) => (
                    <ValueCard key={v.id} v={v} readOnly={readOnly} active={active === v.id} onFocus={() => setActive(v.id)} onDone={refresh} onError={onApiError} />
                  ))}
                </details>
              )}
              {groups.done.length > 0 && (
                <details className="group" open>
                  <summary className="group-title">Done ({groups.done.length})</summary>
                  {groups.done.map((v) => (
                    <ValueCard key={v.id} v={v} readOnly={readOnly} active={active === v.id} onFocus={() => setActive(v.id)} onDone={refresh} onError={onApiError} />
                  ))}
                </details>
              )}
            </div>
            <DocText text={sel.text} values={values} active={active} onPick={setActive} versionNo={sel.version_no} />
          </div>
        </>
      )}
    </div>
  );
}

function VersionSwitcher({ doc, selected, onSelect }: { doc: DocDetail; selected: number | null; onSelect: (n: number) => void }) {
  return (
    <div className="versions" role="tablist" aria-label="Versions">
      {doc.versions.map((v) => (
        <button key={v.version_no} role="tab" aria-selected={selected === v.version_no}
          className={`ver-btn ${selected === v.version_no ? 'is-selected' : ''}`} onClick={() => onSelect(v.version_no)}
          title={`${v.status}${v.version_no === doc.reviewable_version ? ' · reviewable' : ''}`}>
          <span className={`dot dot-${v.status}`} />v{v.version_no}
          {v.version_no === doc.reviewable_version && <span className="ver-current">current</span>}
        </button>
      ))}
    </div>
  );
}

function Banners({ doc, latest, selectedNo, onRetry, retrying }: {
  doc: DocDetail; latest: DocDetail['versions'][number] | undefined; selectedNo: number | null; onRetry: () => void; retrying: boolean;
}) {
  const out = [];
  if (doc.possible_duplicate_of)
    out.push(<div key="dup" className="banner banner-info">This document's text is identical to <Link to={`/doc/${encodeURIComponent(doc.possible_duplicate_of)}`}>{doc.possible_duplicate_of}</Link>.</div>);
  if (latest && isActive(latest.status))
    out.push(
      <div key="act" className="banner banner-info">
        <span className="spinner" /> v{latest.version_no} is {latest.status === 'queued' ? 'queued' : 'being extracted'}
        {latest.attempts && latest.attempts > 1 ? ` (attempt ${latest.attempts})` : ''}.
        {doc.reviewable_version && latest.version_no !== doc.reviewable_version
          ? ` You can keep reviewing v${doc.reviewable_version} — reviews whose evidence is unchanged will carry over.`
          : ' Values will appear here automatically.'}
      </div>,
    );
  if (latest?.status === 'failed')
    out.push(
      <div key="fail" className="banner banner-bad">
        <div><strong>Extraction of v{latest.version_no} failed:</strong> {latest.error ?? 'unknown error'}
          {latest.run_id && <> · <a href={`/runs/${latest.run_id}`} target="_blank" rel="noreferrer">debug log</a></>}</div>
        <button className="btn" onClick={onRetry} disabled={retrying}>{retrying ? 'Retrying…' : 'Retry'}</button>
      </div>,
    );
  const sel = doc.versions.find((v) => v.version_no === selectedNo);
  if (sel?.status === 'superseded')
    out.push(<div key="sup" className="banner">v{sel.version_no} was superseded by a newer upload before its extraction finished. Its file is kept; it was never extracted.</div>);
  if (sel && selectedNo !== doc.reviewable_version && sel.status === 'extracted')
    out.push(<div key="ro" className="banner">Viewing v{selectedNo} — read only. Reviews shown are as they were for this version.</div>);
  const run = doc.versions.find((v) => v.version_no === doc.reviewable_version);
  if (run?.source === 'text_cache' && selectedNo === doc.reviewable_version)
    out.push(<div key="cache" className="banner banner-info">This version's text is identical to an earlier version — its extraction and reviews were reused (no LLM call).</div>);
  return <>{out}</>;
}
