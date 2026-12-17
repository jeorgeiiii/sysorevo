import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildProjectContext, describeContext, fileBlock, gitignoreGlobs, looksBinary, parseMentions, skipReason } from '../projectContext';

test('@ mentions are found in a message, without trailing punctuation or repeats', () => {
  assert.deepEqual(parseMentions('fix @src/expenses.js, then check @package.json.'), ['src/expenses.js', 'package.json']);
  assert.deepEqual(parseMentions('@a.js and (@b.ts) and @a.js again'), ['a.js', 'b.ts']);
  assert.deepEqual(parseMentions('email me at someone@example.com'), [], 'an @ inside a word is not a mention');
  assert.deepEqual(parseMentions('no mentions here'), []);
});

test('a mentioned file becomes a fenced block with its language', () => {
  assert.equal(fileBlock('src/app.ts', 'let x = 1;\n\n'), '--- src/app.ts ---\n```typescript\nlet x = 1;\n```');
});

test('secrets, lock files, logs and binaries are never sent', () => {
  for (const f of ['.env', 'config/.env.local', 'certs/server.pem', 'deploy/id_rsa', 'credentials.json', '.npmrc']) {
    assert.equal(skipReason(f), 'secret', f);
  }
  for (const f of ['package-lock.json', 'yarn.lock', 'dist/app.min.js', 'app.js.map', 'debug.log']) {
    assert.equal(skipReason(f), 'generated', f);
  }
  for (const f of ['logo.png', 'docs/manual.pdf', 'fonts/a.woff2', 'data.sqlite']) assert.equal(skipReason(f), 'binary', f);
  for (const f of ['src/app.js', 'server/routes/expenses.ts', 'README.md', 'package.json', '.gitignore', 'env.example']) {
    assert.equal(skipReason(f), undefined, f);
  }
});

test('binary content is recognised even with a text-like name', () => {
  assert.equal(looksBinary('abc\u0000def'), true);
  assert.equal(looksBinary('const x = 1;\n'), false);
});

test('.gitignore lines become globs; comments and negations are ignored', () => {
  assert.deepEqual(gitignoreGlobs('# build\ndist/\n*.log\n!keep.log\n/secret.txt\nsrc/gen\n\n'), [
    '**/dist', '**/dist/**', '**/*.log', '**/*.log/**', '**/secret.txt', '**/secret.txt/**', 'src/gen', 'src/gen/**',
  ]);
});

const files = [
  { rel: 'src/big.js', text: 'x'.repeat(5000) },
  { rel: 'src/app.js', text: 'const total = a - b;\n' },
  { rel: 'src/util.js', text: 'export const add = (a, b) => a + b;\n' },
];
const problems = [{ rel: 'src/app.js', line: 1, column: 7, severity: 'error' as const, message: "'a' is not defined", source: 'eslint' }];

test('the request lists every file, the problems, then the file contents', () => {
  const c = buildProjectContext('expense-tracker', ['src/app.js', 'src/big.js', 'src/util.js'], files, problems, 100_000);
  assert.match(c.text, /Project "expense-tracker"/);
  assert.match(c.text, /All 3 files:\nsrc\/app\.js\nsrc\/big\.js\nsrc\/util\.js/);
  assert.match(c.text, /1 error\(s\), 0 warning\(s\)/);
  assert.match(c.text, /src\/app\.js:1:7 error: 'a' is not defined \(eslint\)/);
  assert.match(c.text, /--- src\/app\.js ---\n```javascript\nconst total = a - b;\n```/);
  assert.deepEqual(c.sent, ['src/app.js', 'src/big.js', 'src/util.js']);
  assert.deepEqual(c.skipped, []);
});

test('over the budget: files with problems go first, then small ones; the rest are skipped', () => {
  const c = buildProjectContext('p', files.map((f) => f.rel), files, problems, 1200);
  assert.deepEqual(c.sent, ['src/app.js', 'src/util.js']);
  assert.deepEqual(c.skipped, [{ rel: 'src/big.js', reason: 'over the limit' }]);
  assert.ok(c.text.length <= 1200);
});

test('a file containing ``` gets a longer fence, so it cannot break out of its block', () => {
  const c = buildProjectContext('p', ['a.md'], [{ rel: 'a.md', text: 'see:\n```js\nx\n```\n' }], [], 10_000);
  assert.match(c.text, /--- a\.md ---\n````markdown\n/);
});

test('with no problems, it says so (the model should not invent errors)', () => {
  const c = buildProjectContext('p', ['a.js'], [{ rel: 'a.js', text: '1' }], [], 10_000);
  assert.match(c.text, /VS Code reports no problems/);
});

test('the chat note says what was sent and skipped', () => {
  const c = buildProjectContext('p', files.map((f) => f.rel), files, problems, 1200, [{ rel: '.env', reason: 'secret' }]);
  assert.equal(describeContext(c, 1), `Project: sent 2 file(s) (≈${c.tokens} tokens) and 1 problem(s) · skipped 2: 1 secret, 1 over the limit`);
});
