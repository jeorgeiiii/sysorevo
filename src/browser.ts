// Opens web pages (such as a provider's API-key page) in the browser the user chose:
// their default browser, or Google Chrome.
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

export type BrowserChoice = 'default' | 'chrome';

/** Where Chrome is usually installed, most likely first. */
export function chromeCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(Boolean) as string[];
    return roots.map((r) => path.win32.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  if (platform === 'darwin') {
    return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
}

export function findChrome(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync,
): string | undefined {
  return chromeCandidates(platform, env).find((p) => exists(p));
}

/** Only web addresses are ever handed to a browser. */
export function isWebUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Opens the page in Chrome. Returns false if Chrome isn't installed or couldn't be
 * started, so the caller can fall back to the default browser.
 */
export function openInChrome(url: string): Promise<boolean> {
  const chrome = findChrome();
  if (!chrome || !isWebUrl(url)) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      // No shell: the URL is passed as a single argument and never interpreted.
      const child = spawn(chrome, [url], { detached: true, stdio: 'ignore' });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
