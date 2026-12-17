import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { betterSize, mapLimit, SizeCache, tagParams } from '../fitAdvisor';
import { checkFit, Specs } from '../hardware';
import { fetchSizeTags } from '../ollama';

const GB = 1024 ** 3;
const laptop: Specs = { ram: 15.2 * GB, gpu: { name: 'RTX 3050', vram: 6 * GB }, diskFree: 300 * GB, unified: false };
const bigGpu: Specs = { ram: 64 * GB, gpu: { name: 'RTX 5090', vram: 32 * GB }, diskFree: 900 * GB, unified: false };

// Real qwen3.5 download sizes, roughly.
const SIZES: Record<string, number> = {
  'qwen3.5:0.8b': 0.6 * GB, 'qwen3.5:2b': 1.5 * GB, 'qwen3.5:4b': 2.7 * GB, 'qwen3.5:9b': 6.1 * GB,
  'qwen3.5:27b': 17 * GB, 'qwen3.5:35b': 23 * GB, 'qwen3.5:122b': 75 * GB,
};

function fakeCache(calls: string[] = []) {
  return new SizeCache({
    size: async (m) => { calls.push(m); return SIZES[m]; },
    sizeTags: async (n) => (n === 'qwen3.5' ? ['0.8b', '2b', '4b', '9b', '27b', '35b', '122b'] : []),
  });
}

test('tagParams', () => {
  assert.equal(tagParams('9b'), 9e9);
  assert.equal(tagParams('e4b'), 4e9);
  assert.equal(tagParams('360m'), 3.6e8);
  assert.equal(tagParams('latest'), undefined);
});

test('too slow on a 6 GB GPU: suggests the biggest smaller size that runs at full speed', async () => {
  const cache = fakeCache();
  const fit = checkFit(laptop, SIZES['qwen3.5:9b']);
  assert.equal(fit.level, 'slow');
  const b = await betterSize('qwen3.5:9b', fit, laptop, cache);
  assert.deepEqual(b, { id: 'qwen3.5:4b', size: SIZES['qwen3.5:4b'], level: 'ok', kind: 'smaller' });
});

test('far too big: suggests a smaller one that fits', async () => {
  const fit = checkFit(laptop, SIZES['qwen3.5:122b']);
  assert.equal(fit.level, 'no');
  const b = await betterSize('qwen3.5:122b', fit, laptop, fakeCache());
  // 35b and 27b are too big, 9b only runs slowly: goes on down to 4b, which runs at full speed.
  assert.equal(b?.id, 'qwen3.5:4b');
  assert.equal(b?.level, 'ok');
  // With no full-speed size among the next four, it settles for one that runs.
  const tight: Specs = { ...laptop, gpu: { name: 'GTX 1050', vram: 1.5 * GB } };
  const b2 = await betterSize('qwen3.5:122b', checkFit(tight, SIZES['qwen3.5:122b']), tight, fakeCache());
  assert.equal(b2?.id, 'qwen3.5:9b');
  assert.equal(b2?.level, 'slow');
});

test('room to spare on a big GPU: suggests a bigger size that still runs at full speed', async () => {
  const fit = checkFit(bigGpu, SIZES['qwen3.5:9b']);
  assert.equal(fit.level, 'ok');
  const b = await betterSize('qwen3.5:9b', fit, bigGpu, fakeCache());
  // 27b (~21 GB) and 35b (~27 GB) fit in 32 GB; 122b doesn't.
  assert.deepEqual(b, { id: 'qwen3.5:35b', size: SIZES['qwen3.5:35b'], level: 'ok', kind: 'bigger' });
});

test('fits already with no bigger size that fits, or one size only: no suggestion', async () => {
  assert.equal(await betterSize('qwen3.5:4b', checkFit(laptop, SIZES['qwen3.5:4b']), laptop, fakeCache()), undefined);
  assert.equal(await betterSize('phi4:14b', checkFit(laptop, 9 * GB), laptop, fakeCache()), undefined);
});

test('SizeCache looks each model up once, and saves what it learned', async () => {
  const calls: string[] = [];
  let saved: any;
  const cache = new SizeCache(
    { size: async (m) => { calls.push(m); return SIZES[m]; }, sizeTags: async () => ['4b', '9b'] },
    { sizes: { 'qwen3.5:2b': 123 } },
    (d) => (saved = d),
  );
  assert.equal(await cache.size('qwen3.5:9b'), SIZES['qwen3.5:9b']);
  assert.equal(await cache.size('qwen3.5:9b'), SIZES['qwen3.5:9b']);
  assert.equal(await cache.size('qwen3.5:2b'), 123); // from the saved copy
  assert.deepEqual(calls, ['qwen3.5:9b']);
  assert.equal(saved.sizes['qwen3.5:9b'], SIZES['qwen3.5:9b']);
  // Unknown to the registry: falls back to the guess from the name.
  assert.ok((await cache.size('mystery:7b'))! > 4e9);
});

test('mapLimit keeps order and the limit', async () => {
  let running = 0;
  let most = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (x) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(most <= 3);
});

test('fetchSizeTags reads plain size tags from the page', async () => {
  const server = http.createServer((req, res) => {
    if (req.url !== '/library/qwen3.5/tags') return res.writeHead(404).end();
    res.end('<a href="/library/qwen3.5:latest">qwen3.5:latest</a> <span>qwen3.5:9b</span> qwen3.5:9b-q8_0 qwen3.5:4b qwen3.5:0.8b qwen3.5:27b-instruct');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.deepEqual((await fetchSizeTags('qwen3.5:9b', site)).sort(), ['0.8b', '4b', '9b']);
    assert.deepEqual(await fetchSizeTags('nope', site), []);
  } finally {
    server.close();
  }
});
