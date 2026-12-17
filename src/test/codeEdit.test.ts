import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildEditMessages, locate, matchTrailingNewline, parseEditReply, splice } from '../codeEdit';

const req = {
  fileName: 'math.js',
  language: 'javascript',
  startLine: 3,
  endLine: 5,
  code: 'function add(a, b) {\n  return a - b;\n}',
  before: '// helpers\n',
  after: 'module.exports = { add };',
};

test('the request marks the selection and keeps the context separate', () => {
  const [system, user] = buildEditMessages({ kind: 'fix', ...req });
  assert.equal(system.role, 'system');
  assert.match(system.content, /exactly one fenced code block/);
  assert.match(user.content, /^Task: Find and fix the bugs/);
  assert.match(user.content, /File: math\.js \(javascript\), selected lines 3-5/);
  assert.match(user.content, /SELECTED code to replace:\n```javascript\nfunction add/);
  assert.match(user.content, /context, do not return it/);
});

test('a custom instruction is passed through', () => {
  const [, user] = buildEditMessages({ kind: 'custom', instruction: '  add JSDoc  ', ...req });
  assert.match(user.content, /^Task: add JSDoc\n/);
});

test('code containing ``` gets a longer fence', () => {
  const [, user] = buildEditMessages({ kind: 'fix', ...req, code: 'const md = "```";' });
  assert.match(user.content, /````javascript\nconst md/);
});

test('reads the code block and the notes after it', () => {
  const reply = 'Sure!\n```js\nfunction add(a, b) {\n  return a + b;\n}\n```\n\n- Changed `-` to `+`.\n';
  assert.deepEqual(parseEditReply(reply), {
    code: 'function add(a, b) {\n  return a + b;\n}',
    notes: '- Changed `-` to `+`.',
  });
});

test('handles longer fences and code that contains ```', () => {
  const reply = '````md\nUse ```js blocks```\n````\nok';
  assert.deepEqual(parseEditReply(reply), { code: 'Use ```js blocks```', notes: 'ok' });
});

test('refuses a reply with no block, or one cut off halfway', () => {
  assert.equal(parseEditReply('I changed the minus to a plus.'), undefined);
  assert.equal(parseEditReply('```js\nfunction add(a, b) {\n  return a'), undefined);
});

test('keeps the original ending and line-ending style', () => {
  assert.equal(matchTrailingNewline('a\nb', 'x\ny\n\n'), 'x\ny');
  assert.equal(matchTrailingNewline('a\nb\n', 'x\ny'), 'x\ny\n');
  assert.equal(matchTrailingNewline('a\r\nb', 'x\ny'), 'x\r\ny');
});

test('locate: finds the code where it was, or where it moved, never when ambiguous', () => {
  const text = 'aaa\nTARGET\nbbb';
  assert.equal(locate(text, 'TARGET', 4), 4);
  assert.equal(locate('new line\n' + text, 'TARGET', 4), 13); // moved down
  assert.equal(locate('TARGET TARGET', 'TARGET', 3), undefined); // ambiguous
  assert.equal(locate('gone', 'TARGET', 0), undefined);
  assert.equal(splice('hello world', 6, 5, 'there'), 'hello there');
});
