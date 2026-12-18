// Part A for cloud models: stuck streams, hidden thinking, cut-off replies, rate limits, too-long chats.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { ChatMessage, LlmError, retryAfter, SseParser, streamChat } from '../llm';
import { streamClaude } from '../anthropic';
import { chatWithFallback, classify, FallbackRequest } from '../fallback';

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const sockets = new Set<any>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => handler(req, res));
  });
  server.on('connection', (s) => sockets.add(s));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => { for (const s of sockets) s.destroy(); server.close(); } };
}

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

// ---- stuck streams -------------------------------------------------------------------

test('streamChat gives up with a time-out when the provider stops sending, and Auto switch moves on', async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': keep-alive\n\n'); // then nothing more
  });
  try {
    const t0 = Date.now();
    await assert.rejects(
      streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: () => undefined, idleMs: 300 }),
      (e: any) => {
        assert.ok(e instanceof LlmError, String(e));
        assert.match(e.message, /stopped sending data .*timed out/);
        assert.equal(classify(e), 'busy'); // → next model
        return true;
      },
    );
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    srv.close();
  }
});

test('streamChat: a slow stream that keeps sending is not cut off', async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let n = 0;
    const t = setInterval(() => {
      if (++n <= 4) res.write(chunk({ content: `w${n} ` }));
      else {
        clearInterval(t);
        res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
      }
    }, 150); // 750 ms in all, but never 300 ms without data
  });
  try {
    let text = '';
    await streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: (t) => (text += t), idleMs: 300 });
    assert.equal(text, 'w1 w2 w3 w4 ');
  } finally {
    srv.close();
  }
});

test('Stop still stops a stream (not reported as a time-out)', async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(chunk({ content: 'a' }));
  });
  const ctl = new AbortController();
  try {
    const p = streamChat({ baseUrl: srv.url, model: 'm', messages: [], signal: ctl.signal, onToken: () => ctl.abort(), idleMs: 5000 });
    await assert.rejects(p, (e: any) => !(e instanceof LlmError));
  } finally {
    srv.close();
  }
});

