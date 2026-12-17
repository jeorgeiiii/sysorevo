import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { formatTags, guessTags, MAIN_TASKS, modelTags, PROVIDERS, resolveModels, TAG_LABEL } from '../providers';

test('every suggested model has tags, with no repeats, and at least one main task or a reason', () => {
  for (const p of PROVIDERS) {
    for (const c of p.catalog ?? []) {
      assert.ok(c.tags.length > 0, `${p.id}/${c.id} has no tags`);
      assert.equal(new Set(c.tags).size, c.tags.length, `${p.id}/${c.id} repeats a tag`);
      for (const t of c.tags) assert.ok(TAG_LABEL[t], `${c.id}: unknown tag ${t}`);
    }
  }
});

test('the three main task types each have suggested models', () => {
  const all = PROVIDERS.flatMap((p) => p.catalog ?? []);
  for (const t of MAIN_TASKS) assert.ok(all.some((c) => c.tags[0] === t), `no model is best for ${t}`);
});

test('formatTags reads like "(Coding, Writing, Reasoning)"', () => {
  assert.equal(formatTags(['coding', 'writing', 'reasoning']), '(Coding, Writing, Reasoning)');
  assert.equal(formatTags(['docs', 'long']), '(Reading docs, Long context)');
  assert.equal(formatTags([]), '');
});

test('a suggested model keeps its tags, also under another provider\'s name', () => {
  assert.deepEqual(modelTags('anthropic', 'claude-opus-5-5').slice(0, 2), ['coding', 'writing']);
  // OpenRouter spells it with the maker in front.
  assert.deepEqual(modelTags('openrouter', 'anthropic/claude-opus-5-5'), modelTags('anthropic', 'claude-opus-5-5'));
});

test('models on this PC are tagged Private', () => {
  assert.ok(modelTags('ollama', 'phi4-mini').includes('private'));
  assert.ok(modelTags('lmstudio', 'some-local-model').includes('private'));
  assert.ok(!modelTags('openai', 'gpt-6-luna').includes('private'));
});

test('unknown models get tags guessed from their name', () => {
  assert.ok(guessTags('qwen/qwen3-coder-480b').includes('coding'));
  assert.ok(guessTags('deepseek/deepseek-r1').includes('reasoning'));
  assert.ok(guessTags('meta-llama/llama-4-scout-vl').includes('vision'));
  assert.ok(guessTags('google/gemini-3-flash').includes('fast'));
  assert.ok(guessTags('mistralai/mistral-7b:free').includes('free'));
  assert.deepEqual(guessTags('text-embedding-3-large'), ['notChat']);
  assert.deepEqual(guessTags('whisper-large-v3'), ['notChat']);
});

test('resolved models carry their tags', () => {
  const { models } = resolveModels([{ provider: 'deepseek', model: 'deepseek-v4-pro' }]);
  assert.equal(formatTags(models[0].tags), '(Coding, Reasoning, Math, Long context)');
});
