import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { getProvider, identityPrompt, mergeModelLists, PROVIDERS, resolveModels, withIdentity } from '../providers';
import { streamClaude } from '../anthropic';
import { LlmError } from '../llm';

test('every provider in package.json exists, and the other way round', () => {
  const pkg = require('../../package.json');
  const listed: string[] = pkg.contributes.configuration.properties['aiCoder.models'].items.properties.provider.enum;
  assert.deepEqual([...listed].sort(), PROVIDERS.map((p) => p.id).sort());
});

test('resolveModels fills in provider details and keeps the order', () => {
  const { models, problems } = resolveModels([
    { provider: 'anthropic', model: 'claude-sonnet-5-5' },
    { provider: 'nvidia', model: 'nvidia/nemotron-3-ultra' },
    { provider: 'ollama', model: 'phi4' },
    { provider: 'custom', model: 'sarvam-30b', baseUrl: 'https://api.sarvam.ai/v1/' },
  ]);
  assert.deepEqual(problems, []);
  assert.deepEqual(models.map((m) => m.model), ['claude-sonnet-5-5', 'nvidia/nemotron-3-ultra', 'phi4', 'sarvam-30b']);
  assert.equal(models[0].kind, 'anthropic');
  assert.equal(models[1].baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(models[2].needsKey, false); // local
  assert.equal(models[3].baseUrl, 'https://api.sarvam.ai/v1');
  assert.equal(models[3].keyName, 'aiCoder.key.custom.api.sarvam.ai');
  assert.equal(models[1].keyName, 'aiCoder.key.nvidia');
});

test('resolveModels reports broken entries instead of failing', () => {
  const { models, problems } = resolveModels([
    { provider: 'nope', model: 'x' },
    { provider: 'openai' },
    { provider: 'custom', model: 'y' },
    { provider: 'deepseek', model: 'deepseek-chat' },
  ]);
  assert.equal(models.length, 1);
  assert.equal(problems.length, 3);
  assert.ok(getProvider('deepseek'));
});

test('every catalog model has a unique, non-empty name and note', () => {
  for (const p of PROVIDERS) {
    const ids = (p.catalog ?? []).map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length, p.id);
    for (const c of p.catalog ?? []) assert.ok(c.id.trim() && c.note.trim(), `${p.id}: ${c.id}`);
  }
  assert.ok(getProvider('anthropic')!.catalog!.some((c) => c.id === 'claude-opus-5-5'));
});

test('mergeModelLists: without a live list, shows all suggestions', () => {
  const { suggested, others } = mergeModelLists(getProvider('openai')!, []);
  assert.equal(suggested.length, getProvider('openai')!.catalog!.length);
  assert.deepEqual(others, []);
});

test('mergeModelLists: with a live list, drops suggestions the provider no longer has', () => {
  const { suggested, others } = mergeModelLists(getProvider('anthropic')!, [
    'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-8',
  ]);
  assert.deepEqual(suggested.map((c) => c.id), ['claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(others, ['claude-opus-4-8']);
});

test('mergeModelLists: on Ollama, marks which suggestions are downloaded', () => {
  const { suggested, others } = mergeModelLists(getProvider('ollama')!, ['phi4-mini:latest', 'gemma4:e4b', 'tinyllama:1.1b']);
  const byId = Object.fromEntries(suggested.map((c) => [c.id, c.installed]));
  assert.equal(byId['phi4-mini'], true);
  assert.equal(byId['gemma4:e4b'], true);
  assert.equal(byId['phi4'], false);
  assert.deepEqual(others, ['tinyllama:1.1b']); // phi4-mini:latest is not repeated
});

// A fake Anthropic API, to check the SDK request and the streamed reply.
function fakeAnthropic(handler: (body: any, res: http.ServerResponse) => void) {
  return new Promise<{ url: string; close: () => void; seen: () => any }>((resolve) => {
    let seen: any;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        seen = { url: req.url, headers: req.headers, body: JSON.parse(raw || '{}') };
        handler(seen.body, res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close(), seen: () => seen });
    });
  });
}

const sse = (events: object[]) =>
  events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

