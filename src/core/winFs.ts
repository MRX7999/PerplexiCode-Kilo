import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isWindows } from './platform';

const WINDOWS_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EEXIST', 'EACCES']);
const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
let tmpSeq = 0;

export function isTransientWindowsLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return Boolean(code && WINDOWS_LOCK_CODES.has(code));
}

function nextTmpPath(target: string): string {
  tmpSeq = (tmpSeq + 1) % 1_000_000;
  return `${target}.${process.pid}.${Date.now()}.${tmpSeq}.${crypto.randomBytes(2).toString('hex')}.tmp`;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) {
    return;
  }
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Fallback if SharedArrayBuffer/Atomics.wait is unavailable in the host runtime.
  }
}

export interface AtomicWriteAsyncOps {
  writeFile?: (file: string, data: string, encoding: BufferEncoding) => Promise<void>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  copyFile?: (src: string, dest: string) => Promise<void>;
  rm?: (file: string, options: { force: boolean }) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Atomically replaces `target` via a unique temp file + rename.
 * On Windows, antivirus/indexer/editor handles often trigger transient EPERM/EBUSY/EEXIST on rename
 * over an existing file, so we retry briefly and fall back to copyFile + cleanup.
 */
export async function atomicWriteFile(
  target: string,
  data: string,
  options: { retryDelaysMs?: number[]; ops?: AtomicWriteAsyncOps } = {}
): Promise<void> {
  const writeFile = options.ops?.writeFile ?? ((f, d, enc) => fs.promises.writeFile(f, d, enc));
  const rename = options.ops?.rename ?? ((a, b) => fs.promises.rename(a, b));
  const copyFile = options.ops?.copyFile ?? ((a, b) => fs.promises.copyFile(a, b));
  const rm = options.ops?.rm ?? ((f, opts) => fs.promises.rm(f, opts));
  const sleep = options.ops?.sleep ?? sleepMs;
  const delays = options.retryDelaysMs ?? [20, 60, 140];

  const tmp = nextTmpPath(target);
  await writeFile(tmp, data, 'utf8');
  try {
    let lastError: unknown;
    const maxAttempts = isWindows() ? delays.length + 1 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await rename(tmp, target);
        return;
      } catch (err) {
        lastError = err;
        if (!isWindows() || !isTransientWindowsLockError(err)) {
          throw err;
        }
        if (attempt < delays.length) {
          await sleep(delays[attempt]);
        }
      }
    }
    // Final Windows fallback: overwrite target in place via copyFile (also retrying once on lock).
    try {
      await copyFile(tmp, target);
    } catch (copyErr) {
      if (!isTransientWindowsLockError(copyErr)) {
        throw copyErr;
      }
      await sleep(delays[delays.length - 1] ?? 100);
      await copyFile(tmp, target);
    }
    void lastError;
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

export interface AtomicWriteSyncOps {
  writeTmp?: (file: string, data: string, mode?: number) => void;
  renameSync?: (oldPath: string, newPath: string) => void;
  copyFileSync?: (src: string, dest: string) => void;
  rmSync?: (file: string, options: { force: boolean }) => void;
  sleepSync?: (ms: number) => void;
}

function defaultWriteTmpSync(file: string, data: string, mode = 0o600): void {
  const fd = fs.openSync(file, 'w', mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Synchronous atomic replace (used by SessionJournal.snapshot) with fsync and Windows
 * EPERM/EBUSY/EEXIST retry + copyFileSync fallback.
 */
export function atomicWriteFileSync(
  target: string,
  data: string,
  options: { mode?: number; retryDelaysMs?: number[]; ops?: AtomicWriteSyncOps } = {}
): void {
  const writeTmp = options.ops?.writeTmp ?? defaultWriteTmpSync;
  const renameSync = options.ops?.renameSync ?? ((a, b) => fs.renameSync(a, b));
  const copyFileSync = options.ops?.copyFileSync ?? ((a, b) => fs.copyFileSync(a, b));
  const rmSync = options.ops?.rmSync ?? ((f, opts) => fs.rmSync(f, opts));
  const sleepSync = options.ops?.sleepSync ?? sleepSyncMs;
  const delays = options.retryDelaysMs ?? [15, 45, 90];

  const tmp = nextTmpPath(target);
  writeTmp(tmp, data, options.mode ?? 0o600);
  try {
    const maxAttempts = isWindows() ? delays.length + 1 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        renameSync(tmp, target);
        return;
      } catch (err) {
        if (!isWindows() || !isTransientWindowsLockError(err)) {
          throw err;
        }
        if (attempt < delays.length) {
          sleepSync(delays[attempt]);
        }
      }
    }
    try {
      copyFileSync(tmp, target);
    } catch (copyErr) {
      if (!isTransientWindowsLockError(copyErr)) {
        throw copyErr;
      }
      sleepSync(delays[delays.length - 1] ?? 60);
      copyFileSync(tmp, target);
    }
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
  }
}

/**
 * Sanitizes an identifier for safe use as a filename stem on Windows and POSIX:
 * strips illegal characters, trailing dots/spaces, and avoids Windows reserved device names
 * (CON, PRN, AUX, NUL, COM1-9, LPT1-9).
 */
export function sanitizeWindowsFileName(raw: string, fallback = 'item'): string {
  // eslint-disable-next-line no-control-regex
  let cleaned = (raw || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!cleaned) {
    cleaned = fallback;
  }
  if (WINDOWS_RESERVED_BASENAME.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned;
}

/**
 * Normalizes a filesystem path for equality comparison or stable hashing.
 * On Windows (or for Windows drive-letter paths), folds casing and normalizes separators so
 * `c:\Users\Dev\repo\` and `C:/Users/Dev/repo` compare equal.
 */
export function normalizePathForPlatformCompare(rawPath: string): string {
  const hasWinDrive = /^[a-zA-Z]:[\\/]/.test(rawPath);
  if (isWindows() || hasWinDrive) {
    const resolved = hasWinDrive ? path.win32.resolve(rawPath) : path.resolve(rawPath);
    const stripped = resolved.length > 3 ? resolved.replace(/[\\/]+$/, '') : resolved;
    return stripped.replace(/\//g, '\\').toLowerCase();
  }
  const resolved = path.resolve(rawPath);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

export function sameWorkspacePath(left: string, right: string): boolean {
  return normalizePathForPlatformCompare(left) === normalizePathForPlatformCompare(right);
}
