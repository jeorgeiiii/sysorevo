import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { ollamaRoot, pullModel, PullProgress } from '../ollama';
import { getProvider, localCompany, mergeModelLists } from '../providers';

test('localCompany names the maker of local models', () => {
  assert.equal(localCompany('mimo-v2.6:9b'), 'Xiaomi (MiMo)');
  assert.equal(localCompany('llama3.2:3b'), 'Meta (Llama)');
  assert.equal(localCompany('qwen3-coder:30b'), 'Alibaba (Qwen)');
  assert.equal(localCompany('qwq:32b'), 'Alibaba (Qwen)');
  assert.equal(localCompany('gemma4:e4b'), 'Google (Gemma)');
  assert.equal(localCompany('phi4-mini'), 'Microsoft (Phi)');
  assert.equal(localCompany('devstral-small-2:24b'), 'Mistral AI');
  assert.equal(localCompany('deepseek-r1:8b'), 'DeepSeek');
  assert.equal(localCompany('gpt-oss:20b'), 'OpenAI (gpt-oss)');
  assert.equal(localCompany('nemotron-3-nano:4b'), 'NVIDIA (Nemotron)');
  assert.equal(localCompany('granite4:3b'), 'IBM (Granite)');
  assert.equal(localCompany('glm4:9b'), 'Z.ai (GLM)');
  assert.equal(localCompany('yi:9b'), '01.AI (Yi)');
  // LM Studio writes "maker/name".
  assert.equal(localCompany('qwen/qwen3-8b'), 'Alibaba (Qwen)');
  assert.equal(localCompany('lmstudio-community/meta-llama-3.1-8b-instruct'), 'Meta (Llama)');
  assert.equal(localCompany('tinyllama:1.1b'), 'Other makers');
  assert.equal(localCompany('my-own-model'), 'Other makers');
});

test('the Ollama catalog has MiMo and many companies, each with a known maker', () => {
  const p = getProvider('ollama')!;
  const ids = (p.catalog ?? []).map((c) => c.id);
  assert.ok(ids.includes('mimo-v2.6:9b'));
  assert.equal(new Set(ids).size, ids.length, 'no duplicates');
  for (const id of ids) assert.notEqual(localCompany(id), 'Other makers', id);
  assert.ok(new Set(ids.map(localCompany)).size >= 12);
});

test('installed Ollama models are marked, the rest can be downloaded', () => {
  const p = getProvider('ollama')!;
  const { suggested, others } = mergeModelLists(p, ['mimo-v2.6:9b', 'phi4-mini:latest', 'tinyllama:latest']);
  assert.equal(suggested.find((c) => c.id === 'mimo-v2.6:9b')?.installed, true);
  assert.equal(suggested.find((c) => c.id === 'phi4-mini')?.installed, true);
  assert.equal(suggested.find((c) => c.id === 'llama3.1:8b')?.installed, false);
  assert.deepEqual(others, ['tinyllama:latest']);
});

test('ollamaRoot drops /v1', () => {
  assert.equal(ollamaRoot('http://localhost:11434/v1'), 'http://localhost:11434');
  assert.equal(ollamaRoot('http://localhost:11434/v1/'), 'http://localhost:11434');
  assert.equal(ollamaRoot('http://box:11434'), 'http://box:11434');
});

async function fakeOllama(handler: (body: any, res: http.ServerResponse) => void): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      assert.equal(req.url, '/api/pull');
      handler(JSON.parse(raw), res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

test('pullModel streams progress and resolves on success', async () => {
  const srv = await fakeOllama((body, res) => {
    assert.deepEqual(body, { model: 'mimo-v2.6:9b', stream: true });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write('{"status":"pulling manifest"}\n');
    res.write('{"status":"pulling abcdef123456","total":200,"completed":50}\n{"status":"pulling abcdef1234');
    res.write('56","total":200,"completed":200}\n');
    res.end('{"status":"success"}');
  });
  try {
    const seen: PullProgress[] = [];
    await pullModel(srv.url, 'mimo-v2.6:9b', (p) => seen.push(p));
    assert.deepEqual(seen.map((p) => p.percent), [undefined, 25, 100, undefined]);
    assert.equal(seen.at(-1)?.status, 'success');
  } finally {
    srv.close();
  }
});

test('pullModel rejects with Ollama\'s message for an unknown model', async () => {
  const srv = await fakeOllama((_b, res) => {
    res.writeHead(200);
    res.write('{"status":"pulling manifest"}\n');
    res.end('{"error":"pull model manifest: file does not exist"}\n');
  });
  try {
    await assert.rejects(pullModel(srv.url, 'nope:1b', () => undefined), /file does not exist/);
  } finally {
    srv.close();
  }
});

test('pullModel rejects if the stream ends without success', async () => {
  const srv = await fakeOllama((_b, res) => {
    res.writeHead(200);
    res.end('{"status":"pulling manifest"}\n');
  });
  try {
    await assert.rejects(pullModel(srv.url, 'x', () => undefined), /stopped before/);
  } finally {
    srv.close();
  }
});
