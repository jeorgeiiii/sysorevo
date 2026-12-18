// Talks to any OpenAI-compatible chat API (OpenRouter, DeepSeek, Ollama, LM Studio...).
// Has no VS Code imports, so it can be unit-tested with plain Node.

import { Price, priceFromOpenRouter, Usage } from './pricing';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StreamOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  onToken: (text: string) => void;
  /** Reasoning models' thinking (DeepSeek "reasoning_content", OpenRouter "reasoning"), as it arrives. */
  onThinking?: (text: string) => void;
  /** Why the reply ended: "stop", or "length" when it hit the length limit (cut off). */
  onFinish?: (reason: string) => void;
  /** Give up when no data arrives for this long (ms). Default 90 s; 0 = never. */
  idleMs?: number;
}

/** An API failure. `status` is the HTTP code, or 0 for an error sent inside the stream. */
export class LlmError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string | number,
    /** How long the provider asks to wait before retrying (Retry-After), in ms. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

/** Default for StreamOptions.idleMs. */
export const IDLE_MS = 90_000;

/**
 * Aborts a request when no data has arrived for `ms` (touch() on every chunk). The request is
 * aborted with a timed-out LlmError, which Auto switch treats like an unreachable model.
 * Stopping `outer` (the Stop button) stops it too.
 */
export class IdleWatch {
  private readonly ctl = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  fired = false;
  readonly error: LlmError;

  constructor(private readonly ms: number, outer?: AbortSignal) {
    this.error = new LlmError(0, `The provider stopped sending data for ${Math.round(ms / 1000)} s (timed out).`, 'idle');
    if (outer?.aborted) this.ctl.abort(outer.reason);
    else outer?.addEventListener('abort', () => this.ctl.abort(outer.reason), { once: true });
    this.touch();
  }

  get signal(): AbortSignal {
    return this.ctl.signal;
  }

  touch(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.ms <= 0 || this.ctl.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.fired = true;
      this.ctl.abort(this.error);
    }, this.ms);
    (this.timer as any).unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }
}

/** The wait a 429 asks for: the Retry-After header (seconds or a date), else "try again in 1.2s" in the message. */
export function retryAfter(header: string | null | undefined, message = ''): number | undefined {
  const h = (header ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(h)) return Math.round(parseFloat(h) * 1000);
  if (h) {
    const at = Date.parse(h);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  const m = message.match(/(?:try again|retry) (?:in|after) ([\d.]+)\s*(ms|milliseconds?|s|sec|seconds?)\b/i);
  if (m) return Math.round(parseFloat(m[1]) * (/^ms|^milli/i.test(m[2]) ? 1 : 1000));
  return undefined;
}

/**
 * Reads each model's context window from the provider's /models list, where it
 * publishes one (OpenRouter does). Returns {} if the list can't be read.
 */
export async function fetchContextLimits(baseUrl: string, apiKey?: string): Promise<Record<string, number>> {
  return (await fetchModelList(baseUrl, apiKey)).limits;
}

/** The provider's model names and, where published, their context windows. Empty on failure. */
export async function fetchModelList(
  baseUrl: string,
  apiKey?: string,
): Promise<{ ids: string[]; limits: Record<string, number>; prices: Record<string, Price> }> {
  const url = baseUrl.replace(/\/+$/, '') + '/models';
  const headers: Record<string, string> = {};
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  const ids: string[] = [];
  const limits: Record<string, number> = {};
  const prices: Record<string, Price> = {};
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ids, limits, prices };
    const j: any = await res.json();
    for (const m of Array.isArray(j?.data) ? j.data : []) {
      if (typeof m?.id !== 'string') continue;
      // Google's list names models "models/gemini-..."; chat requests use the bare name.
      const id = m.id.replace(/^models\//, '');
      ids.push(id);
      const n = m?.context_length ?? m?.context_window ?? m?.top_provider?.context_length;
      if (typeof n === 'number' && n > 0) limits[id] = n;
      // OpenRouter publishes prices per token.
      const price = m?.pricing ? priceFromOpenRouter(m.pricing) : undefined;
      if (price) prices[id] = price;
    }
  } catch {
    // offline, or the provider has no /models list
  }
  return { ids, limits, prices };
}

