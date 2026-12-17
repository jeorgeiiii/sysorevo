// Runs inside VS Code's extension host, against the real extension code.
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AiCoderApi } from '../extension';

const MOCK = process.env.MOCK_URL!;
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || '';
const WORKSPACE = process.env.WORKSPACE!;

const fake = (model: string, baseUrl = MOCK) => ({ provider: 'custom', model, baseUrl });

// ---- a stand-in for the chat panel's webview --------------------------------

let posted: any[] = [];
let handler: (m: any) => Promise<void> = async () => undefined;

const fakeView: any = {
  webview: {
    options: {},
    html: '',
    cspSource: 'vscode-webview:',
    asWebviewUri: (u: vscode.Uri) => u,
    postMessage: async (m: any) => {
      posted.push(m);
      return true;
    },
    onDidReceiveMessage: (cb: any) => {
      handler = cb;
      return { dispose() {} };
    },
  },
};

async function setModels(models: object[], autoSwitch = true): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('aiCoder');
  await cfg.update('models', models, vscode.ConfigurationTarget.Global);
  await cfg.update('autoSwitch', autoSwitch, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('aiCoder.newChat');
}

/** Sends a chat message and returns everything the panel was told while answering. */
async function chat(text: string, includeSelection = false): Promise<{ msgs: any[]; reply: string; by?: string; switches: string[]; errors: string[] }> {
  const start = posted.length;
  await handler({ type: 'send', text, includeSelection });
  const msgs = posted.slice(start);
  return {
    msgs,
    reply: msgs.filter((m) => m.type === 'token').map((m) => m.text).join(''),
    by: msgs.find((m) => m.type === 'answeredBy')?.text,
    switches: msgs.filter((m) => m.type === 'switch').map((m) => m.text),
    errors: msgs.filter((m) => m.type === 'error').map((m) => m.message),
  };
}

const lastStatus = () => [...posted].reverse().find((m) => m.type === 'status');

async function openAndSelect(name: string, content: string): Promise<void> {
  const file = path.join(WORKSPACE, name);
  fs.writeFileSync(file, content);
  const doc = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(doc);
  editor.selection = new vscode.Selection(0, 0, doc.lineCount, 0);
}

/** The extension, once the first test has started it. */
let api: AiCoderApi;

// ---- a stand-in for the Models panel ------------------------------------------

let mPosted: any[] = [];
let mHandler: (m: any) => Promise<void> = async () => undefined;
const fakeModelsView: any = {
  webview: {
    options: {},
    html: '',
    cspSource: 'vscode-webview:',
    asWebviewUri: (u: vscode.Uri) => u,
    postMessage: async (m: any) => {
      mPosted.push(m);
      return true;
    },
    onDidReceiveMessage: (cb: any) => {
      mHandler = cb;
      return { dispose() {} };
    },
  },
};

/** Sends a message from the Models panel; returns what the extension told it back. */
async function panel(msg: any): Promise<any[]> {
  const start = mPosted.length;
  await mHandler(msg);
  return mPosted.slice(start);
}
const last = (msgs: any[], type: string) => [...msgs].reverse().find((m) => m.type === type);
const savedModels = () => vscode.workspace.getConfiguration('aiCoder').get<any[]>('models', []);

// ---- the tests ---------------------------------------------------------------

const tests: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

