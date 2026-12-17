// Claude through the official Anthropic SDK.
import Anthropic from '@anthropic-ai/sdk';
import { ChatMessage, LlmError } from './llm';
import { Usage } from './pricing';

// Models that accept server-side refusal fallbacks ("default" routing).
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

export interface ClaudeOptions {
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  onToken: (text: string) => void;
  /** For tests. */
  baseURL?: string;
}

/** Streams a reply. Resolves with the token counts Claude reports. */
export async function streamClaude(o: ClaudeOptions): Promise<Usage> {
  const client = new Anthropic({ apiKey: o.apiKey, baseURL: o.baseURL, maxRetries: 1 });
  const system = o.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const messages = o.messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

  const useFallbacks = FALLBACK_MODELS.has(o.model);
  try {
    const stream = client.beta.messages.stream(
      {
        model: o.model,
        max_tokens: 64000,
        ...(system ? { system } : {}),
        messages,
        // On a safety refusal the API retries on a suitable Claude model by itself.
        ...(useFallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      },
      { signal: o.signal },
    );
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        o.onToken(event.delta.text);
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') {
      throw new LlmError(0, 'Claude declined to answer this request.', 'refusal');
    }
    const u = final.usage;
    return {
      input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      output: u.output_tokens ?? 0,
      // After a server-side fallback the reply comes from (and is billed at) another model.
      ...(final.model && final.model !== o.model ? { servedBy: final.model } : {}),
    };
  } catch (err) {
    if (err instanceof LlmError) throw err;
    if (err instanceof Anthropic.APIError) {
      const body: any = err.error;
      const msg = body?.error?.message ?? err.message;
      throw new LlmError(err.status ?? 0, `HTTP ${err.status ?? '?'}: ${msg}`, body?.error?.type);
    }
    throw err;
  }
}

/** Model names on the user's Anthropic account, for the picker. */
export async function listClaudeModels(apiKey: string): Promise<string[]> {
  const client = new Anthropic({ apiKey, maxRetries: 1 });
  const ids: string[] = [];
  for await (const m of client.models.list()) ids.push(m.id);
  return ids;
}
