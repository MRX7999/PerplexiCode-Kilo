import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { isWindows, windowsCompat } from '../core/platform';

/**
 * 4.5 Windows parity: which shell `execute_command` uses, how a command is handed to it, how its
 * output is decoded and how its process tree is killed.
 *
 * No `vscode` import: shared by the extension host, the headless core, `pcode`, hooks and MCP.
 *
 * Shell choice on Windows with the experimental compatibility layer ON (default order):
 *   1. Git Bash (Git for Windows `bash.exe`; never `System32\bash.exe`, which is WSL and runs in a
 *      different filesystem/toolchain) - models write bash/POSIX far more reliably than anything else,
 *      and Git for Windows is installed on almost every developer machine that uses git.
 *   2. PowerShell 7 (`pwsh.exe`) - supports `&&`/`||`, UTF-8 by default.
 *   3. Windows PowerShell 5.1 - always present on Windows 10/11.
 *   4. cmd.exe - last resort.
 * `PCODE_WINDOWS_SHELL` (bash | pwsh | powershell | cmd | absolute path to an exe) or
 * `setPreferredWindowsShell()` (e.g. from an explicitly configured VS Code terminal profile) override it.
 * With the layer OFF (or on macOS/Linux) the 4.4 behaviour is kept: cmd.exe / $SHELL.
 */

export type ShellKind = 'bash' | 'pwsh' | 'powershell' | 'cmd';

export interface ShellInfo {
  kind: ShellKind;
  /** Executable to spawn. */
  path: string;
  /** Human readable name for the system prompt. */
  label: string;
}

export interface ShellDetectOptions {
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
  /** bash | pwsh | powershell | cmd | absolute path. */
  preferred?: string;
}

