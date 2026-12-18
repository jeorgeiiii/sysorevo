import * as vscode from 'vscode';
import * as path from 'path';
import { ChatMessage, fetchModelList, LlmError, streamChat } from './llm';
import { streamClaude } from './anthropic';
import { chatWithFallback, classify, estimateTokens, fitHistory } from './fallback';
import { contextSize, ollamaModelMax, streamOllamaChat } from './ollama';
import { AUTO_EDIT_PROMPT, AUTO_EDIT_REMINDER, parseFileEdits } from './autoEdit';
import { ChangeSet, FileChanger } from './autoApply';
import { Ask, CheckResult, checkModel } from './liveCheck';
import {
  buildProjectContext, describeContext, fileBlock, gitignoreGlobs, looksBinary, MAX_FILE_CHARS, parseMentions, Problem, ProjectFile,
  SKIP_DIRS, SkipReason, skipReason,
} from './projectContext';
import { formatTags, getProvider, keyMismatch, maskKey, ResolvedModel, resolveModels, withIdentity } from './providers';
import {
  addUsage, claudePrice, costOf, describeUsage, estimateUsage, formatCost, formatTokens, Price, thisMonth, Totals,
  unpricedCount, Usage,
} from './pricing';

/** globalState key: the model chosen in the panel when Auto switch is off. */
export const ACTIVE_MODEL = 'aiCoder.activeModel';
/** globalState key: this month's token and cost totals. */
export const TOTALS = 'aiCoder.totals';
/** globalState key: the chat panel's "Auto edit" switch. */
export const AUTO_EDIT = 'aiCoder.autoEdit';
/** Models with a smaller context window than this get a tip when Auto edit is used. */
const SMALL_FOR_AUTO_EDIT = 16_000;

type ModelInfo = { limits: Record<string, number>; prices: Record<string, Price> };

// Files whose contents should never be sent to a model.
export const SECRET_FILE = /(^\.env(\..*)?$)|(\.pem$)|(\.key$)|(^id_(rsa|ed25519)$)|(^credentials(\.json)?$)/i;

type FromWebview =
  | { type: 'send'; text: string; includeSelection: boolean; includeProject?: boolean; autoEdit?: boolean }
  | { type: 'autoEdit'; on: boolean }
  | { type: 'copy'; text: string }
  | { type: 'autoFix' }
  | { type: 'openDiff'; id: number; path: string }
  | { type: 'undoEdits'; id: number }
  | { type: 'select'; value: string }
  | { type: 'stop' }
  | { type: 'clear' }
  | { type: 'showCosts' }
  | { type: 'editInstruction'; text: string }
  | { type: 'editCancel' }
  | { type: 'listFiles' }
  | { type: 'fixKey'; from: string }
  /** "Continue" under a reply that was cut off. */
  | { type: 'continue' }
  | { type: 'ready' };

/** Sent by the Continue button: the cut-off reply is in the history, so the model can carry on. */
const CONTINUE_TEXT = 'Continue exactly where your last reply stopped. Do not repeat what you already wrote.';

