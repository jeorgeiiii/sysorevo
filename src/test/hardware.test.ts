import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { checkFit, getSpecs, memoryNeeded, sizeFromName, Specs } from '../hardware';
import { fetchModelSize, runningModels } from '../ollama';

const GB = 1024 ** 3;
// A laptop like the one this was written on: RTX 3050 6 GB, 15 GB RAM.
const laptop: Specs = { ram: 15.2 * GB, gpu: { name: 'NVIDIA GeForce RTX 3050 6GB Laptop GPU', vram: 6 * GB }, diskFree: 335 * GB, unified: false };

test('a small model fits the GPU: green', () => {
  const f = checkFit(laptop, 2.0 * GB); // llama3.2:3b
  assert.equal(f.level, 'ok');
  assert.match(f.text, /full speed/);
  assert.match(f.has, /15 GB RAM, NVIDIA GeForce RTX 3050 6GB Laptop GPU \(6 GB video memory\), 335 GB free disk/);
});

test('mimo-v2.6:9b (6.5 GB) is too big for 6 GB VRAM but runs with RAM: yellow', () => {
  const f = checkFit(laptop, 6.55 * GB);
  assert.equal(f.level, 'slow');
  assert.match(f.text, /slowly/);
  assert.match(f.needs, /Needs about 8\.5 GB of memory/);
});

test('a model bigger than RAM + VRAM: red, says what it needs', () => {
  const f = checkFit(laptop, 65 * GB); // qwen3-coder:480b-ish or a 70B
  assert.equal(f.level, 'no');
  assert.match(f.text, /doesn't have the capacity/);
  assert.match(f.text, /about 76 GB/);
  assert.match(f.needs, /disk/);
});

test('not enough disk: red', () => {
  const f = checkFit({ ...laptop, diskFree: 3 * GB }, 4 * GB);
  assert.equal(f.level, 'no');
  assert.match(f.text, /disk space/);
});

test('no GPU: CPU only, yellow; unknown size: unknown', () => {
  const f = checkFit({ ram: 16 * GB, diskFree: 100 * GB, unified: false }, 2 * GB);
  assert.equal(f.level, 'slow');
  assert.match(f.text, /only on the CPU/);
  assert.match(f.has, /no graphics card found/);
  assert.equal(checkFit(laptop, undefined).level, 'unknown');
});

test('a tiny integrated GPU (512 MB) does not count as a GPU', () => {
  const f = checkFit({ ...laptop, gpu: { name: 'AMD Radeon 740M Graphics', vram: 0.5 * GB } }, 2 * GB);
  assert.equal(f.level, 'slow');
});

test('Apple Silicon shares memory with the GPU', () => {
  const mac: Specs = { ram: 32 * GB, diskFree: 200 * GB, unified: true };
  assert.equal(checkFit(mac, 10 * GB).level, 'ok');
  assert.equal(checkFit(mac, 40 * GB).level, 'no');
});

test('sizeFromName estimates from the size tag', () => {
  assert.ok(Math.abs(sizeFromName('mimo-v2.6:9b')! - 5.58e9) < 1e8);
  assert.ok(sizeFromName('gemma4:e4b')! > 2e9);
  assert.ok(sizeFromName('smollm2:360m')! < 3e8);
  assert.equal(sizeFromName('phi4-mini'), undefined);
  assert.equal(sizeFromName('qwen3.8'), undefined);
  assert.ok(memoryNeeded(4 * GB) > 4 * GB);
});

test('getSpecs reads this PC', async () => {
  const s = await getSpecs();
  assert.ok(s.ram > 0);
  console.log(`      this PC: ${(s.ram / GB).toFixed(1)} GB RAM, GPU ${s.gpu ? `${s.gpu.name} ${(s.gpu.vram / GB).toFixed(1)} GB` : 'none found'}, disk free ${s.diskFree ? (s.diskFree / GB).toFixed(0) + ' GB' : '?'}`);
});

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('fetchModelSize adds up the manifest layers', async () => {
  const srv = await serve((req, res) => {
    if (req.url === '/v2/library/mimo-v2.6/manifests/9b') {
      res.end(JSON.stringify({ config: { size: 180 }, layers: [{ size: 921705024 }, { size: 5629105568 }, { size: 167 }] }));
    } else if (req.url === '/v2/library/phi4/manifests/latest' || req.url === '/v2/someone/thing/manifests/latest') {
      res.end(JSON.stringify({ layers: [{ size: 100 }] }));
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    assert.equal(await fetchModelSize('mimo-v2.6:9b', srv.url), 6550810939);
    assert.equal(await fetchModelSize('phi4', srv.url), 100);
    assert.equal(await fetchModelSize('someone/thing', srv.url), 100);
    assert.equal(await fetchModelSize('nope:1b', srv.url), undefined);
  } finally {
    srv.close();
  }
});

test('runningModels reads /api/ps, and is empty when Ollama is off', async () => {
  const srv = await serve((req, res) => {
    assert.equal(req.url, '/api/ps');
    res.end(JSON.stringify({ models: [{ name: 'mimo-v2.6:9b', model: 'mimo-v2.6:9b' }] }));
  });
  try {
    assert.deepEqual(await runningModels(srv.url + '/v1'), ['mimo-v2.6:9b']);
  } finally {
    srv.close();
  }
  assert.deepEqual(await runningModels('http://127.0.0.1:1/v1'), []);
});
