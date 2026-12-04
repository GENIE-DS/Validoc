import type { FieldDef } from '../core/fields.js';
import { NORMALIZED_FORMAT } from '../core/fields.js';

export interface ExtractInput {
  docType: string;
  fields: FieldDef[];
  text: string;
  signal?: AbortSignal;
}

export interface ExtractOutput {
  model: string;
  prompt: string;
  rawResponse: string;
  /** unvalidated JSON from the model; validated by the caller with LlmResultSchema */
  json: unknown;
}

export interface LlmProvider {
  readonly name: string;
  extract(input: ExtractInput): Promise<ExtractOutput>;
}

/** Bump whenever the prompt/schema changes: the text-hash cache is keyed on it. */
export const PROMPT_VERSION = 'extract-v1';

export const SYSTEM_PROMPT = `You extract specific fields from business documents for a human review workflow.
Every value you return will be checked against the document text by a program, and then by a human reviewer.

Rules:
- For each requested field return exactly one entry.
- "evidence" must be copied character-for-character from the document text: the shortest passage that contains the value AND its label or surrounding words (e.g. "Due Date: 2025-10-14", not just "2025-10-14"). Do not paraphrase, fix typos, or join text from different places.
- "raw_value" is the value exactly as written inside the evidence (e.g. "$5,230.29", "March 1, 2025", "twenty-four (24)").
- "normalized_value" is the value converted to the requested format.
- If the field is not stated in the document, set found=false, leave raw_value/normalized_value/evidence null and explain briefly in "reason". Never guess, infer, compute, or use outside knowledge.`;

export function buildUserPrompt(input: Pick<ExtractInput, 'docType' | 'fields' | 'text'>): string {
  const fieldLines = input.fields
    .map((f) => `- ${f.field} (${f.type}): normalized_value format = ${NORMALIZED_FORMAT[f.type]}`)
    .join('\n');
  return `Document type: ${input.docType}

Fields to extract:
${fieldLines}

<document>
${input.text}
</document>`;
}

/** JSON schema for structured output (mirrors LlmResultSchema). */
export const RESULT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fields'],
  properties: {
    fields: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'found', 'raw_value', 'normalized_value', 'evidence', 'reason'],
        properties: {
          field: { type: 'string' },
          found: { type: 'boolean' },
          raw_value: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          normalized_value: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          evidence: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          reason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
    },
  },
} as const;
