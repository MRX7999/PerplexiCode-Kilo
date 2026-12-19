import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { isWindows, windowsCompat } from './platform';

/**
 * 4.5 Windows parity helpers for the headless core and `pcode` (no `vscode` import).
 *
 * Correctness helpers (BOM, rename retries, URI conversion) are used unconditionally on Windows;
 * the MSYS path translation and named-pipe mapping are only used when `windowsCompat()` is on.
 */

/** Strips a UTF-8 byte order mark (Notepad, PowerShell 5.1 `Out-File -Encoding utf8`). */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** `JSON.parse` that tolerates a leading BOM. */
export function parseJsonText(text: string): unknown {
  return JSON.parse(stripBom(text));
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

/** Windows: antivirus, the search indexer or an open editor briefly lock a file and rename/unlink fails. */
export function isRetryableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code);
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Atomics.wait unavailable: retry immediately.
  }
}

/**
 * `fs.renameSync` with short retries on Windows for transient EPERM/EBUSY/EACCES. Other platforms
 * keep a single attempt. `rename` is injectable for tests.
 */
export function renameWithRetrySync(from: string, to: string, rename: (a: string, b: string) => void = fs.renameSync, attempts = 6): void {
  const tries = isWindows() ? Math.max(1, attempts) : 1;
  for (let i = 1; ; i += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      if (i >= tries || !isRetryableFsError(error)) throw error;
      sleepSync(20 * i);
    }
  }
}

export async function renameWithRetry(from: string, to: string, rename: (a: string, b: string) => Promise<void> = fs.promises.rename, attempts = 6): Promise<void> {
  const tries = isWindows() ? Math.max(1, attempts) : 1;
  for (let i = 1; ; i += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (i >= tries || !isRetryableFsError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * i));
    }
  }
}

/** `fs.rmSync` options that retry locked files on Windows (Node retries EBUSY/EPERM/ENOTEMPTY itself). */
export function rmOptions(): fs.RmOptions {
  return isWindows() ? { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } : { recursive: true, force: true };
}

/**
 * Git Bash / MSYS / Cygwin path (`/c/Users/me/x`, `/cygdrive/c/x`) to a Windows path (`C:\Users\me\x`).
 * Returns the input unchanged when it is not such a path.
 */
export function msysToWindowsPath(input: string): string {
  const m = /^\/(?:cygdrive\/|mnt\/)?([a-zA-Z])(?:\/(.*))?$/.exec(input.trim());
  if (!m) return input;
  return `${m[1].toUpperCase()}:\\${(m[2] || '').replace(/\//g, '\\')}`;
}

/** Path returned by a hook (stdout / JSON). With the compat layer on, Git Bash paths are translated. */
export function normalizeHookPath(value: string): string {
  return windowsCompat() ? msysToWindowsPath(value) : value;
}

/**
 * `file://` URI to a file system path. On Windows handles what language servers send:
 * `file:///c%3A/Users/...` (vscode-uri style, encoded colon and lower-case drive), `file:///C:/...`,
 * UNC `file://server/share/...` and percent-encoded non-ASCII names. Throws for non-file URIs.
 */
export function fileUriToPath(uri: string, windows = isWindows()): string {
  const url = new URL(uri);
  if (url.protocol !== 'file:') {
    throw new TypeError(`Not a file URI: ${uri}`);
  }
  if (!windows) {
    return fileURLToPath(url);
  }
  const decoded = decodeURIComponent(url.pathname);
  const host = url.hostname && url.hostname.toLowerCase() !== 'localhost' ? url.hostname : '';
  if (host) {
    return `\\\\${host}${decoded.replace(/\//g, '\\')}`;
  }
  const drive = /^\/([a-zA-Z]):(\/.*)?$/.exec(decoded);
  if (drive) {
    return `${drive[1].toUpperCase()}:${(drive[2] || '\\').replace(/\//g, '\\')}`;
  }
  return decoded.replace(/\//g, '\\');
}

/**
 * Key used to match URIs from a language server against the ones we sent. Windows paths are
 * case-insensitive and servers re-encode the drive (`c%3A`), so compare decoded, lower-cased paths.
 * Other platforms (and non-file URIs) compare the URI as is.
 */
export function lspUriKey(uri: string, windows = isWindows()): string {
  if (!windows || !/^file:/i.test(uri)) return uri;
  try {
    return `file:${fileUriToPath(uri, true).toLowerCase()}`;
  } catch {
    return uri;
  }
}

/** True when `p` is a Windows named pipe path (`\\.\pipe\name` or `\\?\pipe\name`). */
export function isNamedPipePath(p: string): boolean {
  return /^[\\/]{2}[.?][\\/]pipe[\\/]/i.test(p);
}

/**
 * `pcode serve --socket <path>` endpoint for this platform.
 *  - POSIX: the resolved Unix socket path (unchanged 4.4 behaviour).
 *  - Windows, named pipe given: used as is.
 *  - Windows, file path given, compat on: mapped to a per-path named pipe `\\.\pipe\perplexicode-<hash>`
 *    (Node on Windows listens on named pipes only), so the same `--socket` value works on server and client.
 *  - Windows, file path given, compat off: a clear error instead of an obscure EACCES/ENOENT from listen().
 */
export function resolveIpcPath(socketPath: string): string {
  if (!isWindows()) {
    // Unchanged from 4.4: a relative endpoint stays relative (a long absolute path can exceed the
    // 108-byte sockaddr_un limit where the short relative one fits).
    return socketPath;
  }
  if (isNamedPipePath(socketPath)) {
    return socketPath.replace(/\//g, '\\');
  }
  const resolved = path.win32.resolve(socketPath);
  if (!windowsCompat()) {
    throw new Error(`Unix domain sockets are not available to Node on Windows (${resolved}). Use a named pipe (--socket \\\\.\\pipe\\pcode), --port, or enable the experimental Windows compatibility setting.`);
  }
  const hash = crypto.createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\perplexicode-${hash}`;
}

/** Path comparison for user-facing lists (trusted folders): case-insensitive with either separator on Windows. */
export function samePath(a: string, b: string): boolean {
  if (!isWindows()) return path.resolve(a) === path.resolve(b);
  const norm = (p: string) => path.win32.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Hook commands run by Git Bash on Windows are bash source, so an unquoted Windows path such as
 * `C:\Users\me\hooks\guard.sh` (what Claude Code settings and tests write) loses every backslash
 * (`C:Usersmehooksguard.sh`, exit 127). Rewrites unquoted words that start with a drive path
 * (`X:\`) or a UNC prefix (`\\server`) to forward slashes, which Git Bash and Windows both accept.
 * Quoted text, other words and the rest of the command are left byte-for-byte as they are.
 */
export function bashifyWindowsPaths(command: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | undefined;
  let atWordStart = true;
  while (i < command.length) {
    const ch = command[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        out += command[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = undefined;
      i += 1;
      continue;
    }
    if (atWordStart && (/^[A-Za-z]:\\/.test(command.slice(i, i + 3)) || /^\\\\[^\\\s]/.test(command.slice(i, i + 3)))) {
      let j = i;
      let word = '';
      while (j < command.length && !/[\s;&|()<>"'`]/.test(command[j])) {
        word += command[j] === '\\' ? '/' : command[j];
        j += 1;
      }
      out += word;
      i = j;
      atWordStart = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      atWordStart = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      out += ch + command[i + 1];
      i += 2;
      atWordStart = false;
      continue;
    }
    out += ch;
    atWordStart = /[\s;&|()<>=]/.test(ch);
    i += 1;
  }
  return out;
}
