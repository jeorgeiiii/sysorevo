// Right-click → AI Coder → Explain / Fix / Improve / Edit with AI.
// Changes are shown side by side first; the file only changes when you press Apply.
import * as vscode from 'vscode';
import * as path from 'path';
import { ChatViewProvider, SECRET_FILE } from './chatProvider';
import { buildEditMessages, EditKind, locate, matchTrailingNewline, parseEditReply, splice } from './codeEdit';

export const PROPOSAL_SCHEME = 'aicoder-proposal';
const CONTEXT_LINES = 30;
/** Without a selection, files up to this many lines are sent whole. */
const MAX_WHOLE_FILE_LINES = 400;

interface Proposal {
  uri: vscode.Uri;
  docUri: vscode.Uri;
  original: string;
  offset: number;
  replacement: string;
  proposedText: string;
  model: string;
  notes: string;
}

const VERB: Record<EditKind, string> = { fix: 'Fix', improve: 'Improve', custom: 'Edit' };

export function registerEditCommands(context: vscode.ExtensionContext, chat: ChatViewProvider): void {
  const proposals = new Map<string, Proposal>();
  let counter = 0;

  const changed = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(
    changed,
    vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, {
      onDidChange: changed.event,
      provideTextDocumentContent: (uri) => proposals.get(uri.toString())?.proposedText ?? '',
    }),
  );

  /** The proposal a command is about: the one passed in, the open diff, or the latest. */
  const find = (uri?: vscode.Uri): Proposal | undefined => {
    if (uri && proposals.has(uri.toString())) return proposals.get(uri.toString());
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && proposals.has(input.modified.toString())) {
      return proposals.get(input.modified.toString());
    }
    return [...proposals.values()].pop();
  };

  const close = async (p: Proposal) => {
    proposals.delete(p.uri.toString());
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === p.uri.toString());
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
  };

  const apply = async (p: Proposal) => {
    const doc = await vscode.workspace.openTextDocument(p.docUri);
    const at = locate(doc.getText(), p.original, p.offset);
    if (at === undefined) {
      vscode.window.showErrorMessage(
        'AI Coder: that code has changed since the suggestion was made, so it was not applied. Run the command again.',
      );
      return;
    }
    const range = new vscode.Range(doc.positionAt(at), doc.positionAt(at + p.original.length));
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, range, p.replacement);
    if (!(await vscode.workspace.applyEdit(edit))) {
      vscode.window.showErrorMessage('AI Coder: VS Code refused the edit (is the file read-only?).');
      return;
    }
    await close(p);
    const editor = await vscode.window.showTextDocument(doc);
    const start = doc.positionAt(at);
    editor.selection = new vscode.Selection(start, doc.positionAt(at + p.replacement.length));
    editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    vscode.window.setStatusBarMessage('$(check) AI Coder: change applied. Ctrl+Z undoes it.', 5000);
  };

  async function runEdit(kind: EditKind): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme === PROPOSAL_SCHEME) {
      vscode.window.showInformationMessage('AI Coder: open a file and select some code first.');
      return;
    }
    const doc = editor.document;
    const file = path.basename(doc.fileName);
    if (SECRET_FILE.test(file)) {
      vscode.window.showWarningMessage(`AI Coder: ${file} looks like a secrets file, so it is never sent to a model.`);
      return;
    }

    // Whole lines from the selection; or the whole (small) file if nothing is selected.
    // Kept inside the file, so a selection reaching past the end doesn't count an extra line.
    const sel = doc.validateRange(editor.selection);
    let startLine = sel.start.line;
    let endLine = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line - 1 : sel.end.line;
    if (sel.isEmpty) {
      if (doc.lineCount > MAX_WHOLE_FILE_LINES) {
        vscode.window.showInformationMessage(`AI Coder: select the code to ${VERB[kind].toLowerCase()} (the file is too long to send whole).`);
        return;
      }
      startLine = 0;
      endLine = doc.lineCount - 1;
    }
    const range = new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).range.end.character);
    const original = doc.getText(range);
    if (!original.trim()) {
      vscode.window.showInformationMessage('AI Coder: the selection is empty.');
      return;
    }

    let instruction: string | undefined;
    if (kind === 'custom') {
      // Asked in the chat panel in the sidebar, not in a pop-up.
      instruction = (await chat.askEditInstruction(`What should change in lines ${startLine + 1}-${endLine + 1} of ${file}?`))?.trim();
      if (!instruction) return;
    }

    const before = doc.getText(new vscode.Range(Math.max(0, startLine - CONTEXT_LINES), 0, startLine, 0)).replace(/\r?\n$/, '');
    const afterEnd = Math.min(doc.lineCount - 1, endLine + CONTEXT_LINES);
    const after = endLine < doc.lineCount - 1
      ? doc.getText(new vscode.Range(endLine + 1, 0, afterEnd, doc.lineAt(afterEnd).range.end.character))
      : '';
    const messages = buildEditMessages({
      kind,
      instruction,
      fileName: file,
      language: doc.languageId,
      startLine: startLine + 1,
      endLine: endLine + 1,
      code: original,
      before,
      after,
    });
    const offset = doc.offsetAt(range.start);
    const versionAtStart = doc.version;

    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `AI Coder: ${VERB[kind]} ${file}`, cancellable: true },
      async (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        let lines = 0;
        progress.report({ message: 'asking the model…' });
        try {
          return await chat.complete(
            messages,
            (t) => {
              const n = (t.match(/\n/g) ?? []).length;
              if (n) progress.report({ message: `writing… ${(lines += n)} lines` });
            },
            abort.signal,
            (from, to, reason) => progress.report({ message: `switched to ${to} (${reason})` }),
          );
        } catch (err: any) {
          if (!abort.signal.aborted) vscode.window.showErrorMessage(`AI Coder: ${err?.message ?? err}`);
          return undefined;
        }
      },
    );
    if (!result) return;

    const parsed = parseEditReply(result.text);
    if (!parsed) {
      const pick = await vscode.window.showErrorMessage(
        `AI Coder: ${result.model} didn't send back a complete code block, so there is nothing to apply.`,
        'Show its reply',
      );
      if (pick) {
        const d = await vscode.workspace.openTextDocument({ content: result.text, language: 'markdown' });
        await vscode.window.showTextDocument(d, { preview: true });
      }
      return;
    }
    const replacement = matchTrailingNewline(original, parsed.code);
    if (replacement === original) {
      vscode.window.showInformationMessage(`AI Coder: ${result.model} suggests no changes.${parsed.notes ? ' ' + parsed.notes : ''}`);
      return;
    }
    if (doc.version !== versionAtStart && locate(doc.getText(), original, offset) === undefined) {
      vscode.window.showWarningMessage('AI Coder: the code changed while the model was working. Run the command again.');
      return;
    }

    const at = locate(doc.getText(), original, offset) ?? offset;
    const uri = vscode.Uri.from({ scheme: PROPOSAL_SCHEME, path: `/${file}`, query: `n=${++counter}` });
    const p: Proposal = {
      uri,
      docUri: doc.uri,
      original,
      offset: at,
      replacement,
      proposedText: splice(doc.getText(), at, original.length, replacement),
      model: result.model,
      notes: parsed.notes,
    };
    proposals.set(uri.toString(), p);
    // Auto edit on (chat panel): write it straight into the file, no review step. Ctrl+Z undoes it.
    if (chat.autoEditOn()) {
      await apply(p);
      const done = parsed.notes.replace(/\s*\n\s*/g, ' ').slice(0, 200);
      vscode.window.setStatusBarMessage(`$(check) AI ${VERB[kind]} applied (${result.model}). Ctrl+Z undoes it.${done ? ' ' + done : ''}`, 8000);
      return;
    }
    await vscode.commands.executeCommand('vscode.diff', doc.uri, uri, `${file} ↔ AI ${VERB[kind]} (${result.model})`, {
      preview: false,
    });

    const summary = parsed.notes.replace(/\s*\n\s*/g, ' ').slice(0, 300);
    const choice = await vscode.window.showInformationMessage(
      `AI ${VERB[kind]} from ${result.model} (${result.cost}). Review the change on the right.${summary ? ' ' + summary : ''}`,
      'Apply',
      'Reject',
    );
    if (!proposals.has(uri.toString())) return; // already handled with the editor buttons
    if (choice === 'Apply') await apply(p);
    else if (choice === 'Reject') await close(p);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('aiCoder.fix', () => runEdit('fix')),
    vscode.commands.registerCommand('aiCoder.improve', () => runEdit('improve')),
    vscode.commands.registerCommand('aiCoder.edit', () => runEdit('custom')),

    vscode.commands.registerCommand('aiCoder.explain', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        vscode.window.showInformationMessage('AI Coder: select the code you want explained.');
        return;
      }
      await chat.askInChat('Explain what this code does, step by step, in simple words. Point out anything risky or wrong.');
    }),

    vscode.commands.registerCommand('aiCoder.applyProposal', async (uri?: vscode.Uri) => {
      const p = find(uri);
      if (p) await apply(p);
    }),
    vscode.commands.registerCommand('aiCoder.rejectProposal', async (uri?: vscode.Uri) => {
      const p = find(uri);
      if (p) await close(p);
    }),

    // Closing the diff tab by hand counts as Reject.
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const t of e.closed) {
        if (t.input instanceof vscode.TabInputTextDiff) proposals.delete(t.input.modified.toString());
      }
    }),
  );
}
