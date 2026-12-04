import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { planCarryOver, type PriorVersion } from '../src/core/carryover.js';
import { buildValues, missingContextReason, type LlmResult, type ValueDraft } from '../src/core/evidence.js';
import { FIXTURES_DIR, fieldsFor } from '../src/core/fields.js';
import { pdfToText } from '../src/core/pdf.js';
import { locate, normalize } from '../src/core/text.js';
import { FakeProvider } from '../src/llm/fake.js';

const fake = new FakeProvider({ delayMs: 0, fail: '' });
const texts: Record<string, string> = {};
const load = (f: string) => pdfToText(readFileSync(path.join(FIXTURES_DIR, 'documents', f)));

async function extract(docType: string, text: string, v = 1): Promise<ValueDraft[]> {
  const out = await fake.extract({ docType, fields: fieldsFor(docType), text });
  return buildValues(text, fieldsFor(docType), out.json as LlmResult, v);
}

beforeAll(async () => {
  for (const f of ['invoice-001.pdf', 'invoice-001.v2.pdf', 'lease-excerpt-001.pdf', 'market-report-excerpt-001.pdf'])
    texts[f] = await load(f);
});

describe('normalization & locate', () => {
  it('matches across line breaks and whitespace runs, maps back to original offsets', () => {
    const text = 'term of twenty-four (24)\nmonths,   commencing';
    const loc = locate(text, 'twenty-four (24) months, commencing')!;
    expect(loc).not.toBeNull();
    expect(text.slice(loc.start, loc.end)).toBe('twenty-four (24)\nmonths,   commencing');
  });
  it('is case-sensitive and does not admit fabricated text', () => {
    expect(locate('Total Due: $5,230.29', 'total due: $5,230.29')).toBeNull();
    expect(locate('Total Due: $5,230.29', 'Total Due: $5,230.30')).toBeNull();
  });
  it('normalizes smart quotes', () => {
    expect(normalize('“Tenant”')).toBe('"Tenant"');
  });
});

describe('hallucination defense', () => {
  const fields = fieldsFor('invoice');
  const base = (over: Partial<LlmResult['fields'][number]>) => ({
    fields: [{ field: 'total_amount', found: true, raw_value: '$5,230.29', normalized_value: '5230.29', evidence: 'Total Due: $5,230.29', reason: null, ...over }],
  });
  it('keeps a value whose evidence is verbatim', () => {
    const v = buildValues(texts['invoice-001.pdf'], fields, base({}), 1).find((x) => x.field === 'total_amount')!;
    expect(v.normalized_value).toBe('5230.29');
    expect(v.gap_reason).toBeNull();
  });
  it('turns fabricated evidence into a gap', () => {
    const v = buildValues(texts['invoice-001.pdf'], fields, base({ evidence: 'Total Amount Due: $5,230.29' }), 1).find((x) => x.field === 'total_amount')!;
    expect(v.normalized_value).toBeNull();
    expect(v.gap_reason).toMatch(/does not appear verbatim/);
  });
  it('turns a value not contained in its evidence into a gap', () => {
    const v = buildValues(texts['invoice-001.pdf'], fields, base({ raw_value: '$6,126.45', normalized_value: '6126.45' }), 1).find((x) => x.field === 'total_amount')!;
    expect(v.gap_reason).toMatch(/not supported/);
  });
  it('turns an invalid normalized value into a gap, and missing fields into gaps', () => {
    const vs = buildValues(texts['invoice-001.pdf'], fields, base({ normalized_value: 'about five grand' }), 1);
    expect(vs.find((x) => x.field === 'total_amount')!.gap_reason).toMatch(/not a valid money/);
    expect(vs.find((x) => x.field === 'due_date')!.gap_reason).toMatch(/returned nothing/);
  });
  it('validates evidence against the version being extracted (v1 quote on v2 text => gap)', () => {
    const v = buildValues(texts['invoice-001.v2.pdf'], fields, base({}), 2).find((x) => x.field === 'total_amount')!;
    expect(v.gap_reason).toMatch(/v2/);
  });
});