test('streamClaude gives up with a time-out when Claude stops sending', async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const message = { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } };
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message })}\n\n`); // then nothing
  });
  try {
    await assert.rejects(
      streamClaude({ apiKey: 'sk-ant-x', model: 'claude-sonnet-5-5', baseURL: srv.url, messages: [{ role: 'user', content: 'hi' }], onToken: () => undefined, idleMs: 300 }),
      (e: any) => e instanceof LlmError && /timed out/.test(e.message) && classify(e) === 'busy',
    );
  } finally {
    srv.close();
  }
});

// ---- thinking and cut-off replies ---------------------------------------------------------

test('SseParser passes thinking on separately and keeps the finish reason', () => {
  let text = '';
  let thought = '';
  const p = new SseParser((t) => (text += t), (t) => (thought += t));
  p.push(chunk({ reasoning_content: 'Let me think. ' }));
  p.push(chunk({ reasoning: 'Hmm.' }));
  p.push(chunk({ content: 'Answer' }));
  p.push(chunk({}, 'length'));
  assert.equal(thought, 'Let me think. Hmm.');
  assert.equal(text, 'Answer');
  assert.equal(p.finishReason, 'length');
});

test('streamChat reports a reply cut off at the length limit', async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(chunk({ content: 'half a rep' }) + chunk({}, 'length') + 'data: [DONE]\n\n');
  });
  try {
    let why = '';
    await streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: () => undefined, onFinish: (r) => (why = r) });
    assert.equal(why, 'length');
  } finally {
    srv.close();
  }
});

test('streamClaude reports max_tokens as "length"', async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const message = { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } };
    const ev = (e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
    res.end(
      ev({ type: 'message_start', message }) +
        ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
        ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }) +
        ev({ type: 'content_block_stop', index: 0 }) +
        ev({ type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 64000 } }) +
        ev({ type: 'message_stop' }),
    );
  });
  try {
    let why = '';
    await streamClaude({ apiKey: 'sk-ant-x', model: 'claude-sonnet-5-5', baseURL: srv.url, messages: [{ role: 'user', content: 'hi' }], onToken: () => undefined, onFinish: (r) => (why = r) });
    assert.equal(why, 'length');
  } finally {
    srv.close();
  }
});

// ---- rate limits: wait, then retry the same model ------------------------------------------------

test('retryAfter reads the header (seconds or a date) and "try again in" messages', () => {
  assert.equal(retryAfter('3'), 3000);
  assert.equal(retryAfter('1.5'), 1500);
  assert.ok(retryAfter(new Date(Date.now() + 5000).toUTCString())! > 3000);
  assert.equal(retryAfter(null, 'Rate limit reached. Please try again in 1.2s.'), 1200);
  assert.equal(retryAfter(null, 'please retry after 20 seconds'), 20000);
  assert.equal(retryAfter(null, 'try again in 450ms'), 450);
  assert.equal(retryAfter(null, 'slow down'), undefined);
});

test('streamChat puts Retry-After on a 429 error', async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2' });
    res.end('{"error":{"message":"Rate limit reached"}}');
  });
  try {
    await assert.rejects(
      streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: () => undefined }),
      (e: any) => e instanceof LlmError && e.status === 429 && e.retryAfterMs === 2000,
    );
  } finally {
    srv.close();
  }
});

function req(over: Partial<FallbackRequest> & Pick<FallbackRequest, 'call'>) {
  const switches: string[] = [];
  const retries: string[] = [];
  let text = '';
  const r: FallbackRequest = {
    chain: ['a', 'b'],
    limits: {},
    tooSmall: new Set(),
    messages: [{ role: 'user', content: 'hello' }],
    onToken: (t) => (text += t),
    onSwitch: (from, to) => switches.push(`${from}->${to}`),
    onRetry: (_m, t) => retries.push(t),
    ...over,
  };
  return { r, switches, retries, text: () => text };
}

test('a short Retry-After: waits, then retries the same model instead of switching', async () => {
  const calls: string[] = [];
  const { r, switches, retries } = req({
    call: async (m, on) => {
      calls.push(m);
      if (calls.length === 1) throw new LlmError(429, 'Rate limit reached', undefined, 50);
      on('ok');
    },
  });
  assert.equal(await chatWithFallback(r), 'a');
  assert.deepEqual(calls, ['a', 'a']);
  assert.deepEqual(switches, []);
  assert.match(retries[0], /waiting 1 s/);
});

test('a long Retry-After (or a second 429) switches to the next model', async () => {
  const calls: string[] = [];
  const { r, switches } = req({
    call: async (m, on) => {
      calls.push(m);
      if (m === 'a') throw new LlmError(429, 'Rate limit reached', undefined, 60_000);
      on('ok');
    },
  });
  assert.equal(await chatWithFallback(r), 'b');
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(switches, ['a->b']);

  const calls2: string[] = [];
  const again = req({
    call: async (m, on) => {
      calls2.push(m);
      if (m === 'a') throw new LlmError(429, 'Rate limit reached', undefined, 10);
      on('ok');
    },
  });
  assert.equal(await chatWithFallback(again.r), 'b');
  assert.deepEqual(calls2, ['a', 'a', 'b']); // one retry only
});

test('Stop during the wait stops without switching', async () => {
  const ctl = new AbortController();
  const calls: string[] = [];
  const { r } = req({
    signal: ctl.signal,
    call: async (m) => {
      calls.push(m);
      setTimeout(() => ctl.abort(), 10);
      throw new LlmError(429, 'Rate limit reached', undefined, 10_000);
    },
  });
  const t0 = Date.now();
  await assert.rejects(chatWithFallback(r));
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(calls, ['a']);
});

// ---- too-long chats: shorten, then retry the same model ------------------------------------------

test('"chat too long": shortens the chat and retries the same model before switching', async () => {
  const long: ChatMessage[] = [
    { role: 'user', content: 'task '.repeat(500) },
    { role: 'assistant', content: 'ok '.repeat(500) },
    { role: 'user', content: 'next' },
  ];
  const short: ChatMessage[] = [{ role: 'user', content: 'next' }];
  const sent: number[] = [];
  const { r, switches, retries } = req({
    messages: long,
    shorten: () => short,
    call: async (_m, on, msgs) => {
      sent.push(msgs.length);
      if (msgs.length > 1) throw new LlmError(400, 'maximum context length exceeded');
      on('fits now');
    },
  });
  assert.equal(await chatWithFallback(r), 'a');
  assert.deepEqual(sent, [3, 1]);
  assert.deepEqual(switches, []);
  assert.ok(!r.tooSmall.has('a'));
  assert.match(retries[0], /too long: left out older messages/);
});

test('"chat too long" with nothing left to shorten: switches, as before', async () => {
  const calls: string[] = [];
  const { r, switches } = req({
    shorten: () => undefined,
    call: async (m, on) => {
      calls.push(m);
      if (m === 'a') throw new LlmError(400, 'maximum context length exceeded');
      on('ok');
    },
  });
  assert.equal(await chatWithFallback(r), 'b');
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(switches, ['a->b']);
  assert.ok(r.tooSmall.has('a'));
});

test('never retries after part of a reply was shown', async () => {
  const calls: string[] = [];
  const { r } = req({
    call: async (m, on) => {
      calls.push(m);
      on('half');
      throw new LlmError(429, 'Rate limit reached', undefined, 10);
    },
  });
  await assert.rejects(chatWithFallback(r), /Rate limit/);
  assert.deepEqual(calls, ['a']);
});
