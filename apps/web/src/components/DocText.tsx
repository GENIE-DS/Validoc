import { useEffect, useMemo, useRef } from 'react';
import { FIELD_LABEL, type Value } from '../api';

interface Props {
  text: string | null;
  values: Value[];
  active: number | null;
  onPick: (id: number) => void;
  versionNo: number;
}

/** The version's own parsed text with every evidence quote highlighted (offsets point into this exact text). */
export function DocText({ text, values, active, onPick, versionNo }: Props) {
  const box = useRef<HTMLDivElement>(null);

  const parts = useMemo(() => {
    if (!text) return [];
    const spans = values
      .filter((v) => v.evidence_start != null && v.evidence_end != null)
      .map((v) => ({ id: v.id, start: v.evidence_start!, end: v.evidence_end!, v }))
      .sort((a, b) => a.start - b.start);
    const out: Array<string | { id: number; text: string; v: Value }> = [];
    let pos = 0;
    for (const s of spans) {
      if (s.start < pos) continue; // overlapping quotes: keep the first
      if (s.start > pos) out.push(text.slice(pos, s.start));
      out.push({ id: s.id, text: text.slice(s.start, s.end), v: s.v });
      pos = s.end;
    }
    out.push(text.slice(pos));
    return out;
  }, [text, values]);

  useEffect(() => {
    if (active == null) return;
    box.current?.querySelector(`[data-ev="${active}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [active]);

  return (
    <aside className="doctext card">
      <div className="doctext-head muted small">Document text · v{versionNo}</div>
      <div className="doctext-body" ref={box}>
        {text == null ? <span className="muted">No parsed text for this version.</span> : parts.map((p, i) =>
          typeof p === 'string' ? <span key={i}>{p}</span> : (
            <mark key={i} data-ev={p.id} title={FIELD_LABEL(p.v.field)} onClick={() => onPick(p.id)}
              className={`ev ev-${p.v.state} ${active === p.id ? 'is-active' : ''}`}>{p.text}</mark>
          ),
        )}
      </div>
    </aside>
  );
}