test('the extension activates and registers its commands', async () => {
  const ext = vscode.extensions.getExtension('local.ai-coder');
  assert.ok(ext, 'extension not found');
  api = (await ext!.activate()) as AiCoderApi;
  // The extension starts when VS Code finishes loading, and VS Code may later hand it the
  // real chat panel. Keep the stand-in: ignore any other view.
  const resolve = api.provider.resolveWebviewView.bind(api.provider);
  api.provider.resolveWebviewView = (view: any) => {
    if (view === fakeView) resolve(view);
  };
  api.provider.resolveWebviewView(fakeView);
  const resolveModels = api.models.resolveWebviewView.bind(api.models);
  api.models.resolveWebviewView = (view: any) => {
    if (view === fakeModelsView) resolveModels(view);
  };
  api.models.resolveWebviewView(fakeModelsView);
  await mHandler({ type: 'ready' });
  assert.match(fakeView.webview.html, /Content-Security-Policy/);
  assert.match(fakeView.webview.html, /id="modelPick"/);
  const all = await vscode.commands.getCommands(true);
  for (const c of ['setupModels', 'addModel', 'editModels', 'setApiKey', 'clearApiKey', 'newChat']) {
    assert.ok(all.includes(`aiCoder.${c}`), `missing command aiCoder.${c}`);
  }
});

test('the panel lists the model order and "Auto switch"', async () => {
  await setModels([fake('fake-limit'), fake('fake-credit'), fake('fake-small'), fake('fake-ok')]);
  await handler({ type: 'ready' });
  const s = lastStatus();
  assert.equal(s.options.length, 4);
  assert.equal(s.selected, 'auto');
  assert.match(s.options[0].label, /^1\. fake-limit/);
});

test('auto switch: rate limit → no credit → answer from the 3rd model', async () => {
  const r = await chat('hello');
  assert.deepEqual(r.errors, []);
  assert.equal(r.switches.length, 2, r.switches.join('\n'));
  assert.match(r.switches[0], /fake-limit .*fake-credit[^:]*: it hit its usage limit/);
  assert.match(r.switches[1], /fake-credit .*fake-small[^:]*: out of credit/);
  assert.match(r.by!, /fake-small/);
  assert.match(r.reply, /I am \*\*fake-small\*\*/);
});

test('auto switch: chat too long for fake-small → fake-ok, and it stays skipped', async () => {
  const r = await chat('x'.repeat(1000));
  assert.ok(r.switches.some((s) => /fake-small .*fake-ok[^:]*: the chat is longer than its context window/.test(s)), r.switches.join('\n'));
  assert.match(r.by!, /fake-ok/);
  const r2 = await chat('and again');
  assert.match(r2.by!, /fake-ok/);
});

test('the conversation is remembered between messages', async () => {
  const r = await chat('count please');
  // system prompt + 3 earlier exchanges (6 messages) + this one = 8
  assert.match(r.reply, /This chat has 8 messages/);
});

test('New Chat clears the history and the too-small memory', async () => {
  await vscode.commands.executeCommand('aiCoder.newChat');
  assert.ok(posted.some((m) => m.type === 'cleared'));
  const r = await chat('fresh start');
  assert.match(r.by!, /fake-small/);
  assert.match(r.reply, /This chat has 2 messages/);
});

test('picking one model in the panel turns auto switch off and uses only that one', async () => {
  const id = lastStatus().options[3].id; // fake-ok
  await handler({ type: 'select', value: id });
  assert.equal(vscode.workspace.getConfiguration('aiCoder').get('autoSwitch'), false);
  const r = await chat('hi');
  assert.deepEqual(r.switches, []);
  assert.match(r.by!, /fake-ok/);
});

test('with auto switch off, a limit shows an error instead of switching', async () => {
  await handler({ type: 'select', value: lastStatus().options[0].id }); // fake-limit
  const r = await chat('hi');
  assert.deepEqual(r.switches, []);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /No model could take this request[\s\S]*429/);
});

test('picking "Auto switch" turns it back on', async () => {
  await handler({ type: 'select', value: 'auto' });
  assert.equal(vscode.workspace.getConfiguration('aiCoder').get('autoSwitch'), true);
  assert.equal(lastStatus().selected, 'auto');
});

test('a provider with no API key is skipped (Claude → next model)', async () => {
  await setModels([{ provider: 'anthropic', model: 'claude-haiku-5-5' }, fake('fake-ok')]);
  const r = await chat('hi');
  assert.equal(r.switches.length, 1);
  assert.match(r.switches[0], /claude-haiku-5-5 .*fake-ok[^:]*: its API key is missing/);
  assert.match(r.by!, /fake-ok/);
});

