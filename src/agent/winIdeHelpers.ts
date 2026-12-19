import * as path from 'path';
import { isWindows } from '../core/platform';

/**
 * Normalizes a filesystem path into a canonical map/comparison key.
 * On Windows, resolves with `path.win32.resolve` and lowercases so VS Code's
 * lower-cased drive letters (`c:\Users\...`) match Node's (`C:\Users\...`).
 */
export function normalizeFsPathKey(fsPath: string): string {
  return isWindows()
    ? path.win32.resolve(fsPath).toLowerCase()
    : path.resolve(fsPath);
}

/** Platform-aware filesystem path equality (case-insensitive + drive-letter-safe on Windows). */
export function sameFsPath(a: string, b: string): boolean {
  return normalizeFsPathKey(a) === normalizeFsPathKey(b);
}

/** Candidate `rg` / `rg.exe` locations inside VS Code / Antigravity / Cursor / Windsurf. */
export function ripgrepCandidates(appRoot: string): string[] {
  const win = isWindows();
  const join = win ? path.win32.join : path.join;
  const binary = win ? 'rg.exe' : 'rg';
  return [
    join(appRoot, 'node_modules', '@vscode', 'ripgrep', 'bin', binary),
    join(appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', binary),
    join(appRoot, 'node_modules', 'vscode-ripgrep', 'bin', binary),
    join(appRoot, 'node_modules.asar.unpacked', 'vscode-ripgrep', 'bin', binary),
    join(appRoot, '..', 'app.asar.unpacked', 'node_modules', '@vscode', 'ripgrep', 'bin', binary),
    join(appRoot, '..', 'app.asar.unpacked', 'node_modules', 'vscode-ripgrep', 'bin', binary),
  ];
}

/**
 * Returns true if `rawPath` is a genuine absolute path for the current platform.
 * On Windows, treats drive-letter paths (`C:\...`, `C:/...`) and UNC paths (`\\server\share`)
 * as absolute, while treating a leading single `/` (such as `@/src/app.ts`) as workspace-relative.
 */
export function isTrueAbsolutePath(rawPath: string): boolean {
  if (isWindows()) {
    return /^[a-zA-Z]:[\\/]/.test(rawPath) || /^\\\\[^\\]/.test(rawPath);
  }
  return path.isAbsolute(rawPath);
}

/**
 * Splits a command line string into argv tokens, honouring single/double quotes.
 * On Windows, preserves backslashes in unquoted paths (`C:\Users\Alice\server.exe`) and
 * inside double-quoted paths (`"C:\Program Files\nodejs\node.exe"`), only treating `\"`
 * (and `\\` directly before `"`) as escapes inside double quotes.
 * On macOS/Linux, preserves POSIX backslash escaping.
 */
export function splitCommandLine(line: string): string[] {
  const win = isWindows();
  const result: string[] = [];
  let current = '';
  let quote: string | undefined;
  let hasToken = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else if (char === '\\' && quote === '"' && i + 1 < line.length) {
        const next = line[i + 1];
        if (!win) {
          current += line[++i];
        } else if (next === '"') {
          current += '"';
          i++;
        } else if (next === '\\' && line[i + 2] === '"') {
          current += '\\';
          i++;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        result.push(current);
        current = '';
        hasToken = false;
      }
    } else if (!win && char === '\\' && i + 1 < line.length) {
      current += line[++i];
      hasToken = true;
    } else {
      current += char;
      hasToken = true;
    }
  }
  if (hasToken) {
    result.push(current);
  }
  return result;
}
