import Anthropic from '@anthropic-ai/sdk';
import { PermanentError } from '../core/pdf.js';
import {
  buildUserPrompt,
  RESULT_JSON_SCHEMA,
  SYSTEM_PROMPT,
  type ExtractInput,
  type ExtractOutput,
  type LlmProvider,
} from './provider.js';

export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic';
  private client: Anthropic;

  constructor(private model: string) {
    // Retries are owned by our Postgres attempt budget, not the SDK.
    this.client = new Anthropic({ maxRetries: 0, timeout: 90_000 });
  }

  async extract(input: ExtractInput): Promise<ExtractOutput> {
    const user = buildUserPrompt(input);
    const prompt = JSON.stringify({ system: SYSTEM_PROMPT, user }, null, 2);
    const params = {
      model: this.model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: RESULT_JSON_SCHEMA },
      },
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: user }],
    };

    let response: Anthropic.Beta.BetaMessage;
    try {
      response = (await this.client.beta.messages.create(
        params as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming,
        { signal: input.signal },
      )) as Anthropic.Beta.BetaMessage;
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError) throw e; // transient
      if (e instanceof Anthropic.APIConnectionError) throw e; // transient (includes timeouts)
      if (e instanceof Anthropic.APIError && e.status != null && e.status >= 400 && e.status < 500 && ![408, 409].includes(e.status))
        throw new PermanentError(`LLM request rejected (${e.status}): ${e.message}`);
      throw e;
    }

    const rawResponse = JSON.stringify(response);
    if (response.stop_reason === 'refusal')
      throw Object.assign(new PermanentError('LLM refused to process this document'), { prompt, rawResponse });
    if (response.stop_reason === 'max_tokens')
      throw Object.assign(new PermanentError('LLM output was truncated (max_tokens)'), { prompt, rawResponse });

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = null; // caller treats invalid structure as a (retryable) failure
    }
    return { model: response.model, prompt, rawResponse, json };
  }
}
