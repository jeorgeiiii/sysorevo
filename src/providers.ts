// Every provider the extension can talk to. All but Anthropic speak the
// OpenAI-compatible /chat/completions format; Anthropic uses its official SDK.

import { claudePrice, CLAUDE_PRICES, Price } from './pricing';
import type { ChatMessage } from './llm';

export type ProviderKind = 'openai' | 'anthropic';

/** What a model is good for. The first three are the main task types. */
export type Tag =
  | 'coding' | 'docs' | 'writing'
  | 'reasoning' | 'math' | 'agents' | 'fast' | 'cheap' | 'long' | 'vision' | 'private' | 'free' | 'notChat';

export const TAG_LABEL: Record<Tag, string> = {
  coding: 'Coding',
  docs: 'Reading docs',
  writing: 'Writing',
  reasoning: 'Reasoning',
  math: 'Math',
  agents: 'Agents',
  fast: 'Fast',
  cheap: 'Cheap',
  long: 'Long context',
  vision: 'Vision',
  private: 'Private',
  free: 'Free',
  notChat: 'Not a chat model',
};

/** The three main task types, in the order the picker groups them. */
export const MAIN_TASKS: Tag[] = ['coding', 'docs', 'writing'];

/** A suggested model shown in the picker before (or alongside) the provider's live list. */
export interface CatalogModel {
  id: string;
  note: string;
  /** What it suits, best first. */
  tags: Tag[];
  /** Context window in tokens, where the provider states it. */
  context?: number;
  /** US dollars per 1M tokens, where known. */
  price?: Price;
}

export interface Provider {
  id: string;
  label: string;
  kind: ProviderKind;
  /** Empty for "custom": the model entry gives its own baseUrl. */
  baseUrl: string;
  needsKey: boolean;
  /** Where to get a key. */
  keyUrl?: string;
  /** What it is good for, shown in the model picker. */
  detail: string;
  /** Suggested models. Names checked on the provider's docs in Dec 2026. */
  catalog?: CatalogModel[];
  /** Its /models list can be read without a key. */
  publicList?: boolean;
  /** Runs on this PC: costs nothing. */
  free?: boolean;
  /** Where to download the app that serves the models (local providers). */
  installUrl?: string;
  /**
   * The company's own chat app and the models it offers there, in the app's order. The model
   * picker lists these first, then the company's other models. Checked Dec 2026; app menus change often.
   */
  chatApp?: { name: string; company: string; models: string[] };
  /** How OpenRouter names this company's models ("anthropic/…"), to sort its list by company the same way. */
  openRouterPrefix?: string;
}

const M = 1_000_000;