/** Streams a reply. Resolves with the token counts if the provider reports them. */
export async function streamChat(o: StreamOptions): Promise<Usage | undefined> {
  // Every request and read below uses this signal: it aborts when no data comes for idleMs.
  const idle = new IdleWatch(o.idleMs ?? IDLE_MS, o.signal);
  o = { ...o, signal: idle.signal };
  const url = o.baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (o.apiKey) {
    headers['Authorization'] = `Bearer ${o.apiKey}`;
  }

  const send = (withUsage: boolean) =>
    fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: o.model,
        messages: o.messages,
        stream: true,
        // Ask for token counts at the end of the stream (OpenAI, OpenRouter, DeepSeek...).
        ...(withUsage ? { stream_options: { include_usage: true } } : {}),
      }),
      signal: o.signal,
    });

  let res = await send(true);
  if (res.status === 400 || res.status === 422) {
    // A few providers reject stream_options: ask again without it.
    const text = await res.text().catch(() => '');
    if (!/stream_options|include_usage|extra (inputs|fields)|unrecognized/i.test(text)) {
      throw new LlmError(res.status, `HTTP ${res.status}: ${describeError(text)}`);
    }
    res = await send(false);
  }

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    const msg = describeError(text);
    idle.stop();
    throw new LlmError(res.status, `HTTP ${res.status}: ${msg}`, undefined, retryAfter(res.headers.get('retry-after'), msg));
  }

  const parser = new SseParser(o.onToken, o.onThinking);
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    idle.touch(); // data arrived (keep-alive comments count: the provider is still there)
    parser.push(decoder.decode(value, { stream: true }));
    if (parser.done) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  idle.stop();
  parser.end();
  o.onFinish?.(parser.finishReason ?? 'stop');
  return parser.usage;
}

/** Pulls a readable message out of a provider's JSON error body. */
function describeError(body: string): string {
  try {
    const j = JSON.parse(body);
    const msg = j?.error?.message ?? j?.message ?? j?.error;
    if (typeof msg === 'string') return msg;
  } catch {
    // not JSON
  }
  return body.slice(0, 500) || 'no details';
}

/** Parses a Server-Sent Events stream of chat-completion chunks. */
export class SseParser {
  private buf = '';
  done = false;
  /** Token counts, from the last chunk that carried a "usage" field. */
  usage?: Usage;
  /** The last finish_reason sent: "stop", "length" (cut off at the length limit), "content_filter"… */
  finishReason?: string;

  constructor(
    private readonly onToken: (text: string) => void,
    private readonly onThinking?: (text: string) => void,
  ) {}

  push(text: string): void {
    this.buf += text;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      this.line(line);
    }
  }

  end(): void {
    if (this.buf) {
      this.line(this.buf);
      this.buf = '';
    }
  }

  private line(line: string): void {
    // Lines starting with ":" are keep-alive comments (OpenRouter sends these).
    if (this.done || !line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      this.done = true;
      return;
    }
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      return; // ignore malformed lines
    }
    if (chunk?.error) {
      const code = chunk.error.code;
      throw new LlmError(
        typeof code === 'number' ? code : 0,
        chunk.error.message ?? JSON.stringify(chunk.error),
        code,
      );
    }
    const u = chunk?.usage;
    if (u && typeof u.prompt_tokens === 'number' && typeof u.completion_tokens === 'number') {
      this.usage = { input: u.prompt_tokens, output: u.completion_tokens };
    }
    const choice = chunk?.choices?.[0];
    const thinking = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning;
    if (typeof thinking === 'string' && thinking) this.onThinking?.(thinking);
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) this.finishReason = choice.finish_reason;
    const text = chunk?.choices?.[0]?.delta?.content;
    if (typeof text === 'string' && text) {
      this.onToken(text);
    }
  }
}
