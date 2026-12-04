import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, isActive, type DocSummary } from '../api';
import { StatusPill } from '../components/StatusPill';
import { useToast } from '../components/Toast';

const TYPE_LABEL: Record<string, string> = { invoice: 'Invoice', lease: 'Lease', market_report: 'Market report' };

function attention(d: DocSummary) {
  if (d.latest_status === 'failed') return 0;
  if (d.progress.pending > 0) return 1;
  if (isActive(d.latest_status)) return 2;
  return 3;
}

export function Home() {
  const toast = useToast();
  const nav = useNavigate();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [type, setType] = useState('invoice');
  const [title, setTitle] = useState('');

  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: Infinity });
  // Poll only while something is being extracted; otherwise refetch on focus/action.
  const docs = useQuery({
    queryKey: ['docs'],
    queryFn: api.list,
    refetchInterval: (q) => (q.state.data?.some((d) => isActive(d.latest_status)) ? 2000 : false),
  });

  const upload = useMutation({
    mutationFn: () => api.upload(file!, type, title),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['docs'] });
      if (r.duplicate) toast(`${r.note ?? 'Already uploaded'} Opening it.`, 'info');
      else toast('Uploaded — extraction started.', 'success');
      setFile(null);
      setTitle('');
      if (fileRef.current) fileRef.current.value = '';
      nav(`/doc/${encodeURIComponent(r.document_id)}`);
    },
    onError: (e: Error) => toast(e.message, 'error'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (file) upload.mutate();
  };

  const sorted = [...(docs.data ?? [])].sort((a, b) => attention(a) - attention(b));

  return (
    <>
      <section className="card upload-card">
        <h1>Upload a document</h1>
        <form onSubmit={submit} className="upload-form">
          <input ref={fileRef} type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="PDF file" />
          <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Document type">
            {(meta.data?.doc_types ?? ['invoice', 'lease', 'market_report']).map((t) => (
              <option key={t} value={t}>{TYPE_LABEL[t] ?? t}</option>
            ))}
          </select>
          <input type="text" placeholder="Title (optional)" value={title} onChange={(e) => setTitle(e.target.value)} />
          <button className="btn btn-primary" disabled={!file || upload.isPending}>
            {upload.isPending ? 'Uploading…' : 'Upload'}
          </button>
        </form>
        <p className="muted small">
          To upload a new version of an existing document, open it below and use “Upload new version”.
          {meta.data?.llm_provider === 'fake' && ' (Running with the offline fake extractor — set ANTHROPIC_API_KEY to use Claude.)'}
        </p>
      </section>

      <section className="card">
        <h2>Documents</h2>
        {docs.isLoading && <p className="muted">Loading…</p>}
        {docs.error && <p className="error">{(docs.error as Error).message}</p>}
        {docs.data?.length === 0 && <p className="muted">No documents yet. Upload a PDF above, or run <code>npm run seed</code>.</p>}
        <ul className="doc-list">
          {sorted.map((d) => (
            <li key={d.id}>
              <Link to={`/doc/${encodeURIComponent(d.id)}`} className="doc-row">
                <div className="doc-main">
                  <div className="doc-title">{d.title}</div>
                  <div className="muted small">{TYPE_LABEL[d.type] ?? d.type} · {d.id}</div>
                </div>
                <span className="ver">v{d.latest_version}</span>
                <StatusPill status={d.latest_status} />
                <div className="doc-progress">
                  {d.latest_status === 'failed' && <span className="tag tag-bad">Needs retry</span>}
                  {d.progress.total > 0 && (
                    <>
                      {d.progress.pending > 0
                        ? <span className="tag tag-attn">{d.progress.pending} need review</span>
                        : <span className="tag tag-ok">All reviewed</span>}
                      {d.progress.carried_over > 0 && <span className="tag tag-carry">{d.progress.carried_over} carried over</span>}
                      <ProgressBar p={d.progress} />
                    </>
                  )}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

function ProgressBar({ p }: { p: DocSummary['progress'] }) {
  const pct = (n: number) => `${(n / Math.max(1, p.total)) * 100}%`;
  return (
    <div className="bar" title={`${p.approved} approved · ${p.corrected} corrected · ${p.carried_over} carried over · ${p.pending} pending`}>
      <span className="bar-done" style={{ width: pct(p.approved + p.corrected) }} />
      <span className="bar-carry" style={{ width: pct(p.carried_over) }} />
    </div>
  );
}
