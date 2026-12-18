// Moves a request down a list of models when one can't take it: the chat is too
// long for its context window, or it hits a token, rate or credit limit.
// No VS Code imports, so it can be unit-tested with plain Node.

import { ChatMessage, LlmError } from './llm';

/** Tokens kept free for the model's reply when checking whether a chat fits. */
export const REPLY_RESERVE = 1000;

export type FailKind = 'context' | 'rate' | 'credit' | 'busy' | 'auth' | 'other';

const REASONS: Record<Exclude<FailKind, 'other'>, string> = {
  context: 'the chat is longer than its context window',
  rate: 'it hit its usage limit (rate or tokens)',
  credit: 'out of credit for it',
  busy: 'it is overloaded or unavailable',
  auth: 'its API key is missing or was rejected',
};

/** The primary model followed by the fallbacks, without blanks or repeats. */
export function buildChain(primary: string, fallbacks: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of [primary, ...fallbacks]) {
    const id = (m ?? '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Rough count: about 3.5 characters per token, plus a little per message. */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) chars += m.content.length;
  return Math.ceil(chars / 3.5) + messages.length * 4;
}

/** Put after the first answer when messages after it were left out, so the model knows there is a gap. */
export const GAP_NOTE = '[Some later messages of this chat were left out here to fit the model. The task above still stands.]';

/**
 * Fits a chat into `limit` tokens (with room for the reply) by leaving out question-and-answer
 * pairs of the history. The system message and the new message always stay.
 *
 * What is kept, most important first: the newest exchange (the new message usually refers to it),
 * then the first exchange (it usually says what the task is), then the ones in between, newest first.
 * So the middle goes first, oldest first; then the first exchange; then the newest.
 * `dropped` is the number of history messages left out (0 if it already fitted, or if no limit is known).
 */
export function fitHistory(
  system: ChatMessage[],
  history: ChatMessage[],
  sent: ChatMessage,
  limit: number | undefined,
): { messages: ChatMessage[]; dropped: number } {
  // The history grows in question-and-answer pairs; a stray odd message at the end stays with the newest.
  const pairs = Math.floor(history.length / 2);
  let first = pairs >= 1 ? history.slice(0, 2) : [];
  let middle = pairs >= 3 ? history.slice(2, (pairs - 1) * 2) : [];
  let last = pairs >= 2 ? history.slice((pairs - 1) * 2) : history.slice(pairs * 2);
  const all = { middle: middle.length, last: last.length };
  const build = () => {
    // The first exchange stays but something after it went: say so, so the model doesn't think the chat is complete.
    const gap = first.length > 0 && (middle.length < all.middle || last.length < all.last);
    const head = gap ? [first[0], { ...first[1], content: `${first[1].content}\n\n${GAP_NOTE}` }] : first;
    return [...system, ...head, ...middle, ...last, sent];
  };
  if (!limit) return { messages: build(), dropped: 0 };
  while (estimateTokens(build()) + REPLY_RESERVE > limit) {
    if (middle.length) middle = middle.slice(2);
    else if (first.length) first = [];
    else if (last.length) last = [];
    else break;
  }
  return { messages: build(), dropped: history.length - first.length - middle.length - last.length };
}

/** Decides whether an error means "try another model". */
export function classify(err: unknown): FailKind {
  const status = err instanceof LlmError ? err.status : 0;
  const msg = String((err as any)?.message ?? err).toLowerCase();

  const contextText =
    /context (length|window)|maximum context|context_length_exceeded|too many tokens|prompt is too long|input is too long|reduce the length|exceeds? (the )?(model'?s? )?(maximum|max|token limit)/;

  if (status === 413) return 'context';
  if (status === 429) return 'rate';
  if (status === 402) return 'credit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404 || status === 500 || status === 502 || status === 503 || status === 529) return 'busy';
  // Can't reach it at all (offline, local server not running): try the next one.
  const cause = String((err as any)?.cause?.message ?? (err as any)?.cause?.code ?? '').toLowerCase();
  if (!status && /fetch failed|econnrefused|enotfound|connection error|timed out|timeout/.test(msg + ' ' + cause)) {
    return 'busy';
  }
  if (contextText.test(msg)) return 'context';
  if (/rate limit|quota|tokens per (min|minute|day)|daily limit/.test(msg)) return 'rate';
  if (/insufficient (credit|balance|funds|quota)|out of credit/.test(msg)) return 'credit';
  if (/overloaded|temporarily unavailable/.test(msg)) return 'busy';
  return 'other';
}

export interface FallbackRequest {
  chain: string[];
  /** Context window per model, where known. */
  limits: Record<string, number>;
  /** Models already found too small for this chat; grows as the chat does. */
  tooSmall: Set<string>;
  messages: ChatMessage[];
  signal?: AbortSignal;
  /** Sends `messages` to one model, streaming its reply to onToken. */
  call: (model: string, onToken: (t: string) => void, messages: ChatMessage[]) => Promise<unknown>;
  onToken: (t: string) => void;
  onSwitch: (from: string, to: string, reason: string) => void;
  /**
   * A shorter version of `messages` (older exchanges left out), or undefined if it can't get shorter.
   * Used once per model when it says the chat is too long, before moving on to the next model.
   */
  shorten?: (messages: ChatMessage[]) => ChatMessage[] | undefined;
  /** Told before waiting to retry a rate-limited model, and after shortening the chat. */
  onRetry?: (model: string, text: string) => void;
}

/** Longest Retry-After worth waiting for; beyond it, move on to the next model. */
export const MAX_RETRY_WAIT = 20_000;

/** Waits `ms`, or until `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Tries each model in turn. Resolves with the model that answered. */
export async function chatWithFallback(r: FallbackRequest): Promise<string> {
  const need = estimateTokens(r.messages) + REPLY_RESERVE;
  const problems: string[] = [];
  let from: string | undefined;
  let reason = '';

  for (const model of r.chain) {
    if (r.tooSmall.has(model)) {
      problems.push(`${model}: too small for this chat`);
      from = model;
      reason = REASONS.context;
      continue;
    }
    const limit = r.limits[model];
    if (limit && need > limit) {
      problems.push(`${model}: chat needs about ${need.toLocaleString()} tokens, it allows ${limit.toLocaleString()}`);
      from = model;
      reason = `the chat (about ${need.toLocaleString()} tokens) is over its ${limit.toLocaleString()}-token limit`;
      continue;
    }

    if (from) r.onSwitch(from, model, reason);

    // Each model gets one wait-and-retry for a rate limit, and one shortened retry for a too-long chat.
    let messages = r.messages;
    let waited = false;
    let shortened = false;
    for (;;) {
      let streamed = false;
      try {
        await r.call(
          model,
          (t) => {
            streamed = true;
            r.onToken(t);
          },
          messages,
        );
        return model;
      } catch (err: any) {
        // Never switch or retry after part of a reply is shown: the next try would repeat it.
        if (r.signal?.aborted || streamed) throw err;
        const kind = classify(err);
        if (kind === 'other') throw err;
        if (kind === 'rate' && !waited) {
          const wait = (err as LlmError)?.retryAfterMs;
          if (wait !== undefined && wait <= MAX_RETRY_WAIT) {
            waited = true;
            r.onRetry?.(model, `${model} hit a rate limit: waiting ${Math.max(1, Math.round(wait / 1000))} s, then trying again.`);
            await sleep(wait, r.signal);
            if (r.signal?.aborted) throw err;
            continue;
          }
        }
        if (kind === 'context' && !shortened && r.shorten) {
          const shorter = r.shorten(messages);
          shortened = true;
          if (shorter && estimateTokens(shorter) < estimateTokens(messages)) {
            messages = shorter;
            r.onRetry?.(model, `${model} said the chat is too long: left out older messages and tried again.`);
            continue;
          }
        }
        if (kind === 'context') r.tooSmall.add(model);
        problems.push(`${model}: ${err?.message ?? err}`);
        from = model;
        reason = REASONS[kind];
        break;
      }
    }
  }

  const hint =
    r.chain.length < 2
      ? 'Turn on Auto switch and add backup models ("AI Coder: Set Up Models"), or start a New Chat.'
      : 'Start a New Chat to shorten the conversation, or add another model with "AI Coder: Add Model".';
  throw new Error(`No model could take this request.\n${problems.join('\n')}\n${hint}`);
}
