import * as cp from 'child_process';
import type * as dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { extractSingleFunctionHeader, findFunctionBlockEnd, parseFunctionHeaderLine } from './diffEngine';
import { analyzeShellCommand, commandTouchesProtectedConfig, hasFileOutputRedirection } from './shellParser';
import { DnsLookupFn, validateSafeFetchUrl } from './ssrf';
import { isWindows, windowsCompat } from '../core/platform';
import { windowsDenySegments, windowsElevation } from './winCommandPolicy';
import { activeShell, createClixmlFilter, createConsoleDecoder, killProcessTree, mergeEnv, shellEnvAdditions, shellSpawnSpec, ShellInfo } from './winShell';

/**
 * Workspace tool implementations. Everything VS Code specific goes through AgentHost so the
 * task loop can be unit tested in plain Node.
 */

export interface CommandResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
}

export type LspOperation = 'definition' | 'references' | 'hover' | 'diagnostics';

export interface LspQueryRequest {
  operation: LspOperation;
  /** Workspace-relative or absolute file path (optional for workspace-wide diagnostics). */
  path?: string;
  /** 1-based line number (required for definition, references, hover). */
  line?: number;
  /** 1-based column/character number (defaults to 1). */
  character?: number;
}

export interface AgentHost {
  readonly cwd: string;
  readFile(absPath: string): Promise<string>;
  /** Writes through the editor so open documents, undo and formatters stay consistent. */
  writeFile(absPath: string, content: string): Promise<void>;
  deleteFile?(absPath: string): Promise<void>;
  /** Returns new error and warning diagnostics for the file after an edit (empty string when none). */
  getDiagnostics?(absPath: string): Promise<string>;
  /** Returns all workspace problems formatted for the prompt. */
  getWorkspaceProblems?(): Promise<string>;
  /** F27: Executes LSP navigation/diagnostics queries (`.lsp.json` in CLI, VS Code providers in IDE). */
  lspQuery?(request: LspQueryRequest): Promise<string>;
  dispose?(): Promise<void> | void;
  runCommand(command: string, cwd: string, options: { signal: AbortSignal; timeoutMs: number; onOutput?: (chunk: string) => void }): Promise<CommandResult>;
  ripgrepPath?(): string | undefined;
  openTabs?(): string[];
  visibleFiles?(): string[];
  activeFile?(): string | undefined;
}

export const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'out', 'build', '.next', '.nuxt', '.turbo', '.cache',
  '__pycache__', '.venv', 'venv', '.idea', '.gradle', 'target', 'Pods', 'DerivedData', '.parcel-cache',
  'coverage', '.pytest_cache', '.mypy_cache', 'vendor',
]);

/**
 * True when `dir` is the user's home directory or a filesystem root. With no folder open the agent
 * runs in the home directory; recursive scans there walk ~/Library, iCloud and other protected
 * folders, which can stall on macOS permission prompts, so callers skip automatic scans.
 */
export function isBroadScanRoot(dir: string, homeDir: string = os.homedir()): boolean {
  const p = pathApi();
  const resolved = p.resolve(dir);
  const normalize = (value: string) => (isWindows() ? value.toLowerCase().replace(/[\\/]+$/, '') : value);
  if (homeDir && normalize(resolved) === normalize(p.resolve(homeDir))) {
    return true;
  }
  return normalize(resolved) === normalize(p.parse(resolved).root);
}

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.pdf', '.zip', '.gz', '.tgz', '.rar', '.7z',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.class', '.jar', '.wasm', '.mp3', '.mp4', '.mov', '.avi',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.sqlite', '.db', '.vsix', '.node', '.o', '.a', '.pyc',
]);

/** `path.win32` on Windows (or under `setPlatformForTests('win32')`), the native `path` otherwise. */
function pathApi(): path.PlatformPath {
  return isWindows() ? path.win32 : path;
}

function normalizePathForCompare(p: string): string {
  const resolved = pathApi().resolve(p);
  if (isWindows() || /^[a-zA-Z]:[\\/]/.test(p)) {
    return resolved.replace(/^([a-zA-Z]):/, (_, drive: string) => `${drive.toUpperCase()}:`);
  }
  return resolved;
}

