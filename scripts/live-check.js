// Checks the extension's model code against REAL providers. Costs a fraction of a cent per model.
//
//   npm run live                                  (Claude Haiku 5.5 if ANTHROPIC_API_KEY is set, plus Ollama if running)
//   set LIVE_MODELS=anthropic:claude-haiku-5-5,openrouter:qwen/qwen3.8-flash && npm run live
//
// Keys come from environment variables named after the provider: ANTHROPIC_API_KEY,
// OPENROUTER_API_KEY, OPENAI_API_KEY, NVIDIA_API_KEY, DEEPSEEK_API_KEY, GOOGLE_API_KEY,
// MISTRAL_API_KEY, MOONSHOT_API_KEY, ZAI_API_KEY, QWEN_API_KEY, XAI_API_KEY.
// (Never VS Code's stored keys: this runs outside VS Code.)

const path = require('path');
const out = path.join(__dirname, '..', 'out');
const { streamChat, fetchModelList, LlmError } = require(path.join(out, 'llm'));
const { streamClaude } = require(path.join(out, 'anthropic'));
const { buildEditMessages, parseEditReply } = require(path.join(out, 'codeEdit'));
const { costOf, describeUsage, estimateUsage, formatCost } = require(path.join(out, 'pricing'));
const { classify } = require(path.join(out, 'fallback'));
const { getProvider, resolveModels } = require(path.join(out, 'providers'));

const keyFor = (provider) => process.env[`${provider.toUpperCase()}_API_KEY`];

async function defaultModels() {
  const list = [];
  if (keyFor('anthropic')) list.push('anthropic:claude-haiku-5-5');
  const ollama = await fetchModelList('http://localhost:11434/v1');
  if (ollama.ids.length) list.push(`ollama:${ollama.ids[0]}`);
  return list;
}

/** One request. Resolves with the reply, its usage and how long the first token took. */
async function ask(m, key, messages) {
  let text = '';
  let first;
  const t0 = Date.now();
  const onToken = (t) => {
    first ??= Date.now() - t0;
    text += t;
  };
  const signal = AbortSignal.timeout(120_000);
  const usage =
    m.kind === 'anthropic'
      ? await streamClaude({ apiKey: key, model: m.model, messages, signal, onToken })
      : await streamChat({ baseUrl: m.baseUrl, apiKey: key, model: m.model, messages, signal, onToken });
  return { text, usage: usage ?? estimateUsage(messages, text), firstMs: first, totalMs: Date.now() - t0 };
}

async function priceOf(m, key) {
  if (m.price) return m.price;
  if (m.free) return { input: 0, output: 0 };
  if (m.kind === 'openai') return (await fetchModelList(m.baseUrl, key)).prices[m.model];
  return undefined;
}

const SYSTEM = { role: 'system', content: 'You are a helpful coding assistant. Be concise.' };

