// Ollama's own API: downloading models (/api/pull) with progress, model sizes and limits,
// and chatting (/api/chat) with a context window big enough for the whole chat.
// Has no VS Code imports, so it can be unit-tested with plain Node.

import { LlmError } from './llm';
import type { Usage } from './pricing';

/** Ollama's own API root: "http://localhost:11434/v1" → "http://localhost:11434". */
export function ollamaRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
}

export interface PullProgress {
  /** Ollama's step: "pulling manifest", "pulling 6a0746a1ec1a", "verifying sha256 digest", "success". */
  status: string;
  /** 0–100 while a layer downloads, else undefined. */
  percent?: number;
}

/**
 * Downloads `model` (e.g. "mimo-v2.6:9b") and resolves when Ollama says "success".
 * Rejects with Ollama's message on failure (unknown name, disk full, not running).
 */
export async function pullModel(
  baseUrl: string,
  model: string,
  onProgress: (p: PullProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(ollamaRoot(baseUrl) + '/api/pull', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true }),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(errorText(text) || `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let ok = false;
  const line = (raw: string) => {
    const s = raw.trim();
    if (!s) return;
    let j: any;
    try {
      j = JSON.parse(s);
    } catch {
      return;
    }
    if (j?.error) throw new Error(String(j.error));
    const status = String(j?.status ?? '');
    if (status === 'success') ok = true;
    const percent =
      typeof j?.total === 'number' && j.total > 0 && typeof j?.completed === 'number'
        ? Math.min(100, Math.floor((j.completed / j.total) * 100))
        : undefined;
    onProgress({ status, percent });
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  line(buf);
  if (!ok) throw new Error('The download stopped before it finished.');
}

function errorText(body: string): string {
  try {
    const j = JSON.parse(body);
    if (typeof j?.error === 'string') return j.error;
  } catch {
    // not JSON
  }
  return body.slice(0, 300);
}

/**
 * A model's download size in bytes, from Ollama's registry, before downloading it.
 * "mimo-v2.6:9b" → registry.ollama.ai/v2/library/mimo-v2.6/manifests/9b. Undefined if unknown.
 */
export async function fetchModelSize(model: string, registry = 'https://registry.ollama.ai'): Promise<number | undefined> {
  const [name, tag = 'latest'] = model.trim().split(':');
  if (!name) return undefined;
  const repo = name.includes('/') ? name : `library/${name}`;
  try {
    const res = await fetch(`${registry}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, {
      headers: { Accept: 'application/vnd.docker.distribution.manifest.v2+json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return undefined;
    const j: any = await res.json();
    const sizes = [j?.config, ...(Array.isArray(j?.layers) ? j.layers : [])].map((l) => Number(l?.size) || 0);
    const total = sizes.reduce((a, b) => a + b, 0);
    return total > 0 ? total : undefined;
  } catch {
    return undefined; // offline, or a model only on another registry
  }
}

/** Names of the models Ollama has loaded in memory right now (/api/ps). Empty if it isn't running. */
export async function runningModels(baseUrl: string): Promise<string[]> {
  try {
    const res = await fetch(ollamaRoot(baseUrl) + '/api/ps', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const j: any = await res.json();
    return (Array.isArray(j?.models) ? j.models : []).map((m: any) => String(m?.name ?? m?.model ?? '')).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * A model's sizes, from its page on ollama.com: "qwen3.5" → ["0.8b", "2b", "4b", "9b", "27b", "35b", "122b"].
 * Only plain size tags (no "-q8_0" or "-instruct" variants). Empty if the page can't be read.
 */
export async function fetchSizeTags(name: string, site = 'https://ollama.com'): Promise<string[]> {
  const bare = name.split(':')[0];
  try {
    const res = await fetch(`${site}/library/${encodeURIComponent(bare)}/tags`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return [];
    const html = await res.text();
    const esc = bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tags = new Set<string>();
    for (const m of html.matchAll(new RegExp(`${esc}:([a-z0-9.]+)(?![a-z0-9.\\-_])`, 'gi'))) {
      if (/^e?\d+(\.\d+)?[bm]$/i.test(m[1])) tags.add(m[1].toLowerCase());
    }
    return [...tags];
  } catch {
    return [];
  }
}

/** Sizes in bytes of the models already downloaded (/api/tags). Empty if Ollama isn't running. */
export async function localSizes(baseUrl: string): Promise<Record<string, number>> {
  try {
    const res = await fetch(ollamaRoot(baseUrl) + '/api/tags', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return {};
    const j: any = await res.json();
    const out: Record<string, number> = {};
    for (const m of Array.isArray(j?.models) ? j.models : []) {
      const name = String(m?.name ?? m?.model ?? '');
      if (name && Number(m?.size) > 0) out[name] = Number(m.size);
    }
    return out;
  } catch {
    return {};
  }
}

// ---- chatting through Ollama's own API, with the context size set ----------------------------
// Ollama's OpenAI-style /v1 address can't set the context size, and Ollama's default is small
// (about 4K tokens). A longer chat is then cut from the front without any error, so the model
// loses the instructions and the task, and can lose more while it writes. /api/chat takes
// options.num_ctx: each request gets a window big enough for the chat plus the reply.

/** Context sizes used. Fixed steps: Ollama reloads the model whenever num_ctx changes. */
export const CTX_STEPS = [8192, 16384, 32768, 65536, 131072, 262144];
/** Room left for the reply on top of the prompt. */
export const REPLY_ROOM = 4096;

/**
 * The context size for a prompt of `promptTokens`: the smallest step that holds it plus the reply,
 * capped by the model's own maximum and by `cap` (the aiCoder.ollamaMaxContext setting).
 */
export function contextSize(promptTokens: number, modelMax: number | undefined, cap: number): number {
  const ceiling = Math.max(2048, Math.min(modelMax ?? cap, cap));
  // Token counts are estimated (about 3.5 characters each): leave 15% spare so nothing is cut.
  const want = Math.ceil(promptTokens * 1.15) + REPLY_ROOM;
  return Math.min(CTX_STEPS.find((s) => s >= want) ?? ceiling, ceiling);
}

const maxCache = new Map<string, Promise<number | undefined>>();

/** The longest context the model supports, from /api/show ("qwen3.context_length": 40960). */
export function ollamaModelMax(baseUrl: string, model: string): Promise<number | undefined> {
  const key = `${ollamaRoot(baseUrl)}|${model}`;
  let got = maxCache.get(key);
  if (!got) {
    got = (async () => {
      try {
        const res = await fetch(ollamaRoot(baseUrl) + '/api/show', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return undefined;
        const j: any = await res.json();
        for (const [k, v] of Object.entries(j?.model_info ?? {})) {
          if (k.endsWith('.context_length') && typeof v === 'number' && v > 0) return v;
        }
      } catch {
        // not running
      }
      return undefined;
    })();
    maxCache.set(key, got);
    // Don't remember a failure (Ollama may just not be started yet).
    got.then((n) => n === undefined && maxCache.delete(key));
  }
  return got;
}

export interface OllamaChatOptions {
  baseUrl: string;
  model: string;
  messages: { role: string; content: string }[];
  numCtx: number;
  signal?: AbortSignal;
  onToken: (text: string) => void;
  /** Why the reply ended: "stop", or "length" when it hit the length limit. */
  onFinish?: (reason: string) => void;
}

/** Streams a reply from /api/chat. Resolves with the token counts Ollama reports. */
export async function streamOllamaChat(o: OllamaChatOptions): Promise<Usage | undefined> {
  const res = await fetch(ollamaRoot(o.baseUrl) + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: o.model, messages: o.messages, stream: true, options: { num_ctx: o.numCtx } }),
    signal: o.signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new LlmError(res.status, `HTTP ${res.status}: ${errorText(text) || 'no details'}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let usage: Usage | undefined;
  let done = false;
  const line = (raw: string) => {
    const s = raw.trim();
    if (!s) return;
    let j: any;
    try {
      j = JSON.parse(s);
    } catch {
      return;
    }
    if (j?.error) throw new LlmError(0, String(j.error));
    const text = j?.message?.content;
    if (typeof text === 'string' && text) o.onToken(text);
    if (j?.done) {
      done = true;
      o.onFinish?.(String(j.done_reason ?? 'stop'));
      if (typeof j.prompt_eval_count === 'number' && typeof j.eval_count === 'number') {
        usage = { input: j.prompt_eval_count, output: j.eval_count };
      }
    }
  };
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
    if (done) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  line(buf);
  return usage;
}