export function resolveWorkspacePath(cwd: string, relPath: string, homeDir?: string): string {
  const p = pathApi();
  let cleaned = relPath.trim().replace(/^["'`]|["'`]$/g, '').replace(/^@[/\\]/, '');
  if (isWindows()) {
    // file:///C:/x URIs, and with the compat layer the Git Bash / MSYS spelling /c/Users/x of C:\Users\x.
    const fileUri = /^file:\/\/\/([a-zA-Z]:[/\\].*)$/.exec(cleaned);
    if (fileUri) {
      cleaned = decodeURIComponent(fileUri[1]);
    } else if (windowsCompat()) {
      const msys = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(cleaned);
      if (msys && !fs.existsSync(p.resolve(cwd, cleaned))) {
        cleaned = `${msys[1].toUpperCase()}:\\${(msys[2] || '').replace(/\//g, '\\')}`;
      }
    }
  }
  const home = homeDir ?? (os.homedir() || process.env.HOME || process.env.USERPROFILE || '');
  const expanded = (cleaned === '~' || cleaned.startsWith('~/') || cleaned.startsWith('~\\'))
    ? p.join(home, cleaned.slice(2).replace(/\\/g, '/'))
    : cleaned;
  return p.resolve(cwd, expanded);
}

export function toPosixRelative(cwd: string, absPath: string): string {
  const p = pathApi();
  const rel = p.relative(normalizePathForCompare(cwd), normalizePathForCompare(absPath)) || '.';
  return rel.replace(/\\/g, '/');
}

export function isInsideWorkspace(cwd: string, absPath: string): boolean {
  const normCwd = normalizePathForCompare(cwd);
  const normAbs = normalizePathForCompare(absPath);
  const rel = isWindows()
    ? path.win32.relative(normCwd.toLowerCase(), normAbs.toLowerCase())
    : path.relative(normCwd, normAbs);
  return rel === '' || (!rel.startsWith('..') && !pathApi().isAbsolute(rel) && !/^[a-zA-Z]:/.test(rel));
}

export function isBinaryPath(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function addLineNumbers(content: string, startLine = 1): string {
  const lines = content.split('\n');
  const width = String(startLine + lines.length - 1).length;
  return lines.map((line, index) => `${String(startLine + index).padStart(width, ' ')} | ${line}`).join('\n');
}

export interface ReadFileResult {
  text: string;
  totalLines: number;
  truncated: boolean;
}

export async function readFileTool(
  host: AgentHost,
  relPath: string,
  options: { startLine?: number; endLine?: number; maxLines: number; maxChars?: number }
): Promise<ReadFileResult> {
  const absPath = resolveWorkspacePath(host.cwd, relPath);
  const stat = await fs.promises.stat(absPath).catch(() => undefined);
  if (!stat) {
    throw new Error(`File not found: ${relPath}`);
  }
  if (stat.isDirectory()) {
    throw new Error(`${relPath} is a directory. Use list_files instead.`);
  }
  if (isBinaryPath(absPath)) {
    throw new Error(`${relPath} is a binary file and cannot be read as text.`);
  }
  if (stat.size > 5 * 1024 * 1024) {
    throw new Error(`${relPath} is larger than 5 MB. Use search_files or read a line range.`);
  }
  const content = (await host.readFile(absPath)).replace(/\r\n/g, '\n');
  const lines = content.split('\n');
  const totalLines = lines.length;
  let start = Math.max(1, options.startLine || 1);
  let end = Math.min(totalLines, options.endLine || totalLines);
  let truncated = false;
  if (!options.startLine && !options.endLine && totalLines > options.maxLines) {
    end = options.maxLines;
    truncated = true;
  }
  if (start > end) {
    start = end;
  }
  // 4.5.1: page by characters as well as by lines, also when a range was requested. One Perplexity
  // message holds ~40 000 chars; a 500-line page of a wide file used to push the prompt over it.
  // Room for the continuation note is reserved so the page plus note stays within maxChars.
  const maxChars = options.maxChars && options.maxChars > 0 ? Math.max(500, options.maxChars - 240) : Number.POSITIVE_INFINITY;
  const width = String(end).length;
  let used = 0;
  let pageEnd = start - 1;
  let longLineCut = false;
  const pageLines: string[] = [];
  for (let n = start; n <= end; n += 1) {
    let line = lines[n - 1];
    const cost = line.length + width + 4;
    if (used + cost > maxChars) {
      if (pageLines.length === 0) {
        // A single line wider than the page (minified code, JSON): show its beginning.
        line = `${line.slice(0, Math.max(200, maxChars - width - 120))} … [line ${n} is ${lines[n - 1].length} chars; cut]`;
        pageLines.push(line);
        pageEnd = n;
        longLineCut = true;
      }
      break;
    }
    pageLines.push(line);
    used += cost;
    pageEnd = n;
  }
  const pagedByChars = pageEnd < end || longLineCut;
  let text = addLineNumbers(pageLines.join('\n'), start);
  if (pagedByChars && pageEnd < totalLines) {
    text += `\n\n[Showing lines ${start}-${pageEnd} of ${totalLines} (page limit ${options.maxChars} chars). Continue with start_line=${pageEnd + 1}${options.endLine ? ` end_line=${options.endLine}` : ''}, or use search_files to jump to specific code.]`;
  } else if (truncated) {
    text += `\n\n[Showing lines ${start}-${pageEnd} of ${totalLines}. Continue with start_line=${pageEnd + 1}, or use search_files to find specific code.]`;
  }
  return { text, totalLines, truncated: truncated || pagedByChars };
}

export async function listFilesTool(host: AgentHost, relPath: string, recursive: boolean, limit = 400): Promise<string> {
  const root = resolveWorkspacePath(host.cwd, relPath || '.');
  const stat = await fs.promises.stat(root).catch(() => undefined);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`Directory not found: ${relPath}`);
  }
  const results: string[] = [];
  let hitLimit = false;
  const queue: string[] = [root];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name === '.DS_Store') {
        continue;
      }
      const abs = path.join(dir, entry.name);
      const rel = toPosixRelative(root, abs);
      if (entry.isDirectory()) {
        results.push(`${rel}/`);
        if (recursive && !IGNORED_DIRS.has(entry.name) && !(entry.name.startsWith('.') && entry.name !== '.github' && entry.name !== '.vscode')) {
          queue.push(abs);
        }
      } else {
        results.push(rel);
      }
      if (results.length >= limit) {
        hitLimit = true;
        break;
      }
    }
    if (hitLimit) {
      break;
    }
  }
  if (results.length === 0) {
    return 'No files found.';
  }
  return results.join('\n') + (hitLimit ? `\n\n[File list truncated at ${limit} entries. Use list_files on a subdirectory to explore further.]` : '');
}

export async function searchFilesTool(
  host: AgentHost,
  relPath: string,
  regex: string,
  filePattern: string | undefined,
  signal: AbortSignal
): Promise<string> {
  const root = resolveWorkspacePath(host.cwd, relPath || '.');
  let compiled: RegExp;
  try {
    compiled = new RegExp(regex);
  } catch (error) {
    throw new Error(`Invalid regex: ${(error as Error).message}`);
  }

  const rg = host.ripgrepPath?.();
  if (rg && fs.existsSync(rg)) {
    try {
      const output = await runRipgrep(rg, root, regex, filePattern, signal);
      return formatRipgrepJson(output, host.cwd);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      // Fall through to the JS implementation.
    }
  }
  return jsSearch(root, compiled, filePattern, host.cwd);
}

function runRipgrep(rg: string, root: string, regex: string, filePattern: string | undefined, signal: AbortSignal): Promise<string> {
  const args = ['--json', '-e', regex, '--context', '1', '--max-columns', '300', '--max-count', '50', '--no-messages'];
  if (filePattern) {
    args.push('--glob', isWindows() ? filePattern.replace(/\\/g, '/') : filePattern);
  }
  for (const dir of IGNORED_DIRS) {
    args.push('--glob', `!**/${dir}/**`);
  }
  args.push(root);
  return new Promise((resolve, reject) => {
    const child = cp.spawn(rg, args, { signal });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.length > 4_000_000) {
        child.kill();
      }
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 || code === 1 || output ? resolve(output) : reject(new Error(`ripgrep exited with ${code}`))));
  });
}

export function formatRipgrepJson(output: string, cwd: string): string {
  const byFile = new Map<string, string[]>();
  let matches = 0;
  for (const line of output.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    let event: { type: string; data: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== 'match' && event.type !== 'context') {
      continue;
    }
    const file = event.data.path?.text;
    if (!file) {
      continue;
    }
    const rel = toPosixRelative(cwd, file);
    const list = byFile.get(rel) || [];
    const text = (event.data.lines?.text || '').replace(/\r?\n$/, '');
    list.push(`${event.type === 'match' ? '>' : ' '}${String(event.data.line_number).padStart(5, ' ')} | ${text}`);
    byFile.set(rel, list);
    if (event.type === 'match') {
      matches += 1;
    }
    if (matches >= 300) {
      break;
    }
  }
  return formatSearchGroups(byFile, matches);
}

function formatSearchGroups(byFile: Map<string, string[]>, matches: number): string {
  if (matches === 0) {
    return 'Found 0 results.';
  }
  const parts = [`Found ${matches}${matches >= 300 ? '+' : ''} result(s).`];
  for (const [file, lines] of byFile) {
    parts.push(`\n# ${file}\n${lines.join('\n')}`);
  }
  return parts.join('\n');
}

