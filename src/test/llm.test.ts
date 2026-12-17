import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { SseParser, streamChat } from '../llm';

const chunk = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;

test('parser joins tokens split across network chunks', () => {
  const out: string[] = [];
  const p = new SseParser((t) => out.push(t));
  const raw = ': OPENROUTER PROCESSING\n\n' + chunk('Hel') + chunk('lo') + 'data: [DONE]\n\n';
  for (let i = 0; i < raw.length; i += 7) p.push(raw.slice(i, i + 7));
  p.end();
  assert.equal(out.join(''), 'Hello');
  assert.equal(p.done, true);
});

test('parser surfaces mid-stream errors', () => {
  const p = new SseParser(() => undefined);
  assert.throws(() => p.push('data: {"error":{"message":"rate limited"}}\n'), /rate limited/);
});

function fakeServer(handler: http.RequestListener): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/v1`, close: () => server.close() });
    });
  });
}

test('streamChat sends the request and streams the reply', async () => {
  let seen: any;
  let auth: string | undefined;
  const srv = await fakeServer((req, res) => {
    auth = req.headers.authorization;
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen = { url: req.url, body: JSON.parse(body) };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(chunk('Hi '));
      res.end(chunk('there') + 'data: [DONE]\n\n');
    });
  });
  try {
    let reply = '';
    await streamChat({
      baseUrl: srv.url + '/',
      apiKey: 'sk-test',
      model: 'test-model',
      messages: [{ role: 'user', content: 'hello' }],
      onToken: (t) => (reply += t),
    });
    assert.equal(reply, 'Hi there');
    assert.equal(seen.url, '/v1/chat/completions');
    assert.equal(seen.body.model, 'test-model');
    assert.equal(seen.body.stream, true);
    assert.equal(auth, 'Bearer sk-test');
  } finally {
    srv.close();
  }
});

test('streamChat reports HTTP errors with the provider message', async () => {
  const srv = await fakeServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
  });
  try {
    await assert.rejects(
      streamChat({ baseUrl: srv.url, model: 'm', messages: [], onToken: () => undefined }),
      /HTTP 401: Invalid API key/,
    );
  } finally {
    srv.close();
  }
});
