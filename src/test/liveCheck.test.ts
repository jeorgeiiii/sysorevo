import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Answer, Ask, checkModel } from '../liveCheck';
import { LlmError } from '../llm';

const answer = (text: string): Answer => ({ text, usage: { input: 100, output: 20 }, firstMs: 5, totalMs: 50 });

/** A model that behaves: answers PONG, remembers, fixes the bug, and fails bad keys/models properly. */
const good: Ask = async (messages, override) => {
  if (override?.apiKey) throw new LlmError(401, 'HTTP 401: invalid api key');
  if (override?.model) throw new LlmError(404, 'HTTP 404: model not found');
  const last = messages[messages.length - 1].content;
  if (/PONG/.test(last)) return answer('PONG');
  if (/What was the code word/.test(last)) return answer('BLUE-HERON');
  if (/Remember/.test(last)) return answer('OK');
  return answer('```javascript\nfunction add(a, b) {\n  let total = a + b;\n  return total;\n}\n```\n- Fixed the sign.');
};

test('a good model passes all six checks', async () => {
  const steps: string[] = [];
  const { results, spent } = await checkModel(good, { price: { input: 1, output: 2 }, needsKey: true, onStep: (s) => steps.push(s) });
  assert.deepEqual(results.map((r) => [r.check, r.ok]), [
    ['Replies', true], ['Remembers (1/2)', true], ['Remembers (2/2)', true], ['Fix works', true],
    ['Bad key → switch', true], ['Bad model → switch', true], ['Price known', true],
  ]);
  assert.ok(spent > 0);
  assert.equal(steps[0], 'Replies');
});

test('a model that forgets, breaks Fix and has no price is reported, with reasons', async () => {
  const bad: Ask = async (messages, override) => {
    if (override?.model) throw new LlmError(400, 'HTTP 400: bad request'); // would not switch
    const last = messages[messages.length - 1].content;
    return answer(/PONG/.test(last) ? 'pong!' : 'Sure, here is the fix: change - to +');
  };
  const { results } = await checkModel(bad, { needsKey: false });
  const by = Object.fromEntries(results.map((r) => [r.check, r]));
  assert.equal(by['Replies'].ok, true);
  assert.equal(by['Remembers (2/2)'].ok, false);
  assert.match(by['Remembers (2/2)'].note, /forgot it/);
  assert.equal(by['Fix works'].ok, false);
  assert.match(by['Fix works'].note, /no complete code block/);
  assert.equal(by['Bad key → switch'], undefined, 'skipped for models that need no key');
  assert.equal(by['Bad model → switch'].ok, false);
  assert.match(by['Bad model → switch'].note, /would NOT switch/);
  assert.equal(by['Price known'].ok, false);
  assert.match(by['Price known'].note, /Set one in Models → Costs/);
});

test('a model that errors is reported, not thrown', async () => {
  const down: Ask = async () => {
    throw new LlmError(429, 'HTTP 429: rate limit');
  };
  const { results } = await checkModel(down, { needsKey: true, price: { input: 0, output: 0 } });
  assert.equal(results[0].ok, false);
  assert.match(results[0].note, /429.*\[rate\]/);
});
