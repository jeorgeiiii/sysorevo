// The "Models" panel in the AI Coder sidebar: your model order, and adding a model
// step by step (provider → model → key), with a Back button at every step.
import * as vscode from 'vscode';
import { ACTIVE_MODEL, ChatViewProvider } from './chatProvider';
import { formatCost, formatTokens, Price } from './pricing';
import { fetchModelList } from './llm';
import { listClaudeModels } from './anthropic';
import { fetchModelSize, fetchSizeTags, localSizes, pullModel, runningModels } from './ollama';
import { checkFit, Fit, getSpecs } from './hardware';
import { Better, betterSize, mapLimit, SizeCache } from './fitAdvisor';

/** Where model sizes are remembered (globalState), and for how long. */
const SIZES_KEY = 'aiCoder.ollamaSizes';
const SIZES_DAYS = 7;
import {
  chatAppSections, formatTags, getProvider, guessKeyProvider, isLocalProvider, isLocalUrl, keyMismatch, keyNameFor, LOCAL_COMPANIES,
  localCompany, MAIN_TASKS, maskKey, mergeModelLists, ModelEntry, modelTags, Provider, PROVIDERS, resolveModels, Tag, TAG_LABEL,
} from './providers';

type Where = 'main' | 'backup' | 'replace';

type FromWebview =
  | { type: 'ready' }
  | { type: 'copy'; text: string }
  | { type: 'openProvider'; provider: string; baseUrl?: string; replace?: string }
  /** `stay`: from the API keys screen, so don't go on to choosing a model. */
  | { type: 'saveKey'; provider: string; baseUrl?: string; key: string; force?: boolean; replace?: string; stay?: boolean }
  | { type: 'removeKey'; provider: string; baseUrl?: string }
  | { type: 'guessKey'; key: string }
  | { type: 'addModel'; provider: string; baseUrl?: string; model: string; context?: number; where: Where; replace?: string }
  | { type: 'move'; index: number; by: number }
  | { type: 'remove'; index: number }
  | { type: 'autoSwitch'; on: boolean }
  | { type: 'keyPage'; provider: string }
  | { type: 'setPrice'; index: number; input: number; output: number }
  | { type: 'clearPrice'; index: number }
  | { type: 'resetCosts' }
  | { type: 'runCheck' }
  /** Download a model into Ollama, then show the list again. */
  /** `force`: download even though the PC check said it won't run well. */
  | { type: 'pull'; model: string; replace?: string; force?: boolean }
  | { type: 'refreshLocal' }
  | { type: 'cancelPull'; model: string }
  | { type: 'installPage'; provider: string };

/** Where to take the panel when it is shown from a command. */
export interface ShowTarget {
  screen?: 'home' | 'providers' | 'paste' | 'costs' | 'keys' | 'check';
  /** Go straight to this provider's model list. */
  provider?: string;
  /** Offer to put the new model in place of this provider's models. */
  replace?: string;
}