test('a provider that is offline is skipped', async () => {
  await setModels([fake('fake-ok', 'http://localhost:1/v1'), fake('fake-ok')]);
  const r = await chat('hi');
  assert.equal(r.switches.length, 1, JSON.stringify(r.msgs));
  assert.match(r.switches[0], /overloaded or unavailable/);
  assert.deepEqual(r.errors, []);
});

test('broken entries in the settings are reported, not fatal', async () => {
  await setModels([{ provider: 'nope', model: 'x' }, fake('fake-ok')]);
  const s = lastStatus();
  assert.equal(s.options.length, 1);
  assert.match(s.problems.join(' '), /Unknown provider/);
  const r = await chat('hi');
  assert.match(r.by!, /fake-ok/);
});

test('"Include selection" sends the selected code', async () => {
  await setModels([fake('fake-ok')]);
  await openAndSelect('sample.js', 'function add(a, b) {\n  return a + b;\n}\n');
  const r = await chat('explain this', true);
  const user = r.msgs.find((m) => m.type === 'user').text;
  assert.match(user, /Selected code from sample\.js \(lines 1-3\)/);
  assert.match(user, /```javascript\nfunction add/);
  assert.match(user, /explain this$/);
});

test('a selection in a .env file is never sent', async () => {
  await openAndSelect('.env', 'API_KEY=secret123\n');
  const r = await chat('what is this', true);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /secrets file/);
  assert.ok(!r.msgs.some((m) => m.type === 'start'), 'it should not have called a model');
  assert.ok(!JSON.stringify(r.msgs).includes('secret123'));
});

test('Stop ends a reply early without an error', async () => {
  await setModels([fake('fake-slow')]);
  const start = posted.length;
  const sending = handler({ type: 'send', text: 'tell me a story', includeSelection: false });
  for (let i = 0; i < 100 && !posted.slice(start).some((m) => m.type === 'token'); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await handler({ type: 'stop' });
  await sending;
  const msgs = posted.slice(start);
  assert.ok(msgs.some((m) => m.type === 'done'));
  assert.ok(!msgs.some((m) => m.type === 'error'), JSON.stringify(msgs.filter((m) => m.type === 'error')));
  const words = msgs.filter((m) => m.type === 'token').length;
  assert.ok(words > 0 && words < 20, `expected a partial reply, got ${words} words`);
});

test('each reply shows its tokens and cost; the panel and status bar add them up', async () => {
  await setModels([{ ...fake('fake-ok'), price: { input: 1000, output: 1000 } }]);
  const r = await chat('what does this cost?');
  // The mock reports token counts, so no ≈, and a price is set, so a dollar figure.
  assert.match(r.by!, /fake-ok · localhost · \d+ in · \d+ out · \$\d/, r.by);
  assert.doesNotMatch(r.by!, /≈/);
  assert.match(lastStatus().costs, /^This chat: \$\d[\d.]* · Month: \$\d/);
});

test('a model on this PC is free unless you give it a price', async () => {
  await setModels([fake('fake-ok')]);
  const r = await chat('and this one?');
  assert.match(r.by!, / · \$0$/, r.by);
});

test('Models panel: "Set Up Models" opens it in the sidebar at step 1', async () => {
  await setModels([]);
  assert.match(fakeModelsView.webview.html, /models\.js/);
  const start = mPosted.length;
  await vscode.commands.executeCommand('aiCoder.setupModels');
  const msgs = mPosted.slice(start);
  const st = last(msgs, 'state');
  assert.ok(st, 'no state sent');
  assert.deepEqual(st.order, []);
  assert.ok(st.providers.some((p: any) => p.id === 'groq'));
  // Straight to step 1, so it's clear something opened.
  assert.equal(last(msgs, 'go').screen, 'providers');
});

test('Models panel: "Other" asks for an address first, then lists its models with categories', async () => {
  const ask = last(await panel({ type: 'openProvider', provider: 'custom' }), 'models');
  assert.equal(ask.askBaseUrl, true);
  const list = last(await panel({ type: 'openProvider', provider: 'custom', baseUrl: MOCK }), 'models');
  assert.ok(!list.loading);
  const ids = list.others.map((o: any) => o.id);
  assert.ok(ids.includes('fake-ok'), ids.join(','));
});

test('Models panel: add a main model, then a backup (auto switch turns on)', async () => {
  await vscode.workspace.getConfiguration('aiCoder').update('autoSwitch', false, vscode.ConfigurationTarget.Global);
  let msgs = await panel({ type: 'addModel', provider: 'custom', baseUrl: MOCK, model: 'fake-ok', where: 'main' });
  assert.deepEqual(savedModels().map((e) => e.model), ['fake-ok']);
  assert.equal(last(msgs, 'go').screen, 'home');
  assert.match(last(msgs, 'notice').text, /model 1 of 1/);
  msgs = await panel({ type: 'addModel', provider: 'custom', baseUrl: MOCK, model: 'fake-slow', where: 'backup' });
  assert.deepEqual(savedModels().map((e) => e.model), ['fake-ok', 'fake-slow']);
  assert.equal(vscode.workspace.getConfiguration('aiCoder').get('autoSwitch'), true);
  assert.equal(last(msgs, 'state').order[1].model, 'fake-slow');
});

test('Models panel: move a model up, and remove one', async () => {
  await panel({ type: 'move', index: 1, by: -1 });
  assert.deepEqual(savedModels().map((e) => e.model), ['fake-slow', 'fake-ok']);
  await panel({ type: 'move', index: 0, by: -1 }); // already first: no change
  assert.deepEqual(savedModels().map((e) => e.model), ['fake-slow', 'fake-ok']);
  await panel({ type: 'remove', index: 0 });
  assert.deepEqual(savedModels().map((e) => e.model), ['fake-ok']);
});

test('Models panel: a request made before the page loaded is done once it is ready', async () => {
  const m: any = api.models;
  m.ready = false;
  await vscode.commands.executeCommand('aiCoder.pasteKey');
  const msgs = await panel({ type: 'ready' });
  assert.equal(last(msgs, 'go')?.screen, 'paste', JSON.stringify(msgs.map((x) => x.type)));
});

test('Models panel: a pasted key is recognised, and a wrong-provider key is caught before saving', async () => {
  const g = last(await panel({ type: 'guessKey', key: 'gsk_' + 'C'.repeat(52) }), 'guess');
  assert.equal(g.sure, true);
  assert.equal(g.providers[0].id, 'groq');
  assert.ok(!g.masked.includes('CCCCCC'), 'the key must not be echoed back');
  const p = last(await panel({ type: 'saveKey', provider: 'openai', key: 'gsk_' + 'C'.repeat(52) }), 'keyProblem');
  assert.match(p.text, /Groq key/);
  assert.equal(p.suggest.id, 'groq');
});

test('Costs screen: "Show Costs" opens it in the sidebar, with each model\'s spending', async () => {
  await setModels([{ ...fake('fake-ok'), price: { input: 1000, output: 1000 } }]);
  await chat('what does this cost?');
  const start = mPosted.length;
  await vscode.commands.executeCommand('aiCoder.showCosts');
  const msgs = mPosted.slice(start);
  assert.equal(last(msgs, 'go')?.screen, 'costs');
  const c = last(msgs, 'state').costs;
  const row = c.rows.find((r: any) => /fake-ok/.test(r.model));
  assert.ok(row, JSON.stringify(c.rows));
  assert.ok(row.requests >= 1);
  assert.match(row.cost, /^\$\d/);
  assert.match(c.total, /^\$\d/);
});

test('Costs screen: set your own price, then go back to the built-in one', async () => {
  await setModels([fake('fake-ok')]);
  await panel({ type: 'setPrice', index: 0, input: 0.5, output: 1.5 });
  assert.deepEqual(savedModels()[0].price, { input: 0.5, output: 1.5 });
  let st = last(await panel({ type: 'ready' }), 'state');
  assert.match(st.order[0].price, /\$0\.5 in \/ \$1\.5 out per 1M tokens \(your price\)/);
  const bad = last(await panel({ type: 'setPrice', index: 0, input: -1, output: 1 }), 'notice');
  assert.equal(bad.kind, 'error');
  assert.deepEqual(savedModels()[0].price, { input: 0.5, output: 1.5 }, 'a negative price must not be saved');
  await panel({ type: 'clearPrice', index: 0 });
  assert.equal(savedModels()[0].price, undefined);
  st = last(await panel({ type: 'ready' }), 'state');
  assert.match(st.order[0].price, /free \(runs on this PC\)/);
});

test('Costs screen: reset clears this month\'s totals', async () => {
  const msgs = await panel({ type: 'resetCosts' });
  assert.match(last(msgs, 'notice').text, /reset/);
  const c = last(msgs, 'state').costs;
  assert.deepEqual(c.rows, []);
  assert.equal(c.total, '$0');
  assert.match(lastStatus().costs, /Month: \$0$/);
});

test('Models panel: with a broken entry in the settings, buttons act on the right model', async () => {
  await setModels([{ provider: 'nope', model: 'broken' }, fake('fake-ok'), fake('fake-slow')]);
  const st = last(await panel({ type: 'ready' }), 'state');
  assert.deepEqual(st.order.map((o: any) => [o.model, o.index]), [['fake-ok', 1], ['fake-slow', 2]]);
  await panel({ type: 'setPrice', index: st.order[1].index, input: 2, output: 3 });
  assert.equal(savedModels()[2].model, 'fake-slow');
  assert.deepEqual(savedModels()[2].price, { input: 2, output: 3 });
  assert.equal(savedModels()[1].price, undefined, 'fake-ok must be untouched');
  await panel({ type: 'remove', index: st.order[0].index });
  assert.deepEqual(savedModels().map((e) => e.model), ['broken', 'fake-slow']);
});

test('API keys screen: "Set API Key" opens it; save, stay on it, then remove', async () => {
  await setModels([{ provider: 'custom', model: 'fake-ok', baseUrl: 'https://remote.example/v1' }]);
  const start = mPosted.length;
  await vscode.commands.executeCommand('aiCoder.setApiKey');
  let msgs = mPosted.slice(start);
  assert.equal(last(msgs, 'go')?.screen, 'keys');
  let st = last(msgs, 'state');
  assert.deepEqual(st.customKeys, [{ baseUrl: 'https://remote.example/v1', hasKey: false }]);
  assert.ok(st.providers.find((p: any) => p.id === 'groq').keyUrl, 'key page link for Groq');

  msgs = await panel({ type: 'saveKey', provider: 'custom', baseUrl: 'https://remote.example/v1', key: 'test-key-123', stay: true });
  assert.match(last(msgs, 'notice').text, /key saved/);
  assert.ok(!msgs.some((m) => m.type === 'models'), 'saving from the keys screen must not jump to a model list');
  assert.equal(last(msgs, 'state').customKeys[0].hasKey, true);
  assert.ok(!JSON.stringify(msgs).includes('test-key-123'), 'the key must never be sent back to the page');

  msgs = await panel({ type: 'removeKey', provider: 'custom', baseUrl: 'https://remote.example/v1' });
  assert.match(last(msgs, 'notice').text, /key removed/);
  assert.equal(last(msgs, 'state').customKeys[0].hasKey, false);
});

test('API keys screen: a key for the wrong provider is caught there too', async () => {
  const msgs = await panel({ type: 'saveKey', provider: 'openai', key: 'gsk_' + 'D'.repeat(52), stay: true });
  const p = last(msgs, 'keyProblem');
  assert.equal(p.suggest.id, 'groq');
  assert.ok(!msgs.some((m) => m.type === 'notice' && m.kind === 'ok'), 'nothing saved');
});

/** Waits until the chat panel has been told something of this type, after `start`. */
async function waitFor(type: string, start: number, ms = 5000): Promise<any> {
  for (let t = 0; t < ms; t += 50) {
    const hit = posted.slice(start).find((m) => m.type === type);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`the chat panel was never sent "${type}"`);
}

test('Edit with AI asks in the chat panel (no pop-up); Cancel stops it', async () => {
  await setModels([fake('fake-ok')]);
  await openAndSelect('edit-me.js', 'function sub(a, b) {\n  return a - b;\n}\n');
  const start = posted.length;
  const running = vscode.commands.executeCommand('aiCoder.edit');
  const ask = await waitFor('editAsk', start);
  assert.match(ask.question, /lines 1-3 of edit-me\.js/);
  await handler({ type: 'editCancel' });
  await running; // returns: nothing to do
  assert.ok(posted.slice(start).some((m) => m.type === 'editDone'));
  assert.match(fs.readFileSync(path.join(WORKSPACE, 'edit-me.js'), 'utf8'), /a - b/, 'file untouched');
});

test('Edit with AI: the answer typed in the chat panel produces a change you can apply', async () => {
  await openAndSelect('edit-me.js', 'function sub(a, b) {\n  return a - b;\n}\n');
  const start = posted.length;
  void vscode.commands.executeCommand('aiCoder.edit'); // waits on the Apply/Reject notification: don't await
  await waitFor('editAsk', start);
  await handler({ type: 'editInstruction', text: 'make it add instead' });
  // The side-by-side change opens; apply it.
  for (let t = 0; t < 8000; t += 100) {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && input.modified.scheme === 'aicoder-proposal') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await vscode.commands.executeCommand('aiCoder.applyProposal');
  const doc = vscode.workspace.textDocuments.find((d) => d.fileName.endsWith('edit-me.js'))!;
  assert.match(doc.getText(), /return a \+ b;/, doc.getText());
});

test('"Include project" sends the folder\'s code files and VS Code\'s Problems, never secrets or dependencies', async () => {
  await setModels([fake('fake-echo')]);
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(WORKSPACE, rel)), { recursive: true });
    fs.writeFileSync(path.join(WORKSPACE, rel), text);
  };
  put('src/expenses.js', 'function total(items) {\n  return items.reduce((s, i) => s - i.amount, 0);\n}\n');
  put('node_modules/lib/index.js', 'DEPENDENCY_CODE_MUST_NOT_BE_SENT');
  put('.env', 'API_KEY=SECRET_MUST_NOT_BE_SENT');
  put('package-lock.json', '{"LOCKFILE_MUST_NOT_BE_SENT":1}');
  put('logs/ignored-by-git.txt', 'GITIGNORED_MUST_NOT_BE_SENT');
  put('.gitignore', 'logs/\n');
  // A problem as a language tool would report it.
  const diags = vscode.languages.createDiagnosticCollection('uat');
  diags.set(vscode.Uri.file(path.join(WORKSPACE, 'src/expenses.js')), [
    new vscode.Diagnostic(new vscode.Range(1, 38, 1, 39), 'Suspicious subtraction in a total', vscode.DiagnosticSeverity.Error),
  ]);
  try {
    const start = posted.length;
    await handler({ type: 'send', text: 'find the errors', includeSelection: false, includeProject: true });
    const msgs = posted.slice(start);
    const reply = msgs.filter((m) => m.type === 'token').map((m) => m.text).join('');
    const note = msgs.find((m) => m.type === 'switch' && /^Project: sent/.test(m.text));
    assert.ok(note, 'a note says what was sent: ' + JSON.stringify(msgs.map((m) => m.type)));
    assert.match(note.text, /skipped \d+: .*secret/);
    assert.match(reply, /--- src\/expenses\.js ---/);
    assert.match(reply, /s - i\.amount/);
    assert.match(reply, /src\/expenses\.js:2:39 error: Suspicious subtraction in a total/);
    assert.match(reply, /=== The user's message ===\nfind the errors/);
    for (const banned of ['DEPENDENCY_CODE', 'SECRET_MUST', 'LOCKFILE_MUST', 'GITIGNORED_MUST']) {
      assert.ok(!reply.includes(banned), `${banned} was sent`);
    }
    assert.match(reply, /never write tool calls/, 'the model is told it has no tools');
    // The chat shows only what you typed, and the history doesn't keep the project.
    assert.equal(msgs.find((m) => m.type === 'user').text, 'find the errors');
    const again = await chat('and now?');
    assert.ok(!again.reply.includes('--- src/expenses.js ---'), 'the next message without the box ticked sends no files');
  } finally {
    diags.dispose();
  }
});

test('"@" list: the project\'s files, without secrets, dependencies or generated files', async () => {
  const start = posted.length;
  await handler({ type: 'listFiles' });
  const files: string[] = posted.slice(start).find((m) => m.type === 'files').files;
  assert.ok(files.includes('src/expenses.js'), files.join(', '));
  for (const banned of ['.env', 'node_modules/lib/index.js', 'package-lock.json', 'logs/ignored-by-git.txt']) {
    assert.ok(!files.includes(banned), `${banned} must not be listed`);
  }
});

test('"@file" attaches that file, keeps it for follow-ups, and refuses secrets', async () => {
  await setModels([fake('fake-echo')]);
  const r = await chat('what is wrong in @src/expenses.js? also read @.env and @nope.js');
  const note = r.msgs.find((m) => m.type === 'switch' && /^Attached/.test(m.text));
  assert.ok(note, JSON.stringify(r.msgs.filter((m) => m.type === 'switch')));
  assert.match(note.text, /Attached @src\/expenses\.js \(≈\d+ tokens\)/);
  assert.match(note.text, /not attached: @\.env \(secret\), @nope\.js \(not found\)/);
  assert.match(r.reply, /--- src\/expenses\.js ---\n```javascript\nfunction total/);
  assert.ok(!r.reply.includes('SECRET_MUST_NOT_BE_SENT'), '.env content was sent');
  assert.equal(r.msgs.find((m) => m.type === 'user').text, 'what is wrong in @src/expenses.js? also read @.env and @nope.js');
  // A file name alone works when only one file has it.
  const byName = await chat('and @expenses.js');
  assert.match(byName.msgs.find((m) => m.type === 'switch').text, /Attached @src\/expenses\.js/);
  // Follow-ups keep the file: it is in the history the model is sent.
  const later = await chat('thanks');
  assert.match(later.reply, /This chat has|SYSTEM:/);
  const hist = (api.provider as any).history as { content: string }[];
  assert.ok(hist.some((h) => h.content.includes('--- src/expenses.js ---')), 'the mentioned file stays in the history');
});

