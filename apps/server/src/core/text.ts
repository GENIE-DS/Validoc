import { createHash } from 'node:crypto';

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const CHAR_MAP: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-',
};

export interface Normalized {
  text: string;
  /** map[i] = index in the original string of normalized char i */
  map: number[];
}

/**
 * Normalisation used for *every* evidence comparison:
 *  - NFKC, smart quotes/dashes -> ASCII
 *  - every whitespace run (spaces, tabs, newlines) -> one space, trimmed
 *  - case is preserved (verbatim means verbatim)
 * Keeps a map back to original offsets so highlights point at the real text.
 */
export function normalizeWithMap(s: string): Normalized {
  const out: string[] = [];
  const map: number[] = [];
  let i = 0;
  for (const ch of s) {
    const width = ch.length;
    if (/\s/.test(ch)) {
      if (out.length > 0 && out[out.length - 1] !== ' ') {
        out.push(' ');
        map.push(i);
      }
    } else {
      const n = (CHAR_MAP[ch] ?? ch).normalize('NFKC');
      for (const c of n) {
        if (/\s/.test(c)) {
          if (out.length > 0 && out[out.length - 1] !== ' ') {
            out.push(' ');
            map.push(i);
          }
        } else {
          out.push(c);
          map.push(i);
        }
      }
    }
    i += width;
  }
  if (out[out.length - 1] === ' ') {
    out.pop();
    map.pop();
  }
  return { text: out.join(''), map };
}

export const normalize = (s: string) => normalizeWithMap(s).text;

export interface Located {
  start: number;
  end: number;
  occurrences: number;
}

/** Find normalized `needle` in `haystack`; returns ORIGINAL offsets [start, end). */
export function locate(haystack: string, needle: string): Located | null {
  const h = normalizeWithMap(haystack);
  const n = normalize(needle);
  if (!n) return null;
  const idx = h.text.indexOf(n);
  if (idx < 0) return null;
  let occurrences = 0;
  for (let p = idx; p >= 0; p = h.text.indexOf(n, p + 1)) occurrences++;
  const start = h.map[idx];
  const lastOrig = h.map[idx + n.length - 1];
  const end = lastOrig + (haystack.codePointAt(lastOrig)! > 0xffff ? 2 : 1);
  return { start, end, occurrences };
}

/**
 * The "evidence context": the full line(s) of the original text that the
 * evidence span touches, normalized. Used to decide whether evidence is
 * unchanged between versions, independent of where the lines moved to.
 */
export function lineContext(text: string, start: number, end: number): string {
  const ls = text.lastIndexOf('\n', start - 1) + 1;
  let le = text.indexOf('\n', end);
  if (le < 0) le = text.length;
  return normalize(text.slice(ls, le));
}
