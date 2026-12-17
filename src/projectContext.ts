// "Include project": which files to send, and how to fit them in the model's limit.
// No VS Code imports, so it can be unit-tested with plain Node.

/** Folders never sent: dependencies, build output, caches, version control. */
export const SKIP_DIRS = [
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', 'coverage',
  '.venv', 'venv', 'env', '__pycache__', '.pytest_cache', '.mypy_cache', 'target', 'bin', 'obj', '.gradle',
  '.idea', '.vscode-test', '.test-profile', '.cache', '.parcel-cache', '.turbo', 'vendor', 'Pods', 'graphify-out',
];

/** Files whose contents should never be sent to a model. */
const SECRET = /(^|\/)(\.env(\..*)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(rsa|ed25519|ecdsa)(\.pub)?|credentials(\.json)?|\.npmrc|\.pypirc|\.netrc)$/i;

/** Large generated files that cost a lot and say little. */
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|.*\.min\.(js|css)|.*\.map|.*\.log)$/i;

const BINARY_EXT = /\.(png|jpe?g|gif|bmp|ico|webp|svgz|tiff?|psd|pdf|docx?|xlsx?|pptx?|zip|gz|tgz|rar|7z|jar|war|exe|dll|so|dylib|bin|o|a|class|pyc|wasm|woff2?|ttf|otf|eot|mp[34]|wav|ogg|mov|avi|mkv|sqlite3?|db)$/i;

/** Files bigger than this are left out (they are usually generated or data). */
export const MAX_FILE_CHARS = 100_000;

export type SkipReason = 'secret' | 'generated' | 'binary' | 'too large' | 'over the limit';

/** Why a file is never sent, or undefined if it may be. `rel` uses forward slashes. */
export function skipReason(rel: string): Exclude<SkipReason, 'too large' | 'over the limit'> | undefined {
  if (SECRET.test(rel)) return 'secret';
  if (NOISE.test(rel)) return 'generated';
  if (BINARY_EXT.test(rel)) return 'binary';
  return undefined;
}

/** True for text that is really binary (a NUL byte in the first 8000 characters). */
export function looksBinary(text: string): boolean {
  return text.slice(0, 8000).includes('\u0000');
}

/** Simple .gitignore lines ("dist/", "*.log", "secret.txt") as glob patterns. Negations and comments are ignored. */
export function gitignoreGlobs(gitignore: string): string[] {
  const out: string[] = [];
  for (const raw of gitignore.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const p = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!p || /[\\[\]]/.test(p)) continue;
    const base = p.includes('/') ? p : `**/${p}`;
    out.push(base, `${base}/**`);
  }
  return out;
}

export interface Problem {
  rel: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  source?: string;
}

export interface ProjectFile {
  rel: string;
  text: string;
}

export interface ProjectContext {
  /** The text added to the request. */
  text: string;
  sent: string[];
  skipped: { rel: string; reason: SkipReason }[];
  /** Rough size of `text` in tokens. */
  tokens: number;
}

/** A fence longer than any run of backticks in the text. */
function fenceFor(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((s) => s.length));
  return '`'.repeat(longest + 1);
}

const LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript', py: 'python',
  java: 'java', kt: 'kotlin', cs: 'csharp', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', swift: 'swift', c: 'c',
  h: 'c', cpp: 'cpp', hpp: 'cpp', css: 'css', scss: 'scss', html: 'html', vue: 'vue', svelte: 'svelte', json: 'json',
  yml: 'yaml', yaml: 'yaml', md: 'markdown', sql: 'sql', sh: 'bash', ps1: 'powershell', xml: 'xml', toml: 'toml',
};
const langOf = (rel: string) => LANG[rel.split('.').pop()?.toLowerCase() ?? ''] ?? '';

/** One file as a fenced block: "--- src/app.js ---" then its code. */
export function fileBlock(rel: string, text: string): string {
  const fence = fenceFor(text);
  return `--- ${rel} ---\n${fence}${langOf(rel)}\n${text.replace(/\s+$/, '')}\n${fence}`;
}

/** The "@file" names in a message, in order, without repeats ("@src/app.js," → "src/app.js"). */
export function parseMentions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[\s(\[])@([^\s@]+)/g)) {
    const name = m[1].replace(/[.,;:!?)\]'"`]+$/, '');
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

const MAX_LISTED = 500;
const MAX_PROBLEMS = 200;

/**
 * Builds the project text for one request: the file list, VS Code's problems, then as many
 * files as fit in `budgetChars`. Files with problems go first, then smaller files (so more fit).
 */
export function buildProjectContext(
  name: string,
  allFiles: string[],
  files: ProjectFile[],
  problems: Problem[],
  budgetChars: number,
  preSkipped: { rel: string; reason: SkipReason }[] = [],
): ProjectContext {
  const skipped = [...preSkipped];
  const head: string[] = [];
  const listed = allFiles.slice(0, MAX_LISTED);
  head.push(
    `Project "${name}" (the folder open in VS Code). The user ticked "Include project", so its files are below.`,
    `All ${allFiles.length} files${allFiles.length > MAX_LISTED ? ` (first ${MAX_LISTED} listed)` : ''}:`,
    listed.join('\n'),
  );
  const shown = problems.slice(0, MAX_PROBLEMS);
  const errors = problems.filter((p) => p.severity === 'error').length;
  if (problems.length) {
    head.push(
      '',
      `Problems VS Code reports (${errors} error(s), ${problems.length - errors} warning(s)), from its language tools:`,
      ...shown.map((p) => `${p.rel}:${p.line}:${p.column} ${p.severity}: ${p.message}${p.source ? ` (${p.source})` : ''}`),
    );
  } else {
    head.push('', 'VS Code reports no problems (errors or warnings) for this project right now.');
  }
  head.push('', 'File contents:');
  let text = head.join('\n');

  const withProblems = new Set(problems.map((p) => p.rel));
  const order = [...files].sort((a, b) => {
    const pa = withProblems.has(a.rel) ? 0 : 1;
    const pb = withProblems.has(b.rel) ? 0 : 1;
    return pa - pb || a.text.length - b.text.length || a.rel.localeCompare(b.rel);
  });
  const sent: string[] = [];
  for (const f of order) {
    const block = `\n\n${fileBlock(f.rel, f.text)}`;
    if (text.length + block.length > budgetChars) {
      skipped.push({ rel: f.rel, reason: 'over the limit' });
      continue;
    }
    text += block;
    sent.push(f.rel);
  }
  if (!sent.length && files.length) text += '\n\n(No file fitted in the limit for this model.)';
  sent.sort();
  return { text, sent, skipped, tokens: Math.ceil(text.length / 3.5) };
}

/** "Sent 23 files (≈41K tokens) and 3 problems · skipped 4: 2 too large, 2 over the limit". */
export function describeContext(c: ProjectContext, problems: number): string {
  const k = c.tokens >= 1000 ? `${(c.tokens / 1000).toFixed(1)}K` : String(c.tokens);
  let s = `Project: sent ${c.sent.length} file(s) (≈${k} tokens)${problems ? ` and ${problems} problem(s)` : ''}`;
  if (c.skipped.length) {
    const by = new Map<string, number>();
    for (const x of c.skipped) by.set(x.reason, (by.get(x.reason) ?? 0) + 1);
    s += ` · skipped ${c.skipped.length}: ${[...by].map(([r, n]) => `${n} ${r}`).join(', ')}`;
  }
  return s;
}
