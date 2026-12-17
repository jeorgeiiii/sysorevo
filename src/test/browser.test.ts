import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { chromeCandidates, findChrome, isWebUrl } from '../browser';
import { PROVIDERS } from '../providers';

test('finds Chrome in the usual Windows folders', () => {
  const env = { PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
  assert.deepEqual(chromeCandidates('win32', env), [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
  ]);
  const perUser = 'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(findChrome('win32', env, (p) => p === perUser), perUser);
  assert.equal(findChrome('win32', env, () => false), undefined);
});

test('has Chrome locations for Mac and Linux too', () => {
  assert.match(chromeCandidates('darwin', {})[0], /Google Chrome\.app/);
  assert.ok(chromeCandidates('linux', {}).includes('/usr/bin/google-chrome'));
});

test('only web addresses are opened', () => {
  assert.equal(isWebUrl('https://build.nvidia.com'), true);
  assert.equal(isWebUrl('file:///C:/Windows/system32/cmd.exe'), false);
  assert.equal(isWebUrl('javascript:alert(1)'), false);
  assert.equal(isWebUrl('not a url'), false);
});

test('every key page is a web address', () => {
  for (const p of PROVIDERS) if (p.keyUrl) assert.ok(isWebUrl(p.keyUrl) && p.keyUrl.startsWith('https://'), p.id);
});
