import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { guessKeyProvider, keyMismatch, maskKey, PROVIDERS } from '../providers';

// Made-up keys in each provider's format.
const KEYS: [string, string][] = [
  ['sk-ant-api03-' + 'a'.repeat(80), 'anthropic'],
  ['sk-or-v1-' + 'b'.repeat(64), 'openrouter'],
  ['gsk_' + 'C'.repeat(52), 'groq'],
  ['csk-' + 'd'.repeat(48), 'cerebras'],
  ['nvapi-' + 'E'.repeat(64), 'nvidia'],
  ['xai-' + 'f'.repeat(80), 'xai'],
  ['AIza' + 'G'.repeat(35), 'google'],
  ['sk-proj-' + 'h'.repeat(100), 'openai'],
  ['0123456789abcdef0123456789abcdef.ABCDEFGHijklmnop', 'zai'],
];

test('recognises each provider from its key format', () => {
  for (const [key, id] of KEYS) {
    const g = guessKeyProvider(key);
    assert.deepEqual(g.providers, [id], key.slice(0, 10));
    assert.equal(g.sure, true);
  }
});

test('every recognised provider exists', () => {
  for (const [, id] of KEYS) assert.ok(PROVIDERS.some((p) => p.id === id), id);
});

test('ambiguous "sk-" keys list the candidates without being sure', () => {
  const g = guessKeyProvider('sk-' + '0123456789abcdef'.repeat(2));
  assert.deepEqual(g.providers, ['deepseek', 'qwen']);
  assert.equal(g.sure, false);
  assert.equal(guessKeyProvider('sk-' + 'x'.repeat(30)).sure, false);
  assert.deepEqual(guessKeyProvider('nonsense').providers, []);
});

test('admin keys and Hugging Face tokens get an explanation instead', () => {
  assert.match(guessKeyProvider('sk-ant-admin01-xyz').note!, /Admin key/);
  assert.match(guessKeyProvider('sk-admin-xyz').note!, /Admin key/);
  assert.match(guessKeyProvider('hf_abcdefghijklmnop').note!, /Hugging Face/);
});

test('a Groq key saved as an OpenAI key is a mismatch; the right provider is not', () => {
  const groq = 'gsk_' + 'C'.repeat(52);
  assert.equal(keyMismatch('openai', groq)?.belongsTo?.id, 'groq');
  assert.equal(keyMismatch('groq', groq), undefined);
  // Unsure formats and "Other" providers are never flagged.
  assert.equal(keyMismatch('mistral', 'sk-' + 'x'.repeat(30)), undefined);
  assert.equal(keyMismatch('custom', groq), undefined);
});

test('maskKey shows the prefix and last 4 characters only', () => {
  assert.equal(maskKey('gsk_OwOa1234567890abcdefOiJ3'), 'gsk_…OiJ3');
  assert.equal(maskKey('sk-proj-abcdefghijklmnop1234'), 'sk-proj-…1234');
  assert.equal(maskKey('short'), '…');
  assert.ok(!maskKey('AIza' + 'G'.repeat(35)).includes('GGGGGG'));
});
