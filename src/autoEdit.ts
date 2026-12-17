// Auto edit: the model writes its changes as SEARCH/REPLACE blocks, and AI Coder applies them.
// No VS Code imports, so it can be unit-tested with plain Node.

/** Added to the system prompt when Auto edit is on. */
export const AUTO_EDIT_PROMPT = [
  'AUTO EDIT IS ON: you can change the user\'s files directly. Whatever you write in the format below is applied to the files as soon as you finish.',
  'This holds even where another note says you cannot change files: you still cannot run tools or commands, but AI Coder applies these blocks for you. Do not tell the user to copy code in by hand.',
  'For each change, write the file path (relative to the project folder) on its own line as "FILE: path", then one or more blocks, each inside a ``` fence:',
  '```',
  '<<<<<<< SEARCH',
  'the exact current lines to replace (copied character for character, including indentation)',
  '=======',
  'the new lines',
  '>>>>>>> REPLACE',
  '```',
  'Rules: the SEARCH text must appear exactly once in the file, so include a few unchanged lines around the change when needed.',
  'Keep each block small: only the lines that change plus a little context. Never use "..." or placeholders.',
  'To create a new file, use an empty SEARCH part and put the whole file in the REPLACE part. To delete code, leave the REPLACE part empty.',
  'Only edit files you have been shown (or new files). Before the blocks, say in 1-3 short sentences what you will change; after them, nothing more is needed.',
  'If no change is needed, say so and write no blocks.',
].join('\n');

/** Repeated at the end of each Auto edit message: small models often forget the system prompt. */
export const AUTO_EDIT_REMINDER =
  '(Auto edit: write each change as "FILE: path" followed by a <<<<<<< SEARCH / ======= / >>>>>>> REPLACE block, with the SEARCH part copied exactly from the file.)';

export interface FileEdit {
  /** As the model wrote it, with forward slashes. */
  path: string;
  /** Empty: create the file (or fill an empty one). */
  search: string;
  replace: string;
}

export interface ParsedEdits {
  edits: FileEdit[];
  /** Blocks that were started but never finished (the reply was cut off), or had no FILE line. */
  broken: string[];
}

