import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { buildChain, chatWithFallback, classify, estimateTokens, FallbackRequest, fitHistory } from '../fallback';
import { ChatMessage, fetchContextLimits, LlmError, streamChat } from '../llm';

const msgs = (chars: number): ChatMessage[] => [{ role: 'user', content: 'x'.repeat(chars) }];

function req(over: Partial<FallbackRequest> & Pick<FallbackRequest, 'call'>) {
  const switches: string[] = [];
  let text = '';
  const r: FallbackRequest = {
    chain: ['a', 'b', 'c'],
    limits: {},
    tooSmall: new Set(),
    messages: msgs(10),
    onToken: (t) => (text += t),
    onSwitch: (from, to) => switches.push(`${from}->${to}`),
    ...over,
  };
  return { r, switches, text: () => text };
}

test('buildChain drops blanks and repeats', () => {
  assert.deepEqual(buildChain('a', ['b', ' ', 'a', 'c', 'b']), ['a', 'b', 'c']);
});

test('classify spots token, rate and credit limits', () => {
  assert.equal(classify(new LlmError(400, "This model's maximum context length is 8192 tokens")), 'context');
  assert.equal(classify(new LlmError(400, 'prompt is too long: 210000 tokens > 200000 maximum')), 'context');
  assert.equal(classify(new LlmError(413, 'Payload too large')), 'context');
  assert.equal(classify(new LlmError(429, 'Rate limit reached on tokens per min')), 'rate');
  assert.equal(classify(new LlmError(402, 'Insufficient credits')), 'credit');
  assert.equal(classify(new LlmError(0, 'Provider returned: context_length_exceeded')), 'context');
  assert.equal(classify(new LlmError(401, 'Invalid API key')), 'auth');
  assert.equal(classify(new LlmError(529, 'Overloaded')), 'busy');
  assert.equal(classify(new LlmError(404, 'model not found')), 'busy');
  assert.equal(classify(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), 'busy');
  assert.equal(classify(new LlmError(400, 'Invalid JSON')), 'other');
  assert.equal(classify(new LlmError(0, 'Claude declined to answer this request.')), 'other');
});

test('uses the first model when it works', async () => {
  const calls: string[] = [];
  const { r, switches, text } = req({ call: async (m, on) => { calls.push(m); on('ok'); } });
  assert.equal(await chatWithFallback(r), 'a');
  assert.deepEqual(calls, ['a']);
  assert.deepEqual(switches, []);
  assert.equal(text(), 'ok');
});

test('switches when a model reports its context is full, and remembers it', async () => {
  const calls: string[] = [];
  const { r, switches } = req({
    call: async (m, on) => {
      calls.push(m);
      if (m === 'a') throw new LlmError(400, 'maximum context length exceeded');
      on('from ' + m);
    },
  });
  assert.equal(await chatWithFallback(r), 'b');
  assert.deepEqual(switches, ['a->b']);
  assert.ok(r.tooSmall.has('a'));

  // The next message skips "a" without calling it again.
  calls.length = 0;
  assert.equal(await chatWithFallback(r), 'b');
  assert.deepEqual(calls, ['b']);
});

test('skips a model whose known limit the chat is over, without calling it', async () => {
  const calls: string[] = [];
  const { r, switches } = req({
    limits: { a: 2000, b: 128000 },
    messages: msgs(20000), // about 5,700 tokens + reply reserve
    call: async (m, on) => { calls.push(m); on('x'); },
  });
  assert.equal(await chatWithFallback(r), 'b');
  assert.deepEqual(calls, ['b']);
  assert.deepEqual(switches, ['a->b']);
});

test('switches on rate limits and goes on down the list', async () => {
  const { r, switches } = req({
    call: async (m, on) => {
      if (m === 'a') throw new LlmError(429, 'rate limit');
      if (m === 'b') throw new LlmError(402, 'Insufficient credits');
      on('x');
    },
  });
  assert.equal(await chatWithFallback(r), 'c');
  assert.deepEqual(switches, ['a->b', 'b->c']);
  assert.equal(r.tooSmall.size, 0); // rate/credit limits aren't remembered
});

test('switches past a model whose key is missing', async () => {
  const { r, switches } = req({
    call: async (m, on) => {
      if (m === 'a') throw new LlmError(401, 'No API key for Anthropic');
      on('x');
    },
  });
  assert.equal(await chatWithFallback(r), 'b');
  assert.deepEqual(switches, ['a->b']);
});

test('does not switch on errors another model would hit too, such as a bad request', async () => {
  const calls: string[] = [];
  const { r } = req({ call: async (m) => { calls.push(m); throw new LlmError(400, 'Invalid JSON'); } });
  await assert.rejects(chatWithFallback(r), /Invalid JSON/);
  assert.deepEqual(calls, ['a']);
});

test('does not switch once part of the reply has been shown', async () => {
  const calls: string[] = [];
  const { r } = req({
    call: async (m, on) => { calls.push(m); on('half'); throw new LlmError(0, 'rate limit'); },
  });
  await assert.rejects(chatWithFallback(r), /rate limit/);
  assert.deepEqual(calls, ['a']);
});

test('explains when no model can take the chat', async () => {
  const { r } = req({
    chain: ['a', 'b'],
    call: async () => { throw new LlmError(400, 'maximum context length exceeded'); },
  });
  await assert.rejects(chatWithFallback(r), /No model could take this request[\s\S]*New Chat/);
});

// End to end: a fake provider where "small" rejects long prompts.
test('works end to end against an HTTP server, and reads limits from /models', async () => {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'small', context_length: 4096 }, { id: 'big', context_length: 200000 }] }));
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const { model } = JSON.parse(body);
      if (model === 'small') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'maximum context length is 4096 tokens' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'answer from ' + model } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  try {
    const limits = await fetchContextLimits(baseUrl);
    assert.deepEqual(limits, { small: 4096, big: 200000 });

    // Short chat: fits "small" on paper, but the server rejects it, so we switch.
    const short = req({
      chain: ['small', 'big'],
      limits: {},
      call: (model, onToken) => streamChat({ baseUrl, model, messages: msgs(10), onToken }),
    });
    assert.equal(await chatWithFallback(short.r), 'big');
    assert.equal(short.text(), 'answer from big');
    assert.deepEqual(short.switches, ['small->big']);
  } finally {
    server.close();
  }
});

test('fitHistory leaves out the oldest exchanges until the chat fits', () => {
  const sys = [{ role: 'system' as const, content: 'be brief' }];
  const pair = (n: number) => [
    { role: 'user' as const, content: `question ${n} `.repeat(200) },
    { role: 'assistant' as const, content: `answer ${n} `.repeat(200) },
  ];
  const history = [...pair(1), ...pair(2), ...pair(3)];
  const sent = { role: 'user' as const, content: 'new question' };
  const all = fitHistory(sys, history, sent, undefined);
  assert.equal(all.dropped, 0);
  assert.equal(all.messages.length, 8);
  const fit = fitHistory(sys, history, sent, 3000);
  assert.ok(fit.dropped > 0 && fit.dropped % 2 === 0);
  assert.equal(fit.messages[0], sys[0]);
  assert.equal(fit.messages[fit.messages.length - 1], sent);
  assert.match(fit.messages[1].content, /question 3/); // the newest exchange is kept
  assert.ok(estimateTokens(fit.messages) + 1000 <= 3000);
  // Too big even with no history: everything old goes, and the request is left to fail clearly.
  assert.equal(fitHistory(sys, history, sent, 500).dropped, 6);
});