/** Extra callbacks for one request (see callModel). */
interface StreamHooks {
  onThinking?: (text: string) => void;
  onFinish?: (reason: string) => void;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private history: ChatMessage[] = [];
  private abort?: AbortController;
  /** Models found too small for the current chat. Cleared by New Chat. */
  private tooSmall = new Set<string>();
  /** Context windows and prices read from each provider's /models list, by address. */
  private infoCache = new Map<string, Promise<ModelInfo>>();
  /** Cost of the current chat, in dollars (priced replies only). */
  private chatCost = 0;
  private chatUnpriced = 0;
  private readonly statusBar: vscode.StatusBarItem;
  /** Providers whose saved key looks like another provider's, found during the current request. */
  private wrongKeys = new Map<string, string>();
  /** Called after a reply's cost is recorded, so the sidebar's Costs screen stays current. */
  onTotalsChanged?: () => void;
  /** Writes Auto edit changes to the files and can undo them. */
  private readonly changer: FileChanger;
  /** Auto fix is running (between rounds no reply is streaming, but Stop still shows). */
  private autoFixing = false;
  private autoFixStop = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.changer = new FileChanger(context);
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBar.command = 'aiCoder.showCosts';
    context.subscriptions.push(this.statusBar);
    this.updateStatusBar();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m));
  }

  newChat(): void {
    this.abort?.abort();
    this.history = [];
    this.tooSmall.clear();
    this.chatCost = 0;
    this.chatUnpriced = 0;
    this.post({ type: 'cleared' });
    this.postStatus();
  }

  /** Forget cached model limits and prices, e.g. after settings change. */
  resetLimits(): void {
    this.infoCache.clear();
  }

  // ---- costs -------------------------------------------------------------

  private totals(): Totals | undefined {
    return this.context.globalState.get<Totals>(TOTALS);
  }

  /** This month's totals, or none if the stored ones are from an earlier month. */
  monthTotals(): Totals | undefined {
    return thisMonth(this.totals());
  }

  private updateStatusBar(): void {
    const t = this.monthTotals();
    const requests = t ? Object.values(t.byModel).reduce((n, m) => n + m.requests, 0) : 0;
    const unpriced = unpricedCount(t);
    this.statusBar.text = `$(pulse) ${formatCost(t?.cost ?? 0)}${unpriced ? '+?' : ''}`;
    this.statusBar.tooltip =
      `AI Coder: ${formatCost(t?.cost ?? 0)} spent this month over ${requests} request(s).` +
      (unpriced ? ` ${unpriced} more had no known price.` : '') +
      ' Click for costs by model in the sidebar.';
    this.statusBar.show();
  }

  /** Price per 1M tokens for a model: free if local, else your own, built-in, or published. */
  private async priceFor(m: ResolvedModel): Promise<Price | undefined> {
    if (m.price) return m.price; // your own price wins, even for a local address
    if (m.free) return { input: 0, output: 0 };
    if (m.kind !== 'openai') return undefined;
    return (await this.info(m)).prices[m.model];
  }

  /** Records one finished request; returns the reply's usage line ("1.2K in · 340 out · $0.0042"). */
  private async record(m: ResolvedModel, usage: Usage | undefined, messages: ChatMessage[], reply: string, inChat: boolean) {
    const u = usage ?? estimateUsage(messages, reply);
    // A Claude fallback is billed at the model that answered, unless you set your own price.
    const fellBack = m.kind === 'anthropic' && u.servedBy && !m.price ? claudePrice(u.servedBy) : undefined;
    const price = fellBack ?? (await this.priceFor(m));
    const cost = price ? costOf(u, price) : undefined;
    const name = u.servedBy ? `${u.servedBy} (fallback for ${m.model})` : m.label;
    await this.context.globalState.update(TOTALS, addUsage(this.totals(), name, u, cost));
    if (inChat) {
      if (cost === undefined) this.chatUnpriced++;
      else this.chatCost += cost;
    }
    this.updateStatusBar();
    this.onTotalsChanged?.();
    const via = u.servedBy ? `answered by ${u.servedBy} (Claude fallback) · ` : '';
    return { usage: u, cost, line: via + describeUsage(u, cost) };
  }

  /** "This chat: $0.012 · This month: $1.23" for the panel's status line. */
  private costLine(): string {
    const t = this.monthTotals();
    const chat = formatCost(this.chatCost) + (this.chatUnpriced ? '+?' : '');
    return `This chat: ${chat} · Month: ${formatCost(t?.cost ?? 0)}${unpricedCount(t) ? '+?' : ''}`;
  }

  /** Clears this month's totals (from the Costs screen in the sidebar). */
  async resetTotals(): Promise<void> {
    await this.context.globalState.update(TOTALS, undefined);
    this.updateStatusBar();
    this.postStatus();
    this.onTotalsChanged?.();
  }

  // ---- model order -------------------------------------------------------

  private models(): { models: ResolvedModel[]; problems: string[] } {
    return resolveModels(vscode.workspace.getConfiguration('aiCoder').get('models', []));
  }

  private autoSwitch(): boolean {
    return vscode.workspace.getConfiguration('aiCoder').get<boolean>('autoSwitch', true);
  }

  /** The models to try, in order: the whole list in Auto mode, otherwise just the chosen one. */
  private chain(models: ResolvedModel[]): ResolvedModel[] {
    if (this.autoSwitch()) return models;
    const chosen = this.context.globalState.get<string>(ACTIVE_MODEL);
    const one = models.find((m) => m.id === chosen) ?? models[0];
    return one ? [one] : [];
  }

  /** Updates the model picker and status line in the panel. */
  postStatus(active?: string): void {
    const { models, problems } = this.models();
    const chain = this.chain(models);
    const next = active ?? chain.find((m) => !this.tooSmall.has(m.id))?.label ?? chain[0]?.label;
    this.post({
      type: 'status',
      options: models.map((m, i) => ({ id: m.id, label: `${i + 1}. ${m.label}`, tags: formatTags(m.tags) })),
      selected: this.autoSwitch() ? 'auto' : chain[0]?.id,
      active: next ?? 'no model set',
      problems,
      costs: this.costLine(),
      autoEdit: this.autoEditOn(),
    });
  }

  /** The chat panel's "Auto edit" switch: changes are written to the files without asking. */
  autoEditOn(): boolean {
    return this.context.globalState.get<boolean>(AUTO_EDIT, false);
  }

  async setAutoEdit(on: boolean): Promise<void> {
    await this.context.globalState.update(AUTO_EDIT, on);
    this.postStatus();
    vscode.window.setStatusBarMessage(`AI Coder: Auto edit ${on ? 'on: changes go straight into your files' : 'off: changes are shown for review first'}.`, 5000);
  }

  private async select(value: string): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('aiCoder');
    if (value === 'auto') {
      await cfg.update('autoSwitch', true, vscode.ConfigurationTarget.Global);
    } else if (value === 'setup') {
      await vscode.commands.executeCommand('aiCoder.setupModels');
    } else if (value === 'pasteKey') {
      await vscode.commands.executeCommand('aiCoder.pasteKey');
    } else {
      await this.context.globalState.update(ACTIVE_MODEL, value);
      if (this.autoSwitch()) await cfg.update('autoSwitch', false, vscode.ConfigurationTarget.Global);
    }
    this.postStatus();
  }

  private async limits(models: ResolvedModel[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    await Promise.all(
      models.map(async (m) => {
        if (m.contextTokens) {
          out[m.id] = m.contextTokens;
          return;
        }
        if (m.provider === 'ollama') {
          // Ollama's /v1 list has no context sizes: the limit is the window AI Coder asks for (see callModel).
          out[m.id] = Math.min((await ollamaModelMax(m.baseUrl, m.model)) ?? this.ollamaCap(), this.ollamaCap());
          return;
        }
        if (m.kind !== 'openai') return;
        const n = (await this.info(m)).limits[m.model];
        if (n) out[m.id] = n;
      }),
    );
    return out;
  }

  /** The provider's published limits and prices (read once per address). */
  private info(m: ResolvedModel): Promise<ModelInfo> {
    let fetched = this.infoCache.get(m.baseUrl);
    if (!fetched) {
      fetched = Promise.resolve(this.context.secrets.get(m.keyName))
        .then((key) => fetchModelList(m.baseUrl, key))
        .then((r) => ({ limits: r.limits, prices: r.prices }));
      this.infoCache.set(m.baseUrl, fetched);
    }
    return fetched;
  }

  // ---- used by the editor commands (Fix, Improve, Explain...) -------------

  /**
   * Runs one request through the user's model order (with auto switch), outside the chat.
   * Resolves with the label of the model that answered and its full reply.
   */
  async complete(
    messages: ChatMessage[],
    onToken: (t: string) => void,
    signal: AbortSignal,
    onSwitch?: (from: string, to: string, reason: string) => void,
  ): Promise<{ model: string; text: string; cost: string }> {
    const chain = this.chain(this.models().models);
    if (chain.length === 0) throw new Error('No models set up yet. Run "AI Coder: Set Up Models".');
    const byId = new Map(chain.map((m) => [m.id, m]));
    const label = (id: string) => byId.get(id)?.label ?? id;
    let text = '';
    let usage: Usage | undefined;
    const used = await chatWithFallback({
      chain: chain.map((m) => m.id),
      limits: await this.limits(chain),
      tooSmall: new Set(),
      messages,
      signal,
      call: async (id, on) => {
        usage = await this.callModel(byId.get(id)!, messages, signal, on);
      },
      onToken: (t) => {
        text += t;
        onToken(t);
      },
      onSwitch: (from, to, reason) => onSwitch?.(label(from), label(to), reason),
    });
    const { line } = await this.record(byId.get(used)!, usage, messages, text, false);
    this.postStatus();
    return { model: label(used), text, cost: line };
  }

  /** Opens the chat panel and asks a question there, with the editor's selection attached. */
  async askInChat(text: string): Promise<void> {
    await vscode.commands.executeCommand('aiCoder.chat.focus');
    for (let i = 0; i < 60 && !this.view; i++) await new Promise((r) => setTimeout(r, 50));
    if (!this.view) throw new Error('The AI Coder chat panel did not open.');
    if (this.abort) {
      vscode.window.showInformationMessage('AI Coder: wait for the current reply to finish (or press Stop).');
      return;
    }
    await this.send(text, true);
  }

  /** The question Edit with AI is waiting on, and how to answer it. */
  private editAsk?: { question: string; answer: (text: string | undefined) => void };

  /**
   * Edit with AI: asks what to change in the chat panel (the input box switches to the
   * question, with a Cancel button). Resolves with the answer, or undefined if cancelled.
   */
  async askEditInstruction(question: string): Promise<string | undefined> {
    this.editAsk?.answer(undefined); // a newer request replaces an unanswered one
    await vscode.commands.executeCommand('aiCoder.chat.focus');
    for (let i = 0; i < 60 && !this.view; i++) await new Promise((r) => setTimeout(r, 50));
    if (!this.view) throw new Error('The AI Coder chat panel did not open.');
    return new Promise((resolve) => {
      const ask = {
        question,
        answer: (text: string | undefined) => {
          if (this.editAsk !== ask) return;
          this.editAsk = undefined;
          this.post({ type: 'editDone' });
          resolve(text);
        },
      };
      this.editAsk = ask;
      this.post({ type: 'editAsk', question });
    });
  }

  // ---- chat --------------------------------------------------------------

  /**
   * What the chat shows, kept here: VS Code reloads the panel's page when it is moved
   * (left ↔ right) or dragged, and the page is redrawn from this when it says "ready".
   */
  private transcript: { kind: 'user' | 'assistant' | 'note' | 'error' | 'edits'; text: string; by?: string; set?: ChangeSet }[] = [];
  private streaming?: { kind: 'assistant'; text: string; by?: string };

  private post(msg: any): void {
    this.view?.webview.postMessage(msg);
    // Keep the transcript in step with what the page draws (same rules as media/main.js).
    switch (msg?.type) {
      case 'user':
        this.transcript.push({ kind: 'user', text: msg.text });
        break;
      case 'switch': {
        // Like the page: a note during a reply goes above that reply.
        const at = this.streaming ? this.transcript.indexOf(this.streaming) : -1;
        if (at >= 0) this.transcript.splice(at, 0, { kind: 'note', text: msg.text });
        else this.transcript.push({ kind: 'note', text: msg.text });
        break;
      }
      case 'error':
        this.transcript.push({ kind: 'error', text: msg.message });
        break;
      case 'edits':
        this.transcript.push({ kind: 'edits', text: '', set: msg.set });
        break;
      case 'undone': {
        const item = this.transcript.find((t) => t.set?.id === msg.id);
        if (item?.set) item.set.undone = true;
        break;
      }
      case 'start':
        this.streaming = { kind: 'assistant', text: '' };
        this.transcript.push(this.streaming);
        break;
      case 'token':
        if (this.streaming) this.streaming.text += msg.text;
        break;
      case 'answeredBy':
        if (this.streaming?.text) this.streaming.by = msg.text;
        break;
      case 'done':
        if (this.streaming && !this.streaming.text) this.transcript.splice(this.transcript.indexOf(this.streaming), 1);
        this.streaming = undefined;
        break;
      case 'cleared':
        this.transcript = [];
        this.streaming = undefined;
        break;
    }
  }

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case 'ready':
        // Redraw the conversation (the page was reloaded, e.g. moved to the other side).
        if (this.transcript.length) {
          this.view?.webview.postMessage({ type: 'restore', items: this.transcript, streaming: !!this.streaming });
        }
        this.postStatus();
        if (this.autoFixing) this.post({ type: 'autoFix', running: true });
        // The page loaded after Edit with AI asked: ask again so the question shows.
        if (this.editAsk) this.post({ type: 'editAsk', question: this.editAsk.question });
        break;
      case 'editInstruction':
        this.editAsk?.answer(m.text);
        break;
      case 'editCancel':
        this.editAsk?.answer(undefined);
        break;
      case 'listFiles':
        this.post({ type: 'files', files: await this.mentionableFiles() });
        break;
      case 'select':
        await this.select(m.value);
        break;
      case 'stop':
        this.autoFixStop = true;
        this.abort?.abort();
        break;
      case 'autoEdit':
        await this.context.globalState.update(AUTO_EDIT, m.on);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage('$(copy) AI Coder: copied.', 2000);
        break;
      case 'autoFix':
        await this.autoFix();
        break;
      case 'openDiff':
        await this.changer.openDiff(m.id, m.path);
        break;
      case 'undoEdits':
        await this.undoEdits(m.id);
        break;
      case 'clear':
        this.newChat();
        break;
      case 'showCosts':
        await vscode.commands.executeCommand('aiCoder.showCosts');
        break;
      case 'fixKey':
        await vscode.commands.executeCommand('aiCoder.fixKey', { from: m.from });
        this.postStatus();
        break;
      case 'send':
        await this.send(m.text, m.includeSelection, !!m.includeProject, !!m.autoEdit);
        break;
      case 'continue':
        await this.send(CONTINUE_TEXT, false, false, this.autoEditOn());
        break;
    }
  }

  /**
   * Sends a chat message. With `autoEdit`, the model is told how to write file changes, it
   * sees the project, and the changes in its reply are written to the files when it finishes.
   * Resolves with what was changed (Auto edit only), or undefined if nothing was sent or it failed.
   */
  private async send(text: string, includeSelection: boolean, includeProject = false, autoEdit = false): Promise<ChangeSet | undefined> {
    if (this.abort) return; // a reply is already streaming
    const t0 = Date.now(); // for the Performance panel
    // The model has to see the files to quote their code exactly: the @ files if you named
    // some (sending the whole project as well would only use up a small model's room), else the project.
    if (autoEdit) includeProject = parseMentions(text).length === 0;
    const { models } = this.models();
    const chain = this.chain(models);
    if (chain.length === 0) {
      this.post({ type: 'error', message: 'No models set up yet. Run "AI Coder: Set Up Models" (Ctrl+Shift+P).' });
      return;
    }

    let content = text;
    if (includeSelection) {
      const ctx = this.selectionContext();
      if (ctx.error) {
        this.post({ type: 'error', message: ctx.error });
        return;
      }
      if (ctx.text) content = `${ctx.text}\n\n${text}`;
    }

    const systemPrompt = vscode.workspace.getConfiguration('aiCoder').get<string>('systemPrompt', '');
    // "@file" mentions: those files go with the message and stay in the history,
    // so follow-up questions about them still work. The chat shows only what you typed.
    const shown = content;
    const mentions = await this.mentionContext(text);
    if (mentions.text) content = `${mentions.text}\n\n=== The user's message ===\n${content}`;
    const userMsg: ChatMessage = { role: 'user', content };
    // "Include project": the files go with this message only, not into the history
    // (otherwise every later message would carry every earlier copy too).
    const project = includeProject ? await this.projectContext(chain) : undefined;
    let sentMsg: ChatMessage = project?.text
      ? { role: 'user', content: `${project.text}\n\n=== The user's message ===\n${content}` }
      : userMsg;
    // Small models often forget the system prompt's format: repeat it at the end (this message only).
    if (autoEdit) sentMsg = { role: 'user', content: `${sentMsg.content}\n\n${AUTO_EDIT_REMINDER}` };
    const system = [systemPrompt, autoEdit ? AUTO_EDIT_PROMPT : ''].filter(Boolean).join('\n\n');
    // If even the biggest model in the order can't hold the whole chat, leave out the oldest
    // exchanges (never the new message). A model with no known limit is assumed to fit.
    const limits = await this.limits(chain);
    const biggest = chain.every((m) => limits[m.id]) ? Math.max(...chain.map((m) => limits[m.id])) : undefined;
    const fitted = fitHistory(system ? [{ role: 'system', content: system }] : [], this.history, sentMsg, biggest);
    const messages: ChatMessage[] = fitted.messages;

    const sentTokens = estimateTokens(messages);
    this.perf(
      `Message: context ready in ${Date.now() - t0} ms · about ${sentTokens.toLocaleString()} tokens to send` +
        (project ? ' (with project)' : '') + (fitted.dropped ? ` · ${fitted.dropped / 2} exchange(s) left out` : ''),
    );
    this.post({ type: 'user', text: shown });
    if (mentions.note) this.post({ type: 'switch', text: mentions.note });
    if (project) this.post({ type: 'switch', text: project.note });
    if (fitted.dropped) {
      this.post({
        type: 'switch',
        text: `Left out ${fitted.dropped / 2} earlier question(s) and answer(s) of this chat, so it fits the model (about ${formatTokens(biggest!)} tokens). Your first message and the latest exchange are kept. New Chat starts fresh.`,
      });
    }
    if (autoEdit) {
      const first = chain.find((m) => !this.tooSmall.has(m.id)) ?? chain[0];
      const room = (await this.limits(chain))[first.id];
      if (room && room < SMALL_FOR_AUTO_EDIT) {
        this.post({
          type: 'switch',
          text: `Tip: ${first.label} holds only about ${formatTokens(room)} tokens, which is small for Auto edit (files + instructions + reply). ` +
            'For better results pick a model with 32K or more in the dropdown above (for example a 70B or larger model), or attach just one file with @.',
        });
      }
    }
    this.post({ type: 'start' });
    this.wrongKeys.clear();

    const abort = new AbortController();
    this.abort = abort;
    const byId = new Map(chain.map((m) => [m.id, m]));
    const label = (id: string) => byId.get(id)?.label ?? id;
    let reply = '';
    let usage: Usage | undefined;
    let current: ResolvedModel | undefined; // the model being asked right now
    let changes: ChangeSet | undefined;
    /** What Auto edit did, added to the history so follow-ups know. */
    let editNote = '';
    const tAsk = Date.now();
    let firstAt: number | undefined; // when the first word arrived
    // Words go to the panel in batches every 50 ms, not one message per word.
    let unsent = '';
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = undefined;
      if (unsentThinking) this.post({ type: 'thinking', text: this.showThinking() ? unsentThinking : '' });
      unsentThinking = '';
      if (unsent) this.post({ type: 'token', text: unsent });
      unsent = '';
    };
    // Reasoning models think before the first word: the panel shows "Thinking… 12 s" (and the text, if asked).
    let unsentThinking = '';
    let finishReason = '';
    const hooks: StreamHooks = {
      onThinking: (t) => {
        unsentThinking += t;
        flushTimer ??= setTimeout(flush, 50);
      },
      onFinish: (why) => (finishReason = why),
    };
    // When a model says the chat is too long: leave out more of the history and try it again.
    const systemMsgs: ChatMessage[] = system ? [{ role: 'system', content: system }] : [];
    const shorten = (now: ChatMessage[]) => {
      const f = fitHistory(systemMsgs, this.history, sentMsg, Math.floor(estimateTokens(now) * 0.6));
      return f.dropped ? f.messages : undefined;
    };
    try {
      const used = await chatWithFallback({
        chain: chain.map((m) => m.id),
        limits: await this.limits(chain),
        tooSmall: this.tooSmall,
        messages,
        signal: abort.signal,
        call: async (id, onToken, msgs) => {
          current = byId.get(id)!;
          finishReason = '';
          usage = await this.callModel(current, msgs, abort.signal, onToken, undefined, hooks);
        },
        shorten,
        onRetry: (_model, text) => this.post({ type: 'switch', text }),
        onToken: (t) => {
          firstAt ??= Date.now();
          reply += t;
          unsent += t;
          flushTimer ??= setTimeout(flush, 50);
        },
        onSwitch: (from, to, reason) => {
          this.post({ type: 'switch', text: `Switched from ${label(from)} to ${label(to)}: ${reason}.` });
          this.postStatus(label(to));
        },
      });
      flush();
      {
        const tEnd = Date.now();
        const out = usage?.output ?? Math.ceil(reply.length / 3.5);
        const writing = firstAt ? (tEnd - firstAt) / 1000 : 0;
        this.perf(
          `${label(used)}: first word after ${firstAt ? ((firstAt - tAsk) / 1000).toFixed(1) : '?'} s · ` +
            `${out.toLocaleString()} tokens in ${((tEnd - tAsk) / 1000).toFixed(1)} s` +
            (writing > 0.2 ? ` · ${(out / writing).toFixed(1)} tokens/s` : '') +
            (usage ? ` · read ${usage.input.toLocaleString()} prompt tokens` : ''),
        );
      }
      const { line } = await this.record(byId.get(used)!, usage, messages, reply, true);
      this.post({ type: 'answeredBy', text: `${label(used)} · ${line}` });
      if (finishReason === 'length') {
        this.post({
          type: 'suggest',
          text: `${label(used)} stopped because the reply hit its length limit, so it may be unfinished.`,
          button: 'Continue',
          action: { type: 'continue' },
        });
      }
      this.postStatus(label(used));
      // Auto edit: only a finished reply is applied (a stopped one may be missing changes).
      if (autoEdit) {
        changes = await this.applyReply(reply);
        editNote = describeChanges(changes);
      }
    } catch (err: any) {
      flush();
      // A reply stopped or cut off halfway was still paid for: count it (estimated).
      if (reply && current) {
        const { line } = await this.record(current, undefined, messages, reply, true);
        this.post({ type: 'answeredBy', text: `${current.label} · stopped · ${line}` });
        this.postStatus();
      }
      if (!abort.signal.aborted) this.post({ type: 'error', message: friendlyError(err) });
      if (reply && !abort.signal.aborted && classify(err) === 'busy') {
        this.post({ type: 'suggest', text: 'The reply stopped partway.', button: 'Continue', action: { type: 'continue' } });
      }
    } finally {
      flush();
      this.abort = undefined;
      // Keep the exchange (even a stopped, partial one) so follow-ups have context.
      if (reply) this.history.push(userMsg, { role: 'assistant', content: editNote ? `${reply}\n\n[${editNote}]` : reply });
      this.post({ type: 'done' });
      // A key saved for the wrong provider: offer to move it with one click.
      for (const [from, to] of this.wrongKeys) {
        this.post({
          type: 'suggest',
          text: `The key saved for ${getProvider(from)?.label} is really a ${to} key.`,
          button: `Use it for ${to} and pick a model`,
          action: { type: 'fixKey', from },
        });
      }
    }
    return changes;
  }

  // ---- Auto edit and Auto fix -------------------------------------------

  /** Writes the changes in a reply to the files and shows the list in the chat. */
  private async applyReply(reply: string): Promise<ChangeSet | undefined> {
    const { edits, broken } = parseFileEdits(reply);
    if (!edits.length && !broken.length) return undefined; // the model chose not to change anything
    const set = await this.changer.apply(edits);
    set.failed.push(...broken.map((b) => `${b}, so it was not applied`));
    this.post({ type: 'edits', set });
    return set;
  }

  /** "Copy chat": the whole conversation as Markdown, onto the clipboard. */
  async copyChat(): Promise<void> {
    const parts = this.transcript.map((t) => {
      if (t.kind === 'user') return `**You:**\n\n${t.text}`;
      if (t.kind === 'assistant') return `**AI${t.by ? ` (${t.by})` : ''}:**\n\n${t.text}`;
      if (t.kind === 'edits' && t.set) return editsAsText(t.set);
      return `> ${t.kind === 'error' ? '⚠ ' : ''}${t.text}`;
    });
    if (!parts.length) {
      vscode.window.setStatusBarMessage('AI Coder: the chat is empty, nothing to copy.', 3000);
      return;
    }
    await vscode.env.clipboard.writeText(parts.join('\n\n---\n\n') + '\n');
    vscode.window.setStatusBarMessage(`$(copy) AI Coder: copied the chat (${parts.length} messages).`, 3000);
  }

  /** "AI Coder: Undo Last Auto Edit" (command palette). */
  async undoLastEdits(): Promise<void> {
    const id = this.changer.lastId();
    if (id === undefined) {
      vscode.window.setStatusBarMessage('AI Coder: no Auto edit changes to undo.', 4000);
      return;
    }
    await this.undoEdits(id);
  }

  private async undoEdits(id: number): Promise<void> {
    const { restored, skipped } = await this.changer.undo(id);
    this.post({ type: 'undone', id });
    const note = `Undo: put back ${restored} file(s).` + (skipped.length ? ` Not undone: ${skipped.join(', ')}.` : '');
    this.post({ type: 'switch', text: note });
  }

  /** Errors and warnings in the open folder, from VS Code's Problems list. */
  private problemCount(): number {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const inFolder = (u: vscode.Uri) => folders.some((f) => u.toString().startsWith(f.uri.toString() + '/'));
    let n = 0;
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (!inFolder(uri)) continue;
      n += diags.filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning).length;
    }
    return n;
  }

  /**
   * Auto fix: sends the project and its Problems, applies the model's fixes, waits for
   * VS Code to check the files again, and repeats (up to 3 rounds) while problems remain.
   */
  async autoFix(): Promise<void> {
    if (this.abort || this.autoFixing) return;
    this.autoFixing = true;
    this.autoFixStop = false;
    this.post({ type: 'autoFix', running: true });
    const note = (text: string) => this.post({ type: 'switch', text });
    try {
      let before = this.problemCount();
      if (!before) {
        // Nothing listed (common for HTML/CSS/JS): one round of looking for bugs instead.
        note('Auto fix: VS Code\'s Problems list is empty, so the AI will read the project and look for bugs itself (one round).');
        const set = await this.send(
          'VS Code shows no errors, but please look through the project files for real bugs (wrong logic, typos, broken links between ' +
            'the HTML, CSS and JavaScript files, missing elements the code uses) and fix them. Change only what is needed. ' +
            'If you find no bugs, say so and change nothing.',
          false, true, true,
        );
        if (this.autoFixStop) return note('Auto fix stopped.');
        note(set?.changed.length ? 'Auto fix: done. Check the changes above (Diff), or Undo all.' : 'Auto fix: the AI found nothing to change.');
        return;
      }
      for (let round = 1; round <= 3; round++) {
        const ask = round === 1
          ? `Fix the ${before} problem(s) listed under "Problems" (errors first). Change only what is needed to fix them.`
          : `${before} problem(s) are still listed under "Problems" after your last changes. Fix them; the files below are the current versions.`;
        const set = await this.send(ask, false, true, true);
        if (this.autoFixStop) return note('Auto fix stopped.');
        if (!set?.changed.length) return note('Auto fix stopped: the model made no changes this round.');
        await waitForDiagnostics();
        if (this.autoFixStop) return note('Auto fix stopped.');
        const after = this.problemCount();
        if (!after) return note(`Auto fix: all problems fixed ✓ (${round} round${round > 1 ? 's' : ''}).`);
        if (after >= before) return note(`Auto fix stopped: ${after} problem(s) are still listed and the last round didn't reduce them.`);
        if (round < 3) note(`Auto fix: ${after} problem(s) left, trying again (round ${round + 1} of 3).`);
        else note(`Auto fix: stopped after 3 rounds, ${after} problem(s) are still listed.`);
        before = after;
      }
    } finally {
      this.autoFixing = false;
      this.post({ type: 'autoFix', running: false });
    }
  }

  /**
   * "Check models": runs the quick tests on each model in your order, with the keys saved
   * in AI Coder. `onStep` reports progress. The tests' requests count in your costs.
   */
  async checkModels(onStep: (model: string, step: string, n: number, of: number) => void): Promise<{ model: string; results: CheckResult[] }[]> {
    const { models } = this.models();
    const out: { model: string; results: CheckResult[] }[] = [];
    for (const [i, m] of models.entries()) {
      const price = await this.priceFor(m);
      const ask: Ask = async (messages, override) => {
        const target = override?.model ? { ...m, model: override.model } : m;
        const t0 = Date.now();
        let first: number | undefined;
        let text = '';
        const usage = await this.callModel(target, messages, AbortSignal.timeout(120_000), (t) => {
          first ??= Date.now() - t0;
          text += t;
        }, override?.apiKey);
        const { usage: u } = await this.record(m, usage, messages, text, false);
        return { text, usage: u, firstMs: first, totalMs: Date.now() - t0 };
      };
      const { results } = await checkModel(ask, { price, needsKey: m.needsKey, onStep: (s) => onStep(m.label, s, i + 1, models.length) });
      out.push({ model: m.label, results });
    }
    this.postStatus();
    return out;
  }

  private async callModel(
    m: ResolvedModel,
    messages: ChatMessage[],
    signal: AbortSignal,
    onToken: (t: string) => void,
    /** For "Check models" only: a made-up key, to test that a bad key makes Auto switch move on. */
    keyOverride?: string,
    /** Thinking text and why the reply ended. */
    hooks: StreamHooks = {},
  ): Promise<Usage | undefined> {
    const idleMs = this.idleMs();
    const apiKey = keyOverride ?? (await this.context.secrets.get(m.keyName));
    if (m.needsKey && !apiKey) {
      const p = getProvider(m.provider)!;
      throw new LlmError(401, `No API key for ${p.label}. Run "AI Coder: Paste API Key" or "AI Coder: Set API Key".`);
    }
    const wrong = apiKey && m.needsKey ? keyMismatch(m.provider, apiKey) : undefined;
    if (wrong) {
      // Don't send a request that can only fail (and would show the key to the wrong company).
      const p = getProvider(m.provider)!;
      if (wrong.belongsTo) this.wrongKeys.set(m.provider, wrong.belongsTo.label);
      throw new LlmError(
        401,
        wrong.belongsTo
          ? `The key saved for ${p.label} (${maskKey(apiKey!)}) is a ${wrong.belongsTo.label} key, so it wasn't sent.`
          : `The key saved for ${p.label}: ${wrong.note}`,
      );
    }
    if (m.kind === 'anthropic') {
      return streamClaude({ apiKey: apiKey!, model: m.model, messages: withIdentity(messages, m), signal, onToken, onFinish: hooks.onFinish, idleMs });
    }
    if (m.provider === 'ollama') {
      // Ollama's own API, with a context window that holds the whole chat (its default of ~4K
      // tokens would cut the start of the prompt, where the task is, without any error).
      const sent = withIdentity(messages, m);
      const numCtx = contextSize(estimateTokens(sent), await ollamaModelMax(m.baseUrl, m.model), this.ollamaCap());
      this.perf(`${m.label}: context window ${numCtx.toLocaleString()} tokens for about ${estimateTokens(sent).toLocaleString()} sent`);
      return streamOllamaChat({ baseUrl: m.baseUrl, model: m.model, messages: sent, numCtx, signal, onToken, onFinish: hooks.onFinish });
    }
    return streamChat({ baseUrl: m.baseUrl, apiKey, model: m.model, messages: withIdentity(messages, m), signal, onToken, ...hooks, idleMs });
  }

  /** aiCoder.idleTimeout in ms: give up on a cloud model that sends nothing for this long (0 = never). */
  private idleMs(): number {
    const s = vscode.workspace.getConfiguration('aiCoder').get<number>('idleTimeout', 90);
    return Number.isFinite(s) && s >= 0 ? s * 1000 : 90_000;
  }

  /** aiCoder.showThinking: show reasoning models' thinking text, not just "Thinking…". */
  private showThinking(): boolean {
    return vscode.workspace.getConfiguration('aiCoder').get<boolean>('showThinking', false);
  }

  /** The largest context window to ask Ollama for (aiCoder.ollamaMaxContext). */
  private ollamaCap(): number {
    const n = vscode.workspace.getConfiguration('aiCoder').get<number>('ollamaMaxContext', 32768);
    return Number.isFinite(n) && n >= 2048 ? n : 32768;
  }

  private perfChannel?: vscode.OutputChannel;

  /** One line in the "AI Coder: Performance" output panel. */
  private perf(line: string): void {
    this.perfChannel ??= vscode.window.createOutputChannel('AI Coder: Performance');
    this.perfChannel.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);
  }

  /** The selected code (or nothing) in the active editor, as a markdown block. */
  /** The open folder's files, without dependencies, build output and what .gitignore lists. */
  private async projectFiles(): Promise<{
    folders: readonly vscode.WorkspaceFolder[];
    rel: (u: vscode.Uri) => string;
    uris: vscode.Uri[];
  }> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const multi = folders.length > 1;
    const rel = (u: vscode.Uri) => vscode.workspace.asRelativePath(u, multi).replace(/\\/g, '/');
    const skipGlobs = [`**/{${SKIP_DIRS.join(',')}}/**`];
    for (const f of folders) {
      try {
        const gi = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(f.uri, '.gitignore')));
        skipGlobs.push(...gitignoreGlobs(gi).filter((g) => !/[{},]/.test(g)));
      } catch {
        // no .gitignore
      }
    }
    const uris = (
      await Promise.all(folders.map((f) => vscode.workspace.findFiles(new vscode.RelativePattern(f, '**/*'), `{${skipGlobs.join(',')}}`, 5000)))
    ).flat();
    return { folders, rel, uris };
  }

  /** For the "@" list in the chat: every file that may be mentioned (no secrets, binaries or generated files). */
  private async mentionableFiles(): Promise<string[]> {
    const { rel, uris } = await this.projectFiles();
    return uris.map(rel).filter((r) => !skipReason(r)).sort();
  }

  /**
   * The files named with "@" in a message, as code blocks to send with it, and a note for
   * the chat ("Attached @src/app.js (≈1.2K tokens) · not attached: @.env (secret)").
   */
  private async mentionContext(text: string): Promise<{ text?: string; note?: string }> {
    const names = parseMentions(text);
    if (!names.length) return {};
    const { folders, rel, uris } = await this.projectFiles();
    const byRel = new Map(uris.map((u) => [rel(u).toLowerCase(), u]));
    const open = new Map(vscode.workspace.textDocuments.map((d) => [d.uri.toString(), d]));
    const blocks: string[] = [];
    const attached: string[] = [];
    const notAttached: string[] = [];
    for (const name of names) {
      const key = name.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      // Exact path, or a file name that only one file in the project has.
      let uri = byRel.get(key);
      if (!uri) {
        const same = uris.filter((u) => rel(u).toLowerCase().split('/').pop() === key);
        if (same.length === 1) uri = same[0];
        else if (same.length > 1) {
          notAttached.push(`@${name} (${same.length} files have that name: write the path)`);
          continue;
        }
      }
      // Secrets (.env, keys), binaries and generated files are refused here, with the reason.
      const reason = skipReason(uri ? rel(uri) : key);
      if (reason) {
        notAttached.push(`@${name} (${reason})`);
        continue;
      }
      if (!uri) {
        notAttached.push(`@${name} (not found${folders.length ? '' : ': no folder is open'})`);
        continue;
      }
      const r = rel(uri);
      const size = (await vscode.workspace.fs.stat(uri).then((s) => s.size, () => 0)) || 0;
      if (size > MAX_FILE_CHARS) {
        notAttached.push(`@${name} (too large)`);
        continue;
      }
      const body = open.get(uri.toString())?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
      if (looksBinary(body)) {
        notAttached.push(`@${name} (binary)`);
        continue;
      }
      blocks.push(fileBlock(r, body));
      attached.push(`@${r} (≈${formatTokens(Math.ceil(body.length / 3.5))} tokens)`);
    }
    const note = [
      attached.length ? `Attached ${attached.join(', ')}` : '',
      notAttached.length ? `not attached: ${notAttached.join(', ')}` : '',
    ].filter(Boolean).join(' · ');
    return {
      text: blocks.length ? `Files the user mentioned with @:\n\n${blocks.join('\n\n')}` : undefined,
      note: note.charAt(0).toUpperCase() + note.slice(1),
    };
  }

  /**
   * "Include project": the open folder's file list, VS Code's Problems, and as many code
   * files as fit the model that will answer. `note` says what was sent, for the chat.
   */
  private async projectContext(chain: ResolvedModel[]): Promise<{ text?: string; note: string }> {
    const { folders, rel, uris } = await this.projectFiles();
    if (!folders.length) return { note: 'No folder is open (File → Open Folder…), so no project files were sent.' };

    // Up to 40% of the answering model's context window (it needs room for the chat and the reply), at most ~60K tokens.
    const limits = await this.limits(chain);
    const first = chain.find((m) => !this.tooSmall.has(m.id)) ?? chain[0];
    const contextTokens = (first && limits[first.id]) || 32_000;
    const budgetChars = Math.floor(Math.min(60_000, contextTokens * 0.4) * 3.5);

    const skipped: { rel: string; reason: SkipReason }[] = [];
    const candidates: { uri: vscode.Uri; rel: string; size: number }[] = [];
    const allFiles: string[] = [];
    for (const uri of uris) {
      const r = rel(uri);
      const reason = skipReason(r);
      if (reason === 'secret') {
        skipped.push({ rel: r, reason }); // never listed or sent
        continue;
      }
      allFiles.push(r);
      if (reason) {
        skipped.push({ rel: r, reason });
        continue;
      }
      const size = (await vscode.workspace.fs.stat(uri).then((s) => s.size, () => 0)) || 0;
      if (size > MAX_FILE_CHARS) skipped.push({ rel: r, reason: 'too large' });
      else candidates.push({ uri, rel: r, size });
    }
    allFiles.sort();

    const inFolder = (u: vscode.Uri) => folders.some((f) => u.toString().startsWith(f.uri.toString() + '/'));
    const problems: Problem[] = [];
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (!inFolder(uri) || skipReason(rel(uri)) === 'secret') continue;
      for (const d of diags) {
        if (d.severity !== vscode.DiagnosticSeverity.Error && d.severity !== vscode.DiagnosticSeverity.Warning) continue;
        problems.push({
          rel: rel(uri),
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
          message: d.message.replace(/\s+/g, ' '),
          source: d.source,
        });
      }
    }
    problems.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1) || a.rel.localeCompare(b.rel) || a.line - b.line);

    // Read files in the order they'd be sent (problem files, then small ones) until well past the budget.
    const withProblems = new Set(problems.map((p) => p.rel));
    candidates.sort((a, b) => (withProblems.has(a.rel) ? 0 : 1) - (withProblems.has(b.rel) ? 0 : 1) || a.size - b.size);
    const open = new Map(vscode.workspace.textDocuments.map((d) => [d.uri.toString(), d]));
    const files: ProjectFile[] = [];
    let read = 0;
    for (const c of candidates) {
      if (read > budgetChars * 1.2) {
        skipped.push({ rel: c.rel, reason: 'over the limit' });
        continue;
      }
      // Unsaved edits count: use the editor's text for open files.
      const text = open.get(c.uri.toString())?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(c.uri));
      if (looksBinary(text)) {
        skipped.push({ rel: c.rel, reason: 'binary' });
        continue;
      }
      files.push({ rel: c.rel, text });
      read += text.length;
    }

    const name = folders.map((f) => f.name).join(' + ');
    const ctx = buildProjectContext(name, allFiles, files, problems, budgetChars, skipped);
    return { text: ctx.text, note: describeContext(ctx, Math.min(problems.length, 200)) };
  }

  private selectionContext(): { text?: string; error?: string } {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) return {};
    const file = path.basename(editor.document.fileName);
    if (SECRET_FILE.test(file)) {
      return { error: `Not sent: ${file} looks like a secrets file. Unselect it or untick "Include selection".` };
    }
    const sel = editor.document.validateRange(editor.selection);
    const code = editor.document.getText(sel);
    const lang = editor.document.languageId;
    const start = sel.start.line + 1;
    // A selection that ends at the start of a line doesn't include that line.
    const end = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
    return { text: `Selected code from ${file} (lines ${start}-${end}):\n\`\`\`${lang}\n${code}\n\`\`\`` };
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = makeNonce();
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>AI Coder</title>
</head>
<body>
  <div id="top">
    <select id="modelPick" title="Auto switch follows your model order; pick one model to use only that"></select>
    <div id="status"></div>
    <div id="costs" title="Click for costs by model"></div>
  </div>
  <div id="messages"></div>
  <form id="form">
    <textarea id="input" rows="3" placeholder="Ask about your code. Type @ to attach a file. Enter to send, Shift+Enter for a new line."></textarea>
    <div class="row">
      <label><input type="checkbox" id="includeSelection" checked> Include selection</label>
      <label title="Send the open folder's files and VS Code's Problems with each message (costs more tokens)"><input type="checkbox" id="includeProject"> Include project</label>
      <label title="The AI writes its changes straight into your files (and sees the project). Each change can be shown as a diff or undone."><input type="checkbox" id="autoEdit"> Auto edit</label>
      <span class="spacer"></span>
      <button type="button" id="autoFix" class="secondary" title="Fix everything in VS Code's Problems list automatically: the AI edits the files, then checks again (up to 3 rounds)">Auto fix</button>
      <button type="button" id="stop" hidden>Stop</button>
      <button type="submit" id="send">Send</button>
    </div>
  </form>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

