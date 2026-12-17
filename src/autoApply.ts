// Auto edit, VS Code side: writes the model's changes to the files, keeps the old text
// so each change can be shown as a diff or undone, and saves the files.
import * as vscode from 'vscode';
import { applyEdits, FileEdit, groupByFile, lineStats, unsafePath } from './autoEdit';
import { skipReason } from './projectContext';

export const BEFORE_SCHEME = 'aicoder-before';

export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  created: boolean;
}

export interface ChangeSet {
  id: number;
  changed: ChangedFile[];
  /** "src/a.ts: the code to replace was not found" */
  failed: string[];
  undone?: boolean;
}

interface Backup {
  uri: vscode.Uri;
  /** undefined: the file was created by the change. */
  before: string | undefined;
  after: string;
}

export class FileChanger {
  private sets = new Map<number, Backup[]>();
  private counter = 0;

  constructor(context: vscode.ExtensionContext) {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(BEFORE_SCHEME, {
        provideTextDocumentContent: (uri) => {
          const [id, i] = uri.query.split('.').map(Number);
          return this.sets.get(id)?.[i]?.before ?? '';
        },
      }),
    );
  }

  /** Applies every edit (grouped by file) and saves. Files that can't be changed are listed in `failed`. */
  async apply(edits: FileEdit[]): Promise<ChangeSet> {
    const id = ++this.counter;
    const folder = vscode.workspace.workspaceFolders?.[0];
    const changed: ChangedFile[] = [];
    const failed: string[] = [];
    const backups: Backup[] = [];
    if (!folder) {
      return { id, changed, failed: ['No folder is open (File → Open Folder…), so no files were changed.'] };
    }
    for (const [rel, fileEdits] of groupByFile(edits)) {
      const why = unsafePath(rel, (p) => skipReason(p) === 'secret');
      if (why) {
        failed.push(`${rel}: not changed, ${why}`);
        continue;
      }
      const uri = vscode.Uri.joinPath(folder.uri, ...rel.split('/'));
      const before = await readText(uri);
      const result = applyEdits(before, fileEdits);
      for (const f of result.failed) failed.push(`${rel}: ${f}`);
      if (!result.applied || result.text === (before ?? '')) continue;

      const ok = await write(uri, before, result.text);
      if (!ok) {
        failed.push(`${rel}: VS Code refused the change (is the file read-only?)`);
        continue;
      }
      backups.push({ uri, before, after: result.text });
      changed.push({ path: rel, created: before === undefined, ...lineStats(before ?? '', result.text) });
    }
    this.sets.set(id, backups);
    return { id, changed, failed };
  }

  /** The newest change set that can still be undone. */
  lastId(): number | undefined {
    return [...this.sets.keys()].filter((id) => this.sets.get(id)!.length).pop();
  }

  /** Side by side: the file before the change ↔ the file now. */
  async openDiff(id: number, path: string): Promise<void> {
    const list = this.sets.get(id) ?? [];
    const i = list.findIndex((b) => vscode.workspace.asRelativePath(b.uri, false).replace(/\\/g, '/') === path);
    if (i < 0) return;
    const b = list[i];
    const left = vscode.Uri.from({ scheme: BEFORE_SCHEME, path: b.uri.path, query: `${id}.${i}` });
    const name = b.uri.path.split('/').pop();
    await vscode.commands.executeCommand('vscode.diff', left, b.uri, `${name} (before ↔ after AI edit)`, { preview: true });
  }

  /** Puts every file of a change set back. Files edited again since are left alone and named. */
  async undo(id: number): Promise<{ restored: number; skipped: string[] }> {
    const list = this.sets.get(id) ?? [];
    let restored = 0;
    const skipped: string[] = [];
    for (const b of [...list].reverse()) {
      const rel = vscode.workspace.asRelativePath(b.uri, false);
      const now = await readText(b.uri);
      if (now !== b.after) {
        skipped.push(`${rel} (changed again since)`);
        continue;
      }
      if (b.before === undefined) {
        const edit = new vscode.WorkspaceEdit();
        edit.deleteFile(b.uri, { ignoreIfNotExists: true });
        if (await vscode.workspace.applyEdit(edit)) restored++;
        else skipped.push(`${rel} (could not delete)`);
      } else if (await write(b.uri, now, b.before)) restored++;
      else skipped.push(`${rel} (could not write)`);
    }
    this.sets.delete(id);
    return { restored, skipped };
  }
}

/** The file's text: the editor's (with unsaved edits) if open, else from disk; undefined if it doesn't exist. */
async function readText(uri: vscode.Uri): Promise<string | undefined> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) return open.getText();
  try {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return undefined;
  }
}

/** Replaces the whole file (creating it if needed) and saves it. */
async function write(uri: vscode.Uri, before: string | undefined, text: string): Promise<boolean> {
  const edit = new vscode.WorkspaceEdit();
  if (before === undefined) {
    edit.createFile(uri, { ignoreIfExists: true });
    edit.insert(uri, new vscode.Position(0, 0), text);
  } else {
    const doc = await vscode.workspace.openTextDocument(uri);
    edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
  }
  if (!(await vscode.workspace.applyEdit(edit))) return false;
  const doc = await vscode.workspace.openTextDocument(uri);
  return doc.save();
}