async function jsSearch(root: string, regex: RegExp, filePattern: string | undefined, cwd: string): Promise<string> {
  const glob = filePattern ? globToRegex(filePattern) : undefined;
  const byFile = new Map<string, string[]>();
  let matches = 0;
  const queue = [root];
  let filesScanned = 0;
  while (queue.length > 0 && matches < 300 && filesScanned < 5000) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
          queue.push(abs);
        }
        continue;
      }
      if (isBinaryPath(abs) || (glob && !glob.test(entry.name) && !glob.test(toPosixRelative(root, abs)))) {
        continue;
      }
      filesScanned += 1;
      let content: string;
      try {
        const stat = await fs.promises.stat(abs);
        if (stat.size > 1024 * 1024) {
          continue;
        }
        content = await fs.promises.readFile(abs, 'utf8');
      } catch {
        continue;
      }
      const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
      const out: string[] = [];
      lines.forEach((line, index) => {
        if (matches < 300 && regex.test(line)) {
          matches += 1;
          out.push(`>${String(index + 1).padStart(5, ' ')} | ${line.slice(0, 300)}`);
        }
      });
      if (out.length > 0) {
        byFile.set(toPosixRelative(cwd, abs), out);
      }
    }
  }
  return formatSearchGroups(byFile, matches);
}

export function globToRegex(glob: string): RegExp {
  // Paths are matched in forward-slash form; `src\\**\\*.ts` from a Windows user/model never matched.
  if (isWindows()) {
    glob = glob.replace(/\\/g, '/');
  }
  const braces = glob.replace(/\{([^}]+)\}/g, (_, inner: string) => `(${inner.split(',').map(escapeGlobPart).join('|')})`);
  const pattern = braces
    .split(/(\([^)]*\))/)
    .map((part) => (part.startsWith('(') ? part : escapeGlobPart(part)))
    .join('');
  return new RegExp(`(^|/)${pattern}$`, 'i');
}

