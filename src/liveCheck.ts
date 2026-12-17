// "Check models": quick tests of a real model, using the keys saved in AI Coder.
// No VS Code imports, so it can be unit-tested with a fake model.
import { buildEditMessages, parseEditReply } from './codeEdit';
import { classify } from './fallback';
import { ChatMessage } from './llm';
import { costOf, describeUsage, Price, Usage } from './pricing';

export interface CheckResult {
  check: string;
  ok: boolean;
  note: string;
}

export interface Answer {
  text: string;
  usage: Usage;
  firstMs?: number;
  totalMs: number;
}

/** How the check talks to one model. `override` sends with another model name or key, to test errors. */
export type Ask = (messages: ChatMessage[], override?: { model?: string; apiKey?: string }) => Promise<Answer>;

const SYSTEM: ChatMessage = { role: 'system', content: 'You are a helpful coding assistant. Be concise.' };

/** The six checks, in order. `onStep` reports progress ("reply", "memory"...). */
export async function checkModel(
  ask: Ask,
  opts: { price?: Price; needsKey: boolean; onStep?: (check: string) => void },
): Promise<{ results: CheckResult[]; spent: number }> {
  const results: CheckResult[] = [];
  let spent = 0;

  const run = async (check: string, messages: ChatMessage[], verify: (text: string) => string): Promise<string> => {
    opts.onStep?.(check);
    try {
      const r = await ask(messages);
      const cost = opts.price ? costOf(r.usage, opts.price) : undefined;
      spent += cost ?? 0;
      const problem = verify(r.text);
      results.push({
        check,
        ok: !problem,
        note: [
          problem,
          describeUsage(r.usage, cost),
          r.usage.servedBy ? `answered by ${r.usage.servedBy}` : '',
          `first word after ${r.firstMs ?? '-'} ms, done in ${r.totalMs} ms`,
          r.usage.estimated ? 'the provider sent no token counts (estimated)' : '',
        ].filter(Boolean).join(' · '),
      });
      return r.text;
    } catch (err: any) {
      results.push({ check, ok: false, note: `${err?.message ?? err} [${classify(err)}]` });
      return '';
    }
  };

  await run('Replies', [SYSTEM, { role: 'user', content: 'Reply with just the word PONG.' }], (t) =>
    /pong/i.test(t) ? '' : `unexpected reply: ${JSON.stringify(t.trim().slice(0, 80))}`,
  );

  const first: ChatMessage = { role: 'user', content: 'Remember the code word BLUE-HERON. Reply only OK.' };
  const a = await run('Remembers (1/2)', [SYSTEM, first], (t) => (t.trim() ? '' : 'empty reply'));
  await run(
    'Remembers (2/2)',
    [SYSTEM, first, { role: 'assistant', content: a || 'OK' }, { role: 'user', content: 'What was the code word? Reply with it only.' }],
    (t) => (/blue[-\s]?heron/i.test(t) ? '' : `forgot it: ${JSON.stringify(t.trim().slice(0, 80))}`),
  );

  const code = 'function add(a, b) {\n  var total = a - b;\n  return total;\n}';
  await run(
    'Fix works',
    buildEditMessages({ kind: 'fix', fileName: 'math.js', language: 'javascript', startLine: 1, endLine: 4, code, before: '', after: '' }),
    (t) => {
      const p = parseEditReply(t);
      if (!p) return 'no complete code block in the reply, so Fix/Improve would fail with this model';
      if (/a\s*-\s*b/.test(p.code) || !/a\s*\+\s*b/.test(p.code)) return `the bug was not fixed: ${JSON.stringify(p.code.slice(0, 80))}`;
      if (/^\s*\d+[:|]/m.test(p.code)) return 'the code has line numbers in it';
      return '';
    },
  );

  // Errors that should make Auto switch move on (no tokens are spent on these).
  if (opts.needsKey) {
    opts.onStep?.('Bad key → switch');
    try {
      await ask([{ role: 'user', content: 'hi' }], { apiKey: 'sk-invalid-key-for-testing' });
      results.push({ check: 'Bad key → switch', ok: false, note: 'a made-up key was accepted?' });
    } catch (err: any) {
      const kind = classify(err);
      results.push({ check: 'Bad key → switch', ok: kind === 'auth', note: `${kind === 'auth' ? 'switches' : 'would NOT switch'}: ${String(err?.message ?? err).slice(0, 140)}` });
    }
  }
  opts.onStep?.('Bad model → switch');
  try {
    await ask([{ role: 'user', content: 'hi' }], { model: 'no-such-model-ai-coder-test' });
    results.push({ check: 'Bad model → switch', ok: false, note: 'an unknown model name answered?' });
  } catch (err: any) {
    const kind = classify(err);
    results.push({ check: 'Bad model → switch', ok: kind !== 'other', note: `${kind !== 'other' ? 'switches' : 'would NOT switch'}: ${String(err?.message ?? err).slice(0, 140)}` });
  }

  results.push({
    check: 'Price known',
    ok: !!opts.price,
    note: opts.price
      ? `$${opts.price.input} in / $${opts.price.output} out per 1M tokens · this check cost ${spent < 0.0001 ? 'under $0.0001' : '$' + spent.toFixed(4)}`
      : 'unknown: replies say "price unknown". Set one in Models → Costs (0 if it is free)',
  });
  return { results, spent };
}