function friendlyError(err: any): string {
  const msg: string = err?.message ?? String(err);
  if (/fetch failed|ECONNREFUSED|Connection error/i.test(msg + (err?.cause?.message ?? ''))) {
    return `Can't reach the model. Check your internet connection, or that Ollama / LM Studio is running. (${msg})`;
  }
  if (/model ['"]?[^'"]+['"]? not found|try pulling it/i.test(msg)) {
    return `That model isn't downloaded on this PC yet. Open AI Coder: Models → Ollama and click Download next to it. (${msg})`;
  }
  return msg;
}

/** A changed-files card as text, for Copy chat. */
function editsAsText(set: ChangeSet): string {
  const lines = [`**Changed ${set.changed.length} file(s)${set.undone ? ' (undone)' : ''}:**`];
  for (const c of set.changed) lines.push(`- ${c.path}${c.created ? ' (new)' : ''} +${c.added} −${c.removed}`);
  for (const f of set.failed) lines.push(`- ⚠ ${f}`);
  return lines.join('\n');
}

/** "AI Coder changed src/a.ts, src/b.ts · not applied: …", for the chat history. */
function describeChanges(set: ChangeSet | undefined): string {
  if (!set) return '';
  const parts = [];
  if (set.changed.length) parts.push(`AI Coder applied these changes to ${set.changed.map((c) => c.path).join(', ')}`);
  if (set.failed.length) parts.push(`not applied: ${set.failed.join('; ')}`);
  return parts.join(' · ');
}

/** Waits until VS Code has re-checked the changed files: problems stay quiet for 1.5 s (at most 15 s). */
function waitForDiagnostics(): Promise<void> {
  return new Promise((resolve) => {
    let quiet: NodeJS.Timeout;
    const done = () => {
      clearTimeout(quiet);
      clearTimeout(cap);
      sub.dispose();
      resolve();
    };
    const sub = vscode.languages.onDidChangeDiagnostics(() => {
      clearTimeout(quiet);
      quiet = setTimeout(done, 1500);
    });
    quiet = setTimeout(done, 3000); // no change at all: give the checker a moment to start
    const cap = setTimeout(done, 15000);
  });
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}
