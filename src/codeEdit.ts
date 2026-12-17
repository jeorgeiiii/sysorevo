// Building edit requests and reading the code out of the reply.
// No VS Code imports, so it can be unit-tested with plain Node.
import { ChatMessage } from './llm';

export type EditKind = 'fix' | 'improve' | 'custom';

export interface EditRequest {
  kind: EditKind;
  /** The user's own instruction, for "custom". */
  instruction?: string;
  fileName: string;
  language: string;
  /** First and last selected line, 1-based. */
  startLine: number;
  endLine: number;
  code: string;
  /** Up to ~30 lines around the selection, for context only. */
  before: string;
  after: string;
}

const TASKS: Record<Exclude<EditKind, 'custom'>, string> = {
  fix: 'Find and fix the bugs in the selected code. If it has none, return it unchanged and say so.',
  improve:
    'Improve the selected code: clearer names and structure, simpler logic, better performance where it matters. Keep exactly the same behaviour.',
};

const SYSTEM = [
  'You are a careful code editor inside VS Code.',
  'Reply with exactly one fenced code block that contains the complete replacement for the SELECTED code only:',
  'same language, same indentation style, no line numbers, no "..." placeholders, nothing from the context outside the selection.',
  'After the code block, give at most 3 short bullet points saying what you changed and why.',
  'Write nothing before the code block.',
].join(' ');

export function buildEditMessages(r: EditRequest): ChatMessage[] {
  const task = r.kind === 'custom' ? (r.instruction ?? '').trim() : TASKS[r.kind];
  const fence = fenceFor(r.code + r.before + r.after);
  const parts = [
    `Task: ${task}`,
    `File: ${r.fileName} (${r.language}), selected lines ${r.startLine}-${r.endLine}.`,
  ];
  if (r.before.trim()) parts.push(`Code before the selection (context, do not return it):\n${fence}${r.language}\n${r.before}\n${fence}`);
  parts.push(`SELECTED code to replace:\n${fence}${r.language}\n${r.code}\n${fence}`);
  if (r.after.trim()) parts.push(`Code after the selection (context, do not return it):\n${fence}${r.language}\n${r.after}\n${fence}`);
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/** A fence longer than any run of backticks inside the code. */
function fenceFor(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((s) => s.length));
  return '`'.repeat(longest + 1);
}

export interface ParsedEdit {
  code: string;
  notes: string;
}

/** Takes the first fenced code block as the new code; the text after it as notes. */
export function parseEditReply(reply: string): ParsedEdit | undefined {
  const open = /^[ \t]*(`{3,}|~{3,})[^\n]*\n/m.exec(reply);
  if (!open) return undefined;
  const fence = open[1];
  const bodyStart = open.index + open[0].length;
  const close = new RegExp(`^[ \\t]*${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`, 'm');
  const rest = reply.slice(bodyStart);
  const end = close.exec(rest);
  if (!end) return undefined; // cut off mid-block: don't apply half a reply
  const code = rest.slice(0, end.index).replace(/\n$/, '');
  const notes = rest
    .slice(end.index + end[0].length)
    .trim()
    .replace(/\n{3,}/g, '\n\n');
  return { code, notes };
}

/** Makes the new code end the way the old selection did (with or without a final newline). */
export function matchTrailingNewline(original: string, replacement: string): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let out = replacement.replace(/\r?\n/g, eol);
  const endsWithNl = /\r?\n$/.test(original);
  out = out.replace(/(\r?\n)+$/, '');
  return endsWithNl ? out + eol : out;
}

/**
 * Where `original` is in `text` now: at `offset` if it's still there, otherwise
 * wherever it appears exactly once (the file was edited above it). Undefined if
 * it's gone or ambiguous, so a stale suggestion is never applied in the wrong place.
 */
export function locate(text: string, original: string, offset: number): number | undefined {
  if (text.substr(offset, original.length) === original) return offset;
  const first = text.indexOf(original);
  if (first < 0 || text.indexOf(original, first + 1) >= 0) return undefined;
  return first;
}

/** The text with [offset, offset+length) replaced. */
export function splice(text: string, offset: number, length: number, replacement: string): string {
  return text.slice(0, offset) + replacement + text.slice(offset + length);
}