/** Case-insensitive env lookup (Windows env names are case-insensitive, `Path` vs `PATH`). */
export function getEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) {
    return env[name];
  }
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === lower);
  return key === undefined ? undefined : env[key];
}

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  return (getEnvValue(env, 'PATH') || '')
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function defaultExists(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** `bash.exe` that belongs to WSL (System32/SysWOW64/Sysnative, or the WindowsApps alias). */
export function isWslBash(file: string): boolean {
  return /[\\/](?:system32|syswow64|sysnative|windowsapps)[\\/]/i.test(file);
}

/**
 * Finds Git for Windows' bash.exe. Prefers `<Git>\bin\bash.exe` (a launcher that puts /usr/bin and
 * /mingw64/bin on PATH) over `<Git>\usr\bin\bash.exe`.
 */
export function findGitBash(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = defaultExists): string | undefined {
  const w = path.win32;
  const roots: string[] = [];
  const addRoot = (root: string | undefined) => {
    if (root && !roots.some((existing) => existing.toLowerCase() === root.toLowerCase())) {
      roots.push(root);
    }
  };
  for (const dir of pathDirs(env)) {
    if (exists(w.join(dir, 'git.exe'))) {
      // <Git>\cmd, <Git>\bin, <Git>\mingw64\bin
      const base = w.basename(dir).toLowerCase();
      const parent = w.dirname(dir);
      if (base === 'bin' && w.basename(parent).toLowerCase() === 'mingw64') {
        addRoot(w.dirname(parent));
      } else if (base === 'cmd' || base === 'bin') {
        addRoot(parent);
      }
    }
  }
  for (const variable of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const base = getEnvValue(env, variable);
    if (base) addRoot(w.join(base, 'Git'));
  }
  const localAppData = getEnvValue(env, 'LOCALAPPDATA');
  if (localAppData) addRoot(w.join(localAppData, 'Programs', 'Git'));
  const userProfile = getEnvValue(env, 'USERPROFILE');
  if (userProfile) addRoot(w.join(userProfile, 'scoop', 'apps', 'git', 'current'));
  for (const root of roots) {
    for (const candidate of [w.join(root, 'bin', 'bash.exe'), w.join(root, 'usr', 'bin', 'bash.exe')]) {
      if (!isWslBash(candidate) && exists(candidate)) {
        return candidate;
      }
    }
  }
  // A bash.exe on PATH that is not WSL (e.g. MSYS2, Cygwin, a portable Git).
  for (const dir of pathDirs(env)) {
    const candidate = w.join(dir, 'bash.exe');
    if (!isWslBash(candidate) && exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function findOnPath(env: NodeJS.ProcessEnv, exe: string, exists: (file: string) => boolean): string | undefined {
  for (const dir of pathDirs(env)) {
    const candidate = path.win32.join(dir, exe);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function findPwsh(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = defaultExists): string | undefined {
  const onPath = findOnPath(env, 'pwsh.exe', exists);
  if (onPath) return onPath;
  for (const variable of ['ProgramFiles', 'ProgramW6432']) {
    const base = getEnvValue(env, variable);
    if (base) {
      const candidate = path.win32.join(base, 'PowerShell', '7', 'pwsh.exe');
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

export function findWindowsPowerShell(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = defaultExists): string | undefined {
  const root = getEnvValue(env, 'SystemRoot') || getEnvValue(env, 'windir') || 'C:\\Windows';
  const candidate = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return exists(candidate) ? candidate : findOnPath(env, 'powershell.exe', exists);
}

function cmdShell(env: NodeJS.ProcessEnv): ShellInfo {
  return { kind: 'cmd', path: getEnvValue(env, 'COMSPEC') || 'cmd.exe', label: 'cmd.exe' };
}

function kindFromExecutable(file: string): ShellKind | undefined {
  const base = path.win32.basename(file).toLowerCase();
  if (base === 'bash.exe' || base === 'bash') return 'bash';
  if (base === 'pwsh.exe' || base === 'pwsh') return 'pwsh';
  if (base === 'powershell.exe' || base === 'powershell') return 'powershell';
  if (base === 'cmd.exe' || base === 'cmd') return 'cmd';
  return undefined;
}

const LABELS: Record<ShellKind, string> = {
  bash: 'Git Bash (bash)',
  pwsh: 'PowerShell 7 (pwsh)',
  powershell: 'Windows PowerShell 5.1',
  cmd: 'cmd.exe',
};

/** Detects the best shell for Windows (compat ON). Pure apart from the injected `exists`. */
export function detectWindowsShell(options: ShellDetectOptions = {}): ShellInfo {
  const env = options.env ?? process.env;
  const exists = options.exists ?? defaultExists;
  const preferred = (options.preferred ?? getEnvValue(env, 'PCODE_WINDOWS_SHELL') ?? '').trim().replace(/^"(.*)"$/, '$1');
  const find: Record<ShellKind, () => string | undefined> = {
    bash: () => findGitBash(env, exists),
    pwsh: () => findPwsh(env, exists),
    powershell: () => findWindowsPowerShell(env, exists),
    cmd: () => cmdShell(env).path,
  };
  if (preferred) {
    const lower = preferred.toLowerCase();
    if (lower in find) {
      const kind = lower as ShellKind;
      const found = find[kind]();
      if (found) return { kind, path: found, label: LABELS[kind] };
    } else if (path.win32.isAbsolute(preferred) && exists(preferred) && !isWslBash(preferred)) {
      const kind = kindFromExecutable(preferred);
      if (kind) return { kind, path: preferred, label: LABELS[kind] };
    }
  }
  for (const kind of ['bash', 'pwsh', 'powershell'] as ShellKind[]) {
    const found = find[kind]();
    if (found) return { kind, path: found, label: LABELS[kind] };
  }
  return cmdShell(env);
}

let cachedShell: { key: string; shell: ShellInfo } | undefined;
let preferredShell: string | undefined;
let shellOverride: ShellInfo | undefined;

/** Explicit preference (bash | pwsh | powershell | cmd | absolute path); `undefined` clears it. */
export function setPreferredWindowsShell(preferred: string | undefined): void {
  preferredShell = preferred;
  cachedShell = undefined;
}

/** Tests only: force the active shell; `undefined` restores detection. */
export function setActiveShellForTests(shell: ShellInfo | undefined): void {
  shellOverride = shell;
  cachedShell = undefined;
}

/**
 * The shell `execute_command` uses right now. macOS/Linux: `$SHELL` (kind 'bash' for parsing purposes).
 * Windows with compat OFF: cmd.exe (4.4). Windows with compat ON: detected once and cached.
 */
export function activeShell(): ShellInfo {
  if (shellOverride) {
    return shellOverride;
  }
  if (!isWindows()) {
    return { kind: 'bash', path: process.env.SHELL || '/bin/zsh', label: process.env.SHELL || '/bin/zsh' };
  }
  if (!windowsCompat()) {
    return cmdShell(process.env);
  }
  const key = `${preferredShell ?? ''}|${process.env.PCODE_WINDOWS_SHELL ?? ''}`;
  if (!cachedShell || cachedShell.key !== key) {
    cachedShell = { key, shell: detectWindowsShell({ preferred: preferredShell }) };
  }
  return cachedShell.shell;
}

export function activeShellKind(): ShellKind {
  return activeShell().kind;
}

export interface ShellSpawnSpec {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
  /** Extra environment the spec needs (cmd UTF-8 two-stage launch). */
  env?: Record<string, string>;
}

/** Environment variable that carries the user command into the inner cmd.exe (UTF-8 launch). */
export const CMD_LINE_ENV = 'PCODE_CMD_LINE';

/**
 * Joins a multi-line command for cmd.exe. `cmd /c` executes only the first line of its command line,
 * so the rest of a multi-line command was silently dropped. Lines ending in `^` are continuations.
 */
export function joinCmdLines(command: string): string {
  const lines = command.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let pending = '';
  for (const line of lines) {
    if (/\^\s*$/.test(line)) {
      pending += line.replace(/\^\s*$/, '');
      continue;
    }
    const full = pending + line;
    pending = '';
    if (full.trim()) out.push(full.trim());
  }
  if (pending.trim()) out.push(pending.trim());
  return out.join(' & ');
}

const PS_PREAMBLE = "$ProgressPreference='SilentlyContinue'; try { $pcodeUtf8 = New-Object System.Text.UTF8Encoding $false; [Console]::OutputEncoding=$pcodeUtf8; $OutputEncoding=$pcodeUtf8 } catch {}";
// -Command maps a failing native command to exit code 1; keep its real exit code.
const PS_EPILOGUE = 'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }';

/** How to spawn `command` in `shell`. `utf8` adds the UTF-8 console preamble (compat layer). */
export function shellSpawnSpec(shell: ShellInfo, command: string, utf8 = windowsCompat()): ShellSpawnSpec {
  if (isWindows()) {
    // CRLF from the model would leave a stray \r on every bash word / line.
    command = command.replace(/\r\n?/g, '\n');
  }
  switch (shell.kind) {
    case 'cmd': {
      // /s strips the outer quotes and keeps the rest verbatim (embedded quotes survive).
      const body = joinCmdLines(command);
      if (!utf8) {
        return { file: shell.path, args: ['/d', '/s', '/c', `"${body}"`], windowsVerbatimArguments: true };
      }
      // cmd.exe caches the console code page when it starts, so `chcp 65001 & echo Привет` in one
      // cmd still writes the echo in the OEM code page ('?' for characters it lacks; verified on
      // windows-latest). Two stages: the outer cmd switches the console to UTF-8, then starts an inner
      // cmd that runs the command. The command travels in an env var expanded with delayed expansion
      // (!VAR!), which happens after the outer cmd has parsed its line, so the outer cmd never
      // interprets the command's & | > ^ % or quotes; the inner cmd sees exactly the 4.4 command line.
      return {
        file: shell.path,
        args: ['/d', '/v:on', '/s', '/c', `"chcp 65001>nul 2>nul & "${shell.path}" /d /s /c !${CMD_LINE_ENV}!"`],
        windowsVerbatimArguments: true,
        env: { [CMD_LINE_ENV]: `"${body}"` },
      };
    }
    case 'pwsh':
    case 'powershell': {
      const script = `${utf8 ? `${PS_PREAMBLE}\n` : ''}${command}\n${PS_EPILOGUE}`;
      // -EncodedCommand sidesteps every argv quoting rule of powershell.exe / pwsh.exe.
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      return { file: shell.path, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], windowsVerbatimArguments: false };
    }
    case 'bash':
    default: {
      if (isWindows()) {
        // Native Windows programs started from Git Bash still use the OEM code page; switch it to UTF-8.
        const prefix = utf8 ? 'chcp.com 65001 >/dev/null 2>&1; ' : '';
        return { file: shell.path, args: ['-c', prefix + command], windowsVerbatimArguments: false };
      }
      return { file: shell.path, args: ['-l', '-c', command], windowsVerbatimArguments: false };
    }
  }
}

/** Extra environment for the shell (Git Bash: stay in cwd, UTF-8 locale). */
export function shellEnvAdditions(shell: ShellInfo, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!isWindows()) {
    return {};
  }
  if (shell.kind === 'powershell') {
    // Correctness fix (ungated): started from a pwsh 7 terminal (`code .`), the inherited PSModulePath
    // points at PowerShell 7 modules and 5.1 fails to autoload its own (Get-FileHash, Expand-Archive,
    // ConvertTo-SecureString: CouldNotAutoloadMatchingModule). Removing it lets 5.1 rebuild its default.
    // `undefined` deletes the variable in mergeEnv (any casing). Never for pwsh 7.
    return windowsCompat() ? { PYTHONUTF8: '1', PSModulePath: undefined } : { PSModulePath: undefined };
  }
  if (!windowsCompat()) {
    return {};
  }
  const extra: NodeJS.ProcessEnv = { PYTHONUTF8: '1' };
  if (shell.kind === 'bash') {
    extra.CHERE_INVOKING = '1';
    if (!getEnvValue(env, 'LANG') && !getEnvValue(env, 'LC_ALL')) {
      extra.LANG = 'C.UTF-8';
    }
    // <Git>\usr\bin\bash.exe (unlike <Git>\bin\bash.exe) does not put the POSIX tools on PATH.
    const dir = path.win32.dirname(shell.path);
    if (/[\\/]usr[\\/]bin$/i.test(dir)) {
      const root = path.win32.dirname(path.win32.dirname(dir));
      extra.PATH = [dir, path.win32.join(root, 'mingw64', 'bin'), getEnvValue(env, 'PATH') || ''].join(';');
    }
  }
  return extra;
}

/**
 * Merges environments the way Windows sees them: names are case-insensitive, so `PATH` from an
 * override must replace `Path` instead of producing two entries with an undefined winner.
 */
export function mergeEnv(...layers: Array<NodeJS.ProcessEnv | undefined>): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const caseInsensitive = isWindows();
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (caseInsensitive) {
        const lower = key.toLowerCase();
        for (const existing of Object.keys(result)) {
          if (existing !== key && existing.toLowerCase() === lower) {
            delete result[existing];
          }
        }
      }
      if (value === undefined) {
        delete result[key];
      } else {
        result[key] = value;
      }
    }
  }
  return result;
}

/** Kills a child and everything it started. Windows: `taskkill /T /F`; POSIX: the process group when detached. */
export function killProcessTree(
  child: { pid?: number; kill(signal?: NodeJS.Signals): boolean },
  run: (file: string, args: string[]) => void = (file, args) => {
    const killer = cp.spawn(file, args, { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => {
      try { child.kill(); } catch { /* already gone */ }
    });
  },
  options: { processGroup?: boolean } = {}
): void {
  try {
    if (isWindows() && child.pid) {
      run('taskkill', ['/PID', String(child.pid), '/T', '/F']);
    } else if (!isWindows() && options.processGroup && child.pid) {
      process.kill(-child.pid, 'SIGTERM');
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already exited.
    }
  }
}

let oemCodePage: string | undefined;

/** Tests only / callers that know it: the console code page used for non-UTF-8 output (e.g. 'ibm866'). */
export function setOemEncodingForTests(encoding: string | undefined): void {
  oemCodePage = encoding;
}

const CODE_PAGE_NAMES: Record<string, string> = {
  '437': 'ibm437', '850': 'ibm850', '852': 'ibm852', '855': 'ibm855', '857': 'ibm857', '860': 'ibm860', '861': 'ibm861',
  '862': 'ibm862', '863': 'ibm863', '865': 'ibm865', '866': 'ibm866', '869': 'ibm869', '874': 'windows-874',
  '932': 'shift_jis', '936': 'gbk', '949': 'euc-kr', '950': 'big5',
  '1250': 'windows-1250', '1251': 'windows-1251', '1252': 'windows-1252', '1253': 'windows-1253', '1254': 'windows-1254',
  '1255': 'windows-1255', '1256': 'windows-1256', '1257': 'windows-1257', '1258': 'windows-1258',
};

/** Maps a Windows code page number to a TextDecoder label. */
export function codePageToEncoding(codePage: string | number): string | undefined {
  return CODE_PAGE_NAMES[String(codePage)];
}

function detectOemEncoding(): string {
  if (oemCodePage) return oemCodePage;
  let encoding = 'ibm437';
  try {
    // "Active code page: 866" / "Текущая кодовая страница: 866" - the number is all we need.
    const out = cp.execFileSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', 'chcp'], { windowsHide: true, timeout: 3000, encoding: 'latin1' });
    const match = /(\d{3,5})/.exec(out);
    const mapped = match ? codePageToEncoding(match[1]) : undefined;
    if (mapped) encoding = mapped;
  } catch {
    // Keep the default.
  }
  oemCodePage = encoding;
  return encoding;
}

function decodeWith(encoding: string, bytes: Buffer): string {
  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

const strictUtf8 = (() => {
  try {
    return new TextDecoder('utf-8', { fatal: true });
  } catch {
    return undefined;
  }
})();

function isValidUtf8(bytes: Buffer): boolean {
  if (!strictUtf8) return true;
  try {
    strictUtf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Length of a trailing incomplete UTF-8 sequence (0-3 bytes) that must wait for the next chunk. */
function incompleteUtf8Tail(bytes: Buffer): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue; // continuation byte
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back ? back : 0;
  }
  return 0;
}

/**
 * Decodes one complete buffer of console output: UTF-8 when it is valid UTF-8, otherwise (Windows
 * only) the OEM code page, so cp866 Cyrillic from cmd/native tools is not turned into mojibake.
 */
export function decodeConsoleOutput(bytes: Buffer, encoding?: string): string {
  if (!isWindows() || isValidUtf8(bytes)) {
    return bytes.toString('utf8');
  }
  return decodeWith(encoding || detectOemEncoding(), bytes);
}

/**
 * Streaming decoder: never splits a multi-byte UTF-8 character across chunks (the old per-chunk
 * `toString('utf8')` produced U+FFFD there). With `oemFallback` (Windows compat layer), chunks that
 * are not valid UTF-8 are decoded with the OEM code page.
 */
export function createConsoleDecoder(options: { oemFallback?: boolean; encoding?: string } = {}): { write(chunk: Buffer): string; end(): string } {
  let pending: Buffer = Buffer.alloc(0);
  const decodeComplete = (bytes: Buffer) => {
    if (bytes.length === 0) return '';
    if (options.oemFallback && !isValidUtf8(bytes)) {
      return decodeWith(options.encoding || detectOemEncoding(), bytes);
    }
    return bytes.toString('utf8');
  };
  return {
    write(chunk: Buffer): string {
      const bytes = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      const tail = incompleteUtf8Tail(bytes);
      pending = tail > 0 ? Buffer.from(bytes.subarray(bytes.length - tail)) : Buffer.alloc(0);
      return decodeComplete(bytes.subarray(0, bytes.length - tail));
    },
    end(): string {
      const rest = pending;
      pending = Buffer.alloc(0);
      return decodeComplete(rest);
    },
  };
}

/** Short, concrete syntax rules for the system prompt (Windows compatibility layer). */
export function windowsShellPromptRules(shell: ShellInfo): string {
  const common = '- Paths: the OS is Windows and the file system is case-insensitive. In tool parameters (path, cwd) use workspace-relative paths with forward slashes.\n- Commands run non-interactively with no stdin: always pass non-interactive flags (npx --yes, git commit -m, --no-pager); never use pause, set /p, Read-Host or editors.';
  switch (shell.kind) {
    case 'bash':
      return `- execute_command runs in Git Bash (bash from Git for Windows, not WSL). Write POSIX/bash syntax: && and || chaining, 'single quotes', export VAR=value, $VAR, heredocs, ls/cat/grep/sed/find work.
- Native Windows programs (node, npm, python, git, dotnet) are on PATH. Prefer forward-slash paths (C:/Users/x or /c/Users/x). MSYS converts arguments that look like /x paths: write Windows-style switches with a double slash (taskkill //F //PID 123, cmd //c dir).
- No sudo, apt, brew or systemctl. Python is usually 'python' (not python3). Background servers: avoid; they block until the timeout.
${common}`;
    case 'pwsh':
      return `- execute_command runs in PowerShell 7 (pwsh). Write PowerShell syntax, not bash: chain with ; (or && / || which pwsh 7 supports), env vars are $env:NAME = 'value' and $env:NAME, no export, no heredocs (use a here-string @' ... '@ or write the file with write_to_file), no backslash line continuation.
- Quoting: 'single quotes' are literal, "double quotes" expand $vars; escape character is the backtick. Use Get-ChildItem, Get-Content, Select-String, Remove-Item -Recurse -Force, New-Item -ItemType Directory -Force. ls/cat/rm are aliases that do not accept Unix flags (no rm -rf, ls -la, grep, sed, head, tail, which: use Get-Command, Select-Object -First N).
- Run a program from a path with spaces via & "C:/path/tool.exe" args.
${common}`;
    case 'powershell':
      return `- execute_command runs in Windows PowerShell 5.1. Write PowerShell syntax, not bash. && and || do NOT exist in 5.1: chain with ; and use "if ($LASTEXITCODE -eq 0) { ... }" for conditional steps.
- Env vars are $env:NAME = 'value' and $env:NAME, no export, no heredocs (use a here-string @' ... '@ or write the file with write_to_file), no backslash line continuation. 'single quotes' are literal, "double quotes" expand $vars; escape character is the backtick.
- Use Get-ChildItem, Get-Content, Select-String, Remove-Item -Recurse -Force, New-Item -ItemType Directory -Force. ls/cat/rm are aliases that do not accept Unix flags (no rm -rf, ls -la, grep, sed, head, tail, which: use Get-Command, Select-Object -First N). Run a program from a path with spaces via & "C:/path/tool.exe" args.
${common}`;
    case 'cmd':
    default:
      return `- execute_command runs in cmd.exe. Write cmd syntax, not bash: chain with && / ||, env vars are set NAME=value and %NAME%, "double quotes" only (single quotes are literal characters), no heredocs (create files with write_to_file), no $VAR, no backticks.
- Use dir, type, findstr, del /q, rmdir /s /q, mkdir (creates parents), copy, move, where. Paths with backslashes (src\\index.js) for cmd built-ins. Each line of a multi-line command runs as a separate command.
${common}`;
  }
}