test('a reloaded chat page (e.g. after moving sides) gets the whole conversation back', async () => {
  await setModels([fake('fake-limit'), fake('fake-ok')]);
  await chat('first question');
  const start = posted.length;
  await handler({ type: 'ready' }); // what a freshly loaded page says
  const r = posted.slice(start).find((m) => m.type === 'restore');
  assert.ok(r, 'no restore sent');
  const kinds = r.items.map((i: any) => i.kind);
  assert.deepEqual(kinds, ['user', 'note', 'assistant'], JSON.stringify(r.items.map((i: any) => [i.kind, i.text.slice(0, 40)])));
  assert.equal(r.items[0].text, 'first question');
  assert.match(r.items[1].text, /Switched from fake-limit/);
  assert.match(r.items[2].text, /I am \*\*fake-ok\*\*/);
  assert.match(r.items[2].by, /fake-ok · localhost · \d+ in/);
  assert.equal(r.streaming, false);
  // New Chat empties it: nothing to restore.
  await vscode.commands.executeCommand('aiCoder.newChat');
  const s2 = posted.length;
  await handler({ type: 'ready' });
  assert.ok(!posted.slice(s2).some((m) => m.type === 'restore'));
});

test('Check models: "AI Coder: Check Models" opens it; a run tests every model with its saved key', async () => {
  await setModels([fake('fake-ok'), fake('fake-small')]);
  const start = mPosted.length;
  await vscode.commands.executeCommand('aiCoder.checkModels');
  assert.equal(last(mPosted.slice(start), 'go')?.screen, 'check');
  const msgs = await panel({ type: 'runCheck' });
  assert.ok(msgs.some((m) => m.type === 'checkProgress' && /Model 1 of 2: fake-ok/.test(m.text)));
  const res = last(msgs, 'checkResults').models;
  assert.deepEqual(res.map((m: any) => m.model), ['fake-ok · localhost', 'fake-small · localhost']);
  const ok = res[0].results;
  assert.deepEqual(ok.filter((r: any) => !r.ok), [], JSON.stringify(ok));
  assert.deepEqual(ok.map((r: any) => r.check), ['Replies', 'Remembers (1/2)', 'Remembers (2/2)', 'Fix works', 'Bad model → switch', 'Price known']);
  // The check's requests count in Costs.
  assert.ok(last(msgs, 'state').costs.rows.some((r: any) => /fake-ok/.test(r.model)));
});