function escapeGlobPart(part: string): string {
  return part
    .replace(/[.+^$()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(.*/)?');
}

const DEFINITION_PATTERNS: Array<{ ext: RegExp; patterns: RegExp[] }> = [
  {
    ext: /\.(ts|tsx|js|jsx|mjs|cjs)$/i,
    patterns: [
      /^\s*(export\s+)?(default\s+)?(abstract\s+)?class\s+[A-Za-z0-9_$]+/,
      /^\s*(export\s+)?(default\s+)?(async\s+)?function\*?\s+[A-Za-z0-9_$]+/,
      /^\s*(export\s+)?(interface|type|enum)\s+[A-Za-z0-9_$]+/,
      /^\s*(export\s+)?const\s+[A-Za-z0-9_$]+\s*=\s*(async\s*)?(\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/,
      /^\s*(public|private|protected|static|async|readonly|\s)*[A-Za-z0-9_$]+\s*\([^)]*\)\s*(:\s*[^={]+)?\s*\{\s*$/,
    ],
  },
  { ext: /\.py$/i, patterns: [/^\s*(async\s+)?def\s+\w+/, /^\s*class\s+\w+/] },
  { ext: /\.go$/i, patterns: [/^func\s+(\([^)]*\)\s*)?\w+/, /^type\s+\w+\s+(struct|interface)/] },
  { ext: /\.rs$/i, patterns: [/^\s*(pub(\([^)]*\))?\s+)?(async\s+)?fn\s+\w+/, /^\s*(pub\s+)?(struct|enum|trait|impl|mod)\b/] },
  { ext: /\.(swift)$/i, patterns: [/^\s*(public|private|internal|open|fileprivate)?\s*(final\s+)?(class|struct|enum|protocol|extension|actor)\s+\w+/, /^\s*(public|private|internal|open|fileprivate)?\s*(static\s+)?func\s+\w+/] },
  { ext: /\.(java|kt|kts|cs|scala)$/i, patterns: [/^\s*(public|private|protected|internal)?\s*(static\s+)?(final\s+|abstract\s+|data\s+|sealed\s+)?(class|interface|enum|object|record)\s+\w+/, /^\s*(public|private|protected|internal|override)\s+[\w<>[\],\s]+\s+\w+\s*\(/, /^\s*(suspend\s+)?fun\s+\w+/] },
  { ext: /\.(c|cc|cpp|cxx|h|hpp|m|mm)$/i, patterns: [/^\s*(class|struct|namespace|enum)\s+\w+/, /^[A-Za-z_][\w\s\*&:<>,]*\s+\**[A-Za-z_][\w:]*\s*\([^;]*\)\s*\{?\s*$/, /^\s*[-+]\s*\([^)]*\)\s*\w+/, /^@(interface|implementation|protocol)\s+\w+/] },
  { ext: /\.(rb)$/i, patterns: [/^\s*(def|class|module)\s+\w+/] },
  { ext: /\.(php)$/i, patterns: [/^\s*(abstract\s+|final\s+)?(class|interface|trait)\s+\w+/, /^\s*(public|private|protected|static|\s)*function\s+\w+/] },
  { ext: /\.(sh|bash|zsh)$/i, patterns: [/^\s*(function\s+)?\w+\s*\(\)\s*\{/] },
];

export async function listCodeDefinitionsTool(host: AgentHost, relPath: string): Promise<string> {
  const target = resolveWorkspacePath(host.cwd, relPath || '.');
  const stat = await fs.promises.stat(target).catch(() => undefined);
  if (!stat) {
    throw new Error(`Path not found: ${relPath}`);
  }
  const files: string[] = [];
  if (stat.isDirectory()) {
    const entries = await fs.promises.readdir(target, { withFileTypes: true });
    entries.filter((entry) => entry.isFile()).forEach((entry) => files.push(path.join(target, entry.name)));
  } else {
    files.push(target);
  }
  const output: string[] = [];
  for (const file of files.slice(0, 50)) {
    const spec = DEFINITION_PATTERNS.find((entry) => entry.ext.test(file));
    if (!spec) {
      continue;
    }
    let content: string;
    try {
      content = await host.readFile(file);
    } catch {
      continue;
    }
    const definitions: string[] = [];
    content.split(/\r?\n/).forEach((line, index) => {
      if (line.length < 300 && spec.patterns.some((pattern) => pattern.test(line)) && !/^\s*(if|for|while|switch|catch|return)\b/.test(line)) {
        definitions.push(`${String(index + 1).padStart(5, ' ')} | ${line.trim()}`);
      }
    });
    if (definitions.length > 0) {
      output.push(`# ${toPosixRelative(host.cwd, file)}\n${definitions.slice(0, 200).join('\n')}`);
    }
  }
  return output.length > 0 ? output.join('\n\n') : 'No source code definitions found.';
}

/**
 * If `content` is a complete function/method definition that already exists in `original`
 * (or is already present verbatim at `line`), returns the updated file content with the
 * existing function replaced in-place instead of duplicated. Returns `null` when normal
 * insertion should proceed.
 */
export function replaceExistingFunctionOnInsert(original: string, line: number, content: string): string | null {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normalizedOriginal = original.replace(/\r\n/g, '\n');
  const lines = normalizedOriginal.split('\n');
  const inserted = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');

  const isAppend = line <= 0 || line > lines.length;
  const targetIndex = isAppend
    ? (lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length)
    : line - 1;

  // Idempotency guard: if the exact block is already present at or right before targetIndex, do not duplicate it.
  if (inserted.length > 0) {
    const matchesAt = (start: number): boolean => {
      if (start < 0 || start + inserted.length > lines.length) {
        return false;
      }
      for (let i = 0; i < inserted.length; i += 1) {
        if (lines[start + i].trimEnd() !== inserted[i].trimEnd()) {
          return false;
        }
      }
      return true;
    };
    if (matchesAt(targetIndex) || matchesAt(targetIndex - inserted.length)) {
      return original;
    }
  }

  // Function-definition guard: if inserting a complete function/method that already exists, replace it in place.
  const fnHeader = extractSingleFunctionHeader(inserted);
  const insertedEnd = fnHeader ? findFunctionBlockEnd(inserted, fnHeader.lineIndex) : undefined;
  const trailingNonEmpty = insertedEnd !== undefined
    ? inserted.slice(insertedEnd).some((line) => line.trim() !== '')
    : true;
  if (fnHeader && insertedEnd !== undefined && !trailingNonEmpty) {
    const candidates: Array<{ start: number; end: number; distance: number }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      const parsed = parseFunctionHeaderLine(lines[i]);
      if (parsed && parsed.key === fnHeader.key) {
        const end = findFunctionBlockEnd(lines, i);
        if (end !== undefined) {
          const distance = targetIndex >= i && targetIndex <= end
            ? 0
            : Math.min(Math.abs(i - targetIndex), Math.abs(end - targetIndex));
          candidates.push({ start: i, end, distance });
        }
      }
    }
    const nearCandidate = candidates.find((c) => c.distance <= 15);
    const uniqueCandidate = candidates.length === 1 ? candidates[0] : undefined;
    const chosen = nearCandidate || uniqueCandidate;
    if (chosen) {
      lines.splice(chosen.start, chosen.end - chosen.start, ...inserted);
      return lines.join(eol);
    }
  }

  return null;
}

export function insertContent(original: string, line: number, content: string): string {
  // A UTF-8 BOM (common for files saved by Visual Studio / Notepad on Windows) must stay at the very start.
  if (original.startsWith('\uFEFF')) {
    return `\uFEFF${insertContent(original.slice(1), line, content.replace(/^\uFEFF/, ''))}`;
  }
  const replaced = replaceExistingFunctionOnInsert(original, line, content);
  if (replaced !== null) {
    return replaced;
  }
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normalizedOriginal = original.replace(/\r\n/g, '\n');
  const lines = normalizedOriginal.split('\n');
  const inserted = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');

  const isAppend = line <= 0 || line > lines.length;
  const targetIndex = isAppend
    ? (lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length)
    : line - 1;

  if (isAppend) {
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.splice(lines.length - 1, 0, ...inserted);
    } else {
      lines.push(...inserted);
    }
  } else {
    lines.splice(targetIndex, 0, ...inserted);
  }
  return lines.join(eol);
}

export function truncateOutput(output: string, maxLines: number): string {
  const lines = output.split('\n');
  if (lines.length <= maxLines) {
    return output;
  }
  const head = Math.floor(maxLines * 0.2);
  const tail = maxLines - head;
  return [
    ...lines.slice(0, head),
    `\n[... ${lines.length - maxLines} lines omitted ...]\n`,
    ...lines.slice(lines.length - tail),
  ].join('\n');
}

/** Strips ANSI escape codes from terminal output. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g, '');
}

/**
 * Strips heredoc body lines (`<<EOF ... EOF`) from a shell command while keeping the command header
 * lines intact so heredoc payloads are never mistaken for shell segments or secret file arguments.
 */
export function stripHeredocBodies(command: string): string {
  let out = '';
  let quote: string | undefined;
  const pendingDelimiters: string[] = [];
  let i = 0;

  while (i < command.length) {
    const char = command[i];
    if (quote) {
      out += char;
      if (char === quote && (quote === '\'' || command[i - 1] !== '\\')) {
        quote = undefined;
      }
      i += 1;
      continue;
    }

    if (char === '\\' && i + 1 < command.length) {
      out += char + command[i + 1];
      i += 2;
      continue;
    }

    if (char === '"' || char === '\'' || char === '`') {
      quote = char;
      out += char;
      i += 1;
      continue;
    }

    if (
      char === '<' &&
      command[i + 1] === '<' &&
      command[i - 1] !== '<' &&
      command[i + 2] !== '<'
    ) {
      const rest = command.slice(i);
      const match = /^<<-?\s*(?:(['"])([A-Za-z_][\w-]*)\1|\\?([A-Za-z_][\w-]*))/.exec(rest);
      if (match) {
        const delimiter = match[2] || match[3];
        if (delimiter) {
          pendingDelimiters.push(delimiter);
        }
        out += match[0];
        i += match[0].length;
        continue;
      }
    }

    if (char === '\n') {
      out += '\n';
      i += 1;
      while (pendingDelimiters.length > 0 && i < command.length) {
        const delimiter = pendingDelimiters.shift()!;
        while (i < command.length) {
          const lineEnd = command.indexOf('\n', i);
          const rawLine = lineEnd === -1 ? command.slice(i) : command.slice(i, lineEnd);
          i = lineEnd === -1 ? command.length : lineEnd + 1;
          if (rawLine.replace(/\r$/, '').trim() === delimiter) {
            break;
          }
        }
      }
      continue;
    }

    out += char;
    i += 1;
  }

  return out;
}

/**
 * Strips leading shell comments, subshell/group brackets, `env`/`command`/`time`/`nohup` wrappers,
 * and leading `KEY=VALUE` variable assignments from a single command segment.
 */
export function stripLeadingCommandWrappers(command: string): string {
  let s = command.trim();
  while (s.startsWith('#')) {
    const nl = s.indexOf('\n');
    if (nl === -1) {
      return '';
    }
    s = s.slice(nl + 1).trim();
  }
  s = s.replace(/^[({]+/, '').replace(/[)}]+$/, '').trim();

  let changed = true;
  while (changed) {
    changed = false;
    const wrapperMatch = /^(?:env|command|time|nohup)\s+/.exec(s);
    if (wrapperMatch) {
      s = s.slice(wrapperMatch[0].length).trimStart();
      changed = true;
    }
    const envMatch = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']*)\s+/.exec(s);
    if (envMatch) {
      s = s.slice(envMatch[0].length).trimStart();
      changed = true;
    }
  }
  return s.replace(/^[({]+/, '').replace(/[)}]+$/, '').trim();
}

export function matchesCommandPrefix(command: string, prefixes: string[]): boolean {
  const normalized = command.trim();
  const unwrapped = stripLeadingCommandWrappers(normalized);
  const candidates = unwrapped && unwrapped !== normalized ? [normalized, unwrapped] : [normalized];
  return prefixes.some((prefix) => {
    const trimmed = prefix.trim();
    if (!trimmed) {
      return false;
    }
    if (trimmed === '*') {
      return true;
    }
    return candidates.some(
      (candidate) =>
        candidate === trimmed ||
        candidate.startsWith(`${trimmed} `) ||
        (/[\s/=-]$/.test(trimmed) && candidate.startsWith(trimmed))
    );
  });
}

/** Splits chained shell commands so each segment is checked against the allow list. */
export function splitCommandChain(command: string): string[] {
  const withoutHeredocs = stripHeredocBodies(command).replace(/\\\r?\n/g, ' ');
  const segments: string[] = [];
  let current = '';
  let quote: string | undefined;
  let subshellDepth = 0;

  for (let i = 0; i < withoutHeredocs.length; i += 1) {
    const char = withoutHeredocs[i];
    if (quote) {
      current += char;
      if (char === quote && (quote === '\'' || withoutHeredocs[i - 1] !== '\\')) {
        quote = undefined;
      }
      continue;
    }
    if (char === '\\' && i + 1 < withoutHeredocs.length) {
      current += char + withoutHeredocs[i + 1];
      i += 1;
      continue;
    }
    if (char === '"' || char === '\'' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '$' && withoutHeredocs[i + 1] === '(') {
      subshellDepth += 1;
      current += '$(';
      i += 1;
      continue;
    }
    if (subshellDepth > 0) {
      if (char === '(') {
        subshellDepth += 1;
      } else if (char === ')') {
        subshellDepth -= 1;
      }
      current += char;
      continue;
    }
    const two = withoutHeredocs.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (char === ';' || char === '|' || char === '\n') {
      segments.push(current);
      current = '';
      continue;
    }
    if (
      char === '&' &&
      withoutHeredocs[i - 1] !== '>' &&
      withoutHeredocs[i - 1] !== '<' &&
      withoutHeredocs[i + 1] !== '>' &&
      withoutHeredocs[i + 1] !== '&'
    ) {
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments
    .map((segment) => {
      let s = segment.trim();
      while (s.startsWith('#')) {
        const nl = s.indexOf('\n');
        if (nl === -1) {
          return '';
        }
        s = s.slice(nl + 1).trim();
      }
      return s;
    })
    .filter(Boolean);
}

function extractCommandSubstitutions(shellCommand: string): { valid: boolean; subcommands: string[] } {
  const subcommands: string[] = [];
  let quote: '"' | '\'' | undefined;

  for (let i = 0; i < shellCommand.length; i += 1) {
    const ch = shellCommand[i];
    if (quote === '\'') {
      if (ch === '\'') {
        quote = undefined;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < shellCommand.length) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = quote === ch ? undefined : ch;
      continue;
    }
    if (ch === '$' && shellCommand[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let innerQuote: '"' | '\'' | undefined;
      while (j < shellCommand.length && depth > 0) {
        const c = shellCommand[j];
        if (innerQuote === '\'') {
          if (c === '\'') {
            innerQuote = undefined;
          }
          j += 1;
          continue;
        }
        if (c === '\\' && j + 1 < shellCommand.length) {
          j += 2;
          continue;
        }
        if (c === '"' || c === '\'') {
          innerQuote = innerQuote === c ? undefined : c;
          j += 1;
          continue;
        }
        if (c === '(') {
          depth += 1;
        } else if (c === ')') {
          depth -= 1;
        }
        j += 1;
      }
      if (depth !== 0) {
        return { valid: false, subcommands: [] };
      }
      const inner = shellCommand.slice(i + 2, j - 1).trim();
      if (!inner) {
        return { valid: false, subcommands: [] };
      }
      subcommands.push(inner);
      const nested = extractCommandSubstitutions(inner);
      if (!nested.valid) {
        return { valid: false, subcommands: [] };
      }
      subcommands.push(...nested.subcommands);
      i = j - 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < shellCommand.length) {
        if (shellCommand[j] === '\\' && j + 1 < shellCommand.length) {
          j += 2;
          continue;
        }
        if (shellCommand[j] === '`') {
          break;
        }
        j += 1;
      }
      if (j >= shellCommand.length) {
        return { valid: false, subcommands: [] };
      }
      const inner = shellCommand.slice(i + 1, j).trim();
      if (!inner) {
        return { valid: false, subcommands: [] };
      }
      subcommands.push(inner);
      i = j;
    }
  }
  return { valid: true, subcommands };
}

const DEFAULT_SAFE_DEV_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git branch',
  'git show',
  'npm test',
  'npm run test',
  'npm run lint',
  'npm run build',
  'npm run check',
  'npm run typecheck',
  'npx tsc',
  'tsc --noEmit',
  'pytest',
  'python -m pytest',
  'python3 -m pytest',
  'go test',
  'go vet',
  'cargo test',
  'cargo check',
  'cargo clippy',
];

function isPureEnvAssignment(segment: string): boolean {
  const s = segment.trim().replace(/^[({]+/, '').replace(/[)}]+$/, '').trim();
  return /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']*)$/.test(s);
}

function isSafeNavigationSegment(segment: string): boolean {
  const s = stripLeadingCommandWrappers(segment);
  return /^(?:cd(?:\s+[^;&|`$()]+)?|pwd|true|:)$/.test(s);
}

export function isCommandAutoApproved(command: string, allowed: string[], denied: string[]): boolean {
  const analysis = analyzeShellCommand(command);
  if (!analysis.valid || analysis.segments.length === 0) {
    return false;
  }
  if (commandTouchesProtectedConfig(command)) {
    return false;
  }
  const wildcardAllowed = allowed.some((p) => p.trim() === '*');
  if (!wildcardAllowed && hasFileOutputRedirection(command)) {
    return false;
  }

  const shellPart = stripHeredocBodies(command);
  if (windowsElevation(shellPart)) {
    return false;
  }
  const rawSegments = splitCommandChain(shellPart);
  const allSegments = Array.from(new Set([...analysis.segments, ...rawSegments, ...windowsDenySegments(shellPart)]));
  if (allSegments.length === 0) {
    return false;
  }

  const explicitSudoAllowed = allowed.some((p) => {
    const t = p.trim();
    return t === 'sudo' || t.startsWith('sudo ');
  });

  for (const segment of allSegments) {
    if (matchesCommandPrefix(segment, denied)) {
      return false;
    }
    const unwrapped = stripLeadingCommandWrappers(segment);
    if (/^sudo(?:\s|$)/.test(unwrapped) && !explicitSudoAllowed) {
      return false;
    }
  }

  const allowAll = allowed.some((p) => p.trim() === '*');
  if (allowAll) {
    return true;
  }

  // In prefix mode, reject arbitrary root redirects except safe targets (/dev/null, /tmp/*, /var/tmp/*).
  if (/(?:^|[^\d])>{1,2}\s*\/(?!dev\/null\b|tmp\/|var\/tmp\/)/.test(shellPart)) {
    return false;
  }

  const effectiveAllowed = [...allowed, ...DEFAULT_SAFE_DEV_PREFIXES];
  const hasActionSegment = analysis.segments.some((seg) => !isPureEnvAssignment(seg) && !isSafeNavigationSegment(seg));
  if (!hasActionSegment) {
    return analysis.segments.every((seg) => isSafeNavigationSegment(seg) || matchesCommandPrefix(seg, effectiveAllowed));
  }

  return analysis.segments.every(
    (segment) =>
      isPureEnvAssignment(segment)
      || isSafeNavigationSegment(segment)
      || matchesCommandPrefix(segment, effectiveAllowed)
  );
}

/**
 * 4.2 Full Auto: every place in a script where a command can start, control flow included
 * (`if …; then X; fi`, `for …; do X; done`, `$(X)`, `{ X; }`, `bash -c "X"`, `eval "X"`).
 * Quote-aware but deliberately coarse: it only feeds the deny checks, where a false positive
 * means a refusal, never a run.
 */
export function shellCommandPositions(command: string, depth = 0): string[] {
  const text = stripHeredocBodies(command).replace(/\\\r?\n/g, ' ');
  const parts: string[] = [];
  let current = '';
  let quote: string | undefined;
  const flush = () => {
    parts.push(current);
    current = '';
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\' && quote !== '\'' && i + 1 < text.length) {
      current += char + text[i + 1];
      i += 1;
      continue;
    }
    if (quote === '\'') {
      current += char;
      if (char === '\'') quote = undefined;
      continue;
    }
    // Command substitution runs even inside double quotes.
    if (char === '$' && text[i + 1] === '(') {
      flush();
      i += 1;
      continue;
    }
    if (char === '`') {
      flush();
      continue;
    }
    if (quote === '"') {
      current += char;
      if (char === '"') quote = undefined;
      continue;
    }
    if (char === '"' || char === '\'') {
      quote = char;
      current += char;
      continue;
    }
    if (';&|\n(){}'.includes(char)) {
      flush();
      continue;
    }
    current += char;
  }
  flush();
  const out: string[] = [];
  for (const part of parts) {
    const fragment = part.trim().replace(/^(?:(?:if|then|else|elif|do|while|until|exec|!)\s+)+/, '').trim();
    if (!fragment) continue;
    out.push(fragment);
    const nested = /^(?:\S*\/)?(?:sh|bash|zsh|dash|ksh)\s+(?:\S+\s+)*?-[a-z]*c\s+(["'])([\s\S]*)\1/.exec(fragment)
      || /^eval\s+(["']?)([\s\S]*)\1\s*$/.exec(fragment);
    if (nested && depth < 2) {
      out.push(...shellCommandPositions(nested[2], depth + 1));
    }
  }
  return out;
}

/**
 * 4.2 Full Auto: every command runs without asking, including shell syntax the parser cannot
 * reduce to plain commands (`"$bin" --version`, `case`, functions). Returns why a command is
 * still refused: a denied prefix, sudo without an explicit allow, or a protected agent config.
 */
export function fullAutoCommandBlock(command: string, allowed: string[], denied: string[]): { rule: string; reason: string } | undefined {
  const protectedHit = commandTouchesProtectedConfig(command);
  if (protectedHit) {
    return { rule: `protected-config: ${protectedHit}`, reason: `The command touches a protected config (${protectedHit}).` };
  }
  const analysis = analyzeShellCommand(command);
  if (windowsElevation(command)) {
    return { rule: 'sudo', reason: 'Windows elevation requires approval.' };
  }
  const segments = Array.from(new Set([...analysis.segments, ...splitCommandChain(stripHeredocBodies(command)), ...shellCommandPositions(command), ...windowsDenySegments(command), command.trim()].filter(Boolean)));
  const sudoAllowed = allowed.some((entry) => entry.trim() === 'sudo' || entry.trim().startsWith('sudo '));
  for (const segment of segments) {
    if (matchesCommandPrefix(segment, denied)) {
      return { rule: 'deniedCommands', reason: `'${segment.slice(0, 80)}' matches a denied command prefix.` };
    }
    if (!sudoAllowed && /^sudo(?:\s|$)/.test(stripLeadingCommandWrappers(segment))) {
      return { rule: 'sudo', reason: 'sudo needs an explicit entry in the allowed commands (it would wait for a password).' };
    }
  }
  return undefined;
}

/** Spawn function used by `spawnShellCommand`; injectable for tests. */
export type SpawnFn = (file: string, args: string[], options: cp.SpawnOptions) => cp.ChildProcess;

/** How long to wait for the pipes to close after the shell exited / was killed (Windows). */
const WINDOWS_PIPE_GRACE_MS = 3000;

/** Default shell runner used by the VS Code host. */
export function spawnShellCommand(
  command: string,
  cwd: string,
  options: {
    signal: AbortSignal;
    timeoutMs: number;
    onOutput?: (chunk: string) => void;
    env?: NodeJS.ProcessEnv;
    /** Tests only. */
    spawn?: SpawnFn;
    shell?: ShellInfo;
    killTree?: (child: cp.ChildProcess) => void;
  }
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const windows = isWindows();
    const compat = windowsCompat();
    const shellInfo = options.shell ?? activeShell();
    const spec = shellSpawnSpec(shellInfo, command, compat);
    let output = '';
    let timedOut = false;
    let aborted = false;
    let finished = false;
    const baseEnv = mergeEnv(process.env, options.env);
    const env = mergeEnv(baseEnv, {
      PAGER: 'cat',
      GIT_PAGER: 'cat',
      TERM: 'dumb',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      PYTHONIOENCODING: 'utf-8',
      CI: process.env.CI || '',
    }, shellEnvAdditions(shellInfo, baseEnv), spec.env);
    const spawnFn: SpawnFn = options.spawn ?? ((file, args, spawnOptions) => cp.spawn(file, args, spawnOptions));
    let child: cp.ChildProcess;
    try {
      child = spawnFn(spec.file, spec.args, {
        cwd,
        env,
        detached: !windows,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        windowsHide: true,
        // Windows compat: no stdin, so `pause`, `set /p`, Read-Host or an npx/git prompt fails fast instead of hanging until the timeout.
        ...(compat ? { stdio: ['ignore', 'pipe', 'pipe'] as cp.StdioOptions } : {}),
      });
    } catch (error) {
      resolve({ exitCode: -1, output: (error as Error).message, timedOut, aborted });
      return;
    }

    const kill = () => {
      if (options.killTree) {
        options.killTree(child);
        return;
      }
      killProcessTree(child, undefined, { processGroup: !windows });
    };

    const makeDecoder = () => createConsoleDecoder({ oemFallback: compat });
    const decoders = { stdout: makeDecoder(), stderr: makeDecoder() };
    let outputClosed = false;
    const endedWithCr = { stdout: false, stderr: false };
    const emit = (raw: string, stream: 'stdout' | 'stderr' = 'stdout') => {
      if (!raw || outputClosed) {
        return;
      }
      // A CRLF split across two chunks must stay one newline.
      const joined = endedWithCr[stream] && raw.startsWith('\n') ? raw.slice(1) : raw;
      endedWithCr[stream] = raw.endsWith('\r');
      const text = stripAnsi(joined).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (!text) {
        return;
      }
      output += text;
      if (output.length > 2_000_000) {
        output = output.slice(-1_000_000);
      }
      options.onOutput?.(text);
    };
    child.stdout?.on('data', (chunk: Buffer) => emit(decoders.stdout.write(chunk), 'stdout'));
    // PowerShell serializes its error stream as CLIXML on a redirected stderr; show readable text.
    const clixml = shellInfo.kind === 'pwsh' || shellInfo.kind === 'powershell' ? createClixmlFilter() : undefined;
    const stderrText = (text: string) => (clixml ? clixml.write(text) : text);
    child.stderr?.on('data', (chunk: Buffer) => emit(stderrText(decoders.stderr.write(chunk)), 'stderr'));

    let graceTimer: NodeJS.Timeout | undefined;
    // On Windows a process started in the background (`start`, `Start-Process`, `cmd &`) can inherit
    // the pipes and outlive both the shell and taskkill /T, so 'close' would never fire.
    const armGrace = (exitCode: () => number | null) => {
      if (!windows || graceTimer || finished) {
        return;
      }
      graceTimer = setTimeout(() => {
        finish(exitCode());
        // The pipes are held by a process we could not kill: stop reading them so they cannot keep
        // the event loop (pcode) alive or call onOutput after the result was returned.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, WINDOWS_PIPE_GRACE_MS);
    };

    const timer = options.timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        kill();
        armGrace(() => null);
      }, options.timeoutMs)
      : undefined;
    const onAbort = () => {
      aborted = true;
      kill();
      armGrace(() => null);
    };
    options.signal.addEventListener('abort', onAbort);

    function finish(exitCode: number | null) {
      if (finished) {
        return;
      }
      finished = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
      options.signal.removeEventListener('abort', onAbort);
      emit(decoders.stdout.end(), 'stdout');
      emit(stderrText(decoders.stderr.end()) + (clixml ? clixml.end() : ''), 'stderr');
      outputClosed = true;
      resolve({ exitCode, output, timedOut, aborted });
    }
    child.on('error', (error) => {
      output += `\n${error.message}`;
      finish(-1);
    });
    if (compat) {
      child.on('exit', (code) => armGrace(() => code));
    }
    child.on('close', (code) => finish(code));
  });
}

/**
 * Claude Code compatible `Glob` tool: finds files matching a glob pattern in the workspace.
 */
export async function globFilesTool(
  host: AgentHost,
  relPath: string,
  pattern: string,
  limit = 400
): Promise<string> {
  const root = resolveWorkspacePath(host.cwd, relPath || '.');
  const stat = await fs.promises.stat(root).catch(() => undefined);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`Directory not found: ${relPath || '.'}`);
  }
  const cleanPattern = (pattern || '**/*').trim();
  const matcher = globToRegex(cleanPattern);
  const results: Array<{ rel: string; mtimeMs: number }> = [];
  const queue: string[] = [root];
  let scanned = 0;

  while (queue.length > 0 && scanned < 10_000) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Context documents (saved tool outputs) are read through the pointer, not found by glob.
        if (entry.name === 'context' && path.basename(dir) === '.perplexicode') continue;
        if (!IGNORED_DIRS.has(entry.name) && !(entry.name.startsWith('.') && entry.name !== '.github' && entry.name !== '.vscode' && entry.name !== '.claude' && entry.name !== '.perplexicode')) {
          queue.push(abs);
        }
        continue;
      }
      scanned += 1;
      const relFromRoot = toPosixRelative(root, abs);
      const relFromCwd = toPosixRelative(host.cwd, abs);
      if (matcher.test(relFromRoot) || matcher.test(entry.name) || matcher.test(relFromCwd)) {
        const fileStat = await fs.promises.stat(abs).catch(() => undefined);
        results.push({ rel: relFromCwd, mtimeMs: fileStat?.mtimeMs || 0 });
      }
    }
  }

  if (results.length === 0) {
    return 'No matching files found.';
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
  const sliced = results.slice(0, limit).map((item) => item.rel);
  const suffix = results.length > limit ? `\n\n[Showing ${limit} of ${results.length} matching files.]` : '';
  return sliced.join('\n') + suffix;
}

export interface SearchReplaceOperation {
  search: string;
  replace: string;
  useRegex?: boolean;
  ignoreCase?: boolean;
}

/**
 * Performs one or more search/replace operations (`search_and_replace` / `MultiEdit`).
 */
export function searchAndReplaceContent(
  original: string,
  options: {
    search?: string;
    replace?: string;
    useRegex?: boolean;
    ignoreCase?: boolean;
    startLine?: number;
    endLine?: number;
    operations?: SearchReplaceOperation[];
  }
): { content: string; replacements: number } {
  // Keep a UTF-8 BOM at the start and out of the search text (`^` on line 1 must still match).
  if (original.startsWith('\uFEFF')) {
    const inner = searchAndReplaceContent(original.slice(1), options);
    return { content: `\uFEFF${inner.content}`, replacements: inner.replacements };
  }
  const crlf = original.includes('\r\n');
  const normalized = original.replace(/\r\n/g, '\n');
  const ops: SearchReplaceOperation[] = Array.isArray(options.operations) && options.operations.length > 0
    ? options.operations
    : options.search !== undefined
      ? [{
        search: options.search,
        replace: options.replace ?? '',
        useRegex: options.useRegex,
        ignoreCase: options.ignoreCase,
      }]
      : [];

  if (ops.length === 0 || ops.every((op) => !op.search)) {
    throw new Error('search_and_replace requires a non-empty <search> string or <operations> JSON array.');
  }

  const lines = normalized.split('\n');
  const startIdx = options.startLine ? Math.max(0, options.startLine - 1) : 0;
  const endIdx = options.endLine ? Math.min(lines.length, options.endLine) : lines.length;
  let targetSlice = lines.slice(startIdx, endIdx).join('\n');
  let totalReplacements = 0;

  for (const op of ops) {
    if (!op.search) continue;
    const normSearch = op.search.replace(/\r\n/g, '\n');
    const normReplace = (op.replace ?? '').replace(/\r\n/g, '\n');
    const flags = `g${op.ignoreCase ? 'i' : ''}`;
    let regex: RegExp;
    try {
      regex = op.useRegex
        ? new RegExp(normSearch, flags)
        : new RegExp(normSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    } catch (error) {
      throw new Error(`Invalid regular expression in search_and_replace: ${(error as Error).message}`);
    }
    const matches = targetSlice.match(regex);
    if (matches && matches.length > 0) {
      totalReplacements += matches.length;
      // Literal mode must not interpret $& / $1 in the replacement; regex mode keeps back-references.
      targetSlice = op.useRegex ? targetSlice.replace(regex, normReplace) : targetSlice.replace(regex, () => normReplace);
    }
  }

  if (totalReplacements === 0) {
    throw new Error('No matches found for search_and_replace.');
  }

  const rebuilt = [
    ...lines.slice(0, startIdx),
    targetSlice,
    ...lines.slice(endIdx),
  ].join('\n');

  return {
    content: crlf ? rebuilt.replace(/\n/g, '\r\n') : rebuilt,
    replacements: totalReplacements,
  };
}

/**
 * Claude Code compatible `WebFetch` tool: fetches an HTTP/HTTPS URL and converts HTML to readable text.
 */
export async function webFetchTool(
  rawUrl: string,
  options: {
    maxChars?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    lookup?: DnsLookupFn;
    /** Unit-test transport override: dials this socket IP after `validateSafeFetchUrl` succeeds. */
    _testSocketAddress?: string;
  } = {}
): Promise<string> {
  const maxChars = options.maxChars || 30_000;
  const timeoutMs = options.timeoutMs || 20_000;
  let currentUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(currentUrl)) {
    throw new Error(`web_fetch requires an http:// or https:// URL (got '${rawUrl}').`);
  }
  if (options.signal?.aborted) {
    throw new Error('Aborted');
  }

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const { url: parsedUrl, pinned } = await validateSafeFetchUrl(currentUrl, options.lookup);
    const result = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const client = parsedUrl.protocol === 'https:' ? https : http;
      const dialAddress = options._testSocketAddress || pinned.address;
      const dialFamily: 4 | 6 = options._testSocketAddress ? 4 : pinned.family;
      const pinnedLookup = (
        _hostname: string,
        optsOrCb: dns.LookupOptions | ((err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void),
        maybeCb?: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
      ) => {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
        const opts = typeof optsOrCb === 'object' && optsOrCb !== null ? optsOrCb : undefined;
        if (opts && opts.all) {
          cb(null, [{ address: dialAddress, family: dialFamily }]);
        } else {
          cb(null, dialAddress, dialFamily);
        }
      };
      const req = client.request(
        {
          method: 'GET',
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          servername: parsedUrl.protocol === 'https:' ? parsedUrl.hostname.replace(/^\[|\]$/g, '') : undefined,
          lookup: pinnedLookup as any,
          headers: {
            'User-Agent': 'PerplexiCode-Kilo/3.5 (+https://github.com/MRX7999/PerplexiCode-Kilo)',
            'Accept': 'text/markdown, text/html, application/json, text/plain;q=0.9, */*;q=0.8',
          },
          timeout: timeoutMs,
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            if (data.length < maxChars * 6) {
              data += chunk;
            }
          });
          res.on('end', () => resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: data }));
          res.on('error', reject);
        }
      );
      if (options.signal) {
        options.signal.addEventListener('abort', () => req.destroy(new Error('Aborted')), { once: true });
      }
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error(`Request to ${currentUrl} timed out`)));
      req.end();
    });

    if ([301, 302, 303, 307, 308].includes(result.statusCode) && result.headers.location) {
      currentUrl = new URL(result.headers.location, currentUrl).toString();
      continue;
    }

    if (result.statusCode >= 400 || result.statusCode === 0) {
      throw new Error(`HTTP ${result.statusCode} when fetching ${currentUrl}`);
    }

    const contentType = String(result.headers['content-type'] || '').toLowerCase();
    let text = result.body;
    if (contentType.includes('application/json')) {
      try {
        text = JSON.stringify(JSON.parse(result.body), null, 2);
      } catch {
        // keep raw
      }
    } else if (contentType.includes('text/html') || /<html|<body|<div|<p\b/i.test(result.body)) {
      text = htmlToReadableText(result.body);
    }

    if (text.length > maxChars) {
      return `${text.slice(0, maxChars)}\n\n[Content truncated at ${maxChars} chars from ${currentUrl}]`;
    }
    return text || '(empty response)';
  }

  throw new Error(`Too many redirects when fetching ${rawUrl}`);
}

