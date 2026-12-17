import * as vscode from 'vscode';
import { ChatViewProvider } from './chatProvider';
import { ModelsViewProvider } from './modelsView';
import { registerEditCommands } from './editCommands';
import { BrowserChoice, isWebUrl, openInChrome } from './browser';
import { getProvider, keyMismatch, keyNameFor, ModelEntry } from './providers';

/** globalState key: which side the AI Coder panels were last moved to ("left" or "right"). */
const SIDE = 'aiCoder.side';

/** Returned for the integration tests. */
export interface AiCoderApi {
  provider: ChatViewProvider;
  models: ModelsViewProvider;
}

export function activate(context: vscode.ExtensionContext): AiCoderApi {
  const provider = new ChatViewProvider(context);
  const models = new ModelsViewProvider(context, openPage, provider);
  // Keep the Costs screen current after each reply.
  provider.onTotalsChanged = () => models.refresh();
  registerEditCommands(context, provider);
  const cfg = () => vscode.workspace.getConfiguration('aiCoder');

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('aiCoder.chat', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),

    vscode.window.registerWebviewViewProvider('aiCoder.models', models, {
      webviewOptions: { retainContextWhenHidden: true },
    }),

    // Model setup happens in the Models panel in the sidebar.
    // Straight to step 1, so it's clear something opened (← Back shows your order).
    vscode.commands.registerCommand('aiCoder.setupModels', () => models.show({ screen: 'providers' })),
    // Optionally straight to one provider's models: executeCommand('aiCoder.addModel', { provider: 'anthropic' }).
    vscode.commands.registerCommand('aiCoder.addModel', (args?: { provider?: string }) =>
      models.show(args?.provider ? { screen: 'providers', provider: args.provider } : { screen: 'providers' })),

    vscode.commands.registerCommand('aiCoder.editModels', () =>
      vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'aiCoder.models' } }),
    ),

    // Keys: the API keys screen in the sidebar's Models panel.
    vscode.commands.registerCommand('aiCoder.setApiKey', () => models.show({ screen: 'keys' })),

    // Paste any key: the Models panel works out the provider, then helps pick one of its models.
    vscode.commands.registerCommand('aiCoder.pasteKey', () => models.show({ screen: 'paste' })),

    // From the chat panel: a key saved for the wrong provider. Moves it, then shows that provider's models.
    vscode.commands.registerCommand('aiCoder.fixKey', async (args?: { from?: string }) => {
      const from = getProvider(args?.from ?? '');
      if (!from || from.id === 'custom') return;
      const key = await context.secrets.get(keyNameFor(from.id, from.baseUrl));
      const to = key ? keyMismatch(from.id, key)?.belongsTo : undefined;
      if (!key || !to) return;
      await context.secrets.store(keyNameFor(to.id, to.baseUrl), key);
      await context.secrets.delete(keyNameFor(from.id, from.baseUrl));
      await models.show({ provider: to.id, replace: from.id });
    }),

    vscode.commands.registerCommand('aiCoder.openKeyPage', () => models.show({ screen: 'keys' })),
    vscode.commands.registerCommand('aiCoder.clearApiKey', () => models.show({ screen: 'keys' })),

    vscode.commands.registerCommand('aiCoder.newChat', () => provider.newChat()),
    vscode.commands.registerCommand('aiCoder.toggleAutoEdit', () => provider.setAutoEdit(!provider.autoEditOn())),
    vscode.commands.registerCommand('aiCoder.undoAutoEdit', () => provider.undoLastEdits()),
    vscode.commands.registerCommand('aiCoder.copyChat', () => provider.copyChat()),
    vscode.commands.registerCommand('aiCoder.autoFix', async () => {
      await vscode.commands.executeCommand('aiCoder.chat.focus');
      await provider.autoFix();
    }),

    // Chat and Models together: left sidebar ↔ right sidebar (VS Code remembers where they are).
    vscode.commands.registerCommand('aiCoder.moveSide', async () => {
      const toRight = context.globalState.get<string>(SIDE, 'left') !== 'right';
      await vscode.commands.executeCommand('vscode.moveViews', {
        viewIds: ['aiCoder.chat', 'aiCoder.models'],
        destinationId: toRight ? 'workbench.view.extension.aiCoderRight' : 'workbench.view.extension.aiCoder',
      });
      await context.globalState.update(SIDE, toRight ? 'right' : 'left');
      await vscode.commands.executeCommand('aiCoder.chat.focus');
    }),

    // Quick tests of each model in your order, with the keys saved in AI Coder.
    vscode.commands.registerCommand('aiCoder.checkModels', () => models.show({ screen: 'check' })),

    // Costs and prices: the Costs screen in the sidebar's Models panel.
    vscode.commands.registerCommand('aiCoder.showCosts', () => models.show({ screen: 'costs' })),
    vscode.commands.registerCommand('aiCoder.setPrice', () => models.show({ screen: 'costs' })),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aiCoder')) {
        provider.resetLimits();
        provider.postStatus();
        models.refresh();
      }
    }),
  );

  // First run: open the Models panel in the sidebar.
  if (cfg().get<ModelEntry[]>('models', []).length === 0) {
    vscode.window
      .showInformationMessage('AI Coder: choose which models to use, and in what order.', 'Set Up Models')
      .then((a) => a && vscode.commands.executeCommand('aiCoder.setupModels'));
  }
  return { provider, models };
}

export function deactivate(): void {}

// ---- helpers ------------------------------------------------------------------

/** Opens a web page in the browser chosen in the aiCoder.browser setting. */
export async function openPage(url: string): Promise<void> {
  if (!isWebUrl(url)) return;
  const choice = vscode.workspace.getConfiguration('aiCoder').get<BrowserChoice>('browser', 'default');
  if (choice === 'chrome') {
    if (await openInChrome(url)) return;
    vscode.window.showWarningMessage('AI Coder: Google Chrome was not found, so the page opened in your default browser.');
  }
  await vscode.env.openExternal(vscode.Uri.parse(url));
}
