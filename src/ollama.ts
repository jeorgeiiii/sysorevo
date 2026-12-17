// Downloads models into Ollama through its own API (/api/pull), with progress.
// Has no VS Code imports, so it can be unit-tested with plain Node.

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
