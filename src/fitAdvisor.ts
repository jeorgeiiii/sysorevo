// For each local model: can this PC run it, and which size of it runs best here.
// No VS Code imports; the lookups are passed in, so it is unit-tested with fakes.

import { checkFit, Fit, sizeFromName, Specs } from './hardware';

export interface Lookups {
  /** Download size of "name:tag" in bytes (Ollama's registry), undefined if unknown. */
  size: (model: string) => Promise<number | undefined>;
  /** The plain size tags a model comes in: ["2b", "4b", "9b"]. */
  sizeTags: (name: string) => Promise<string[]>;
}

export interface Better {
  /** The suggested name, e.g. "qwen3.5:4b". */
  id: string;
  size: number;
  level: Fit['level'];
  /** "smaller": the listed size is too big here. "bigger": a larger one still runs at full speed. */
  kind: 'smaller' | 'bigger';
}

/** Parameters from a size tag, for ordering: "9b" → 9e9, "e4b" → 4e9, "360m" → 3.6e8. */
export function tagParams(tag: string): number | undefined {
  const m = tag.toLowerCase().match(/^e?(\d+(?:\.\d+)?)([bm])$/);
  return m ? parseFloat(m[1]) * (m[2] === 'b' ? 1e9 : 1e6) : undefined;
}

/** Download sizes, remembered between calls (and between sessions, through `store`). */
export class SizeCache {
  private sizes = new Map<string, number | null>();
  private tags = new Map<string, string[]>();

  constructor(
    private readonly look: Lookups,
    saved?: { sizes?: Record<string, number>; tags?: Record<string, string[]> },
    private readonly store?: (data: { sizes: Record<string, number>; tags: Record<string, string[]> }) => void,
  ) {
    for (const [k, v] of Object.entries(saved?.sizes ?? {})) this.sizes.set(k, v);
    for (const [k, v] of Object.entries(saved?.tags ?? {})) this.tags.set(k, v);
  }

  async size(model: string): Promise<number | undefined> {
    const id = model.includes(':') ? model : `${model}:latest`;
    if (!this.sizes.has(id)) {
      this.sizes.set(id, (await this.look.size(id)) ?? null);
      this.save();
    }
    return this.sizes.get(id) ?? sizeFromName(id);
  }

  async sizeTags(name: string): Promise<string[]> {
    const bare = name.split(':')[0];
    if (!this.tags.has(bare)) {
      const t = await this.look.sizeTags(bare);
      this.tags.set(bare, t);
      if (t.length) this.save();
    }
    return this.tags.get(bare)!;
  }

  private save(): void {
    if (!this.store) return;
    const sizes: Record<string, number> = {};
    for (const [k, v] of this.sizes) if (v) sizes[k] = v;
    const tags: Record<string, string[]> = {};
    for (const [k, v] of this.tags) if (v.length) tags[k] = v;
    this.store({ sizes, tags });
  }
}

/**
 * The size of `model` that suits this PC best, if not the one listed:
 * the biggest smaller size that runs at full speed (or at least runs), when the listed one is too big;
 * the biggest bigger size that still runs at full speed, when the listed one fits easily.
 */
export async function betterSize(model: string, fit: Fit, specs: Specs, cache: SizeCache): Promise<Better | undefined> {
  if (fit.level === 'unknown') return undefined;
  const [name, tag = 'latest'] = model.split(':');
  const tags = await cache.sizeTags(name);
  if (tags.length < 2) return undefined;
  const mine = tagParams(tag) ?? estimateParams((await cache.size(model)) ?? 0);
  if (!mine) return undefined;
  const sized = tags.map((t) => ({ t, p: tagParams(t)! })).filter((x) => x.p && x.t !== tag);
  const check = async (t: string) => {
    const id = `${name}:${t}`;
    const size = await cache.size(id);
    return size ? { id, size, level: checkFit(specs, size).level } : undefined;
  };

  if (fit.level === 'ok') {
    // Bigger, while it still runs at full speed (at most 3 lookups).
    let best: Better | undefined;
    for (const x of sized.filter((x) => x.p > mine).sort((a, b) => a.p - b.p).slice(0, 3)) {
      const c = await check(x.t);
      if (!c || c.level !== 'ok') break;
      best = { ...c, kind: 'bigger' };
    }
    return best;
  }
  // Too big or slow: the biggest smaller size that runs at full speed; else, if too big, one that runs at all.
  let runs: Better | undefined;
  for (const x of sized.filter((x) => x.p < mine).sort((a, b) => b.p - a.p).slice(0, 4)) {
    const c = await check(x.t);
    if (!c) continue;
    if (c.level === 'ok') return { ...c, kind: 'smaller' };
    if (c.level === 'slow' && !runs) runs = { ...c, kind: 'smaller' };
  }
  return fit.level === 'no' ? runs : undefined;
}

/** Inverse of sizeFromName: bytes at 4-bit → parameters. */
function estimateParams(bytes: number): number | undefined {
  return bytes > 0 ? bytes / 0.62 : undefined;
}

/** Runs `fn` over `items`, at most `limit` at a time. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}