describe('fixtures end-to-end (fake LLM)', () => {
  it('extracts the lease, including evidence spanning a line break', async () => {
    const vs = await extract('lease', texts['lease-excerpt-001.pdf']);
    const by = Object.fromEntries(vs.map((v) => [v.field, v.normalized_value]));
    expect(by).toEqual({ tenant_name: 'Dana Okafor', monthly_rent: '2350.00', security_deposit: '3525.00', lease_start: '2025-03-01', term_months: '24' });
  });
  it('market report: median household income is a gap with a reason', async () => {
    const vs = await extract('market_report', texts['market-report-excerpt-001.pdf']);
    const inc = vs.find((v) => v.field === 'median_household_income')!;
    expect(inc.normalized_value).toBeNull();
    expect(inc.gap_reason).toBeTruthy();
    expect(vs.filter((v) => v.normalized_value != null)).toHaveLength(5);
  });
});

describe('carry-over', () => {
  let v1: ValueDraft[];
  let v2: ValueDraft[];
  const asPrior = (vs: ValueDraft[], text: string, reviewed: boolean, versionNo = 1, idBase = 100): PriorVersion => ({
    version_no: versionNo,
    text,
    values: vs.map((v, i) => ({ id: idBase + i, field: v.field, normalized_value: v.normalized_value, context: v.context, context_hash: v.context_hash, current_review_id: reviewed ? idBase + 1000 + i : null })),
  });
  beforeAll(async () => {
    v1 = await extract('invoice', texts['invoice-001.pdf'], 1);
    v2 = await extract('invoice', texts['invoice-001.v2.pdf'], 2);
  });

  it('revised invoice leaves exactly due_date and total_amount to re-review', () => {
    const plan = planCarryOver(v2, texts['invoice-001.v2.pdf'], [asPrior(v1, texts['invoice-001.pdf'], true)]);
    const pending = plan.filter((p) => p.carry_review_id == null).map((p) => p.field).sort();
    expect(pending).toEqual(['due_date', 'total_amount']);
    expect(plan.filter((p) => p.change_kind === 'changed').map((p) => p.field).sort()).toEqual(['due_date', 'total_amount']);
    expect(plan.every((p) => p.previous_value_id != null)).toBe(true);
  });

  it('is robust to the model quoting a different span of an unchanged line', () => {
    const v2alt = v2.map((v) => v.field === 'invoice_number' ? { ...v, context: 'INV-2025-0847', context_hash: 'different' } : v);
    const plan = planCarryOver(v2alt, texts['invoice-001.v2.pdf'], [asPrior(v1, texts['invoice-001.pdf'], true)]);
    expect(plan.find((p) => p.field === 'invoice_number')!.carry_review_id).not.toBeNull();
  });

  it('unreviewed predecessor => nothing carried, but marked unchanged', () => {
    const plan = planCarryOver(v2, texts['invoice-001.v2.pdf'], [asPrior(v1, texts['invoice-001.pdf'], false)]);
    expect(plan.every((p) => p.carry_review_id == null)).toBe(true);
    expect(plan.find((p) => p.field === 'invoice_number')!.change_kind).toBe('unchanged');
  });

  it('revert v1 -> v2 -> v1-content re-uses v1 reviews for every field', async () => {
    const v3 = await extract('invoice', texts['invoice-001.pdf'], 3);
    const priors = [asPrior(v2, texts['invoice-001.v2.pdf'], false, 2, 200), asPrior(v1, texts['invoice-001.pdf'], true, 1, 100)];
    const plan = planCarryOver(v3, texts['invoice-001.pdf'], priors);
    expect(plan.every((p) => p.carry_review_id != null)).toBe(true);
    expect(plan.find((p) => p.field === 'due_date')!.change_kind).toBe('changed'); // vs v2, for display
  });

  it('never carries when context is missing', () => {
    const broken = v1.map((v) => ({ ...v, context: null, context_hash: null }));
    const plan = planCarryOver(v2, texts['invoice-001.v2.pdf'], [asPrior(broken, texts['invoice-001.pdf'], true)]);
    expect(plan.every((p) => p.carry_review_id == null)).toBe(true);
  });
});

describe('missing-context check', () => {
  it('flags values whose stored evidence no longer matches the text', async () => {
    const [v] = (await extract('invoice', texts['invoice-001.pdf'])).filter((x) => x.field === 'total_amount');
    expect(missingContextReason(texts['invoice-001.pdf'], v)).toBeNull();
    expect(missingContextReason(null, v)).toMatch(/missing/);
    expect(missingContextReason(texts['invoice-001.v2.pdf'], v)).toMatch(/no longer matches|outside/);
    expect(missingContextReason(texts['invoice-001.pdf'], { ...v, evidence: null })).toMatch(/missing/);
  });
});
