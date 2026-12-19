import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { currentPlatform, isWindows, windowsCompat } from '../core/platform';

export interface BrowserDetectOptions {
  env?: NodeJS.ProcessEnv;
  existsSync?: (candidate: string) => boolean;
  checkEnvOverride?: boolean;
  includeMacHomeApps?: boolean;
}

/**
 * Resolves `%LOCALAPPDATA%` on Windows, falling back to `%USERPROFILE%\AppData\Local`
 * (or `os.homedir()`) when the experimental Windows compatibility layer is enabled.
 */
export function getWindowsLocalAppData(env: NodeJS.ProcessEnv = process.env): string {
  const direct = (env['LOCALAPPDATA'] || '').trim();
  if (direct) {
    return direct;
  }
  if (!windowsCompat()) {
    return '';
  }
  const home = (env['USERPROFILE'] || os.homedir() || '').trim();
  return home ? path.win32.join(home, 'AppData', 'Local') : '';
}

/**
 * Returns candidate Chromium-based browser executable paths for the active platform.
 * Uses `path.win32.join` on Windows so paths are well-formed and testable off-Windows.
 */
export function getBrowserExecutableCandidates(options: BrowserDetectOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = currentPlatform();

  if (platform === 'win32') {
    const pf = (env['ProgramFiles'] || '').trim() || 'C:\\Program Files';
    const pfx = (env['ProgramFiles(x86)'] || '').trim() || 'C:\\Program Files (x86)';
    const la = getWindowsLocalAppData(env);
    const join = path.win32.join;

    const candidates: string[] = [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
    if (la) {
      candidates.push(join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    candidates.push(
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pfx, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
    if (la) {
      candidates.push(join(la, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    candidates.push(
      join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(pfx, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    );
    if (la) {
      candidates.push(join(la, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
    }
    if (la && windowsCompat()) {
      candidates.push(join(la, 'Perplexity', 'Comet', 'Application', 'comet.exe'));
    }
    return candidates;
  }

  if (platform === 'darwin') {
    const apps = [
      'Google Chrome.app/Contents/MacOS/Google Chrome',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'Brave Browser.app/Contents/MacOS/Brave Browser',
      'Comet.app/Contents/MacOS/Comet',
      'Chromium.app/Contents/MacOS/Chromium',
    ];
    if (options.includeMacHomeApps) {
      const home = os.homedir();
      return apps.flatMap((app) => [
        path.posix.join('/Applications', app),
        path.posix.join(home, 'Applications', app),
      ]);
    }
    return apps.map((app) => path.posix.join('/Applications', app));
  }

  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  ];
}

/**
 * Finds the first installed Chromium-based browser executable on this machine.
 */
export function detectBrowserExecutable(options: BrowserDetectOptions = {}): string | null {
  const env = options.env ?? process.env;
  const exists = options.existsSync ?? fs.existsSync;

  if (options.checkEnvOverride) {
    const override = (env['PCODE_BROWSER'] || '').trim();
    if (override) {
      try {
        if (exists(override)) {
          return override;
        }
      } catch {
        // Ignore invalid override path
      }
    }
  }

  for (const candidate of getBrowserExecutableCandidates(options)) {
    try {
      if (exists(candidate)) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Removes a temporary browser profile directory safely, tolerating transient Windows EBUSY/EPERM
 * locks left briefly by exiting Chromium child processes.
 */
export function cleanupTempBrowserProfile(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      ...(isWindows() ? { maxRetries: 4, retryDelay: 150 } : {}),
    });
  } catch {
    // Best-effort cleanup; never fail a completed login/fetch on Windows file locks.
  }
}