export function htmlToReadableText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, '\n```\n$1\n```\n')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|tr|header|footer|main|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface IdeDiagnosticEntry {
  severity: 'error' | 'warning' | 'info' | 'hint';
  /** 1-based line number */
  line: number;
  column?: number;
  message: string;
  source?: string;
  code?: string | number;
}

export function diagnosticSignature(entry: IdeDiagnosticEntry): string {
  return `${entry.severity}|${entry.message.trim()}|${entry.source || ''}|${entry.code ?? ''}`;
}

/**
 * Computes newly introduced Error and Warning diagnostics after an IDE file edit
 * (`apply_diff`, `write_to_file`, `search_and_replace`, `insert_content`).
 * Uses multiset subtraction so line-number shifts of pre-existing diagnostics are ignored,
 * while newly duplicated diagnostics with the same message are still reported.
 */
export function diffPostEditDiagnostics(
  relPath: string,
  before: readonly IdeDiagnosticEntry[],
  after: readonly IdeDiagnosticEntry[],
  maxItems = 30
): string {
  const isRelevant = (d: IdeDiagnosticEntry) => d.severity === 'error' || d.severity === 'warning';
  const baselineCounts = new Map<string, number>();
  for (const item of before) {
    if (!isRelevant(item)) {
      continue;
    }
    const key = diagnosticSignature(item);
    baselineCounts.set(key, (baselineCounts.get(key) || 0) + 1);
  }

  const fresh: IdeDiagnosticEntry[] = [];
  for (const item of after) {
    if (!isRelevant(item)) {
      continue;
    }
    const key = diagnosticSignature(item);
    const remaining = baselineCounts.get(key) || 0;
    if (remaining > 0) {
      baselineCounts.set(key, remaining - 1);
      continue;
    }
    fresh.push(item);
  }

  if (fresh.length === 0) {
    return '';
  }

  fresh.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'error' ? -1 : 1;
    }
    return a.line - b.line;
  });

  const lines = fresh.slice(0, maxItems).map((item) => {
    const sevLabel = item.severity === 'error' ? 'Error' : 'Warning';
    const tag = item.source ? `${sevLabel}/${item.source}` : sevLabel;
    return `- [${tag}] Line ${Math.max(1, item.line)}: ${item.message}`;
  });
  if (fresh.length > maxItems) {
    lines.push(`... (+${fresh.length - maxItems} more diagnostics)`);
  }
  return [relPath, ...lines].join('\n');
}