test('"Move to Other Side" moves the panels to the right and back', async () => {
  const before = (api.provider as any).context.globalState.get('aiCoder.side', 'left');
  await vscode.commands.executeCommand('aiCoder.moveSide');
  const after = (api.provider as any).context.globalState.get('aiCoder.side');
  assert.notEqual(after, before);
  await vscode.commands.executeCommand('aiCoder.moveSide');
  assert.equal((api.provider as any).context.globalState.get('aiCoder.side'), before);
});

if (OLLAMA_MODEL) {
  test(`real model: ${OLLAMA_MODEL} on Ollama answers`, async () => {
    await setModels([{ provider: 'ollama', model: OLLAMA_MODEL }]);
    const r = await chat('Reply with just the word PONG.');
    assert.deepEqual(r.errors, []);
    assert.ok(r.reply.trim().length > 0, 'empty reply');
    console.log(`      ${OLLAMA_MODEL} said: ${JSON.stringify(r.reply.trim().slice(0, 120))}`);
  });

  test(`real model: auto switch from a limited model to ${OLLAMA_MODEL}`, async () => {
    await setModels([fake('fake-limit'), { provider: 'ollama', model: OLLAMA_MODEL }]);
    const r = await chat('Write a one-line JavaScript function that adds two numbers.');
    assert.equal(r.switches.length, 1);
    assert.match(r.by!, new RegExp(OLLAMA_MODEL.replace(/[.:]/g, '\\$&')));
    assert.ok(r.reply.length > 0);
    console.log(`      ${OLLAMA_MODEL} said: ${JSON.stringify(r.reply.trim().slice(0, 160))}`);
  });
}

// ---- runner --------------------------------------------------------------------

export async function run(): Promise<void> {
  let failed = 0;
  for (const [name, fn] of tests) {
    const t = Date.now();
    try {
      await fn();
      console.log(`  ✔ ${name} (${Date.now() - t} ms)`);
    } catch (err: any) {
      failed++;
      console.log(`  ✖ ${name}\n      ${String(err?.message ?? err).split('\n').join('\n      ')}`);
    }
  }
  console.log(`\n  ${tests.length - failed} passed, ${failed} failed`);
  if (failed) throw new Error(`${failed} integration test(s) failed`);
}
