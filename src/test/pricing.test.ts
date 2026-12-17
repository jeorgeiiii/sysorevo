import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  addUsage, claudePrice, costOf, describeUsage, estimateUsage, formatCost, priceFromOpenRouter, thisMonth,
  unpricedCount,
} from '../pricing';
import { fetchModelList, SseParser, streamChat } from '../llm';
import { resolveModels } from '../providers';

test('cost = tokens × price per million', () => {
  // Claude Sonnet 5.5: $2 in / $10 out
  assert.equal(costOf({ input: 10_000, output: 2_000 }, { input: 2, output: 10 }), 0.04);
  assert.equal(costOf({ input: 5, output: 5 }, { input: 0, output: 0 }), 0);
});

test('costs and tokens read well', () => {
  assert.equal(formatCost(0), '$0');
  assert.equal(formatCost(0.00004), '<$0.0001');
  assert.equal(formatCost(0.0042), '$0.0042');
  assert.equal(formatCost(0.123), '$0.123');
  assert.equal(formatCost(12.3456), '$12.35');
  assert.equal(describeUsage({ input: 1234, output: 340 }, 0.0042), '1.2K in · 340 out · $0.0042');
  assert.equal(describeUsage({ input: 10, output: 5, estimated: true }, undefined), '≈10 in · ≈5 out · price unknown (set one in Models → Costs)');
});

test('estimates when the provider sends no counts', () => {
  const u = estimateUsage([{ role: 'user', content: 'x'.repeat(350) }], 'y'.repeat(70));
  assert.deepEqual(u, { input: 104, output: 20, estimated: true });
});

test('totals add up per model and start again each month', () => {
  const dec = new Date(2026, 11, 15);
  let t = addUsage(undefined, 'A', { input: 100, output: 10 }, 0.5, dec);
  t = addUsage(t, 'A', { input: 100, output: 10 }, 0.25, dec);
  t = addUsage(t, 'B', { input: 1, output: 1 }, undefined, dec);
  assert.equal(t.month, '2026-12');
  assert.equal(t.cost, 0.75);
  assert.deepEqual(t.byModel.A, { cost: 0.75, input: 200, output: 20, requests: 2, unpriced: 0 });
  assert.equal(t.byModel.B.unpriced, 1);

  const jan = new Date(2027, 0, 1);
  assert.equal(thisMonth(t, jan), undefined);
  const t2 = addUsage(t, 'A', { input: 1, output: 1 }, 0.1, jan);
  assert.equal(t2.month, '2027-01');
  assert.equal(t2.cost, 0.1);
  assert.equal(t.cost, 0.75, 'old totals are not changed');
});

test('reads OpenRouter prices (dollars per token) as dollars per million', () => {
  assert.deepEqual(priceFromOpenRouter({ prompt: '0.00000015', completion: '0.0000006' }), { input: 0.15, output: 0.6 });
  assert.equal(priceFromOpenRouter({ prompt: '-1', completion: '0' }), undefined);
  assert.equal(priceFromOpenRouter(undefined), undefined);
});

test('the stream parser picks up token counts', () => {
  const p = new SseParser(() => undefined);
  p.push('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n');
  assert.deepEqual(p.usage, { input: 12, output: 3 });
});

test('prices: Claude built in, local free, your own price wins', () => {
  const { models } = resolveModels([
    { provider: 'anthropic', model: 'claude-sonnet-5-5' },
    { provider: 'ollama', model: 'phi4-mini' },
    { provider: 'anthropic', model: 'claude-haiku-5-5', price: { input: 1, output: 2 } },
    { provider: 'deepseek', model: 'deepseek-flash', price: { input: 'cheap' } },
  ]);
  assert.deepEqual(models[0].price, { input: 2, output: 10 });
  assert.equal(models[1].free, true);
  assert.deepEqual(models[2].price, { input: 1, output: 2 });
  assert.equal(models[3].price, undefined); // invalid price ignored
});

function server(handler: (body: any, res: http.ServerResponse, url: string) => void) {
  return new Promise<{ url: string; close: () => void; bodies: any[] }>((resolve) => {
    const bodies: any[] = [];
    const s = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : undefined;
        bodies.push(body);
        handler(body, res, req.url!);
      });
    });
    s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`, close: () => s.close(), bodies }));
  });
}

test('streamChat asks for token counts and returns them', async () => {
  const srv = await server((_b, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
  });
  try {
    const u = await streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: () => undefined });
    assert.deepEqual(u, { input: 7, output: 1 });
    assert.deepEqual(srv.bodies[0].stream_options, { include_usage: true });
  } finally {
    srv.close();
  }
});

test('streamChat retries without stream_options if a provider rejects it', async () => {
  const srv = await server((body, res) => {
    if (body.stream_options) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unrecognized request argument: stream_options' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
  try {
    let text = '';
    const u = await streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: (t) => (text += t) });
    assert.equal(text, 'ok');
    assert.equal(u, undefined);
    assert.equal(srv.bodies.length, 2);
  } finally {
    srv.close();
  }
});

test('a different 400 error is not retried', async () => {
  const srv = await server((_b, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'maximum context length exceeded' } }));
  });
  try {
    await assert.rejects(streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: () => undefined }), /HTTP 400: maximum context/);
    assert.equal(srv.bodies.length, 1);
  } finally {
    srv.close();
  }
});

test('fetchModelList reads OpenRouter-style prices', async () => {
  const srv = await server((_b, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'deepseek/deepseek-flash', context_length: 1000000, pricing: { prompt: '0.00000015', completion: '0.0000006' } }, { id: 'no-price' }] }));
  });
  try {
    const r = await fetchModelList(srv.url);
    assert.deepEqual(r.prices, { 'deepseek/deepseek-flash': { input: 0.15, output: 0.6 } });
    assert.deepEqual(r.ids, ['deepseek/deepseek-flash', 'no-price']);
  } finally {
    srv.close();
  }
});

test('Claude Haiku 5.5 costs 5x once the prompt is over 100K tokens', () => {
  const p = claudePrice('claude-haiku-5-5')!;
  assert.equal(costOf({ input: 100_000, output: 1000 }, p), 0.01 + 0.0005);
  assert.equal(costOf({ input: 100_001, output: 1000 }, p), (100_001 * 0.5 + 1000 * 2.5) / 1_000_000);
});

test('claudePrice knows older and dated Claude names, and nothing else', () => {
  assert.deepEqual(claudePrice('claude-opus-5'), { input: 5, output: 25 });
  assert.deepEqual(claudePrice('claude-haiku-4-5-20251001'), { input: 1, output: 5 });
  assert.equal(claudePrice('claude-made-up-9'), undefined);
  assert.equal(claudePrice('gpt-6.2-sol'), undefined);
});

test('a Claude model picked from the live list still gets a price', () => {
  const { models } = resolveModels([{ provider: 'anthropic', model: 'claude-sonnet-5' }]);
  assert.deepEqual(models[0].price, { input: 2, output: 10 });
});

test('unpricedCount adds up requests with no known price', () => {
  let t = addUsage(undefined, 'a', { input: 1, output: 1 }, undefined);
  t = addUsage(t, 'b', { input: 1, output: 1 }, 0.01);
  t = addUsage(t, 'b', { input: 1, output: 1 }, undefined);
  assert.equal(unpricedCount(t), 2);
  assert.equal(unpricedCount(undefined), 0);
});
