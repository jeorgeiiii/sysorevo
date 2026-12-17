import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { applyEdits, groupByFile, lineStats, parseFileEdits, unsafePath } from '../autoEdit';

const reply = [
  'I will fix the subtraction.',
  '',
  'FILE: src/math.js',
  '```js',
  '<<<<<<< SEARCH',
  '  return a - b;',
  '=======',
  '  return a + b;',
  '>>>>>>> REPLACE',
  '```',
  '',
  '**File:** `./src/new.js`',
  '```',
  '<<<<<<< SEARCH',
  '=======',
  'export const x = 1;',
  '>>>>>>> REPLACE',
  '```',
].join('\n');

test('reads each block with the FILE line before it', () => {
  const { edits, broken } = parseFileEdits(reply);
  assert.deepEqual(broken, []);
  assert.deepEqual(edits, [
    { path: 'src/math.js', search: '  return a - b;', replace: '  return a + b;' },
    { path: 'src/new.js', search: '', replace: 'export const x = 1;' },
  ]);
});

test('a block cut off mid-way is reported, not applied', () => {
  const { edits, broken } = parseFileEdits('FILE: a.js\n<<<<<<< SEARCH\nfoo\n=======\nba');
  assert.equal(edits.length, 0);
  assert.match(broken[0], /a\.js: the last change was cut off/);
});

test('a block with no FILE line is reported', () => {
  const { edits, broken } = parseFileEdits('<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE');
  assert.equal(edits.length, 0);
  assert.match(broken[0], /no "FILE:" line/);
});

test('applies an exact match and keeps Windows line endings', () => {
  const r = applyEdits('a\r\nb\r\nc\r\n', [{ path: 'x', search: 'b\nc', replace: 'B\nC' }]);
  assert.equal(r.text, 'a\r\nB\r\nC\r\n');
  assert.equal(r.applied, 1);
});

test('matches lines whose trailing spaces differ', () => {
  const r = applyEdits('if (x) {   \n  go();\n}\n', [{ path: 'x', search: 'if (x) {\n  go();', replace: 'if (y) {\n  go();' }]);
  assert.equal(r.text, 'if (y) {\n  go();\n}\n');
});

test('skips code that is missing or appears twice', () => {
  const r = applyEdits('a\na\n', [
    { path: 'x', search: 'a', replace: 'b' },
    { path: 'x', search: 'zzz', replace: 'b' },
  ]);
  assert.equal(r.text, 'a\na\n');
  assert.equal(r.applied, 0);
  assert.match(r.failed[0], /more than once \(change 1\)/);
  assert.match(r.failed[1], /not found.*\(change 2\)/);
});

test('creates a new file but never overwrites one with content', () => {
  assert.equal(applyEdits(undefined, [{ path: 'n', search: '', replace: 'hi' }]).text, 'hi\n');
  const r = applyEdits('old\n', [{ path: 'n', search: '', replace: 'hi' }]);
  assert.equal(r.text, 'old\n');
  assert.match(r.failed[0], /already exists/);
});

test('a missing file with a SEARCH part is refused', () => {
  const r = applyEdits(undefined, [{ path: 'n', search: 'a', replace: 'b' }]);
  assert.equal(r.applied, 0);
  assert.match(r.failed[0], /does not exist/);
});

test('paths outside the folder, in .git, or secrets are refused', () => {
  const secret = (p: string) => /\.env$/.test(p);
  assert.equal(unsafePath('src/a.ts', secret), undefined);
  assert.match(unsafePath('../a.ts', secret)!, /not inside/);
  assert.match(unsafePath('C:/x/a.ts', secret)!, /not inside/);
  assert.match(unsafePath('/etc/passwd', secret)!, /not inside/);
  assert.match(unsafePath('.git/config', secret)!, /\.git/);
  assert.match(unsafePath('app/.env', secret)!, /secrets/);
});

test('counts added and removed lines', () => {
  assert.deepEqual(lineStats('a\nb\nc', 'a\nB\nc\nd'), { added: 2, removed: 1 });
  assert.deepEqual(lineStats('', 'x\ny'), { added: 2, removed: 0 });
});

test('groups edits by file in order', () => {
  const g = groupByFile([
    { path: 'a', search: '1', replace: '2' },
    { path: 'b', search: '1', replace: '2' },
    { path: 'a', search: '3', replace: '4' },
  ]);
  assert.deepEqual([...g.keys()], ['a', 'b']);
  assert.equal(g.get('a')!.length, 2);
});

test('reads unified diffs (--- / +++ / @@) as edits', () => {
  const diff = [
    'Here is the fix.',
    '```diff',
    '--- a/src/math.js',
    '+++ b/src/math.js',
    '@@ -1,3 +1,3 @@',
    ' function add(a, b) {',
    '-  return a - b;',
    '+  return a + b;',
    ' }',
    '```',
  ].join('\n');
  const { edits } = parseFileEdits(diff);
  assert.deepEqual(edits, [
    { path: 'src/math.js', search: 'function add(a, b) {\n  return a - b;\n}', replace: 'function add(a, b) {\n  return a + b;\n}' },
  ]);
  assert.equal(applyEdits('function add(a, b) {\n  return a - b;\n}\n', edits).text, 'function add(a, b) {\n  return a + b;\n}\n');
});

test('a diff without a usable +++ path takes the FILE line before it', () => {
  const diff = 'File: index.html\n--- a // current lines\n+++ b // add lines\n@@\n-<p>Old</p>\n+<p>New</p>\n';
  assert.deepEqual(parseFileEdits(diff).edits, [{ path: 'index.html', search: '<p>Old</p>', replace: '<p>New</p>' }]);
});

test('a diff from /dev/null creates a file', () => {
  const diff = '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n';
  assert.deepEqual(parseFileEdits(diff).edits, [{ path: 'new.txt', search: '', replace: 'hello\nworld' }]);
});
