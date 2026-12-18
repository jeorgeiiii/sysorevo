import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { contextSize, ollamaModelMax, REPLY_ROOM, streamOllamaChat } from '../ollama';
import { estimateTokens, fitHistory, GAP_NOTE, REPLY_RESERVE } from '../fallback';
import { LlmError } from '../llm';

test('contextSize: fixed steps, big enough for the prompt and the reply, within the caps', () => {
  assert.equal(contextSize(500, 131072, 32768), 8192); // a short chat still gets 8K, not Ollama's ~4K
  assert.equal(contextSize(5000, 131072, 32768), 16384); // 5000 × 1.15 + 4096 = 9846
  assert.equal(contextSize(20000, 131072, 32768), 32768);
  assert.equal(contextSize(60000, 131072, 32768), 32768); // the setting caps it (fitHistory keeps chats under it)
  assert.equal(contextSize(60000, 131072, 131072), 131072);
  assert.equal(contextSize(20000, 8192, 32768), 8192); // the model's own maximum caps it
  assert.equal(contextSize(1000, undefined, 16384), 8192); // model maximum unknown
  assert.ok(contextSize(3000, 131072, 32768) >= 3000 * 1.15 + REPLY_ROOM);
});

async function fakeOllama(handler: (url: string, body: any, res: http.ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => handler(req.url ?? '', raw ? JSON.parse(raw) : undefined, res));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() };
}

test('streamOllamaChat sends num_ctx to /api/chat and streams the reply with token counts', async () => {
  let got: any;
  const srv = await fakeOllama((url, body, res) => {
    assert.equal(url, '/api/chat');
    got = body;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write('{"message":{"role":"assistant","content":"Hel"},"done":false}\n{"message":{"role":"assistant","con');
    res.write('tent":"lo"},"done":false}\n');
    res.end('{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":42,"eval_count":2}\n');
  });
  try {
    let text = '';
    const usage = await streamOllamaChat({
      baseUrl: srv.url, model: 'mimo-v2.6:9b', numCtx: 16384,
      messages: [{ role: 'user', content: 'hi' }], onToken: (t) => (text += t),
    });
    assert.equal(text, 'Hello');
    assert.deepEqual(usage, { input: 42, output: 2 });
    assert.deepEqual(got, { model: 'mimo-v2.6:9b', messages: [{ role: 'user', content: 'hi' }], stream: true, options: { num_ctx: 16384 } });
  } finally {
    srv.close();
  }
});

test('streamOllamaChat: a missing model is an LlmError 404 (so Auto switch moves on), errors in the stream too', async () => {
  const srv = await fakeOllama((url, body, res) => {
    if (body.model === 'nope') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"model \\"nope\\" not found, try pulling it first"}');
    } else {
      res.writeHead(200);
      res.end('{"error":"out of memory"}\n');
    }
  });
  try {
    const ask = (model: string) => streamOllamaChat({ baseUrl: srv.url, model, numCtx: 8192, messages: [], onToken: () => undefined });
    await assert.rejects(ask('nope'), (e: any) => e instanceof LlmError && e.status === 404 && /try pulling it/.test(e.message));
    await assert.rejects(ask('big'), /out of memory/);
  } finally {
    srv.close();
  }
});

test('ollamaModelMax reads context_length from /api/show, and retries after a failure', async () => {
  let calls = 0;
  const srv = await fakeOllama((url, body, res) => {
    calls++;
    assert.equal(url, '/api/show');
    res.end(JSON.stringify({ model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 } }));
  });
  try {
    assert.equal(await ollamaModelMax(srv.url, 'qwen3:8b'), 40960);
    assert.equal(await ollamaModelMax(srv.url, 'qwen3:8b'), 40960);
    assert.equal(calls, 1); // remembered
  } finally {
    srv.close();
  }
  assert.equal(await ollamaModelMax('http://127.0.0.1:1/v1', 'x'), undefined);
});

// ---- fitHistory: what a long chat keeps --------------------------------------------------

const sys = [{ role: 'system' as const, content: 'be brief' }];
const pair = (n: number, size = 200) => [
  { role: 'user' as const, content: `question ${n} `.repeat(size) },
  { role: 'assistant' as const, content: `answer ${n} `.repeat(size) },
];
const sent = { role: 'user' as const, content: 'new question' };

test('fitHistory keeps the first exchange (the task) and the newest, dropping the middle first', () => {
  const history = [...pair(1), ...pair(2), ...pair(3), ...pair(4), ...pair(5)];
  // Room for about three exchanges.
  const limit = estimateTokens([...sys, ...pair(1), ...pair(2), ...pair(3), sent]) + REPLY_RESERVE + 50;
  const fit = fitHistory(sys, history, sent, limit);
  const text = fit.messages.map((m) => m.content).join('\n');
  assert.match(text, /question 1/); // the task stays
  assert.match(text, /question 5/); // so does the latest exchange
  assert.match(text, /question 4/); // and the newest of the middle
  assert.doesNotMatch(text, /question 2/); // the oldest of the middle went first
  assert.equal(fit.dropped, 2 * 2);
  // The model is told there's a gap, right after the first answer.
  assert.ok(fit.messages[2].content.endsWith(GAP_NOTE));
  assert.ok(estimateTokens(fit.messages) + REPLY_RESERVE <= limit);
  // Roles still alternate: system, then user/assistant pairs, then the new message.
  assert.deepEqual(fit.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
});

test('fitHistory: no gap note when nothing was left out', () => {
  const history = [...pair(1, 5), ...pair(2, 5), ...pair(3, 5)];
  const fit = fitHistory(sys, history, sent, 100_000);
  assert.equal(fit.dropped, 0);
  assert.ok(!fit.messages.some((m) => m.content.includes(GAP_NOTE)));
  assert.equal(fit.messages.length, 8);
});

test('fitHistory: with room for only one exchange, the newest wins over the first', () => {
  const history = [...pair(1), ...pair(2)];
  const limit = estimateTokens([...sys, ...pair(2), sent]) + REPLY_RESERVE + 50;
  const fit = fitHistory(sys, history, sent, limit);
  assert.equal(fit.dropped, 2);
  assert.match(fit.messages[1].content, /question 2/);
  assert.ok(!fit.messages.some((m) => m.content.includes(GAP_NOTE)));
});
