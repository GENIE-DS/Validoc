import type { LlmField } from '../core/evidence.js';
import { buildUserPrompt, SYSTEM_PROMPT, type ExtractInput, type ExtractOutput, type LlmProvider } from './provider.js';

/**
 * Deterministic stand-in for the LLM (tests, demos without an API key).
 * It goes through exactly the same validation path as the real model.
 * Behaviour knobs (env): FAKE_LLM_DELAY_MS, FAKE_LLM_FAIL ("transient" | "permanent").
 */
type Rule = { re: RegExp; norm?: (raw: string) => string };

const money = (r: string) => r.replace(/[$,]/g, '');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDate = (r: string) => {
  const m = r.match(/([A-Z][a-z]+) (\d{1,2}), (\d{4})/);
  if (!m) return r;
  return `${m[3]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
};

const RULES: Record<string, Rule> = {
  invoice_number: { re: /Invoice Number:\s*(\S+)/ },
  issue_date: { re: /Issue Date:\s*(\d{4}-\d{2}-\d{2})/ },
  due_date: { re: /Due Date:\s*(\d{4}-\d{2}-\d{2})/ },
  vendor_name: { re: /^([A-Z][A-Z ]+LLC)$/m },
  total_amount: { re: /Total Due:\s*(\$[\d,]+\.\d{2})/, norm: money },
  tenant_name: { re: /and ([A-Z][a-z]+ [A-Z][a-z]+) \("Tenant"\)/ },
  monthly_rent: { re: /monthly rent of (\$[\d,]+\.\d{2})/, norm: money },
  security_deposit: { re: /sum of (\$[\d,]+\.\d{2}) as a security deposit/, norm: money },
  lease_start: { re: /commencing on ([A-Z][a-z]+ \d{1,2}, \d{4})/, norm: longDate },
  term_months: { re: /\((\d+)\)\s+months/ },
  report_quarter: { re: /Reporting Period:\s*(Q\d \d{4})/ },
  market_area: { re: /Market Area:\s*(.+)/ },
  vacancy_rate: { re: /vacancy rate declined to (\d+(?:\.\d+)?%)/, norm: (r) => r.replace('%', '') },
  average_rent_1br: { re: /one-bedroom unit reached (\$[\d,]+)/, norm: money },
  year_over_year_rent_growth: { re: /year-over-year increase of (\d+(?:\.\d+)?%)/, norm: (r) => r.replace('%', '') },
  median_household_income: { re: /median household income[^$]*(\$[\d,]+)/i, norm: money },
};

export class FakeProvider implements LlmProvider {
  readonly name = 'fake';
  constructor(private opts: { delayMs?: number; fail?: string } = {}) {}

  async extract(input: ExtractInput): Promise<ExtractOutput> {
    const delay = this.opts.delayMs ?? Number(process.env.FAKE_LLM_DELAY_MS ?? 300);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, delay);
      input.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      });
    });
    const fail = this.opts.fail ?? process.env.FAKE_LLM_FAIL;
    if (fail === 'transient') throw Object.assign(new Error('fake LLM: 503 overloaded'), { status: 503 });
    if (fail === 'permanent') {
      const { PermanentError } = await import('../core/pdf.js');
      throw new PermanentError('fake LLM: 400 invalid request');
    }

    const fields: LlmField[] = input.fields.map(({ field }) => {
      const rule = RULES[field];
      const m = rule ? input.text.match(rule.re) : null;
      if (!m) return { field, found: false, raw_value: null, normalized_value: null, evidence: null, reason: 'not stated in the document' };
      const raw = m[1].trim();
      return { field, found: true, raw_value: raw, normalized_value: (rule.norm ?? ((x) => x))(raw), evidence: m[0], reason: null };
    });
    const json = { fields };
    return {
      model: 'fake-extractor',
      prompt: JSON.stringify({ system: SYSTEM_PROMPT, user: buildUserPrompt(input) }, null, 2),
      rawResponse: JSON.stringify(json),
      json,
    };
  }
}
