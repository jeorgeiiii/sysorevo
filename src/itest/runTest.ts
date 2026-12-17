// Starts a real VS Code with the extension loaded and runs ./suite inside it.
// Uses your installed VS Code and a throwaway profile, so your settings are untouched.
//   npm run itest                      (fake models only)
//   set OLLAMA_MODEL=phi4-mini && npm run itest   (also a real local model)
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '../..');
  const port = '8788';
  const mock = spawn(process.execPath, [path.join(root, 'scripts', 'mock-llm.js')], {
    env: { ...process.env, PORT: port },
    stdio: 'ignore',
  });
  await new Promise((r) => setTimeout(r, 800));

  const exe =
    process.env.VSCODE_EXE ?? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'aicoder-it-profile-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'aicoder-it-ws-'));
  try {
    await runTests({
      vscodeExecutablePath: exe,
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite'),
      launchArgs: [workspace, '--user-data-dir', userData, '--disable-extensions', '--skip-welcome', '--skip-release-notes'],
      extensionTestsEnv: {
        MOCK_URL: `http://localhost:${port}/v1`,
        OLLAMA_MODEL: process.env.OLLAMA_MODEL ?? '',
        WORKSPACE: workspace,
      },
    });
  } finally {
    mock.kill();
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