function claudeStream(text: string[], stop = 'end_turn') {
  const message = {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
  };
  return sse([
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...text.map((t) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]);
}

test('streamClaude sends system + messages and streams the text', async () => {
  const srv = await fakeAnthropic((_b, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(claudeStream(['Hello', ' world']));
  });
  try {
    let out = '';
    await streamClaude({
      apiKey: 'sk-ant-test',
      model: 'claude-opus-5-5',
      baseURL: srv.url,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'hi' },
      ],
      onToken: (t) => (out += t),
    });
    assert.equal(out, 'Hello world');
    const { url, headers, body } = srv.seen();
    assert.match(url, /^\/v1\/messages/);
    assert.ok(headers['x-api-key'] === 'sk-ant-test' || headers['authorization'] === 'Bearer sk-ant-test');
    assert.equal(body.system, 'Be brief.');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
    assert.equal(body.fallbacks, 'default');
    assert.match(String(headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
  } finally {
    srv.close();
  }
});

test('streamClaude turns API errors into LlmError with the status', async () => {
  const srv = await fakeAnthropic((_b, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Rate limited' } }));
  });
  try {
    await assert.rejects(
      streamClaude({ apiKey: 'k', model: 'claude-haiku-5-5', baseURL: srv.url, messages: [{ role: 'user', content: 'x' }], onToken: () => undefined }),
      (e: any) => e instanceof LlmError && e.status === 429 && /Rate limited/.test(e.message),
    );
    assert.equal(srv.seen().body.fallbacks, undefined); // Haiku has no server-side fallback
  } finally {
    srv.close();
  }
});

test('streamClaude reports a refusal', async () => {
  const srv = await fakeAnthropic((_b, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(claudeStream([], 'refusal'));
  });
  try {
    await assert.rejects(
      streamClaude({ apiKey: 'k', model: 'claude-opus-5-5', baseURL: srv.url, messages: [{ role: 'user', content: 'x' }], onToken: () => undefined }),
      /declined/,
    );
  } finally {
    srv.close();
  }
});

test('every request tells the model which model it is (so it never claims to be Copilot)', () => {
  const m = { provider: 'nvidia', model: 'nvidia/nemotron-3-ultra-550b-a55b' };
  const out = withIdentity([{ role: 'system', content: 'Be concise.' }, { role: 'user', content: 'which model are you?' }], m);
  assert.equal(out.length, 2, 'merged into the existing system message, not a second one');
  assert.match(out[0].content, /^Be concise\.\n\n/);
  assert.match(out[0].content, /"nvidia\/nemotron-3-ultra-550b-a55b", served by NVIDIA/);
  assert.match(out[0].content, /not GitHub Copilot/);
  assert.equal(out[1].content, 'which model are you?');
});

test('without a system message, the identity becomes one', () => {
  const out = withIdentity([{ role: 'user', content: 'hi' }], { provider: 'custom', model: 'm', baseUrl: 'https://x.example/v1' });
  assert.equal(out[0].role, 'system');
  assert.match(out[0].content, /served by the API at https:\/\/x\.example\/v1/);
  assert.match(identityPrompt({ provider: 'anthropic', model: 'claude-opus-5-5' }), /served by Anthropic \(Claude\)/);
});

test('modelKey matches the same model across providers', () => {
  const { modelKey } = require('../providers');
  assert.equal(modelKey('anthropic/claude-opus-5.5'), modelKey('claude-opus-5-5'));
  assert.equal(modelKey('x-ai/grok-4.7'), modelKey('grok-4.7'));
  assert.notEqual(modelKey('claude-opus-5-5'), modelKey('claude-sonnet-5-5'));
});

test('chatAppSections: the chat app models come first, in the app order', () => {
  const { chatAppSections } = require('../providers');
  const ids = ['claude-opus-4-5', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-3-haiku'];
  const { sections, rest } = chatAppSections(getProvider('anthropic')!, ids);
  assert.deepEqual(sections, [{ name: 'In the Claude app', ids: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] }]);
  assert.deepEqual(rest, ['claude-opus-4-5', 'claude-3-haiku']);
});

test('chatAppSections: OpenRouter is sorted company by company', () => {
  const { chatAppSections } = require('../providers');
  const ids = ['meta-llama/llama-5', 'openai/gpt-4o', 'anthropic/claude-3-haiku', 'anthropic/claude-opus-5.5:batch', 'anthropic/claude-opus-5.5', 'openai/gpt-6.2-sol', 'anthropic/claude-sonnet-5.5'];
  const { sections, rest } = chatAppSections(getProvider('openrouter')!, ids);
  assert.deepEqual(sections.map((s: { name: string }) => s.name), [
    'Claude: in the Claude app', 'Claude: other models', 'OpenAI: in the ChatGPT app', 'OpenAI: other models',
  ]);
  assert.deepEqual(sections[0].ids, ['anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5']);
  assert.ok(sections[1].ids.includes('anthropic/claude-opus-5.5:batch')); // the :batch copy goes under other models
  assert.deepEqual(rest, ['meta-llama/llama-5']);
});

test('every chat app model is in its provider\'s suggested list', () => {
  for (const p of PROVIDERS) {
    for (const id of (p.chatApp?.models ?? []).map((m) => m.split('|')[0])) {
      assert.ok(p.catalog?.some((c) => c.id === id), `${p.id}: ${id} is not in the catalog`);
    }
  }
});
