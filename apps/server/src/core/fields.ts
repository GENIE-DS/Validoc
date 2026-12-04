import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export type FieldType = 'string' | 'date' | 'money' | 'number' | 'percent';
export interface FieldDef {
  field: string;
  type: FieldType;
}

export const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../fixtures',
);

const raw = JSON.parse(
  readFileSync(path.join(FIXTURES_DIR, 'expected-fields.json'), 'utf8'),
) as Record<string, FieldDef[]>;

export const EXPECTED_FIELDS: Record<string, FieldDef[]> = raw;
export const DOC_TYPES = Object.keys(raw);

export function fieldsFor(docType: string): FieldDef[] {
  const f = EXPECTED_FIELDS[docType];
  if (!f) throw new Error(`unknown document type: ${docType}`);
  return f;
}

/** Human-readable format the LLM must use for `normalized_value`. */
export const NORMALIZED_FORMAT: Record<FieldType, string> = {
  string: 'the text as written, without surrounding punctuation',
  date: 'ISO date YYYY-MM-DD',
  money: 'plain decimal number without currency symbol or thousands separators, e.g. 5230.29',
  number: 'plain number, e.g. 24',
  percent: 'plain number of percent without the % sign, e.g. 4.2',
};

/**
 * Canonicalise a normalized value for its field type.
 * Returns null when the value is not valid for the type (=> stored as a gap).
 */
export function canonicalize(type: FieldType, value: string | null | undefined): string | null {
  if (value == null) return null;
  const v = value.trim();
  if (!v) return null;
  switch (type) {
    case 'string':
      return v.replace(/\s+/g, ' ');
    case 'date': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
      const d = new Date(`${v}T00:00:00Z`);
      if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return null;
      return v;
    }
    case 'money': {
      const s = v.replace(/[$,\s]/g, '');
      if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
      return Number(s).toFixed(2);
    }
    case 'number':
    case 'percent': {
      const s = v.replace(/[,%\s]/g, '');
      if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
      return String(Number(s));
    }
  }
}
