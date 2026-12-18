// Runs inside the chat webview. Builds everything with DOM calls (no innerHTML),
// so model output can never inject HTML or scripts.
(function () {
  const vscode = acquireVsCodeApi();
  const messages = document.getElementById('messages');
  const form = document.getElementById('form');
  const input = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const stopBtn = document.getElementById('stop');
  const includeSelection = document.getElementById('includeSelection');
  const includeProject = document.getElementById('includeProject');
  // Remember "Include project" when the panel reloads (it costs tokens, so it starts off).
  const saved = vscode.getState() || {};
  includeProject.checked = !!saved.includeProject;
  includeProject.addEventListener('change', () => vscode.setState({ ...(vscode.getState() || {}), includeProject: includeProject.checked }));
  // "Auto edit" is stored by the extension (Fix / Improve from the editor menu use it too).
  const autoEdit = document.getElementById('autoEdit');
  const autoFixBtn = document.getElementById('autoFix');
  let autoFixRunning = false;
  function showAutoEdit() {
    // With Auto edit on, the project is always sent (the AI must see the files it changes).
    includeProject.disabled = autoEdit.checked;
    includeProject.checked = autoEdit.checked || !!(vscode.getState() || {}).includeProject;
    includeProject.parentElement.title = autoEdit.checked
      ? 'On while Auto edit is on, so the AI sees the files it changes. If you attach files with @, only those are sent.'
      : "Send the open folder's files and VS Code's Problems with each message (costs more tokens)";
    input.placeholder = autoEdit.checked && !editMode
      ? 'Auto edit is on: describe the change and the AI edits your files. Type @ to attach a file.'
      : editMode ? input.placeholder : chatPlaceholder;
  }
  autoEdit.addEventListener('change', () => {
    vscode.postMessage({ type: 'autoEdit', on: autoEdit.checked });
    showAutoEdit();
  });
  autoFixBtn.addEventListener('click', () => vscode.postMessage({ type: 'autoFix' }));
  const status = document.getElementById('status');
  const modelPick = document.getElementById('modelPick');
  const costs = document.getElementById('costs');
  costs.addEventListener('click', () => vscode.postMessage({ type: 'showCosts' }));

  function option(value, text) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;
    return o;
  }

  modelPick.addEventListener('change', () => {
    if (modelPick.value !== 'none') vscode.postMessage({ type: 'select', value: modelPick.value });
  });

  let current = null; // { el, text } for the reply being streamed

  /** Copies through the extension (VS Code's clipboard), and says "Copied" on the button for a moment. */
  function copyText(text, btn) {
    vscode.postMessage({ type: 'copy', text });
    if (!btn) return;
    const was = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => (btn.textContent = was), 1200);
  }

  /** A small Copy button; `get` gives the text at the moment it is clicked. */
  function copyButton(get, title) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'copy';
    b.textContent = 'Copy';
    b.title = title || 'Copy to the clipboard';
    b.addEventListener('click', () => copyText(get(), b));
    return b;
  }

  // A message is its body (redrawn as a reply streams in) plus a Copy button that stays.
  function addMessage(role, text) {
    const el = document.createElement('div');
    el.className = 'msg ' + role;
    el.body = document.createElement('div');
    el.text = text;
    const tip = role.startsWith('assistant') ? 'Copy this reply (Markdown)' : role === 'user' ? 'Copy your message' : 'Copy this note';
    const btn = copyButton(() => el.text, tip);
    if (role === 'error') btn.textContent = 'Copy error';
    el.append(el.body, btn);
    render(el.body, text);
    messages.appendChild(el);
    scroll();
    return el;
  }

  // Renders text, turning ``` fenced blocks into code boxes with a Copy button.
  function render(el, text) {
    el.replaceChildren();
    const parts = text.split(/```/);
    parts.forEach((part, i) => {
      if (i % 2 === 0) {
        if (part) {
          const p = document.createElement('div');
          p.className = 'text';
          p.textContent = part;
          el.appendChild(p);
        }
        return;
      }
      const nl = part.indexOf('\n');
      const lang = nl >= 0 ? part.slice(0, nl).trim() : '';
      const code = nl >= 0 ? part.slice(nl + 1) : part;
      const box = document.createElement('div');
      box.className = 'code';
      const bar = document.createElement('div');
      bar.className = 'bar';
      const label = document.createElement('span');
      label.textContent = lang || 'code';
      const copy = document.createElement('button');
      copy.textContent = 'Copy';
      copy.title = 'Copy this code';
      copy.addEventListener('click', () => copyText(code.replace(/\n$/, ''), copy));
      bar.append(label, copy);
      const pre = document.createElement('pre');
      pre.textContent = code;
      box.append(bar, pre);
      el.appendChild(box);
    });
  }

  function scroll() {
    messages.scrollTop = messages.scrollHeight;
  }

  // While a reply streams, redraw it at most once per screen frame (not once per word: each
  // redraw draws the whole reply, so per word a long reply got slower and slower).
  let drawPending = false;
  function scheduleDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(drawNow);
  }
  // Reasoning models: "Thinking… 12 s" above the reply until its first word, then "Thought for 12 s".
  // With aiCoder.showThinking, the thinking text is folded under it.
  function thinking(text) {
    if (!current) return;
    if (!current.think) {
      const el = document.createElement('div');
      el.className = 'thinking';
      const label = document.createElement('div');
      label.className = 'tlabel';
      el.appendChild(label);
      current.el.insertBefore(el, current.el.body);
      const t = { el, label, start: Date.now(), ended: false, text: '' };
      const tick = () => (label.textContent = `Thinking… ${Math.round((Date.now() - t.start) / 1000)} s`);
      tick();
      t.timer = setInterval(tick, 1000);
      current.think = t;
    }
    const t = current.think;
    if (text) {
      if (!t.pre) {
        const box = document.createElement('details');
        const sum = document.createElement('summary');
        sum.textContent = 'What it thought';
        t.pre = document.createElement('pre');
        box.append(sum, t.pre);
        t.el.appendChild(box);
      }
      t.text += text;
      t.pre.textContent = t.text;
    }
  }
  function endThinking() {
    const t = current && current.think;
    if (!t || t.ended) return;
    t.ended = true;
    clearInterval(t.timer);
    t.label.textContent = `Thought for ${Math.max(1, Math.round((Date.now() - t.start) / 1000))} s`;
  }

  function drawNow() {
    drawPending = false;
    if (!current) return;
    // Follow the reply only if you are at the bottom: you can read further up while it streams.
    const stick = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 40;
    render(current.el.body, current.text);
    if (stick) scroll();
  }

  // Auto edit: a card listing the files the AI changed, each with "Diff", plus "Undo all".
  const editCards = new Map(); // change set id → card element
  function addEdits(set) {
    const el = document.createElement('div');
    el.className = 'msg edits';
    const head = document.createElement('div');
    head.className = 'ehead';
    head.textContent = set.changed.length
      ? `✓ Changed ${set.changed.length} file${set.changed.length > 1 ? 's' : ''}`
      : 'No files were changed';
    el.appendChild(head);
    for (const c of set.changed) {
      const row = document.createElement('div');
      row.className = 'efile';
      const name = document.createElement('span');
      name.className = 'ename';
      name.textContent = c.path + (c.created ? ' (new)' : '');
      const stats = document.createElement('span');
      stats.className = 'estats';
      const add = document.createElement('span');
      add.className = 'eadd';
      add.textContent = '+' + c.added;
      const del = document.createElement('span');
      del.className = 'edel';
      del.textContent = '−' + c.removed;
      stats.append(add, ' ', del);
      const diff = document.createElement('button');
      diff.type = 'button';
      diff.textContent = 'Diff';
      diff.title = 'Show this file before ↔ after the change';
      diff.addEventListener('click', () => vscode.postMessage({ type: 'openDiff', id: set.id, path: c.path }));
      row.append(name, stats, diff);
      el.appendChild(row);
    }
    for (const f of set.failed) {
      const row = document.createElement('div');
      row.className = 'efail';
      row.textContent = '⚠ ' + f;
      el.appendChild(row);
    }
    const copyLines = () => [
      head.textContent,
      ...set.changed.map((c) => `${c.path}${c.created ? ' (new)' : ''} +${c.added} −${c.removed}`),
      ...set.failed.map((f) => '⚠ ' + f),
    ].join('\n');
    el.appendChild(copyButton(copyLines, 'Copy this list of files'));
    if (set.changed.length) {
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.className = 'eundo';
      undo.textContent = 'Undo all';
      undo.title = 'Put every file above back the way it was';
      undo.addEventListener('click', () => {
        undo.disabled = true;
        vscode.postMessage({ type: 'undoEdits', id: set.id });
      });
      el.appendChild(undo);
    }
    messages.appendChild(el);
    editCards.set(set.id, el);
    if (set.undone) markUndone(set.id);
    scroll();
  }
  function markUndone(id) {
    const el = editCards.get(id);
    if (!el) return;
    el.classList.add('undone');
    el.querySelectorAll('button:not(.copy)').forEach((b) => (b.disabled = true));
    const undo = el.querySelector('.eundo');
    if (undo) undo.textContent = 'Undone';
  }

  // Edit with AI asks its question here instead of in a pop-up: while it waits, the input
  // box answers it (Enter) and a banner above it shows the question with a Cancel button.
  let editMode = false;
  let busyNow = false;
  const chatPlaceholder = input.placeholder;
  const editBanner = document.createElement('div');
  editBanner.className = 'editask';
  editBanner.hidden = true;
  const editQuestion = document.createElement('div');
  const editCancel = document.createElement('button');
  editCancel.type = 'button';
  editCancel.textContent = 'Cancel';
  editCancel.addEventListener('click', () => vscode.postMessage({ type: 'editCancel' }));
  editBanner.append(editQuestion, editCancel);
  form.insertBefore(editBanner, input);

  function setEditMode(question) {
    editMode = !!question;
    editBanner.hidden = !editMode;
    editQuestion.textContent = question ? '✎ Edit with AI: ' + question : '';
    input.placeholder = editMode ? 'e.g. add error handling · convert to async/await · add TypeScript types (Enter to send, Esc to cancel)' : chatPlaceholder;
    if (!editMode) showAutoEdit();
    input.disabled = busyNow && !editMode;
    sendBtn.hidden = busyNow && !editMode;
    if (editMode) input.focus();
  }

  // ---- "@" file mentions: typing @ opens a list of the project's files above the input ----

  let files = null; // the project's files, from the extension (null until the first list arrives)
  let mention = null; // { start, query } while the list is open
  let pick = 0; // highlighted item
  const mentionBox = document.createElement('div');
  mentionBox.className = 'mentions';
  mentionBox.hidden = true;
  form.insertBefore(mentionBox, input);

  /** Best matches first: file name starts with the text, then contains it, then the path does. */
  function matchFiles(query) {
    const q = query.toLowerCase();
    const score = (f) => {
      const p = f.toLowerCase();
      const name = p.split('/').pop();
      if (!q) return 3;
      if (name.startsWith(q)) return 0;
      if (name.includes(q)) return 1;
      if (p.includes(q)) return 2;
      return -1;
    };
    return (files || [])
      .map((f) => [f, score(f)])
      .filter(([, s]) => s >= 0)
      .sort((a, b) => a[1] - b[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))
      .slice(0, 50)
      .map(([f]) => f);
  }

  function renderMentions() {
    if (!mention) {
      mentionBox.hidden = true;
      return;
    }
    const list = matchFiles(mention.query);
    pick = Math.min(pick, Math.max(0, list.length - 1));
    const rows = list.map((f, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mention' + (i === pick ? ' active' : '');
      const name = document.createElement('span');
      name.className = 'mname';
      name.textContent = f.split('/').pop();
      const dir = document.createElement('span');
      dir.className = 'mdir';
      dir.textContent = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
      b.append(name, dir);
      b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the cursor in the box
      b.addEventListener('click', () => choose(f));
      return b;
    });
    const head = document.createElement('div');
    head.className = 'mhead';
    head.textContent = files === null ? 'Loading project files…' : list.length ? 'Attach a file (↑ ↓, Enter or Tab, Esc to close)' : files.length ? 'No file matches' : 'No folder is open, or it has no files';
    mentionBox.replaceChildren(head, ...rows);
    mentionBox.hidden = false;
    const active = mentionBox.querySelector('.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  /** Puts "@path " in place of what was typed after the @. */
  function choose(f) {
    if (!mention) return;
    const before = input.value.slice(0, mention.start);
    const after = input.value.slice(input.selectionStart);
    input.value = `${before}@${f} ${after.replace(/^\S*/, '')}`;
    const at = before.length + f.length + 2;
    input.setSelectionRange(at, at);
    mention = null;
    renderMentions();
    input.focus();
  }

  input.addEventListener('input', () => {
    const upto = input.value.slice(0, input.selectionStart);
    const m = /(?:^|[\s(\[])@([^\s@]*)$/.exec(upto);
    if (!m) {
      mention = null;
      renderMentions();
      return;
    }
    if (!mention) {
      // Ask for a fresh list each time it opens; until it arrives, the last one is used,
      // so typing fast and pressing Tab still picks a file.
      vscode.postMessage({ type: 'listFiles' });
      pick = 0;
    }
    mention = { start: upto.length - m[1].length - 1, query: m[1] };
    renderMentions();
  });
  input.addEventListener('blur', () => setTimeout(() => { mention = null; renderMentions(); }, 150));

  /** Keys while the list is open. Returns true if the key was used. */
  function mentionKey(e) {
    if (!mention || mentionBox.hidden) return false;
    const list = matchFiles(mention.query);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!list.length) return true;
      pick = (pick + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length;
      renderMentions();
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && list.length) {
      choose(list[pick]);
      return true;
    }
    if (e.key === 'Escape') {
      mention = null;
      renderMentions();
      return true;
    }
    return false;
  }

  function setBusy(busy) {
    busyNow = busy;
    sendBtn.hidden = busy && !editMode;
    stopBtn.hidden = !busy && !autoFixRunning;
    autoFixBtn.disabled = busy || autoFixRunning;
    // While Edit with AI waits for an answer, the box stays usable even during a reply.
    input.disabled = busy && !editMode;
    if (!busy) input.focus();
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    if (editMode) vscode.postMessage({ type: 'editInstruction', text });
    else vscode.postMessage({ type: 'send', text, includeSelection: includeSelection.checked, includeProject: includeProject.checked, autoEdit: autoEdit.checked });
    input.value = '';
  });

  input.addEventListener('keydown', (e) => {
    if (!e.isComposing && mentionKey(e)) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    } else if (e.key === 'Escape' && editMode) {
      e.preventDefault();
      vscode.postMessage({ type: 'editCancel' });
    }
  });

  stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

  window.addEventListener('message', (event) => {
    const m = event.data;
    switch (m.type) {
      case 'files':
        files = m.files;
        renderMentions();
        break;
      case 'editAsk':
        setEditMode(m.question);
        break;
      case 'editDone':
        setEditMode(null);
        break;
      case 'status': {
        const opts = [];
        // With no models, a placeholder stays selected, so choosing "Set up models…" is always a change.
        if (!m.options.length) opts.push(option('none', 'No model set yet'));
        if (m.options.length > 1) {
          opts.push(option('auto', 'Auto switch: ' + m.options.map((o) => o.label.replace(/ · .*/, '')).join(' → ')));
        }
        for (const o of m.options) opts.push(option(o.id, o.tags ? `${o.label}  ${o.tags}` : o.label));
        opts.push(option('setup', m.options.length ? 'Set up models again…' : 'Set up models…'));
        opts.push(option('pasteKey', 'Paste an API key…'));
        modelPick.replaceChildren(...opts);
        modelPick.value = m.options.length ? (m.options.length > 1 ? m.selected : m.options[0].id) : 'none';
        status.textContent = 'Next reply from: ' + m.active + (m.problems.length ? '  ·  ⚠ ' + m.problems.join('; ') : '');
        costs.textContent = m.costs || '';
        if (autoEdit.checked !== !!m.autoEdit) {
          autoEdit.checked = !!m.autoEdit;
          showAutoEdit();
        }
        break;
      }
      case 'edits':
        addEdits(m.set);
        break;
      case 'undone':
        markUndone(m.id);
        break;
      case 'autoFix':
        autoFixRunning = m.running;
        autoFixBtn.textContent = m.running ? 'Fixing…' : 'Auto fix';
        setBusy(busyNow);
        break;
      case 'answeredBy':
        if (current && current.text) {
          const tag = document.createElement('div');
          tag.className = 'by';
          tag.textContent = m.text;
          current.el.appendChild(tag);
        }
        break;
      case 'user':
        addMessage('user', m.text);
        break;
      case 'start':
        current = { el: addMessage('assistant pending', '…'), text: '' };
        setBusy(true);
        break;
      case 'thinking':
        thinking(m.text);
        break;
      case 'token':
        endThinking();
        if (current) {
          current.text += m.text;
          current.el.classList.remove('pending');
          current.el.text = current.text;
          scheduleDraw();
        }
        break;
      case 'done':
        if (drawPending) drawNow(); // the last words, if a redraw is still waiting
        endThinking();
        if (current && !current.text) current.el.remove();
        current = null;
        setBusy(false);
        break;
      case 'error':
        addMessage('error', m.message);
        break;
      case 'switch': {
        const note = addMessage('switch', m.text);
        // Keep the notice above the reply that is about to stream in.
        if (current) messages.insertBefore(note, current.el);
        break;
      }
      case 'suggest': {
        const el = addMessage('suggest', m.text);
        const btn = document.createElement('button');
        btn.textContent = m.button;
        btn.addEventListener('click', () => {
          btn.disabled = true;
          vscode.postMessage(m.action);
        });
        el.appendChild(btn);
        scroll();
        break;
      }
            case 'cleared':
        messages.replaceChildren();
        editCards.clear();
        current = null;
        setBusy(false);
        break;
      case 'restore': {
        // The page was reloaded (moved left ↔ right): draw the conversation again.
        messages.replaceChildren();
        editCards.clear();
        current = null;
        m.items.forEach((it, i) => {
          if (it.kind === 'note') return addMessage('switch', it.text);
          if (it.kind === 'edits') return addEdits(it.set);
          if (it.kind !== 'assistant') return addMessage(it.kind, it.text);
          const el = addMessage('assistant', it.text || '…');
          if (it.by) {
            const tag = document.createElement('div');
            tag.className = 'by';
            tag.textContent = it.by;
            el.appendChild(tag);
          }
          // A reply still streaming: the next tokens continue it.
          if (m.streaming && i === m.items.length - 1) current = { el, text: it.text };
        });
        setBusy(!!m.streaming);
        // Once the page has laid it out, show the end of the conversation.
        setTimeout(scroll, 100);
        break;
      }
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
