// Token counts, prices and running totals. No VS Code imports (unit-tested with plain Node).
import { ChatMessage } from './llm';

/** Tokens used by one request. `estimated` when the provider didn't report them. */
export interface Usage {
  input: number;
  output: number;
  estimated?: boolean;
  /** The model that actually answered, when the provider says (Claude's server-side fallback can change it). */
  servedBy?: string;
}

/** US dollars per 1 million tokens. */
export interface Price {
  input: number;
  output: number;
  /** A higher rate for the whole request once its prompt is over `tokens` (Claude Haiku 5.5). */
  over?: { tokens: number; input: number; output: number };
}

export function costOf(u: Usage, p: Price): number {
  const rate = p.over && u.input > p.over.tokens ? p.over : p;
  return (u.input * rate.input + u.output * rate.output) / 1_000_000;
}

/** Anthropic's list prices (US$ per 1M tokens), checked Dec 2026. */
export const CLAUDE_PRICES: Record<string, Price> = {
  'claude-fable-5-2': { input: 8, output: 40 },
  'claude-fable-5-1': { input: 10, output: 50 },
  'claude-fable-5': { input: 10, output: 50 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, over: { tokens: 100_000, input: 0.5, output: 2.5 } },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

/** Price of a Claude model, also for dated names such as "claude-haiku-4-5-20251001". */
export function claudePrice(model: string): Price | undefined {
  const id = model.trim().toLowerCase();
  if (CLAUDE_PRICES[id]) return CLAUDE_PRICES[id];
  const dated = /^(.*)-\d{8}$/.exec(id);
  return dated ? CLAUDE_PRICES[dated[1]] : undefined;
}

/** Rough count when the provider sends none: about 3.5 characters per token. */
export function estimateUsage(messages: ChatMessage[], reply: string): Usage {
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  return { input: Math.ceil(chars / 3.5) + messages.length * 4, output: Math.ceil(reply.length / 3.5), estimated: true };
}

export function formatCost(dollars: number): string {
  if (dollars === 0) return '$0';
  if (dollars < 0.0001) return '<$0.0001';
  if (dollars < 0.01) return '$' + dollars.toFixed(4);
  if (dollars < 1) return '$' + dollars.toFixed(3);
  return '$' + dollars.toFixed(2);
}

export function formatTokens(n: number): string {
  return n < 1000 ? String(n) : n < 1_000_000 ? (n / 1000).toFixed(1) + 'K' : (n / 1_000_000).toFixed(2) + 'M';
}

/** "1.2K in · 340 out · $0.0042", with ≈ for estimates. */
export function describeUsage(u: Usage, cost: number | undefined): string {
  const approx = u.estimated ? '≈' : '';
  const tokens = `${approx}${formatTokens(u.input)} in · ${approx}${formatTokens(u.output)} out`;
  return cost === undefined ? `${tokens} · price unknown (set one in Models → Costs)` : `${tokens} · ${approx}${formatCost(cost)}`;
}

export interface ModelTotal {
  cost: number;
  input: number;
  output: number;
  requests: number;
  /** Requests whose price was unknown, so `cost` leaves them out. */
  unpriced: number;
}

export interface Totals {
  /** "2026-12": totals start again each month. */
  month: string;
  cost: number;
  byModel: Record<string, ModelTotal>;
}

/** Requests this month whose cost isn't in the total because their price is unknown. */
export function unpricedCount(t: Totals | undefined): number {
  return t ? Object.values(t.byModel).reduce((n, m) => n + m.unpriced, 0) : 0;
}

export const monthOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

export function emptyTotals(now = new Date()): Totals {
  return { month: monthOf(now), cost: 0, byModel: {} };
}

/** The totals if they are for the current month, else undefined (a new month starts at zero). */
export function thisMonth(t: Totals | undefined, now = new Date()): Totals | undefined {
  return t && t.month === monthOf(now) ? t : undefined;
}

/** Adds one request to the totals (starting fresh when the month has changed). Returns new totals. */
export function addUsage(t: Totals | undefined, model: string, u: Usage, cost: number | undefined, now = new Date()): Totals {
  const out: Totals = t && t.month === monthOf(now) ? structuredClone(t) : emptyTotals(now);
  const m = (out.byModel[model] ??= { cost: 0, input: 0, output: 0, requests: 0, unpriced: 0 });
  m.input += u.input;
  m.output += u.output;
  m.requests += 1;
  if (cost === undefined) m.unpriced += 1;
  else {
    m.cost += cost;
    out.cost += cost;
  }
  return out;
}

/** Per-1M-token price from OpenRouter's /models entry (it gives dollars per token, as strings). */
export function priceFromOpenRouter(pricing: any): Price | undefined {
  const i = Number(pricing?.prompt);
  const o = Number(pricing?.completion);
  if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return undefined;
  return { input: round(i * 1_000_000), output: round(o * 1_000_000) };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