const FILE_LINE = /^\s*(?:[-*#>]+\s*)?\**\s*(?:file|path)\s*\**\s*:\s*\**\s*`?([^`*\s][^`*]*?)`?\s*\**\s*$/i;
const SEARCH = /^\s*<{5,}\s*SEARCH\s*$/;
const DIVIDER = /^\s*={5,}\s*$/;
const REPLACE = /^\s*>{5,}\s*REPLACE\s*$/;

/** Reads every SEARCH/REPLACE block in a reply, each with the FILE line before it. */
export function parseFileEdits(reply: string): ParsedEdits {
  const lines = reply.replace(/\r\n/g, '\n').split('\n');
  const edits: FileEdit[] = [];
  const broken: string[] = [];
  let file: string | undefined;
  let state: 'out' | 'search' | 'replace' = 'out';
  let search: string[] = [];
  let replace: string[] = [];
  for (const line of lines) {
    if (state === 'out') {
      const f = FILE_LINE.exec(line);
      if (f) file = cleanPath(f[1]);
      else if (SEARCH.test(line)) {
        state = 'search';
        search = [];
        replace = [];
      }
    } else if (state === 'search') {
      if (DIVIDER.test(line)) state = 'replace';
      else search.push(line);
    } else if (REPLACE.test(line)) {
      state = 'out';
      if (file) edits.push({ path: file, search: search.join('\n'), replace: replace.join('\n') });
      else broken.push('a change with no "FILE:" line before it');
    } else {
      replace.push(line);
    }
  }
  if (state !== 'out') broken.push(`${file ?? 'a file'}: the last change was cut off`);
  // Many models write unified diffs ("--- a/x", "+++ b/x", "@@") instead: read those too.
  if (!edits.length) {
    const diffs = parseUnifiedDiffs(lines);
    if (diffs.length) return { edits: diffs, broken: [] };
  }
  return { edits, broken };
}

/**
 * Unified diffs as edits: each "@@" hunk's context and "-" lines are the SEARCH part, its
 * context and "+" lines the REPLACE part. The file comes from the "+++" line, or from the
 * "FILE:" line before it when the "+++" line has no usable path.
 */
export function parseUnifiedDiffs(lines: string[]): FileEdit[] {
  const edits: FileEdit[] = [];
  let lastFileLine: string | undefined;
  let file: string | undefined;
  let newFile = false;
  let hunk: { search: string[]; replace: string[] } | undefined;
  const flush = () => {
    if (hunk && file && (hunk.search.length || hunk.replace.length)) {
      edits.push({ path: file, search: newFile ? '' : hunk.search.join('\n'), replace: hunk.replace.join('\n') });
    }
    hunk = undefined;
  };
  const pathOf = (raw: string) => {
    const p = cleanPath(raw.replace(/\t.*$/, '')).replace(/^[ab]\//, '');
    return /^\S+$/.test(p) && p !== 'a' && p !== 'b' ? p : undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = FILE_LINE.exec(line);
    if (f && !hunk) {
      lastFileLine = cleanPath(f[1]);
      continue;
    }
    const minus = /^--- (.*)$/.exec(line);
    const plus = i + 1 < lines.length ? /^\+\+\+ (.*)$/.exec(lines[i + 1]) : null;
    if (minus && plus) {
      flush();
      newFile = minus[1].trim() === '/dev/null';
      file = pathOf(plus[1]) ?? lastFileLine;
      i++;
      continue;
    }
    if (!file) continue;
    if (/^@@/.test(line)) {
      flush();
      hunk = { search: [], replace: [] };
      continue;
    }
    if (!hunk) continue;
    if (/^\\ No newline/.test(line)) continue;
    const mark = line[0];
    if (mark === ' ' || line === '') {
      hunk.search.push(line.slice(1));
      hunk.replace.push(line.slice(1));
    } else if (mark === '-') hunk.search.push(line.slice(1));
    else if (mark === '+') hunk.replace.push(line.slice(1));
    else {
      flush(); // a fence or text: the diff is over
      file = undefined;
    }
  }
  flush();
  // A hunk whose context ran into a trailing blank line: drop empty lines at the end of both parts equally.
  return edits.map((e) => {
    if (!e.search) return { ...e, replace: e.replace.replace(/\n+$/, '') }; // a new file
    const s = e.search.split('\n');
    const r = e.replace.split('\n');
    while (s.length > 1 && r.length > 1 && s[s.length - 1] === '' && r[r.length - 1] === '') {
      s.pop();
      r.pop();
    }
    return { ...e, search: e.search ? s.join('\n') : '', replace: r.join('\n') };
  });
}

function cleanPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * A path the model may write to: relative, inside the folder, not a secrets file.
 * Returns the reason it may not, or undefined if it may.
 */
export function unsafePath(p: string, isSecret: (rel: string) => boolean): string | undefined {
  if (!p) return 'no file name';
  if (/^([a-z]:|\/|~)/i.test(p)) return 'not inside the project folder';
  if (p.split('/').some((part) => part === '..')) return 'not inside the project folder';
  if (p.split('/').some((part) => part === '.git')) return 'inside .git';
  if (isSecret(p)) return 'looks like a secrets file';
  return undefined;
}

export interface EditResult {
  text: string;
  applied: number;
  failed: string[];
}

/**
 * Applies the edits for one file to its text, in order. An edit whose SEARCH text isn't
 * found exactly once is skipped (never guessed), and the reason is given.
 * `text` is undefined for a file that doesn't exist yet.
 */
export function applyEdits(text: string | undefined, edits: FileEdit[]): EditResult {
  const eol = text?.includes('\r\n') ? '\r\n' : '\n';
  let out = text ?? '';
  let applied = 0;
  const failed: string[] = [];
  for (const [i, e] of edits.entries()) {
    const n = edits.length > 1 ? ` (change ${i + 1})` : '';
    const replace = toEol(e.replace, eol);
    if (!e.search.trim()) {
      if (out.trim()) {
        failed.push(`the file already exists, so it was not overwritten${n}`);
        continue;
      }
      out = replace.endsWith(eol) || !replace ? replace : replace + eol;
      applied++;
      continue;
    }
    if (text === undefined && applied === 0) {
      failed.push(`the file does not exist${n}`);
      continue;
    }
    const at = findOnce(out, toEol(e.search, eol), eol);
    if ('error' in at) {
      failed.push(`${at.error}${n}`);
      continue;
    }
    out = out.slice(0, at.start) + replace + out.slice(at.end);
    applied++;
  }
  return { text: out, applied, failed };
}

function toEol(s: string, eol: string): string {
  return s.replace(/\r?\n/g, eol);
}

/**
 * Where `search` is in `text`: an exact match first; failing that, the same lines with
 * different trailing spaces. Must be found exactly once.
 */
function findOnce(text: string, search: string, eol: string): { start: number; end: number } | { error: string } {
  const first = text.indexOf(search);
  if (first >= 0) {
    if (text.indexOf(search, first + 1) >= 0) return { error: 'the code to replace appears more than once' };
    return { start: first, end: first + search.length };
  }
  // Same lines, ignoring spaces at line ends (models often drop or add them).
  const lines = text.split(eol);
  const want = search.split(eol).map((l) => l.trimEnd());
  while (want.length && !want[want.length - 1]) want.pop();
  while (want.length && !want[0]) want.shift();
  if (!want.length) return { error: 'the code to replace is empty' };
  const hits: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (want.every((w, j) => lines[i + j].trimEnd() === w)) hits.push(i);
  }
  if (hits.length !== 1) {
    return { error: hits.length ? 'the code to replace appears more than once' : 'the code to replace was not found (the file may have changed)' };
  }
  const offsetOf = (line: number) => lines.slice(0, line).reduce((n, l) => n + l.length + eol.length, 0);
  const start = offsetOf(hits[0]);
  const end = offsetOf(hits[0] + want.length - 1) + lines[hits[0] + want.length - 1].length;
  return { start, end };
}

/** Lines added and removed between two texts (a simple line diff, for the "+4 −2" label). */
export function lineStats(before: string, after: string): { added: number; removed: number } {
  const a = before ? before.split(/\r?\n/) : [];
  const b = after ? after.split(/\r?\n/) : [];
  // Skip the common start and end, then count what's left in each (good enough for a label).
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const midA = a.slice(s, a.length - e);
  const midB = b.slice(s, b.length - e);
  const count = new Map<string, number>();
  for (const l of midA) count.set(l, (count.get(l) ?? 0) + 1);
  let same = 0;
  for (const l of midB) {
    const c = count.get(l) ?? 0;
    if (c > 0) {
      same++;
      count.set(l, c - 1);
    }
  }
  return { added: midB.length - same, removed: midA.length - same };
}

/** Groups edits by file, keeping the order the model wrote them in. */
export function groupByFile(edits: FileEdit[]): Map<string, FileEdit[]> {
  const out = new Map<string, FileEdit[]>();
  for (const e of edits) {
    const key = e.path;
    out.set(key, [...(out.get(key) ?? []), e]);
  }
  return out;
}
