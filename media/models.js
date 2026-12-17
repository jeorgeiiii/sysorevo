// The Models panel in the sidebar. Builds everything with DOM calls (no innerHTML).
// Screens: home (your order) → providers → a provider's models. Every step has ← Back.
(function () {
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('screen');
  const notice = document.getElementById('notice');

  let state = { order: [], problems: [], autoSwitch: true, providers: [] };
  let models = null; // the last 'models' message
  let stack = ['home']; // screens, for Back
  let pendingKey = ''; // a pasted key waiting for its provider (never stored here for long)
  let guess = null; // what the pasted key looks like
  let keyProblem = null;
  let openItem = ''; // the model whose "add as…" buttons are showing
  let filter = '';
  let editingPrice = null; // settings index of the model whose price boxes are open
  let confirmReset = false; // "Reset" needs a second click
  let editingKey = null; // the key row whose box is open: "groq", or "custom@https://…"
  let confirmRemove = null; // the key row whose "Remove" was clicked once
  const pulls = {}; // Ollama downloads in progress: model name → progress text
  const checks = {}; // "can this PC run it?" results: model name → { level, text, needs, has }
  let local = null; // every model on this PC, by company (the 'localModels' message)
  let openLocal = ''; // "provider:model" whose add buttons show in Local models
  let fitInfo = null; // for the Ollama list: { gen, has, fits: {id: fit}, better: {id: size}, installed: [], done }
  let fitsOnly = false; // "Fits my PC": hide models too big for this PC

  const FIT_LABEL = { ok: '🟢 Full speed', slow: '🟡 Slow here', no: '🔴 Too big for this PC' };
  const gbText = (n) => (n >= 10 * 2 ** 30 ? Math.round(n / 2 ** 30) : Math.round((n / 2 ** 30) * 10) / 10) + ' GB';
  function fitBadge(f) {
    if (!f || !FIT_LABEL[f.level]) return null;
    return h('span', { cls: `badge fitbadge ${f.level}`, text: FIT_LABEL[f.level], title: [f.text, f.needs].filter(Boolean).join('\n') });
  }

  const send = (m) => vscode.postMessage(m);
  const screen = () => stack[stack.length - 1];

  // Draws a screen. Skips empty parts: replaceChildren(null) would print the word "null".
  const setScreen = (...parts) => root.replaceChildren(...parts.flat().filter(Boolean));

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k === 'cls' ? 'class' : k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid) el.append(kid);
    return el;
  }

  /** A Copy button: `get` gives the text when clicked; copied through VS Code's clipboard. */
  function copyButton(get, title, label = 'Copy') {
    const b = h('button', { type: 'button', title }, label);
    b.addEventListener('click', () => {
      send({ type: 'copy', text: get() });
      b.textContent = 'Copied';
      setTimeout(() => (b.textContent = label), 1200);
    });
    return b;
  }

  function go(name) {
    if (screen() !== name) stack.push(name);
    filter = '';
    openItem = '';
    render();
  }

  function back() {
    if (stack.length > 1) stack.pop();
    if (screen() !== 'models') keyProblem = null;
    filter = '';
    openItem = '';
    render();
  }

  function home() {
    stack = ['home'];
    render();
  }

  function showNotice(kind, text) {
    notice.className = kind;
    notice.textContent = text;
    notice.hidden = false;
    clearTimeout(showNotice.t);
    showNotice.t = setTimeout(() => (notice.hidden = true), kind === 'error' ? 8000 : 4000);
  }

  const backButton = () => h('button', { cls: 'back', onclick: back, title: 'Go back one step' }, '← Back');
  const stepTitle = (step, text) => h('div', { cls: 'title' }, h('span', { cls: 'step', text: step }), text);

  function search(placeholder) {
    const box = h('input', {
      type: 'search',
      cls: 'search',
      placeholder,
      value: filter,
      oninput: (e) => {
        filter = e.target.value;
        if (screen() === 'keys') {
          // The keys screen draws its list itself: redraw it, keeping the cursor in the box.
          const at = e.target.selectionStart;
          renderKeys();
          const again = root.querySelector('input[type=search]');
          if (again) setTimeout(() => again.setSelectionRange(at, at), 0);
        } else renderList();
      },
    });
    setTimeout(() => box.focus(), 0);
    return box;
  }

  const matches = (...texts) => {
    const q = filter.trim().toLowerCase();
    return !q || q.split(/\s+/).every((w) => texts.some((t) => (t || '').toLowerCase().includes(w)));
  };

  // ---- home: your model order --------------------------------------------------

  function renderHome() {
    const list = state.order.length
      ? h(
          'ol',
          { cls: 'order' },
          state.order.map((m, i) =>
            h(
              'li',
              {},
              h(
                'div',
                { cls: 'row' },
                h('div', { cls: 'grow' },
                  h('div', { cls: 'name', text: `${i === 0 ? '★ ' : ''}${m.model}` }),
                  h('div', { cls: 'sub', text: `${m.provider}${i === 0 ? ' · main model' : ` · backup ${i}`}` }),
                  m.tags ? h('div', { cls: 'tags', text: m.tags }) : null,
                  m.missingKey ? h('div', { cls: 'warn', text: `No ${m.provider} key saved yet` }) : null,
                ),
                h('div', { cls: 'tools' },
                  // m.index is its place in the settings, which can differ from i if some entries are broken.
                  h('button', { cls: 'icon', title: 'Move up', disabled: i === 0, onclick: () => send({ type: 'move', index: m.index, by: -1 }) }, '↑'),
                  h('button', { cls: 'icon', title: 'Move down', disabled: i === state.order.length - 1, onclick: () => send({ type: 'move', index: m.index, by: 1 }) }, '↓'),
                  h('button', { cls: 'icon', title: 'Remove', onclick: () => send({ type: 'remove', index: m.index }) }, '✕'),
                ),
              ),
            ),
          ),
        )
      : h('p', { cls: 'empty', text: 'No models yet. Add your main model first, then backups to switch to when it hits a limit.' });

    const auto = h('label', { cls: 'check' },
      h('input', { type: 'checkbox', checked: state.autoSwitch, onchange: (e) => send({ type: 'autoSwitch', on: e.target.checked }) }),
      ' Auto switch: when a model hits its limit, use the next one');

    const keyBox = h('input', { type: 'password', placeholder: 'Paste any API key…', cls: 'grow', value: pendingKey });
    const paste = h('form', {
      cls: 'paste',
      onsubmit: (e) => {
        e.preventDefault();
        pendingKey = keyBox.value.trim();
        if (pendingKey) send({ type: 'guessKey', key: pendingKey });
      },
    }, keyBox, h('button', { type: 'submit' }, 'Check'));

    const c = state.costs;
    setScreen(
      h('div', { cls: 'row' },
        h('div', { cls: 'title grow', text: 'Your models' }),
        h('button', { cls: 'link', title: 'Spending by model, and prices', onclick: () => go('costs') },
          c ? `💲 Costs: ${c.total}${c.unpriced ? '+?' : ''}` : '💲 Costs'),
        h('button', { cls: 'link', title: 'Save, replace or remove API keys', onclick: () => go('keys') }, '🔑 Keys'),
        h('button', { cls: 'link', title: 'Quick test of each model with your saved keys', onclick: () => go('check') }, '🧪 Check')),
      list,
      state.problems.length ? h('div', { cls: 'warn', text: '⚠ ' + state.problems.join('; ') }) : null,
      state.order.length > 1 ? auto : null,
      h('button', { cls: 'primary wide', onclick: () => go('providers') }, state.order.length ? '+ Add a model' : '+ Add your main model'),
      h('div', { cls: 'section' }, 'Have a key? AI Coder recognises the provider from it.'),
      paste,
      renderGuess(),
      renderLocal(),
    );
  }

  /** Every model on this PC, by company, each one ready to add. */
  function renderLocal() {
    const head = h('div', { cls: 'row section' },
      h('div', { cls: 'grow title', text: 'Local models (categorized)' }),
      h('button', { cls: 'link', title: 'Read the models on this PC again', onclick: () => { local = null; render(); send({ type: 'refreshLocal' }); } }, '↻ Refresh'));
    if (!local) return [head, h('p', { cls: 'empty', text: 'Looking for models on this PC…' })];
    const out = [head];
    const off = Object.entries(local.reachable).filter(([, on]) => !on).map(([id]) => (state.providers.find((p) => p.id === id) || { label: id }).label);
    if (!local.groups.length) {
      out.push(h('p', { cls: 'empty', text: 'No models on this PC yet. Install Ollama, then download one: it runs free and private.' }),
        h('button', { cls: 'primary', onclick: () => send({ type: 'openProvider', provider: 'ollama' }) }, 'Get local models (Ollama)'));
      return out;
    }
    for (const g of local.groups) {
      out.push(h('div', { cls: 'group', text: g.name }));
      for (const it of g.items) {
        const key = it.provider + ':' + it.id;
        const open = openLocal === key;
        out.push(h('div', { cls: 'item' + (open ? ' open' : '') },
          h('button', { cls: 'pick', onclick: () => { openLocal = open ? '' : key; render(); } },
            h('div', { cls: 'name' }, it.id,
              h('span', { cls: 'badge', text: it.providerLabel }),
              it.running ? h('span', { cls: 'badge ok', text: '● running', title: 'Loaded in memory now' }) : null,
              fitBadge(it.fit)),
            it.tags ? h('div', { cls: 'tags', text: it.tags }) : null),
          open ? addButtons(it.id, undefined, { provider: it.provider, hasOrder: state.order.length > 0 }) : null));
      }
    }
    if (off.length) out.push(h('p', { cls: 'empty', text: `${off.join(' and ')} not running, so its models aren't listed.` }));
    out.push(h('button', { cls: 'link', onclick: () => send({ type: 'openProvider', provider: 'ollama' }) }, '+ Download more local models'));
    return out;
  }

  function renderGuess() {
    if (!guess) return null;
    const use = (p) => {
      send({ type: 'saveKey', provider: p.id, key: pendingKey, force: true });
      pendingKey = '';
      guess = null;
    };
    if (guess.note) return h('div', { cls: 'warn box', text: guess.note });
    if (guess.sure) {
      const p = guess.providers[0];
      return h('div', { cls: 'box' },
        h('div', { text: `${guess.masked} is a ${p.label} key.` }),
        h('button', { cls: 'primary', onclick: () => use(p) }, `Use it for ${p.label}`),
        h('button', { onclick: () => go('providers') }, 'Another provider…'));
    }
    return h('div', { cls: 'box' },
      h('div', { text: guess.providers.length ? `${guess.masked} could be for:` : `AI Coder doesn't recognise ${guess.masked}. Which provider is it for?` }),
      guess.providers.map((p) => h('button', { onclick: () => use(p) }, p.label)),
      h('button', { onclick: () => go('providers') }, guess.providers.length ? 'Another provider…' : 'Choose provider…'));
  }

  // ---- step 1: providers -----------------------------------------------------------

  let listEl = null;

  function renderProviders() {
    const forKey = !!pendingKey;
    listEl = h('div', { cls: 'list' });
    setScreen(
      backButton(),
      stepTitle('Step 1 of 2', forKey ? 'Which provider is this key for?' : 'Choose a provider'),
      search('Search providers, e.g. "free", "claude", "qwen"'),
      listEl,
    );
    renderList();
  }

  function providerList() {
    const forKey = !!pendingKey;
    const rows = state.providers
      .filter((p) => !forKey || p.needsKey)
      .filter((p) => matches(p.label, p.detail, p.free ? 'free private local' : ''))
      .map((p) =>
        h('button', {
          cls: 'item',
          onclick: () => {
            if (forKey) {
              send({ type: 'saveKey', provider: p.id, key: pendingKey, force: true });
              pendingKey = '';
              guess = null;
            } else send({ type: 'openProvider', provider: p.id });
          },
        },
          h('div', { cls: 'name' }, p.label, p.hasKey ? h('span', { cls: 'badge ok', text: '✓ key saved' }) : p.free ? h('span', { cls: 'badge', text: 'free' }) : null),
          h('div', { cls: 'sub', text: p.detail })),
      );
    return rows.length ? rows : [h('p', { cls: 'empty', text: 'No provider matches.' })];
  }

  // ---- step 2: a provider's models -----------------------------------------------------

  function renderModels() {
    const m = models;
    if (!m) return back();
    const parts = [backButton(), stepTitle('Step 2 of 2', `Choose a ${m.label} model`)];

    if (m.askBaseUrl) {
      const url = h('input', { type: 'url', cls: 'grow', placeholder: 'https://api.example.com/v1', value: m.baseUrl || '' });
      parts.push(
        h('div', { cls: 'section' }, 'The provider\'s OpenAI-compatible address (the part before /chat/completions):'),
        h('form', { cls: 'paste', onsubmit: (e) => { e.preventDefault(); send({ type: 'openProvider', provider: m.provider, baseUrl: url.value.trim(), replace: m.replace }); } },
          url, h('button', { type: 'submit', cls: 'primary' }, 'Next')),
      );
      setScreen(...parts);
      return;
    }

    if (m.needsKey) parts.push(renderKey(m));
    if (m.loading) parts.push(h('p', { cls: 'empty', text: `Loading ${m.label} models…` }));
    if (m.warning) {
      parts.push(h('div', { cls: 'warn box' },
        h('div', { text: m.warning }),
        m.installUrl ? h('button', { cls: 'primary', onclick: () => send({ type: 'installPage', provider: m.provider }) }, `Get ${m.label.replace(/ \(on this PC\)$/, '')} ↗`) : null));
    }
    if (!m.loading) {
      parts.push(search('Filter: "coding", "docs", "writing", "math", "fast" or a name'));
      listEl = h('div', { cls: 'list' });
      parts.push(listEl);
      const typed = h('input', { cls: 'grow', placeholder: m.canPull ? 'Any name from ollama.com/library, e.g. mimo-v2.6:9b' : 'Or type a model name exactly' });
      parts.push(
        h('div', { cls: 'section' }, m.canPull ? 'Not listed? Download any Ollama model, or use one you have:' : 'Not listed?'),
        h('form', { cls: 'paste', onsubmit: (e) => { e.preventDefault(); if (typed.value.trim()) { openItem = '\u0000typed:' + typed.value.trim(); renderList(); } } },
          typed,
          m.canPull ? h('button', { type: 'button', onclick: () => { const id = typed.value.trim(); if (id) startPull(id); } }, 'Download') : null,
          h('button', { type: 'submit' }, 'Use')),
      );
    }
    setScreen(...parts);
    if (listEl) renderList();
  }

  function renderKey(m) {
    const box = h('input', { type: 'password', cls: 'grow', placeholder: m.hasKey ? 'Key saved. Paste a new one to replace it' : `Paste your ${m.label} API key` });
    const save = (force) => {
      const key = box.value.trim() || (keyProblem && keyProblem.key);
      if (!key) return;
      keyProblem = { key };
      send({ type: 'saveKey', provider: m.provider, baseUrl: m.baseUrl, key, force, replace: m.replace });
    };
    return h('div', { cls: 'keybox' + (m.hasKey ? ' done' : '') },
      h('div', { cls: 'sub' }, m.hasKey ? `✓ ${m.label} key saved` : `${m.label} needs an API key. It is kept in VS Code's secure storage.`),
      h('form', { cls: 'paste', onsubmit: (e) => { e.preventDefault(); save(false); } },
        box, h('button', { type: 'submit', cls: m.hasKey ? '' : 'primary' }, 'Save')),
      m.keyUrl && !m.hasKey ? h('button', { cls: 'link', onclick: () => send({ type: 'keyPage', provider: m.provider }) }, `Get a ${m.label} key ↗`) : null,
      keyProblem && keyProblem.text
        ? h('div', { cls: 'warn box' },
            h('div', { text: keyProblem.text }),
            keyProblem.suggest
              ? h('button', { cls: 'primary', onclick: () => { send({ type: 'saveKey', provider: keyProblem.suggest.id, key: keyProblem.key, force: true, replace: m.provider }); keyProblem = null; } }, `Use it for ${keyProblem.suggest.label}`)
              : null,
            h('button', { onclick: () => { save(true); keyProblem = null; } }, `Save for ${m.label} anyway`))
        : null,
    );
  }

  function startPull(id, force) {
    if (pulls[id] || (checks[id] && checks[id].level === 'checking')) return;
    checks[id] = { level: 'checking', text: 'Checking your PC…' };
    send({ type: 'pull', model: id, replace: models && models.replace, force: !!force });
    renderList();
  }

  /** Red: won't run. Yellow: slow or unknown. Green: fits. With what it needs and what this PC has. */
  function fitBox(id) {
    const c = checks[id];
    if (!c) return null;
    if (c.level === 'checking') return h('div', { cls: 'sub pullbar', text: c.text });
    const ask = c.level !== 'ok' && !pulls[id];
    return h('div', { cls: `fit ${c.level}` },
      h('div', { cls: 'fittext', text: (c.level === 'no' ? '✖ ' : c.level === 'ok' ? '✓ ' : '⚠ ') + c.text }),
      c.needs ? h('div', { cls: 'sub', text: c.needs }) : null,
      c.has ? h('div', { cls: 'sub', text: c.has }) : null,
      ask ? h('div', { cls: 'actions' },
        h('button', { onclick: () => { delete checks[id]; startPull(id, true); } }, 'Download anyway'),
        h('button', { onclick: () => { delete checks[id]; renderList(); } }, 'Cancel')) : null);
  }

  /** Download / PC check / progress / Cancel for a model Ollama doesn't have yet. */
  function pullBar(id) {
    if (pulls[id]) {
      return [fitBox(id), h('div', { cls: 'actions pullbar' },
        h('span', { cls: 'sub grow', text: pulls[id] }),
        h('button', { onclick: () => send({ type: 'cancelPull', model: id }) }, 'Cancel'))];
    }
    if (checks[id]) return fitBox(id);
    if (!models.canPull) return h('div', { cls: 'warn', text: `Not downloaded yet: load it in ${models.label} first` });
    return h('div', { cls: 'actions pullbar' },
      h('span', { cls: 'warn grow', text: 'Not downloaded yet' }),
      h('button', { cls: 'primary', title: 'Checks that your PC can run it first', onclick: () => startPull(id) }, 'Download'));
  }

  /** "Best size for your PC: qwen3.5:4b (2.5 GB, full speed)", with Download or Use. */
  function betterLine(id) {
    const b = fitInfo && fitInfo.better && fitInfo.better[id];
    if (!b) return null;
    const have = (fitInfo.installed || []).includes(b.id);
    const speed = b.level === 'ok' ? 'full speed' : 'runs, slowly';
    const text = b.kind === 'bigger'
      ? `Your PC can run a bigger size at full speed: ${b.id} (${gbText(b.size)})`
      : `Best size for your PC: ${b.id} (${gbText(b.size)}, ${speed})`;
    return h('div', { cls: 'actions pullbar better' },
      h('span', { cls: 'grow', text: '💡 ' + text }),
      have
        ? h('button', { onclick: () => { openItem = '\u0000typed:' + b.id; renderList(); } }, 'Use it')
        : h('button', { cls: b.kind === 'smaller' ? 'primary' : '', onclick: () => startPull(b.id) }, `Download ${b.id.split(':')[1] || ''}`));
  }

  function modelRow(id, tags, note, context, notInstalled) {
    const open = openItem === id;
    return h('div', { cls: 'item' + (open ? ' open' : '') },
      h('button', { cls: 'pick', onclick: () => { openItem = open ? '' : id; renderList(); } },
        h('div', { cls: 'name' }, id, fitBadge(fitInfo && fitInfo.fits && fitInfo.fits[id])),
        tags ? h('div', { cls: 'tags', text: tags }) : null,
        note ? h('div', { cls: 'sub', text: note }) : null),
      betterLine(id),
      notInstalled || pulls[id] || checks[id] ? pullBar(id) : null,
      open && !notInstalled ? addButtons(id, context) : null,
    );
  }

  function addButtons(id, context, ctx) {
    const m = ctx || models;
    const add = (where) => send({ type: 'addModel', provider: m.provider, baseUrl: m.baseUrl, model: id, context, where, replace: m.replace });
    if (!m.hasOrder) return h('div', { cls: 'actions' }, h('button', { cls: 'primary', onclick: () => add('main') }, 'Use as my main model'));
    return h('div', { cls: 'actions' },
      m.replaceLabel ? h('button', { cls: 'primary', onclick: () => add('replace') }, `Use instead of ${m.replaceLabel}`) : null,
      h('button', { cls: m.replaceLabel ? '' : 'primary', onclick: () => add('main') }, 'Make it my main model'),
      h('button', { onclick: () => add('backup') }, 'Add as a backup'),
    );
  }

  function modelList() {
    const m = models;
    const out = [];
    if (m.canPull) {
      out.push(h('div', { cls: 'pcline' },
        h('div', { cls: 'sub', text: fitInfo && fitInfo.has ? fitInfo.has : 'Reading this PC…' }),
        fitInfo && fitInfo.done ? null : h('div', { cls: 'sub', text: 'Checking which models fit your PC…' }),
        h('label', { cls: 'check' },
          h('input', { type: 'checkbox', checked: fitsOnly, onchange: (e) => { fitsOnly = e.target.checked; renderList(); } }),
          ' Fits my PC (hide 🔴 models with no size that fits)')));
    }
    const hidden = (id) => {
      if (!fitsOnly || !fitInfo || !fitInfo.fits) return false;
      const f = fitInfo.fits[id];
      return !!f && f.level === 'no' && !(fitInfo.better && fitInfo.better[id]);
    };
    if (openItem.startsWith('\u0000typed:')) {
      const id = openItem.slice(7);
      out.push(h('div', { cls: 'group', text: 'Typed' }), h('div', { cls: 'item open' }, h('div', { cls: 'name', text: id }), pulls[id] || checks[id] ? pullBar(id) : null, addButtons(id)));
    }
    for (const g of m.groups) {
      const items = g.items.filter((c) => matches(c.id, c.tags, c.note) && !hidden(c.id));
      if (!items.length) continue;
      out.push(h('div', { cls: 'group', text: g.name }));
      for (const c of items) out.push(modelRow(c.id, c.tags, c.note, c.context, c.notInstalled));
    }
    const others = m.others.filter((c) => matches(c.id, c.tags));
    if (others.length) {
      out.push(h('div', { cls: 'group', text: `${m.othersTitle} · ${others.length}` }));
      // Long live lists (OpenRouter has hundreds): show the first 200 matches.
      for (const c of others.slice(0, 200)) out.push(modelRow(c.id, c.tags));
      if (others.length > 200) out.push(h('p', { cls: 'empty', text: `…and ${others.length - 200} more. Type to narrow the list.` }));
    }
    return out.length ? out : [h('p', { cls: 'empty', text: filter ? 'No model matches.' : 'No models listed. Type a name below.' })];
  }

  function renderList() {
    if (!listEl) return;
    listEl.replaceChildren(...(screen() === 'providers' ? providerList() : modelList()));
  }

  // ---- costs: spending this month, and prices ------------------------------------

  function renderCosts() {
    const c = state.costs || { month: '', total: '$0', unpriced: 0, rows: [] };
    const spending = c.rows.length
      ? c.rows.map((r) =>
          h('div', { cls: 'item' },
            h('div', { cls: 'row' }, h('div', { cls: 'name grow', text: r.model }), h('div', { cls: 'name', text: r.cost + (r.unpriced ? ' +?' : '') })),
            h('div', { cls: 'sub', text: `${r.requests} request(s) · ${r.tokens} tokens` }),
            r.unpriced ? h('div', { cls: 'warn', text: `${r.unpriced} with no known price: not in the total` }) : null))
      : [h('p', { cls: 'empty', text: 'No requests yet this month.' })];

    const prices = state.order.length
      ? state.order.map((m) => {
          const open = editingPrice === m.index;
          const row = [
            h('div', { cls: 'name', text: m.model }),
            h('div', { cls: 'sub', text: m.price }),
          ];
          if (open) {
            const cur = m.ownPrice || {};
            const inBox = h('input', { type: 'number', min: '0', step: 'any', cls: 'grow', placeholder: 'input', value: cur.input ?? '' });
            const outBox = h('input', { type: 'number', min: '0', step: 'any', cls: 'grow', placeholder: 'output', value: cur.output ?? '' });
            row.push(
              h('div', { cls: 'sub', text: 'US$ per 1 million tokens, from the provider\'s pricing page. 0 = free.' }),
              h('form', {
                cls: 'paste',
                onsubmit: (e) => {
                  e.preventDefault();
                  if (inBox.value.trim() === '' || outBox.value.trim() === '') return showNotice('error', 'Enter both prices (0 for free).');
                  send({ type: 'setPrice', index: m.index, input: Number(inBox.value), output: Number(outBox.value) });
                  editingPrice = null;
                },
              }, h('span', { text: 'In $' }), inBox, h('span', { text: 'Out $' }), outBox),
              h('div', { cls: 'actions' },
                h('button', { cls: 'primary', onclick: () => inBox.form.requestSubmit() }, 'Save price'),
                h('button', { onclick: () => { editingPrice = null; render(); } }, 'Cancel')),
            );
            setTimeout(() => inBox.focus(), 0);
          } else {
            row.push(h('div', { cls: 'actions' },
              h('button', { onclick: () => { editingPrice = m.index; render(); } }, m.ownPrice ? 'Change my price' : 'Set my price'),
              m.ownPrice ? h('button', { onclick: () => send({ type: 'clearPrice', index: m.index }) }, 'Use built-in price') : null));
          }
          return h('div', { cls: 'item' + (open ? ' open' : '') }, row);
        })
      : [h('p', { cls: 'empty', text: 'Add a model first.' })];

    const reset = h('button', {
      cls: confirmReset ? 'primary' : '',
      onclick: () => {
        if (!confirmReset) {
          confirmReset = true;
          render();
          return;
        }
        confirmReset = false;
        send({ type: 'resetCosts' });
      },
    }, confirmReset ? 'Click again to reset the totals' : "Reset this month's totals");

    const costsText = () => [
      `AI Coder costs · ${c.month}`,
      `Spent this month: ${c.total}${c.unpriced ? ' +?' : ''}`,
      '',
      'Spending by model:',
      ...(c.rows.length ? c.rows.map((r) => `- ${r.model}: ${r.cost}${r.unpriced ? ' +?' : ''} (${r.requests} request(s), ${r.tokens} tokens)`) : ['- none yet']),
      '',
      'Prices:',
      ...state.order.map((m) => `- ${m.model}: ${m.price}`),
    ].join('\n');

    setScreen(
      backButton(),
      h('div', { cls: 'row' }, h('div', { cls: 'title grow', text: `Costs · ${c.month}` }), copyButton(costsText, 'Copy the costs as text')),
      h('div', { cls: 'row' }, h('div', { cls: 'grow', text: 'Spent this month' }), h('div', { cls: 'name', text: c.total + (c.unpriced ? ' +?' : '') })),
      c.unpriced ? h('div', { cls: 'warn', text: `${c.unpriced} request(s) had no known price, so they aren't in the total. Set a price below.` }) : null,
      h('div', { cls: 'list' }, h('div', { cls: 'group', text: 'Spending by model' }), spending),
      h('div', { cls: 'list' }, h('div', { cls: 'group', text: 'Prices' }), prices),
      h('div', { cls: 'section' }, 'AI Coder itself is free: these are only your LLM providers\' own charges, kept on this computer and started again each month. Your provider\'s bill is the exact figure.'),
      reset,
      confirmReset ? h('button', { onclick: () => { confirmReset = false; render(); } }, 'Cancel') : null,
    );
  }

  // ---- API keys: save, replace or remove ---------------------------------------------

  function renderKeys() {
    // One row per provider that needs a key, plus each "Other" address your models use.
    const rows = [
      ...state.providers.filter((p) => p.needsKey && p.id !== 'custom').map((p) => ({ id: p.id, provider: p.id, label: p.label, hasKey: p.hasKey, keyUrl: p.keyUrl })),
      ...(state.customKeys || []).map((k) => ({ id: 'custom@' + k.baseUrl, provider: 'custom', baseUrl: k.baseUrl, label: `Other: ${k.baseUrl}`, hasKey: k.hasKey })),
    ].filter((r) => matches(r.label));

    const row = (r) => {
      const open = editingKey === r.id;
      const parts = [
        h('div', { cls: 'row' },
          h('div', { cls: 'name grow', text: r.label }),
          h('span', { cls: r.hasKey ? 'badge ok' : 'badge', text: r.hasKey ? '✓ key saved' : 'no key' })),
      ];
      if (open) {
        const box = h('input', { type: 'password', cls: 'grow', placeholder: r.hasKey ? 'Paste the new key' : `Paste your ${r.label} key` });
        const save = (force, provider = r.provider, baseUrl = r.baseUrl) => {
          const key = box.value.trim() || (keyProblem && keyProblem.key);
          if (!key) return;
          keyProblem = { key, row: r.id };
          send({ type: 'saveKey', provider, baseUrl, key, force, stay: true });
        };
        parts.push(
          h('form', { cls: 'paste', onsubmit: (e) => { e.preventDefault(); save(false); } }, box, h('button', { type: 'submit', cls: 'primary' }, 'Save')),
          h('button', { onclick: () => { editingKey = null; keyProblem = null; render(); } }, 'Cancel'),
        );
        if (keyProblem && keyProblem.row === r.id && keyProblem.text) {
          parts.push(h('div', { cls: 'warn box' },
            h('div', { text: keyProblem.text }),
            keyProblem.suggest ? h('button', { cls: 'primary', onclick: () => save(true, keyProblem.suggest.id, undefined) }, `Save it for ${keyProblem.suggest.label} instead`) : null,
            h('button', { onclick: () => save(true) }, `Save for ${r.label} anyway`)));
        }
        setTimeout(() => box.focus(), 0);
      } else {
        const removing = confirmRemove === r.id;
        parts.push(h('div', { cls: 'actions' },
          h('button', { onclick: () => { editingKey = r.id; confirmRemove = null; keyProblem = null; render(); } }, r.hasKey ? 'Replace' : 'Add key'),
          r.hasKey
            ? h('button', {
                cls: removing ? 'primary' : '',
                onclick: () => {
                  if (!removing) { confirmRemove = r.id; render(); return; }
                  confirmRemove = null;
                  send({ type: 'removeKey', provider: r.provider, baseUrl: r.baseUrl });
                },
              }, removing ? 'Click again to remove' : 'Remove')
            : null,
          removing ? h('button', { onclick: () => { confirmRemove = null; render(); } }, 'Cancel') : null,
          r.keyUrl ? h('button', { cls: 'link', onclick: () => send({ type: 'keyPage', provider: r.provider }) }, 'Get a key ↗') : null));
      }
      return h('div', { cls: 'item' + (open ? ' open' : '') }, parts);
    };

    listEl = null;
    setScreen(
      backButton(),
      h('div', { cls: 'title', text: 'API keys' }),
      h('div', { cls: 'sub', text: "Kept in VS Code's secure storage, never in settings, and never shown again." }),
      search('Search providers'),
      h('div', { cls: 'list' }, rows.length ? rows.map(row) : h('p', { cls: 'empty', text: 'No provider matches.' })),
    );
  }

  // ---- check: quick tests of each model with the saved keys ----------------------------

  let check = { running: false, progress: '', results: null }; // results: [{ model, results: [{check, ok, note}] }]

  function renderCheck() {
    const parts = [
      backButton(),
      h('div', { cls: 'title', text: 'Check models' }),
      h('div', { cls: 'sub', text: 'Runs 6 quick tests on each model in your order, with the keys saved in AI Coder: it replies, it remembers, Fix works, a bad key and a bad model name make Auto switch move on, and its price is known. It costs a fraction of a cent per model and counts in Costs.' }),
    ];
    if (!state.order.length) parts.push(h('p', { cls: 'empty', text: 'Add a model first.' }));
    else {
      parts.push(h('button', {
        cls: 'primary wide',
        disabled: check.running,
        onclick: () => { check = { running: true, progress: 'Starting…', results: null }; send({ type: 'runCheck' }); render(); },
      }, check.running ? 'Checking…' : check.results ? 'Run the check again' : `Run the check (${state.order.length} model${state.order.length > 1 ? 's' : ''})`));
    }
    if (check.running) parts.push(h('div', { cls: 'sub', text: check.progress }));
    if (check.results) {
      const all = check.results.flatMap((m) => m.results);
      const failed = all.filter((r) => !r.ok).length;
      parts.push(h('div', { cls: failed ? 'warn box' : 'box', text: failed ? `${failed} of ${all.length} checks failed: see ✖ below.` : `All ${all.length} checks passed.` }));
      const resultsText = () => check.results
        .map((m) => [m.model, ...m.results.map((r) => `  ${r.ok ? '✔' : '✖'} ${r.check}: ${r.note}`)].join('\n'))
        .join('\n\n');
      parts.push(copyButton(resultsText, 'Copy the results as text (e.g. to send them to someone)', 'Copy results'));
      for (const m of check.results) {
        parts.push(h('div', { cls: 'list' },
          h('div', { cls: 'group', text: m.model }),
          m.results.map((r) => h('div', { cls: 'item' },
            h('div', { cls: 'name', text: `${r.ok ? '✔' : '✖'} ${r.check}` }),
            h('div', { cls: r.ok ? 'sub' : 'warn', text: r.note })))));
      }
    }
    setScreen(...parts);
  }

  let drawn = ''; // the screen drawn last time
  function render() {
    listEl = null;
    // A new screen starts at its top (it used to keep the last screen's scroll position).
    if (screen() !== drawn) {
      drawn = screen();
      window.scrollTo(0, 0);
    }
    if (screen() !== 'costs') {
      editingPrice = null;
      confirmReset = false;
    }
    if (screen() !== 'keys') {
      editingKey = null;
      confirmRemove = null;
    }
    if (screen() === 'providers') renderProviders();
    else if (screen() === 'models') renderModels();
    else if (screen() === 'costs') renderCosts();
    else if (screen() === 'keys') renderKeys();
    else if (screen() === 'check') renderCheck();
    else renderHome();
  }

  window.addEventListener('message', (event) => {
    const m = event.data;
    switch (m.type) {
      case 'state':
        state = m;
        // Redraw, except while you are typing a price (a new reply's cost would wipe the boxes).
        // Same while a key box is open.
        if (
          screen() === 'home' || screen() === 'providers' ||
          (screen() === 'costs' && editingPrice === null) || (screen() === 'keys' && editingKey === null)
        ) render();
        break;
      case 'models':
        // A list reloaded after a download: redraw only if you are still looking at it.
        if (m.refresh && (screen() !== 'models' || !models || models.provider !== m.provider)) {
          if (models && models.provider === m.provider) models = m;
          break;
        }
        if (!models || models.provider !== m.provider) {
          keyProblem = null;
          filter = '';
        }
        // Keep the badges of the list being replaced until the new ones arrive (no flicker after a download).
        if (fitInfo && m.gen !== fitInfo.gen) fitInfo = m.provider === 'ollama' && fitInfo ? { ...fitInfo, gen: m.gen, done: false } : null;
        models = m;
        for (const id of m.pulling || []) if (!pulls[id]) pulls[id] = 'Downloading…';
        if (screen() !== 'models') stack.push('models');
        render();
        break;
      case 'fits':
        if (!models || m.gen !== models.gen) break; // for a list no longer shown
        fitInfo = {
          ...(fitInfo && fitInfo.gen === m.gen ? fitInfo : { gen: m.gen }),
          ...(m.has ? { has: m.has } : {}),
          ...(m.fits ? { fits: m.fits } : {}),
          ...(m.better ? { better: m.better } : {}),
          ...(m.installed ? { installed: m.installed } : {}),
          done: !!m.done,
        };
        if (screen() === 'models') renderList();
        break;
      case 'pullCheck':
        checks[m.model] = m;
        if (screen() === 'models') renderList();
        break;
      case 'localModels':
        local = m;
        // Don't redraw under someone typing (a pasted key would be lost).
        if (screen() === 'home' && !(document.activeElement && document.activeElement.tagName === 'INPUT')) render();
        break;
      case 'pullProgress':
        if (m.done) {
          delete pulls[m.model];
          delete checks[m.model];
        } else pulls[m.model] = m.text;
        if (screen() === 'models') renderList();
        break;
      case 'keyProblem':
        keyProblem = { ...keyProblem, text: m.text, suggest: m.suggest };
        render();
        break;
      case 'guess':
        guess = m;
        render();
        break;
      case 'go':
        if (m.screen === 'home') home();
        else if (m.screen === 'paste') {
          home();
          const box = root.querySelector('input[type=password]');
          if (box) {
            // It sits below your model list: bring it into view, not just focus it.
            box.scrollIntoView({ block: 'center' });
            box.focus();
          }
        } else if (m.screen === 'costs' || m.screen === 'keys' || m.screen === 'check') {
          // From the status bar or a command: Back should lead to your model list.
          stack = ['home'];
          go(m.screen);
        } else go(m.screen);
        break;
      case 'checkStarted':
        check = { running: true, progress: 'Starting…', results: null };
        if (screen() === 'check') render();
        break;
      case 'checkProgress':
        check.progress = m.text;
        if (screen() === 'check') render();
        break;
      case 'checkResults':
        check = { running: false, progress: '', results: m.models };
        if (screen() === 'check') render();
        break;
      case 'notice':
        if (m.kind === 'ok') {
          keyProblem = null; // a key was saved: forget it here
          if (screen() === 'keys' && editingKey !== null) {
            editingKey = null; // close the box that was just saved
            render();
          }
        }
        showNotice(m.kind, m.text);
        break;
    }
  });

  render();
  send({ type: 'ready' });
})();