async function checkModel(spec) {
  // "provider:model", or "custom:model@https://api.example.com/v1"
  const [provider, ...rest] = spec.split(':');
  const [model, baseUrl] = rest.join(':').split(/@(?=https?:)/);
  const { models, problems } = resolveModels([{ provider, model, ...(baseUrl ? { baseUrl } : {}) }]);
  if (!models.length) return [{ check: 'config', ok: false, note: problems.join('; ') }];
  const m = models[0];
  const key = keyFor(provider);
  if (m.needsKey && !key) return [{ check: 'config', ok: false, note: `set ${provider.toUpperCase()}_API_KEY` }];
  const price = await priceOf(m, key);
  const results = [];
  let spent = 0;

  const run = async (check, messages, verify) => {
    try {
      const r = await ask(m, key, messages);
      const cost = price ? costOf(r.usage, price) : undefined;
      spent += cost ?? 0;
      const problem = verify(r.text);
      results.push({
        check,
        ok: !problem,
        note: [
          problem,
          describeUsage(r.usage, cost),
          r.usage.servedBy ? `served by ${r.usage.servedBy}` : '',
          `first token ${r.firstMs ?? '-'} ms, total ${r.totalMs} ms`,
          r.usage.estimated ? 'provider sent NO token counts (estimated)' : '',
        ].filter(Boolean).join(' · '),
      });
      return r.text;
    } catch (err) {
      results.push({ check, ok: false, note: `${err.message} [classified: ${classify(err)}]` });
      return '';
    }
  };

  await run('reply', [SYSTEM, { role: 'user', content: 'Reply with just the word PONG.' }], (t) =>
    /pong/i.test(t) ? '' : `unexpected reply ${JSON.stringify(t.slice(0, 80))}`,
  );

  const first = { role: 'user', content: 'Remember the code word BLUE-HERON. Reply only OK.' };
  const a = await run('memory 1/2', [SYSTEM, first], (t) => (t.trim() ? '' : 'empty reply'));
  await run(
    'memory 2/2',
    [SYSTEM, first, { role: 'assistant', content: a || 'OK' }, { role: 'user', content: 'What was the code word? Reply with it only.' }],
    (t) => (/blue-?heron/i.test(t) ? '' : `forgot it: ${JSON.stringify(t.slice(0, 80))}`),
  );

  const code = 'function add(a, b) {\n  var total = a - b;\n  return total;\n}';
  await run(
    'fix (edit format)',
    buildEditMessages({ kind: 'fix', fileName: 'math.js', language: 'javascript', startLine: 1, endLine: 4, code, before: '', after: '' }),
    (t) => {
      const p = parseEditReply(t);
      if (!p) return 'no complete code block in the reply (Fix/Improve would fail)';
      if (/a\s*-\s*b/.test(p.code) || !/a\s*\+\s*b/.test(p.code)) return `bug not fixed: ${JSON.stringify(p.code)}`;
      if (/```|^\s*\d+[:|]/m.test(p.code)) return 'code block has fences or line numbers inside';
      return '';
    },
  );

  // Errors that should make Auto switch move on, not stop: no tokens are spent on these.
  if (m.needsKey) {
    try {
      await ask(m, 'sk-invalid-key-for-testing', [{ role: 'user', content: 'hi' }]);
      results.push({ check: 'bad key → switch', ok: false, note: 'a made-up key was accepted?' });
    } catch (err) {
      const kind = classify(err);
      results.push({ check: 'bad key → switch', ok: kind === 'auth', note: `${kind}: ${err.message.slice(0, 120)}` });
    }
  }
  try {
    await ask({ ...m, model: 'no-such-model-ai-coder-test' }, key, [{ role: 'user', content: 'hi' }]);
    results.push({ check: 'bad model → switch', ok: false, note: 'an unknown model name answered?' });
  } catch (err) {
    const kind = classify(err);
    results.push({ check: 'bad model → switch', ok: kind !== 'other', note: `${kind}: ${err.message.slice(0, 120)}` });
  }

  results.push({ check: 'price', ok: !!price, note: price ? `$${price.input} / $${price.output} per 1M · spent ${formatCost(spent)}` : 'unknown: replies will say "price unknown"' });
  return results;
}

(async () => {
  const specs = (process.env.LIVE_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const list = specs.length ? specs : await defaultModels();
  if (!list.length) {
    console.log('No real models to test. Set ANTHROPIC_API_KEY, start Ollama, or set LIVE_MODELS (see the top of this file).');
    process.exit(2);
  }
  let failed = 0;
  for (const spec of list) {
    const label = getProvider(spec.split(':')[0])?.label ?? spec;
    console.log(`\n${spec}  (${label})`);
    for (const r of await checkModel(spec)) {
      if (!r.ok) failed++;
      console.log(`  ${r.ok ? '✔' : '✖'} ${r.check.padEnd(20)} ${r.note}`);
    }
  }
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})();