export class ModelsViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  /** True once the page's script is running and can receive messages. */
  private ready = false;
  /** What show() asked for before the page was ready; done when it says it is. */
  private pending?: ShowTarget;
  /** True while "Check models" runs. */
  private checking = false;
  /** Ollama downloads in progress, by model name. */
  private pulls = new Map<string, AbortController>();
  /** Ollama model sizes, for "can this PC run it?". */
  private sizes?: SizeCache;
  /** Counts model lists shown: a slow check for an older list is dropped. */
  private listGen = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly openPage: (url: string) => Promise<void>,
    /** For this month's cost totals and resetting them. */
    private readonly chat: ChatViewProvider,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m: FromWebview) =>
      this.onMessage(m).catch((err) => this.post({ type: 'notice', kind: 'error', text: String(err?.message ?? err) })),
    );
  }

  /** Opens the panel in the sidebar, optionally at a given step. */
  async show(target: ShowTarget = {}): Promise<void> {
    await vscode.commands.executeCommand('aiCoder.models.focus');
    for (let i = 0; i < 60 && !this.view; i++) await new Promise((r) => setTimeout(r, 50));
    if (!this.ready) {
      // A message sent before the page's script runs is lost: do it when the page says "ready".
      this.pending = target;
      return;
    }
    await this.goTo(target);
  }

  private async goTo(target: ShowTarget): Promise<void> {
    await this.postState();
    if (target.provider) await this.openProvider(target.provider, undefined, target.replace);
    else this.post({ type: 'go', screen: target.screen ?? 'home' });
  }

  /** Re-sends the model order, e.g. after settings change. */
  refresh(): void {
    void this.postState();
    void this.postLocal();
  }

  private sizeCache(): SizeCache {
    if (!this.sizes) {
      const saved = this.context.globalState.get<{ at: number; sizes: Record<string, number>; tags: Record<string, string[]> }>(SIZES_KEY);
      const fresh = saved && Date.now() - saved.at < SIZES_DAYS * 86_400_000 ? saved : undefined;
      this.sizes = new SizeCache(
        { size: (m) => fetchModelSize(m), sizeTags: (n) => fetchSizeTags(n) },
        fresh,
        (data) => void this.context.globalState.update(SIZES_KEY, { at: fresh?.at ?? Date.now(), ...data }),
      );
    }
    return this.sizes;
  }

  /**
   * Badges every Ollama model in the list (fits / slow / too big for this PC), then looks for the
   * size of each that suits this PC best. Sends results as they come.
   */
  private async postFits(gen: number, ids: string[], installed: Set<string>): Promise<void> {
    const cache = this.sizeCache();
    const [specs, have] = await Promise.all([getSpecs(), localSizes(getProvider('ollama')!.baseUrl)]);
    const brief = (f: Fit) => ({ level: f.level, text: f.text, needs: f.needs });
    const fits: Record<string, Fit> = {};
    await mapLimit(ids, 6, async (id) => {
      const size = have[id] ?? have[`${id}:latest`] ?? (await cache.size(id));
      fits[id] = checkFit(specs, size);
    });
    if (gen !== this.listGen) return;
    const has = checkFit(specs, undefined).has;
    this.post({ type: 'fits', gen, has, fits: Object.fromEntries(Object.entries(fits).map(([k, f]) => [k, brief(f)])) });

    // Then: a better size for each (smaller if too big, bigger if there's room). Installed ones too.
    const better: Record<string, Better> = {};
    let last = Date.now();
    await mapLimit(ids, 3, async (id) => {
      if (gen !== this.listGen) return;
      const b = await betterSize(id, fits[id], specs, cache).catch(() => undefined);
      if (!b) return;
      better[id] = b;
      if (Date.now() - last > 400) {
        last = Date.now();
        this.post({ type: 'fits', gen, better: { ...better }, installed: [...installed] });
      }
    });
    if (gen === this.listGen) this.post({ type: 'fits', gen, better, installed: [...installed], done: true });
  }

  /** Every model on this PC (Ollama and LM Studio), grouped by company, marking the ones loaded right now. */
  private async postLocal(): Promise<void> {
    const sources = PROVIDERS.filter((p) => isLocalProvider(p.id));
    const lists = await Promise.all(
      sources.map(async (p) => ({
        p,
        ids: await this.liveList(p, p.baseUrl),
        running: p.id === 'ollama' ? await runningModels(p.baseUrl) : [],
        sizes: p.id === 'ollama' ? await localSizes(p.baseUrl) : {},
      })),
    );
    const specs = await getSpecs();
    const items = lists.flatMap(({ p, ids, running, sizes }) =>
      [...new Set(ids)].sort().map((id) => ({
        id,
        provider: p.id,
        providerLabel: p.label.replace(/ \(on this PC\)$/, ''),
        running: running.includes(id) || running.includes(`${id}:latest`),
        tags: formatTags(modelTags(p.id, id)),
        fit: sizes[id] ? (({ level, text }) => ({ level, text }))(checkFit(specs, sizes[id])) : undefined,
      })),
    );
    this.post({
      type: 'localModels',
      groups: localGroups(items).map((g) => ({ ...g, name: g.name.replace(/ · \d+ on this PC$/, ` · ${g.items.length}`) })),
      reachable: Object.fromEntries(lists.map(({ p, ids }) => [p.id, ids.length > 0])),
    });
  }

  private post(msg: unknown): void {
    this.view?.webview.postMessage(msg);
  }

  private cfg() {
    return vscode.workspace.getConfiguration('aiCoder');
  }

  private entries(): ModelEntry[] {
    return this.cfg().get<ModelEntry[]>('models', []);
  }

  private async save(entries: ModelEntry[]): Promise<void> {
    await this.cfg().update('models', entries, vscode.ConfigurationTarget.Global);
  }

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage('$(copy) AI Coder: copied.', 2000);
        break;
      case 'ready': {
        this.ready = true;
        const target = this.pending;
        this.pending = undefined;
        if (target) await this.goTo(target);
        else await this.postState();
        void this.postLocal();
        break;
      }
      case 'openProvider':
        await this.openProvider(m.provider, m.baseUrl, m.replace);
        break;
      case 'saveKey':
        await this.saveKey(m.provider, m.baseUrl, m.key, !!m.force, m.replace, !!m.stay);
        break;
      case 'removeKey': {
        const p = getProvider(m.provider);
        if (!p) return;
        const baseUrl = (p.id === 'custom' ? m.baseUrl ?? '' : p.baseUrl).replace(/\/+$/, '');
        if (!baseUrl) return;
        await this.context.secrets.delete(keyNameFor(p.id, baseUrl));
        await this.postState();
        this.post({ type: 'notice', kind: 'ok', text: `${p.id === 'custom' ? baseUrl : p.label}: key removed.` });
        break;
      }
      case 'guessKey':
        this.guess(m.key);
        break;
      case 'addModel':
        await this.addModel(m);
        break;
      case 'move': {
        const list = [...this.entries()];
        const to = m.index + m.by;
        if (to < 0 || to >= list.length) return;
        [list[m.index], list[to]] = [list[to], list[m.index]];
        await this.save(list);
        await this.context.globalState.update(ACTIVE_MODEL, undefined);
        break;
      }
      case 'remove':
        await this.save(this.entries().filter((_, i) => i !== m.index));
        await this.context.globalState.update(ACTIVE_MODEL, undefined);
        break;
      case 'autoSwitch':
        await this.cfg().update('autoSwitch', m.on, vscode.ConfigurationTarget.Global);
        break;
      case 'keyPage': {
        const p = getProvider(m.provider);
        if (p?.keyUrl) await this.openPage(p.keyUrl);
        break;
      }
      case 'setPrice': {
        const ok = (n: number) => Number.isFinite(n) && n >= 0;
        const list = this.entries();
        if (!list[m.index]) return;
        if (!ok(m.input) || !ok(m.output)) {
          this.post({ type: 'notice', kind: 'error', text: 'Prices must be numbers, 0 or more (US$ per 1 million tokens).' });
          return;
        }
        await this.save(list.map((e, i) => (i === m.index ? { ...e, price: { input: m.input, output: m.output } } : e)));
        this.post({ type: 'notice', kind: 'ok', text: `${list[m.index].model}: $${m.input} in / $${m.output} out per 1M tokens.` });
        break;
      }
      case 'clearPrice': {
        const list = this.entries();
        if (!list[m.index]) return;
        await this.save(list.map((e, i) => (i === m.index ? { ...e, price: undefined } : e)));
        this.post({ type: 'notice', kind: 'ok', text: `${list[m.index].model}: back to the built-in price.` });
        break;
      }
      case 'runCheck': {
        if (this.checking) return; // one check at a time
        this.checking = true;
        try {
          this.post({ type: 'checkStarted' });
          const models = await this.chat.checkModels((model, step, n, of) =>
            this.post({ type: 'checkProgress', text: `Model ${n} of ${of}: ${model} · ${step}…` }),
          );
          this.post({ type: 'checkResults', models });
          await this.postState(); // the check's requests show in Costs
        } finally {
          this.checking = false;
        }
        break;
      }
      case 'pull':
        await this.pull(m.model.trim(), m.replace, !!m.force);
        break;
      case 'refreshLocal':
        await this.postLocal();
        break;
      case 'cancelPull':
        this.pulls.get(m.model)?.abort();
        break;
      case 'installPage': {
        const p = getProvider(m.provider);
        if (p?.installUrl) await this.openPage(p.installUrl);
        break;
      }
      case 'resetCosts':
        await this.chat.resetTotals();
        await this.postState(); // show the zeroed totals straight away
        this.post({ type: 'notice', kind: 'ok', text: "This month's totals were reset." });
        break;
    }
  }

  /** The model order and the providers, with which keys are saved. */
  private async postState(): Promise<void> {
    const entries = this.entries();
    const { models, problems } = resolveModels(entries);
    const order = await Promise.all(
      models.map(async (m) => {
        // Its place in the settings list (which may also hold broken entries the panel doesn't show).
        const index = entries.findIndex(
          (e) => e.provider === m.provider && String(e.model).trim() === m.model && (e.provider !== 'custom' || (e.baseUrl ?? '').replace(/\/+$/, '') === m.baseUrl),
        );
        const own = entries[index]?.price;
        return {
          index,
          model: m.model,
          provider: getProvider(m.provider)?.label ?? m.provider,
          tags: formatTags(m.tags),
          missingKey: m.needsKey && !(await this.context.secrets.get(m.keyName)),
          price: priceText(m.price, m.free, m.provider, !!own),
          ownPrice: own ? { input: own.input, output: own.output } : undefined,
        };
      }),
    );
    const t = this.chat.monthTotals();
    const rows = Object.entries(t?.byModel ?? {})
      .sort((a, b) => b[1].cost - a[1].cost)
      .map(([model, x]) => ({
        model,
        cost: formatCost(x.cost),
        requests: x.requests,
        tokens: `${formatTokens(x.input)} in · ${formatTokens(x.output)} out`,
        unpriced: x.unpriced,
      }));
    const now = new Date();
    const costs = {
      month: t?.month ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
      total: formatCost(t?.cost ?? 0),
      unpriced: rows.reduce((n, r) => n + r.unpriced, 0),
      rows,
    };
    const providers = await Promise.all(
      PROVIDERS.map(async (p) => ({
        id: p.id,
        label: p.label,
        detail: p.detail,
        free: !!p.free,
        needsKey: p.needsKey,
        hasKey: p.needsKey && p.id !== 'custom' ? !!(await this.context.secrets.get(keyNameFor(p.id, p.baseUrl))) : false,
        keyUrl: p.keyUrl,
      })),
    );
    // "Other (OpenAI-compatible)" keys are kept per address: list the addresses your models use.
    const customKeys = await Promise.all(
      [...new Set(models.filter((m) => m.provider === 'custom' && m.needsKey).map((m) => m.baseUrl))].map(async (baseUrl) => ({
        baseUrl,
        hasKey: !!(await this.context.secrets.get(keyNameFor('custom', baseUrl))),
      })),
    );
    this.post({ type: 'state', order, problems, autoSwitch: this.cfg().get<boolean>('autoSwitch', true), providers, customKeys, costs });
  }

  /** Step 2: a provider's models, grouped by main task, with its key if one is needed. */
  private async openProvider(providerId: string, baseUrlIn?: string, replace?: string, refresh = false): Promise<void> {
    const p = getProvider(providerId);
    if (!p) return;
    const baseUrl = (p.id === 'custom' ? baseUrlIn ?? '' : baseUrlIn ?? p.baseUrl).trim().replace(/\/+$/, '');
    const head = { provider: p.id, label: p.label, baseUrl, replace, replaceLabel: getProvider(replace ?? '')?.label, refresh };
    if (p.id === 'custom' && !/^https?:\/\/\S+$/.test(baseUrl)) {
      this.post({ type: 'models', ...head, askBaseUrl: true, groups: [], others: [] });
      return;
    }
    const needsKey = p.needsKey && !isLocalUrl(baseUrl);
    const key = needsKey ? await this.context.secrets.get(keyNameFor(p.id, baseUrl)) : undefined;
    const common = { ...head, needsKey, hasKey: !!key, keyUrl: p.keyUrl, hasOrder: this.entries().length > 0 };
    const gen = ++this.listGen;
    this.post({ type: 'models', ...common, loading: true, groups: [], others: [] });

    const live = await this.liveList(p, baseUrl, key);
    const local = isLocalProvider(p.id);
    const { suggested, others } = mergeModelLists(p, live);
    const groupOf = (tags: Tag[]) => tags.find((t) => MAIN_TASKS.includes(t));
    const item = (c: (typeof suggested)[number]) => ({
      id: c.id,
      note: c.note + (c.context ? ` · ${(c.context / 1000).toLocaleString()}K context` : ''),
      tags: formatTags(modelTags(p.id, c.id)),
      context: c.context,
      notInstalled: local && c.installed === false,
    });
    // First the models the company's own chat app offers (company by company on OpenRouter),
    // then the other suggestions by task, then everything else.
    const byId = new Map(suggested.map((c) => [c.id, c]));
    const plain = (id: string) => ({ id, tags: formatTags(modelTags(p.id, id)) });
    const { sections, rest } = chatAppSections(p, [...suggested.map((c) => c.id), ...others]);
    const inSection = new Set(sections.flatMap((s) => s.ids));
    const left = suggested.filter((c) => !inSection.has(c.id));
    const groups = [
      ...sections.map((s) => ({ name: s.name, items: s.ids.map((id) => (byId.has(id) ? item(byId.get(id)!) : plain(id))) })),
      ...MAIN_TASKS.map((t) => ({ name: `Best for ${TAG_LABEL[t].toLowerCase()}`, items: left.filter((c) => groupOf(c.tags) === t).map(item) })),
      { name: 'Other suggestions', items: left.filter((c) => !groupOf(c.tags)).map(item) },
    ].filter((g) => g.items.length);
    let restOthers = rest.filter((id) => !byId.has(id));
    if (local) {
      // On this PC: one group per company, what you have first, then what you can download.
      groups.length = 0;
      groups.push(...localGroups([...suggested.map(item), ...restOthers.map(plain)]));
      restOthers = [];
    }
    let warning: string | undefined;
    if (local && !live.length) {
      warning = `Couldn't reach ${p.label} at ${baseUrl}. Install it and start it, then open this list again. Showing suggestions only.`;
    }
    else if (needsKey && !key && !live.length) warning = `Enter your ${p.label} key to see all its models.`;
    this.post({
      type: 'models',
      ...common,
      groups,
      othersTitle: local
        ? 'On this PC'
        : p.chatApp
        ? `Other ${p.chatApp.company} models (categories guessed from the name)`
        : sections.length
        ? 'Other companies (categories guessed from the name)'
        : `All ${p.label} models (categories guessed from the name)`,
      others: restOthers.map(plain),
      warning,
      canPull: p.id === 'ollama',
      installUrl: local ? p.installUrl : undefined,
      pulling: [...this.pulls.keys()],
      gen,
    });
    if (p.id === 'ollama') {
      const ids = groups.flatMap((g) => g.items.map((x) => x.id));
      const installed = new Set(live.flatMap((id) => [id, id.replace(/:latest$/, '')]));
      void this.postFits(gen, ids, installed);
    }
  }

  /** Downloads a model into Ollama with progress in the panel, then reloads the list. */
  private async pull(model: string, replace?: string, force = false): Promise<void> {
    const p = getProvider('ollama')!;
    if (!model || this.pulls.has(model)) return;
    // First: can this PC run it? Size from Ollama's registry, else guessed from the name ("…:9b").
    this.post({ type: 'pullCheck', model, level: 'checking', text: 'Checking your PC…' });
    const [size, specs] = await Promise.all([this.sizeCache().size(model), getSpecs()]);
    const fit = checkFit(specs, size);
    this.post({ type: 'pullCheck', model, ...fit });
    if (fit.level !== 'ok' && !force) return; // the panel asks: Download anyway?
    const ctl = new AbortController();
    this.pulls.set(model, ctl);
    let last = 0;
    const progress = (text: string) => this.post({ type: 'pullProgress', model, text });
    progress('Starting download…');
    try {
      await pullModel(
        p.baseUrl,
        model,
        ({ status, percent }) => {
          const now = Date.now();
          if (now - last < 250 && status !== 'success') return; // a few updates a second is plenty
          last = now;
          progress(percent === undefined ? status : `${status.replace(/^pulling [0-9a-f]{8,}$/, 'downloading')} · ${percent}%`);
        },
        ctl.signal,
      );
      this.post({ type: 'pullProgress', model, done: true });
      this.post({ type: 'notice', kind: 'ok', text: `${model} is downloaded. Pick it to use it.` });
    } catch (err: any) {
      this.post({ type: 'pullProgress', model, done: true });
      const msg = String(err?.message ?? err);
      const text = ctl.signal.aborted
        ? `Stopped downloading ${model}.`
        : /fetch failed|ECONNREFUSED/i.test(msg + (err?.cause?.message ?? ''))
        ? `Can't reach Ollama. Install it from ollama.com and start it, then try again.`
        : `Couldn't download ${model}: ${msg}`;
      this.post({ type: 'notice', kind: ctl.signal.aborted ? 'ok' : 'error', text });
    } finally {
      this.pulls.delete(model);
    }
    await this.openProvider('ollama', undefined, replace, true);
    await this.postLocal();
  }

  private async liveList(p: Provider, baseUrl: string, key?: string): Promise<string[]> {
    if (!key && !p.publicList && !isLocalUrl(baseUrl) && p.needsKey) return [];
    try {
      if (p.kind === 'anthropic') return key ? await listClaudeModels(key) : [];
      return (await fetchModelList(baseUrl, key)).ids;
    } catch {
      return [];
    }
  }

  /** Stores a key, unless it clearly belongs to another provider (then says which). */
  private async saveKey(
    providerId: string,
    baseUrlIn: string | undefined,
    raw: string,
    force: boolean,
    replace?: string,
    stay = false,
  ): Promise<void> {
    const p = getProvider(providerId);
    const key = raw.trim();
    if (!p || !key) return;
    const baseUrl = (baseUrlIn ?? p.baseUrl).trim().replace(/\/+$/, '');
    if (!baseUrl) return; // an "Other" key needs its address: it is stored per address
    if (!force) {
      const wrong = keyMismatch(p.id, key);
      if (wrong?.note) {
        this.post({ type: 'keyProblem', provider: p.id, text: wrong.note });
        return;
      }
      if (wrong?.belongsTo) {
        const q = wrong.belongsTo;
        this.post({
          type: 'keyProblem',
          provider: p.id,
          text: `This looks like a ${q.label} key (${maskKey(key)}), not a ${p.label} key.`,
          suggest: { id: q.id, label: q.label },
        });
        return;
      }
    }
    await this.context.secrets.store(keyNameFor(p.id, baseUrl), key);
    await this.postState();
    this.post({ type: 'notice', kind: 'ok', text: `${p.id === 'custom' ? baseUrl : p.label}: key saved.` });
    // From the API keys screen, stay there; otherwise go on to choosing a model.
    if (!stay) await this.openProvider(p.id, p.id === 'custom' ? baseUrl : undefined, replace);
  }

  /** Works out which provider a pasted key is for. */
  private guess(raw: string): void {
    const key = raw.trim();
    if (!key) return;
    const g = guessKeyProvider(key);
    this.post({
      type: 'guess',
      masked: maskKey(key),
      sure: g.sure,
      note: g.note,
      providers: g.providers.map((id) => ({ id, label: getProvider(id)?.label ?? id })),
    });
  }

  private async addModel(m: Extract<FromWebview, { type: 'addModel' }>): Promise<void> {
    const p = getProvider(m.provider);
    const model = m.model.trim();
    if (!p || !model) return;
    const entry: ModelEntry = {
      provider: p.id,
      model,
      ...(p.id === 'custom' && m.baseUrl ? { baseUrl: m.baseUrl.trim().replace(/\/+$/, '') } : {}),
      ...(m.context ? { contextTokens: m.context } : {}),
    };
    const current = this.entries();
    const others = m.replace ? current.filter((e) => e.provider !== m.replace) : current;
    const next = m.where === 'backup' ? [...current, entry] : m.where === 'replace' ? [entry, ...others] : [entry, ...current];
    await this.save(next);
    await this.context.globalState.update(ACTIVE_MODEL, undefined);
    // With a second model, switching to it is the point of having backups.
    if (current.length === 1 && next.length === 2) {
      await this.cfg().update('autoSwitch', true, vscode.ConfigurationTarget.Global);
    }
    await this.postState();
    this.post({ type: 'go', screen: 'home' });
    this.post({
      type: 'notice',
      kind: 'ok',
      text: `${model} is now model ${next.indexOf(entry) + 1} of ${next.length}.`,
    });
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = makeNonce();
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'models.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'models.js'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>AI Coder models</title>
</head>
<body>
  <div id="notice" hidden></div>
  <div id="screen"></div>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

type LocalItem = { id: string; notInstalled?: boolean };

/** Local models in one group per company: companies you have models from first, installed models first. */
function localGroups<T extends LocalItem>(items: T[]): { name: string; items: T[] }[] {
  const byCompany = new Map<string, T[]>();
  for (const it of items) {
    const c = localCompany(it.id);
    if (!byCompany.has(c)) byCompany.set(c, []);
    byCompany.get(c)!.push(it);
  }
  const order = [...LOCAL_COMPANIES.map((c) => c.name), 'Other makers'];
  const have = (list: T[]) => list.filter((x) => !x.notInstalled).length;
  return [...byCompany.entries()]
    .sort((a, b) => (have(b[1]) > 0 ? 1 : 0) - (have(a[1]) > 0 ? 1 : 0) || order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([company, list]) => {
      const n = have(list);
      return {
        name: n ? `${company} · ${n} on this PC` : company,
        items: [...list].sort((a, b) => Number(!!a.notInstalled) - Number(!!b.notInstalled)),
      };
    });
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

/** "$2 in / $10 out per 1M", "free", or why it isn't known. */
function priceText(price: Price | undefined, free: boolean, provider: string, own: boolean): string {
  if (price) return `$${price.input} in / $${price.output} out per 1M tokens${own ? ' (your price)' : ''}`;
  if (free) return 'free (runs on this PC)';
  if (provider === 'openrouter') return 'read from OpenRouter';
  return 'price unknown';
}