export const PROVIDERS: Provider[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    needsKey: true,
    keyUrl: 'https://openrouter.ai/keys',
    detail: 'One key for almost every model: DeepSeek, Qwen, Kimi, GLM, Gemma, Llama, Mistral, Nemotron, Phi, Claude, GPT',
    publicList: true, // the full list (hundreds of models) loads without a key
  },
  {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    needsKey: true,
    keyUrl: 'https://platform.claude.com/settings/keys',
    detail: 'Claude Opus, Sonnet, Haiku. Needs an API key: a Claude Pro plan does not work here',
    chatApp: { name: 'Claude app', company: 'Claude', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'] },
    openRouterPrefix: 'anthropic',
    catalog: [
      { id: 'claude-opus-5-5', note: 'Strong all-rounder for hard coding · $4 / $20 per 1M tokens', tags: ['coding', 'writing', 'reasoning', 'agents', 'long', 'vision'], context: M, price: CLAUDE_PRICES['claude-opus-5-5'] },
      { id: 'claude-sonnet-5-5', note: 'Everyday coding, fast · $2 / $10', tags: ['coding', 'docs', 'writing', 'agents', 'long', 'vision'], context: M, price: CLAUDE_PRICES['claude-sonnet-5-5'] },
      { id: 'claude-haiku-5-5', note: 'Cheapest and quickest · $0.10 / $0.50 (5x above 100K-token prompts)', tags: ['docs', 'fast', 'cheap', 'long', 'vision'], context: M, price: CLAUDE_PRICES['claude-haiku-5-5'] },
      { id: 'claude-fable-5-2', note: 'Most capable, slowest, priciest · $8 / $40', tags: ['coding', 'writing', 'reasoning', 'math', 'agents', 'long'], context: M, price: CLAUDE_PRICES['claude-fable-5-2'] },
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    needsKey: true,
    keyUrl: 'https://platform.openai.com/api-keys',
    detail: 'GPT models',
    chatApp: { name: 'ChatGPT app', company: 'OpenAI', models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'] },
    openRouterPrefix: 'openai',
    catalog: [
      { id: 'gpt-6.3-astra', note: 'Flagship, complex reasoning and coding', tags: ['coding', 'reasoning', 'math', 'writing', 'long'], context: 1_050_000 },
      { id: 'gpt-6.2-sol', note: 'Everyday coding and agents, balanced cost', tags: ['coding', 'agents', 'docs', 'long'], context: 1_050_000 },
      { id: 'gpt-6.1-terra', note: 'Fast and efficient', tags: ['docs', 'writing', 'fast', 'long'], context: 1_050_000 },
      { id: 'gpt-6-luna', note: 'Cheapest, high volume', tags: ['docs', 'cheap', 'fast', 'long'], context: 1_050_000 },
    ],
  },
  {
    id: 'nvidia',
    label: 'NVIDIA (build.nvidia.com)',
    kind: 'openai',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    needsKey: true,
    keyUrl: 'https://build.nvidia.com',
    detail: 'Nemotron, plus hosted Kimi, GLM, Qwen and more (Phi: use Ollama)',
    publicList: true,
    catalog: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', note: 'Biggest Nemotron, agentic reasoning', tags: ['reasoning', 'agents', 'math', 'long'], context: M },
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', note: 'Fast Nemotron for agent tasks', tags: ['agents', 'fast'] },
      { id: 'nvidia/nemotron-3.5-bolt-e4b', note: 'Small Nemotron: reasoning, tools, chat', tags: ['reasoning', 'fast', 'cheap'] },
      { id: 'moonshotai/kimi-k3.1-pro', note: 'Kimi K3.1 Pro, agentic coding', tags: ['coding', 'agents', 'long'], context: M },
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com',
    needsKey: true,
    keyUrl: 'https://platform.deepseek.com/api_keys',
    detail: 'DeepSeek V4 family, cheap',
    chatApp: { name: 'DeepSeek app', company: 'DeepSeek', models: ['deepseek-flash|deepseek-v4.1-flash'] },
    openRouterPrefix: 'deepseek',
    catalog: [
      { id: 'deepseek-flash', note: 'V4.1 Flash: cheap everyday coding', tags: ['coding', 'cheap', 'fast', 'long'], context: M },
      { id: 'deepseek-v4-pro', note: 'Flagship, thinks before answering', tags: ['coding', 'reasoning', 'math', 'long'], context: M },
    ],
  },
  {
    id: 'google',
    label: 'Google (Gemini API)',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needsKey: true,
    keyUrl: 'https://aistudio.google.com/apikey',
    detail: 'Gemini and Gemma',
    chatApp: { name: 'Gemini app', company: 'Google Gemini', models: ['gemini-3.8-flash'] },
    openRouterPrefix: 'google',
    catalog: [
      { id: 'gemini-3.8-flash', note: 'Newest Gemini: software engineering and agents', tags: ['coding', 'agents', 'long', 'vision'] },
      { id: 'gemini-3.5-flash-lite', note: 'Cheapest, quickest Gemini', tags: ['docs', 'fast', 'cheap'] },
    ],
  },
  {
    id: 'mistral',
    label: 'Mistral',
    kind: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    needsKey: true,
    keyUrl: 'https://console.mistral.ai/api-keys',
    detail: 'Mistral Large, Small, Ministral',
    chatApp: { name: 'Le Chat app', company: 'Mistral', models: ['mistral-large-4-0'] },
    openRouterPrefix: 'mistralai',
    catalog: [
      { id: 'mistral-large-4-0', note: 'Flagship, open-weight, agentic coding', tags: ['coding', 'writing', 'agents', 'long'], context: M },
      { id: 'mistral-small-4-0-26-03', note: 'Small and cheap, Apache 2.0', tags: ['docs', 'cheap', 'fast'], context: 256_000 },
    ],
  },
  {
    id: 'moonshot',
    label: 'Moonshot (Kimi)',
    kind: 'openai',
    baseUrl: 'https://api.moonshot.ai/v1',
    needsKey: true,
    keyUrl: 'https://platform.moonshot.ai',
    detail: 'Kimi models',
    chatApp: { name: 'Kimi app', company: 'Kimi', models: ['kimi-k3.1-pro'] },
    openRouterPrefix: 'moonshotai',
    catalog: [
      { id: 'kimi-k3.1-pro', note: 'Kimi K3.1 Pro, agentic coding', tags: ['coding', 'agents', 'long'], context: M },
    ],
  },
  {
    id: 'zai',
    label: 'Z.ai (GLM)',
    kind: 'openai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    needsKey: true,
    keyUrl: 'https://z.ai',
    detail: 'GLM models',
    chatApp: { name: 'Z.ai chat app', company: 'GLM', models: ['glm-5.4', 'glm-5.3'] },
    openRouterPrefix: 'z-ai',
    catalog: [
      { id: 'glm-5.4', note: 'Latest flagship', tags: ['coding', 'reasoning', 'writing'] },
      { id: 'glm-5.3', note: 'Strong coding', tags: ['coding', 'agents'] },
      { id: 'glm-5.3-flash', note: 'Fast, low cost', tags: ['docs', 'fast', 'cheap'] },
      { id: 'glm-4.7-flash', note: 'Free tier', tags: ['docs', 'fast', 'free'] },
    ],
  },
  {
    id: 'qwen',
    label: 'Alibaba Cloud (Qwen)',
    kind: 'openai',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    needsKey: true,
    keyUrl: 'https://modelstudio.console.alibabacloud.com',
    detail: 'Qwen models, plus hosted DeepSeek, GLM, Kimi',
    chatApp: { name: 'Qwen Chat app', company: 'Qwen', models: ['qwen4-max', 'qwen3.7-plus'] },
    openRouterPrefix: 'qwen',
    catalog: [
      { id: 'qwen4-max', note: 'Best Qwen: complex reasoning and coding', tags: ['coding', 'reasoning', 'math'] },
      { id: 'qwen3.7-plus', note: 'Balanced speed and cost', tags: ['docs', 'coding', 'writing'] },
      { id: 'qwen3.8-flash', note: 'Fast and cheap', tags: ['docs', 'fast', 'cheap'] },
      { id: 'kimi-k3.1-pro', note: 'Kimi K3.1 Pro (hosted here)', tags: ['coding', 'agents', 'long'] },
    ],
  },
  {
    id: 'xai',
    label: 'xAI (Grok)',
    kind: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    needsKey: true,
    keyUrl: 'https://console.x.ai',
    detail: 'Grok models',
    chatApp: { name: 'Grok app', company: 'Grok', models: ['grok-4.7', 'grok-4.20-0309-non-reasoning|grok-4.20'] },
    openRouterPrefix: 'x-ai',
    catalog: [
      { id: 'grok-4.7', note: 'Most capable Grok, code and chat', tags: ['coding', 'writing', 'reasoning'], context: 500_000 },
      { id: 'grok-4.6', note: 'Previous release', tags: ['writing', 'coding'], context: 500_000 },
      { id: 'grok-4.20-0309-reasoning', note: 'Reasoning', tags: ['reasoning', 'math', 'long'], context: M },
      { id: 'grok-4.20-0309-non-reasoning', note: 'Quick answers, no reasoning', tags: ['writing', 'fast', 'long'], context: M },
    ],
  },
  {
    id: 'groq',
    label: 'Groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    needsKey: true,
    keyUrl: 'https://console.groq.com/keys',
    detail: 'Very fast open models: Llama, Qwen, Kimi, gpt-oss and more (free tier)',
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    kind: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    needsKey: true,
    keyUrl: 'https://cloud.cerebras.ai',
    detail: 'Very fast open models: Llama, Qwen, gpt-oss and more (free tier)',
  },
  {
    id: 'ollama',
    label: 'Ollama (on this PC)',
    kind: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    needsKey: false,
    free: true,
    detail: 'Free and private: MiMo, Llama, Qwen, Gemma, Phi, Mistral, DeepSeek, gpt-oss, GLM, Granite, Nemotron...',
    installUrl: 'https://ollama.com/download',
    // Names from ollama.com/library, Dec 2026. Sizes chosen to run on a laptop GPU; bigger ones exist.
    // The picker groups them by company (localCompany) and offers to download the missing ones.
    catalog: [
      { id: 'mimo-v2.6:9b', note: 'Xiaomi MiMo V2.6, 9B: code and agents, vision, thinking', tags: ['coding', 'agents', 'reasoning', 'vision', 'private'] },
      { id: 'llama3.2:3b', note: 'Meta Llama 3.2, 3B, small and quick', tags: ['docs', 'writing', 'fast', 'private'] },
      { id: 'llama3.1:8b', note: 'Meta Llama 3.1, 8B, all-rounder', tags: ['writing', 'docs', 'private'] },
      { id: 'qwen3.5:9b', note: 'Alibaba Qwen 3.5, 9B', tags: ['coding', 'reasoning', 'writing', 'private'] },
      { id: 'qwen2.5-coder:7b', note: 'Alibaba Qwen 2.5 Coder, 7B', tags: ['coding', 'fast', 'private'] },
      { id: 'qwen3-coder:30b', note: 'Alibaba Qwen 3 Coder, 30B (MoE): needs ~20 GB', tags: ['coding', 'agents', 'private'] },
      { id: 'qwen3.8', note: 'Alibaba Qwen 3.8 27B: strong coding, needs a big GPU', tags: ['coding', 'reasoning', 'private'] },
      { id: 'gemma4:e4b', note: 'Google Gemma 4, small', tags: ['writing', 'fast', 'private'] },
      { id: 'gemma4:12b', note: 'Google Gemma 4, 12B', tags: ['writing', 'docs', 'vision', 'private'] },
      { id: 'phi4-mini', note: 'Microsoft Phi-4 mini, 3.8B, small and quick', tags: ['docs', 'math', 'fast', 'private'] },
      { id: 'phi4', note: 'Microsoft Phi-4, 14B', tags: ['reasoning', 'math', 'coding', 'private'] },
      { id: 'phi4-reasoning:14b', note: 'Microsoft Phi-4 reasoning, 14B', tags: ['reasoning', 'math', 'private'] },
      { id: 'mistral:7b', note: 'Mistral 7B', tags: ['writing', 'docs', 'fast', 'private'] },
      { id: 'ministral-3:8b', note: 'Mistral Ministral 3, 8B', tags: ['writing', 'agents', 'fast', 'private'] },
      { id: 'mistral-nemo:12b', note: 'Mistral NeMo (with NVIDIA), 12B, long context', tags: ['writing', 'docs', 'long', 'private'] },
      { id: 'devstral-small-2:24b', note: 'Mistral Devstral Small 2, 24B: coding agent', tags: ['coding', 'agents', 'private'] },
      { id: 'deepseek-r1:8b', note: 'DeepSeek R1, 8B: thinks before answering', tags: ['reasoning', 'math', 'private'] },
      { id: 'deepseek-coder-v2:16b', note: 'DeepSeek Coder V2, 16B (MoE)', tags: ['coding', 'private'] },
      { id: 'gpt-oss:20b', note: 'OpenAI open model, 20B', tags: ['coding', 'reasoning', 'agents', 'private'] },
      { id: 'nemotron-3-nano:4b', note: 'NVIDIA Nemotron 3 Nano, 4B', tags: ['agents', 'fast', 'private'] },
      { id: 'granite4:3b', note: 'IBM Granite 4, 3B', tags: ['docs', 'fast', 'private'] },
      { id: 'glm4:9b', note: 'Z.ai GLM-4, 9B', tags: ['writing', 'coding', 'private'] },
      { id: 'aya-expanse:8b', note: 'Cohere Aya Expanse, 8B: many languages', tags: ['writing', 'docs', 'private'] },
      { id: 'olmo2:7b', note: 'Allen AI OLMo 2, 7B: fully open', tags: ['writing', 'docs', 'private'] },
      { id: 'lfm2.5-thinking:1.2b', note: 'Liquid AI LFM 2.5 thinking, 1.2B: tiny', tags: ['reasoning', 'fast', 'private'] },
    ],
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (on this PC)',
    kind: 'openai',
    baseUrl: 'http://localhost:1234/v1',
    needsKey: false,
    free: true,
    detail: 'Free and private, any model LM Studio has loaded',
    installUrl: 'https://lmstudio.ai',
  },
  {
    id: 'custom',
    label: 'Other (OpenAI-compatible)',
    kind: 'openai',
    baseUrl: '',
    needsKey: true,
    detail: 'Any other provider: give its API address yourself',
  },
];

/**
 * Merges the built-in suggestions with the provider's live list.
 * With a live list, suggestions it doesn't contain are dropped (names change),
 * except on Ollama, where they are models you can still download.
 */
export function mergeModelLists(
  p: Provider,
  live: string[],
): { suggested: (CatalogModel & { installed?: boolean })[]; others: string[] } {
  const liveSet = new Set(live);
  const local = p.id === 'ollama' || p.id === 'lmstudio';
  const matches = (id: string) => liveSet.has(id) || (local && liveSet.has(id.includes(':') ? id : `${id}:latest`));
  const suggested = (p.catalog ?? [])
    .filter((c) => live.length === 0 || local || matches(c.id))
    .map((c) => (local ? { ...c, installed: matches(c.id) } : c));
  const taken = new Set(suggested.map((c) => c.id));
  const others = [...new Set(live)].filter((id) => !taken.has(id) && !(local && taken.has(id.replace(/:latest$/, '')))).sort();
  return { suggested, others };
}

/** Ollama and LM Studio: models run on this PC. */
export function isLocalProvider(providerId: string): boolean {
  return providerId === 'ollama' || providerId === 'lmstudio';
}

/** Who makes a local model, by its name. In picker order; "Other makers" catches the rest. */
export const LOCAL_COMPANIES: { name: string; match: RegExp }[] = [
  { name: 'Xiaomi (MiMo)', match: /^mimo/ },
  { name: 'Meta (Llama)', match: /^(meta-)?(llama|codellama|llava-llama|muse-)/ },
  { name: 'Alibaba (Qwen)', match: /^(qwen|qwq|codeqwen|marco-o1)/ },
  { name: 'Google (Gemma)', match: /^(google-)?(gemma|codegemma|shieldgemma|embeddinggemma|translategemma|medgemma|functiongemma)/ },
  { name: 'Microsoft (Phi)', match: /^(microsoft-)?(phi|orca|wizardlm2)/ },
  { name: 'Mistral AI', match: /^(mistralai-)?(mistral|mixtral|ministral|codestral|devstral|magistral|mathstral|pixtral)/ },
  { name: 'DeepSeek', match: /^deepseek/ },
  { name: 'OpenAI (gpt-oss)', match: /^(openai-)?gpt-oss/ },
  { name: 'NVIDIA (Nemotron)', match: /^(nvidia-)?(nemotron|llama3-chatqa)/ },
  { name: 'IBM (Granite)', match: /^(ibm-)?granite/ },
  { name: 'Z.ai (GLM)', match: /^(glm|codegeex|chatglm)/ },
  { name: 'Moonshot (Kimi)', match: /^kimi/ },
  { name: 'MiniMax', match: /^minimax/ },
  { name: 'Cohere (Command, Aya)', match: /^(command|aya|north-)/ },
  { name: 'Tencent (Hunyuan)', match: /^(hy\d|hunyuan)/ },
  { name: 'LG (EXAONE)', match: /^exaone/ },
  { name: 'Liquid AI (LFM)', match: /^lfm/ },
  { name: 'Allen AI (OLMo)', match: /^(olmo|tulu|molmo)/ },
  { name: 'TII (Falcon)', match: /^falcon/ },
  { name: 'Nous Research (Hermes)', match: /^(nous-)?hermes/ },
  { name: '01.AI (Yi)', match: /^yi(-|:|$)/ },
];

/**
 * The company behind a local model name: "mimo-v2.6:9b" → "Xiaomi (MiMo)".
 * Ignores a "maker/" prefix, as LM Studio writes "qwen/qwen3-8b".
 */
export function localCompany(model: string): string {
  const bare = model.toLowerCase().replace(/^.*\//, '');
  return LOCAL_COMPANIES.find((c) => c.match.test(bare))?.name ?? 'Other makers';
}

/** One model name for matching across providers: "anthropic/claude-opus-5.5" and "claude-opus-5-5" are the same model. */
export function modelKey(id: string): string {
  return id.toLowerCase().replace(/^[^/]+\//, '').replace(/:.*$/, '').replace(/[._]/g, '-');
}

export interface PickerSection {
  name: string;
  ids: string[];
}

/**
 * Sorts a provider's models the way its company's own chat app shows them: the app's models
 * first (in the app's order), then the company's other models. OpenRouter's list holds every
 * company, so there it is done company by company. `rest` is everything not in a section.
 */
export function chatAppSections(p: Provider, ids: string[]): { sections: PickerSection[]; rest: string[] } {
  const used = new Set<string>();
  const pick = (want: string[], from: string[]) => {
    // Several names can be the same model ("…:batch", "…:free"): prefer the plain one.
    const byKey = new Map<string, string>();
    for (const id of from) {
      const k = modelKey(id);
      const had = byKey.get(k);
      if (!had || (had.includes(':') && !id.includes(':'))) byKey.set(k, id);
    }
    const out: string[] = [];
    for (const w of want) {
      // "a|b": the provider's own name first, then another name for it (e.g. OpenRouter's).
      const id = w.split('|').map((name) => byKey.get(modelKey(name))).find(Boolean);
      if (id && !used.has(id)) {
        out.push(id);
        used.add(id);
      }
    }
    return out;
  };
  const sections: PickerSection[] = [];
  if (p.chatApp) {
    const app = pick(p.chatApp.models, ids);
    if (app.length) sections.push({ name: `In the ${p.chatApp.name}`, ids: app });
  } else if (p.id === 'openrouter') {
    for (const q of PROVIDERS) {
      if (!q.chatApp || !q.openRouterPrefix) continue;
      const mine = ids.filter((id) => id.startsWith(q.openRouterPrefix + '/'));
      if (!mine.length) continue;
      const app = pick(q.chatApp.models, mine);
      const other = mine.filter((id) => !used.has(id)).sort();
      other.forEach((id) => used.add(id));
      if (app.length) sections.push({ name: `${q.chatApp.company}: in the ${q.chatApp.name}`, ids: app });
      if (other.length) sections.push({ name: `${q.chatApp.company}: other models`, ids: other });
    }
  }
  return { sections, rest: ids.filter((id) => !used.has(id)) };
}

export function getProvider(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/** One step in the user's model order, as stored in the aiCoder.models setting. */
export interface ModelEntry {
  provider: string;
  model: string;
  /** Required for "custom"; overrides the provider's address otherwise. */
  baseUrl?: string;
  /** Context window in tokens, if known and not read automatically. */
  contextTokens?: number;
  /** Your own price, US dollars per 1M tokens. Overrides any built-in or published price. */
  price?: Price;
}

export interface ResolvedModel extends ModelEntry {
  id: string;
  label: string;
  provider: string;
  kind: ProviderKind;
  baseUrl: string;
  needsKey: boolean;
  /** Secret-storage name of this model's API key. */
  keyName: string;
  /** Free (runs locally). */
  free: boolean;
  /** What it suits, best first. */
  tags: Tag[];
}

/** Validates the user's entries and fills in provider details. Skips broken ones. */
export function resolveModels(entries: unknown): { models: ResolvedModel[]; problems: string[] } {
  const models: ResolvedModel[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const e = raw as Partial<ModelEntry>;
    const p = getProvider(String(e?.provider ?? ''));
    const model = String(e?.model ?? '').trim();
    if (!p) {
      problems.push(`Unknown provider "${e?.provider}"`);
      continue;
    }
    if (!model) {
      problems.push(`A ${p.label} entry has no model name`);
      continue;
    }
    const baseUrl = (e.baseUrl ?? p.baseUrl).trim().replace(/\/+$/, '');
    if (!baseUrl) {
      problems.push(`${model}: "Other" providers need a baseUrl`);
      continue;
    }
    const id = `${p.id}:${model}@${baseUrl}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const own = validPrice(e.price);
    models.push({
      ...e,
      price: own ?? (p.catalog ?? []).find((c) => c.id === model)?.price ?? (p.kind === 'anthropic' ? claudePrice(model) : undefined),
      free: !!p.free || isLocalUrl(baseUrl),
      id,
      provider: p.id,
      model,
      kind: p.kind,
      baseUrl,
      needsKey: p.needsKey && !isLocalUrl(baseUrl),
      keyName: keyNameFor(p.id, baseUrl),
      label: `${model} · ${p.id === 'custom' ? hostOf(baseUrl) : p.label}`,
      tags: modelTags(p.id, model),
    });
  }
  return { models, problems };
}

/** Secret-storage name of a provider's API key. "Other" providers get one key per address. */
export function keyNameFor(providerId: string, baseUrl: string): string {
  return providerId === 'custom' ? `aiCoder.key.custom.${hostOf(baseUrl)}` : `aiCoder.key.${providerId}`;
}

function validPrice(p: unknown): Price | undefined {
  const x = p as Partial<Price> | undefined;
  return x && typeof x.input === 'number' && typeof x.output === 'number' && x.input >= 0 && x.output >= 0
    ? { input: x.input, output: x.output }
    : undefined;
}

export function isLocalUrl(url: string): boolean {
  const host = hostOf(url);
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** What a pasted API key looks like it belongs to. */
export interface KeyGuess {
  /** Provider ids it could be for, most likely first. Empty if unknown or unusable. */
  providers: string[];
  /** True when the format belongs to one provider only. */
  sure: boolean;
  /** Why the key can't be used, or what to check. */
  note?: string;
}

/** Recognises a provider from the shape of its API key. Never sends the key anywhere. */
export function guessKeyProvider(raw: string): KeyGuess {
  const k = raw.trim();
  const one = (id: string): KeyGuess => ({ providers: [id], sure: true });
  const some = (...ids: string[]): KeyGuess => ({ providers: ids, sure: false });
  if (/^sk-ant-admin/.test(k)) {
    return { providers: [], sure: true, note: 'This is an Anthropic Admin key. Chat needs a regular API key (it starts with sk-ant-api).' };
  }
  if (/^sk-ant-/.test(k)) return one('anthropic');
  if (/^sk-or-/.test(k)) return one('openrouter');
  if (/^gsk_/.test(k)) return one('groq');
  if (/^csk-/.test(k)) return one('cerebras');
  if (/^nvapi-/.test(k)) return one('nvidia');
  if (/^xai-/.test(k)) return one('xai');
  if (/^AIza[0-9A-Za-z_-]{30,}$/.test(k)) return one('google');
  if (/^sk-admin-/.test(k)) {
    return { providers: [], sure: true, note: 'This is an OpenAI Admin key. Chat needs a project API key (it starts with sk-proj-).' };
  }
  if (/^sk-(proj|svcacct)-/.test(k)) return one('openai');
  if (/^hf_/.test(k)) {
    return { providers: [], sure: true, note: 'This is a Hugging Face token. Hugging Face isn\'t built in: use "Other (OpenAI-compatible)" with https://router.huggingface.co/v1.' };
  }
  if (/^[0-9a-f]{32}\.[0-9A-Za-z]{16}$/.test(k)) return one('zai');
  if (/^sk-[0-9a-f]{32}$/.test(k)) return some('deepseek', 'qwen');
  if (/^sk-[A-Za-z0-9]{48}$/.test(k)) return some('openai', 'moonshot');
  if (/^sk-/.test(k)) return some('openai', 'deepseek', 'moonshot', 'qwen');
  if (/^[A-Za-z0-9]{32}$/.test(k)) return some('mistral');
  return { providers: [], sure: false };
}

/**
 * A key saved for `providerId` that clearly belongs to another provider.
 * Undefined when it fits, or when its format doesn't say ("custom" accepts anything).
 */
export function keyMismatch(providerId: string, key: string): { belongsTo?: Provider; note?: string } | undefined {
  if (providerId === 'custom' || !key.trim()) return undefined;
  const g = guessKeyProvider(key);
  if (!g.sure) return undefined;
  if (g.note) return { note: g.note };
  if (g.providers.includes(providerId)) return undefined;
  return { belongsTo: getProvider(g.providers[0]) };
}

/** "gsk_…OiJ3": enough to recognise a key without showing it. */
export function maskKey(key: string): string {
  const k = key.trim();
  if (k.length <= 10) return '…';
  const prefix = /^[A-Za-z]+[-_](?:[a-z]+[-_])?/.exec(k)?.[0] ?? k.slice(0, 3);
  return `${prefix.slice(0, 12)}…${k.slice(-4)}`;
}

// ---- what each model is good for -----------------------------------------------

/** Guesses tags from a model's name, for models that aren't in the suggestions. */
export function guessTags(model: string): Tag[] {
  const id = model.toLowerCase();
  if (/embed|whisper|tts|transcri|moderation|guard|rerank|dall-?e|image-gen|stable-diffusion/.test(id)) return ['notChat'];
  const tags: Tag[] = [];
  if (/coder|codestral|devstral|code|swe/.test(id)) tags.push('coding');
  if (/reason|think|r1\b|qwq|\bo\d\b|math/.test(id)) tags.push('reasoning', 'math');
  if (/vision|-vl\b|\bvl\b|omni|pixtral/.test(id)) tags.push('vision');
  if (/flash|mini|nano|small|haiku|lite|turbo|instant|tiny|\b[1-8]b\b|e[24]b/.test(id)) tags.push('fast', 'cheap');
  if (/opus|large|max|ultra|pro\b|405b|70b|120b|235b/.test(id) && !tags.includes('coding')) tags.unshift('coding', 'writing');
  if (/instruct|chat|sonnet|gpt|claude|llama|mistral|gemma|qwen|glm|kimi|deepseek|grok|gemini/.test(id) && !tags.length) {
    tags.push('writing', 'docs');
  }
  if (/:free\b/.test(id)) tags.push('free');
  return [...new Set(tags)];
}

/** What a model suits, best first: from the suggestions if listed (on any provider), else guessed. */
export function modelTags(providerId: string, model: string): Tag[] {
  const p = getProvider(providerId);
  const name = model.toLowerCase();
  // OpenRouter and NVIDIA prefix the maker: "anthropic/claude-opus-5-5".
  const bare = name.replace(/^[^/]+\//, '');
  const all = PROVIDERS.flatMap((x) => x.catalog ?? []);
  const known =
    (p?.catalog ?? []).find((c) => c.id.toLowerCase() === name) ??
    all.find((c) => c.id.toLowerCase() === name) ??
    all.find((c) => c.id.toLowerCase().replace(/^[^/]+\//, '') === bare);
  const tags = [...(known?.tags ?? guessTags(model))];
  if (p?.free && !tags.includes('private')) tags.push('private');
  return tags;
}

/** "(Coding, Writing, Math)", or "" if nothing is known. */
export function formatTags(tags: Tag[]): string {
  return tags.length ? `(${tags.map((t) => TAG_LABEL[t]).join(', ')})` : '';
}

// ---- telling the model what it is -------------------------------------------------

/**
 * One line naming the model and provider actually answering. Without it, models asked
 * "which model are you?" inside VS Code tend to claim they are GitHub Copilot.
 */
export function identityPrompt(m: { model: string; provider: string; baseUrl?: string }): string {
  const p = getProvider(m.provider);
  const via = !p || p.id === 'custom' ? (m.baseUrl ? `the API at ${m.baseUrl}` : 'a custom API') : p.label;
  return (
    `You are running inside AI Coder, a VS Code extension (you are not GitHub Copilot). ` +
    `This reply comes from the model "${m.model}", served by ${via}. ` +
    'If asked which model you are, say that. Earlier replies in this chat may have come from other models. ' +
    'You cannot read files, list folders, browse or run tools or commands: you only see the text in this conversation, ' +
    'so never write tool calls. If you need code you do not have, ask the user to select it, or to tick "Include project" ' +
    'in the AI Coder chat panel so the project\'s files are sent.'
  );
}

/** The messages with the model's identity added to the first system message (or a new one). */
export function withIdentity(messages: ChatMessage[], m: { model: string; provider: string; baseUrl?: string }): ChatMessage[] {
  const note = identityPrompt(m);
  if (messages[0]?.role === 'system') {
    return [{ role: 'system', content: `${messages[0].content}\n\n${note}` }, ...messages.slice(1)];
  }
  return [{ role: 'system', content: note }, ...messages];
}
