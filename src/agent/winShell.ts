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
    } else if (path.win32.isAbsolute(preferred) && exists(preferred)) {
      const kind = kindFromExecutable(preferred);
      if (kind && !(kind === 'bash' && isWslBash(preferred))) return { kind, path: preferred, label: LABELS[kind] };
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

/** Environment variable that carries the user command into Git Bash (`eval "$PCODE_BASH_COMMAND"`). */
export const BASH_COMMAND_ENV = 'PCODE_BASH_COMMAND';

/**
 * Joins a multi-line command for cmd.exe. `cmd /c` executes only the first line of its command line,
 * so the rest of a multi-line command was silently dropped. Lines ending in `^` are continuations.
 */
export function joinCmdLines(command: string): string {
  if (!/[\r\n]/.test(command)) {
    return command;
  }
  const lines = command.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let pending = '';
  for (const line of lines) {
    // An odd number of trailing carets escapes the newline (continuation); `^^` is a literal caret.
    const carets = /\^+$/.exec(line)?.[0].length ?? 0;
    if (carets % 2 === 1) {
      pending += line.slice(0, -1);
      continue;
    }
    const full = pending + line;
    pending = '';
    if (full.trim()) out.push(full);
  }
  if (pending.trim()) out.push(pending);
  // No spaces around '&': `set X=foo` must not become `set X=foo `.
  return out.join('&');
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
      return { file: shell.path, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand', encoded], windowsVerbatimArguments: false };
    }
    case 'bash':
    default: {
      if (isWindows()) {
        // Native Windows programs started from Git Bash still use the OEM code page; switch it to UTF-8.
        const prefix = utf8 ? 'chcp.com 65001 >/dev/null 2>&1; ' : '';
        // The msys2 runtime re-parses a Windows command line itself (single quotes, \\ and \" unescaping,
        // globs/braces on quoted args), so `-c <command>` mangles e.g. printf '%s' '{"a":"C:\\x"}'.
        // The command travels in an env var instead and the argv is a fixed, harmless string.
        return { file: shell.path, args: ['-c', `eval "$${BASH_COMMAND_ENV}"`], windowsVerbatimArguments: false, env: { [BASH_COMMAND_ENV]: prefix + command } };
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
  '437': 'ibm437', '737': 'ibm737', '775': 'ibm775', '850': 'ibm850', '858': 'ibm858', '852': 'ibm852', '855': 'ibm855', '857': 'ibm857', '860': 'ibm860', '861': 'ibm861',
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

// High halves (0x80-0xFF) of the DOS/OEM code pages that TextDecoder (WHATWG Encoding) does not
// implement (it has ibm866 but no ibm437/ibm850/...), generated from Python's codecs.
const OEM_HIGH_HALVES: Record<string, string> = {
  'ibm437': "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00a2\u00a3\u00a5\u20a7\u0192\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  'ibm737': "\u0391\u0392\u0393\u0394\u0395\u0396\u0397\u0398\u0399\u039a\u039b\u039c\u039d\u039e\u039f\u03a0\u03a1\u03a3\u03a4\u03a5\u03a6\u03a7\u03a8\u03a9\u03b1\u03b2\u03b3\u03b4\u03b5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03bf\u03c0\u03c1\u03c3\u03c2\u03c4\u03c5\u03c6\u03c7\u03c8\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03c9\u03ac\u03ad\u03ae\u03ca\u03af\u03cc\u03cd\u03cb\u03ce\u0386\u0388\u0389\u038a\u038c\u038e\u038f\u00b1\u2265\u2264\u03aa\u03ab\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  'ibm775': "\u0106\u00fc\u00e9\u0101\u00e4\u0123\u00e5\u0107\u0142\u0113\u0156\u0157\u012b\u0179\u00c4\u00c5\u00c9\u00e6\u00c6\u014d\u00f6\u0122\u00a2\u015a\u015b\u00d6\u00dc\u00f8\u00a3\u00d8\u00d7\u00a4\u0100\u012a\u00f3\u017b\u017c\u017a\u201d\u00a6\u00a9\u00ae\u00ac\u00bd\u00bc\u0141\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u0104\u010c\u0118\u0116\u2563\u2551\u2557\u255d\u012e\u0160\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u0172\u016a\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u017d\u0105\u010d\u0119\u0117\u012f\u0161\u0173\u016b\u017e\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u00d3\u00df\u014c\u0143\u00f5\u00d5\u00b5\u0144\u0136\u0137\u013b\u013c\u0146\u0112\u0145\u2019\u00ad\u00b1\u201c\u00be\u00b6\u00a7\u00f7\u201e\u00b0\u2219\u00b7\u00b9\u00b3\u00b2\u25a0\u00a0",
  'ibm850': "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00f8\u00a3\u00d8\u00d7\u0192\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u00ae\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u00c1\u00c2\u00c0\u00a9\u2563\u2551\u2557\u255d\u00a2\u00a5\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u00e3\u00c3\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4\u00f0\u00d0\u00ca\u00cb\u00c8\u0131\u00cd\u00ce\u00cf\u2518\u250c\u2588\u2584\u00a6\u00cc\u2580\u00d3\u00df\u00d4\u00d2\u00f5\u00d5\u00b5\u00fe\u00de\u00da\u00db\u00d9\u00fd\u00dd\u00af\u00b4\u00ad\u00b1\u2017\u00be\u00b6\u00a7\u00f7\u00b8\u00b0\u00a8\u00b7\u00b9\u00b3\u00b2\u25a0\u00a0",
  'ibm852': "\u00c7\u00fc\u00e9\u00e2\u00e4\u016f\u0107\u00e7\u0142\u00eb\u0150\u0151\u00ee\u0179\u00c4\u0106\u00c9\u0139\u013a\u00f4\u00f6\u013d\u013e\u015a\u015b\u00d6\u00dc\u0164\u0165\u0141\u00d7\u010d\u00e1\u00ed\u00f3\u00fa\u0104\u0105\u017d\u017e\u0118\u0119\u00ac\u017a\u010c\u015f\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u00c1\u00c2\u011a\u015e\u2563\u2551\u2557\u255d\u017b\u017c\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u0102\u0103\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4\u0111\u0110\u010e\u00cb\u010f\u0147\u00cd\u00ce\u011b\u2518\u250c\u2588\u2584\u0162\u016e\u2580\u00d3\u00df\u00d4\u0143\u0144\u0148\u0160\u0161\u0154\u00da\u0155\u0170\u00fd\u00dd\u0163\u00b4\u00ad\u02dd\u02db\u02c7\u02d8\u00a7\u00f7\u00b8\u00b0\u00a8\u02d9\u0171\u0158\u0159\u25a0\u00a0",
  'ibm855': "\u0452\u0402\u0453\u0403\u0451\u0401\u0454\u0404\u0455\u0405\u0456\u0406\u0457\u0407\u0458\u0408\u0459\u0409\u045a\u040a\u045b\u040b\u045c\u040c\u045e\u040e\u045f\u040f\u044e\u042e\u044a\u042a\u0430\u0410\u0431\u0411\u0446\u0426\u0434\u0414\u0435\u0415\u0444\u0424\u0433\u0413\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u0445\u0425\u0438\u0418\u2563\u2551\u2557\u255d\u0439\u0419\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u043a\u041a\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4\u043b\u041b\u043c\u041c\u043d\u041d\u043e\u041e\u043f\u2518\u250c\u2588\u2584\u041f\u044f\u2580\u042f\u0440\u0420\u0441\u0421\u0442\u0422\u0443\u0423\u0436\u0416\u0432\u0412\u044c\u042c\u2116\u00ad\u044b\u042b\u0437\u0417\u0448\u0428\u044d\u042d\u0449\u0429\u0447\u0427\u00a7\u25a0\u00a0",
  'ibm857': "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u0131\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u0130\u00d6\u00dc\u00f8\u00a3\u00d8\u015e\u015f\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u011e\u011f\u00bf\u00ae\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u00c1\u00c2\u00c0\u00a9\u2563\u2551\u2557\u255d\u00a2\u00a5\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u00e3\u00c3\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4\u00ba\u00aa\u00ca\u00cb\u00c8\ufffd\u00cd\u00ce\u00cf\u2518\u250c\u2588\u2584\u00a6\u00cc\u2580\u00d3\u00df\u00d4\u00d2\u00f5\u00d5\u00b5\ufffd\u00d7\u00da\u00db\u00d9\u00ec\u00ff\u00af\u00b4\u00ad\u00b1\ufffd\u00be\u00b6\u00a7\u00f7\u00b8\u00b0\u00a8\u00b7\u00b9\u00b3\u00b2\u25a0\u00a0",
  'ibm858': "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00f8\u00a3\u00d8\u00d7\u0192\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u00ae\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u00c1\u00c2\u00c0\u00a9\u2563\u2551\u2557\u255d\u00a2\u00a5\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u00e3\u00c3\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4\u00f0\u00d0\u00ca\u00cb\u00c8\u20ac\u00cd\u00ce\u00cf\u2518\u250c\u2588\u2584\u00a6\u00cc\u2580\u00d3\u00df\u00d4\u00d2\u00f5\u00d5\u00b5\u00fe\u00de\u00da\u00db\u00d9\u00fd\u00dd\u00af\u00b4\u00ad\u00b1\u2017\u00be\u00b6\u00a7\u00f7\u00b8\u00b0\u00a8\u00b7\u00b9\u00b3\u00b2\u25a0\u00a0",
  'ibm860': "\u00c7\u00fc\u00e9\u00e2\u00e3\u00e0\u00c1\u00e7\u00ea\u00ca\u00e8\u00cd\u00d4\u00ec\u00c3\u00c2\u00c9\u00c0\u00c8\u00f4\u00f5\u00f2\u00da\u00f9\u00cc\u00d5\u00dc\u00a2\u00a3\u00d9\u20a7\u00d3\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u00d2\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  'ibm861': "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00d0\u00f0\u00de\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00fe\u00fb\u00dd\u00fd\u00d6\u00dc\u00f8\u00a3\u00d8\u20a7\u0192\u00e1\u00ed\u00f3\u00fa\u00c1\u00cd\u00d3\u00da\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  'ibm862': "\u05d0\u05d1\u05d2\u05d3\u05d4\u05d5\u05d6\u05d7\u05d8\u05d9\u05da\u05db\u05dc\u05dd\u05de\u05df\u05e0\u05e1\u05e2\u05e3\u05e4\u05e5\u05e6\u05e7\u05e8\u05e9\u05ea\u00a2\u00a3\u00a5\u20a7\u0192\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  'ibm863': "\u00c7\u00fc\u00e9\u00e2\u00c2\u00e0\u00b6\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u2017\u00c0\u00a7\u00c9\u00c8\u00ca\u00f4\u00cb\u00cf\u00fb\u00f9\u00a4\u00d4\u00dc\u00a2\u00a3\u00d9\u00db\u0192\u00a6\u00b4\u00f3\u00fa\u00a8\u00b8\u00b3\u00af\u00ce\u2310\u00ac\u00bd\u00bc\u00be\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  'ibm865': "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00f8\u00a3\u00d8\u20a7\u0192\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00a4\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  'ibm869': "\ufffd\ufffd\ufffd\ufffd\ufffd\ufffd\u0386\ufffd\u00b7\u00ac\u00a6\u2018\u2019\u0388\u2015\u0389\u038a\u03aa\u038c\ufffd\ufffd\u038e\u03ab\u00a9\u038f\u00b2\u00b3\u03ac\u00a3\u03ad\u03ae\u03af\u03ca\u0390\u03cc\u03cd\u0391\u0392\u0393\u0394\u0395\u0396\u0397\u00bd\u0398\u0399\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u039a\u039b\u039c\u039d\u2563\u2551\u2557\u255d\u039e\u039f\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u03a0\u03a1\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u03a3\u03a4\u03a5\u03a6\u03a7\u03a8\u03a9\u03b1\u03b2\u03b3\u2518\u250c\u2588\u2584\u03b4\u03b5\u2580\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03bf\u03c0\u03c1\u03c3\u03c2\u03c4\u0384\u00ad\u00b1\u03c5\u03c6\u03c7\u00a7\u03c8\u0385\u00b0\u00a8\u03c9\u03cb\u03b0\u03ce\u25a0\u00a0",
};

function decodeWith(encoding: string, bytes: Buffer): string {
  const table = OEM_HIGH_HALVES[encoding];
  if (table) {
    let text = '';
    for (const byte of bytes) {
      text += byte < 0x80 ? String.fromCharCode(byte) : table[byte - 0x80];
    }
    return text;
  }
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

/** Unescapes CLIXML string content: `_x000D__x000A_` style code units and XML entities. */
export function unescapeClixml(text: string): string {
  return text
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&amp;/g, '&');
}

const CLIXML_PREFIX: Record<string, string> = { error: '', warning: 'WARNING: ', verbose: 'VERBOSE: ', debug: 'DEBUG: ', information: '' };

/**
 * Turns one `<Objs ...>...</Objs>` CLIXML document (PowerShell's serialized error/warning/progress
 * stream on a redirected stderr) into the text the console would have shown. Progress records are dropped.
 */
export function decodeClixml(xml: string): string {
  let out = '';
  const re = /<S S="([^"]*)">([\s\S]*?)<\/S>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const stream = match[1].toLowerCase();
    if (!(stream in CLIXML_PREFIX)) continue;
    out += CLIXML_PREFIX[stream] + unescapeClixml(match[2]);
  }
  return out.replace(/\r\n/g, '\n');
}

/**
 * Streaming filter for PowerShell stderr: passes plain text through and replaces `#< CLIXML` +
 * `<Objs>...</Objs>` documents with readable text, also when they arrive split across chunks.
 */
export function createClixmlFilter(): { write(text: string): string; end(): string } {
  let buffer = '';
  const drain = (final: boolean): string => {
    let out = '';
    for (;;) {
      const header = buffer.indexOf('#< CLIXML');
      const objs = buffer.indexOf('<Objs');
      const start = header >= 0 && (objs < 0 || header < objs) ? header : objs;
      if (start < 0) {
        // Keep a possible partial marker (`#< CLI`, `<Ob`) at the end for the next chunk.
        let cut = buffer.length;
        if (!final) {
          for (let i = Math.max(0, buffer.length - 8); i < buffer.length; i += 1) {
            const tail = buffer.slice(i);
            if ('#< CLIXML'.startsWith(tail) || '<Objs'.startsWith(tail)) {
              cut = i;
              break;
            }
          }
        }
        out += buffer.slice(0, cut);
        buffer = buffer.slice(cut);
        return out;
      }
      out += buffer.slice(0, start);
      buffer = buffer.slice(start);
      if (buffer.startsWith('#< CLIXML')) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) {
          if (final) { buffer = ''; }
          return out;
        }
        buffer = buffer.slice(nl + 1);
        continue;
      }
      const end = buffer.indexOf('</Objs>');
      if (end < 0) {
        if (final) {
          out += decodeClixml(buffer);
          buffer = '';
        }
        return out;
      }
      out += decodeClixml(buffer.slice(0, end + '</Objs>'.length));
      buffer = buffer.slice(end + '</Objs>'.length).replace(/^\r?\n/, '');
    }
  };
  return {
    write: (text: string) => {
      buffer += text;
      return drain(false);
    },
    end: () => drain(true),
  };
}
