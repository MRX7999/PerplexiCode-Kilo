import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { isWindows, windowsCompat } from './platform';
import { mergeSpawnEnv, winEnv, windowsSpawnSpec } from './winSpawn';
import type { McpOAuthConfig, McpOAuthRuntimeProvider } from './mcpOAuth';
export { resolveSpawnTarget } from './winSpawn';

/**
 * Claude Code compatible Model Context Protocol (MCP) client, config loader, and server.
 *
 * Supported configuration layers (later overrides earlier by server name):
 *   1. ~/.claude.json (root `mcpServers` + `projects[cwd].mcpServers`)
 *   2. ~/.claude/.mcp.json, ~/.claude/mcp.json, ~/.perplexicode/mcp.json
 *   3. ~/.claude/settings.json, ~/.perplexicode/settings.json (`mcpServers`)
 *   4. <cwd>/.mcp.json, <cwd>/.claude/.mcp.json, <cwd>/.claude/mcp.json, <cwd>/.perplexicode/mcp.json
 *   5. <cwd>/.claude/settings.json, <cwd>/.perplexicode/settings.json (`mcpServers`)
 *   6. <cwd>/.claude/settings.local.json, <cwd>/.perplexicode/settings.local.json, <cwd>/.mcp.local.json
 *   7. --mcp-config <file-or-json>
 *
 * Supported transports:
 *   - stdio (JSON-RPC 2.0 over stdin/stdout; reads both newline-delimited JSON and Content-Length frames)
 *   - http / sse (Streamable HTTP JSON-RPC 2.0 POST with JSON or SSE response, plus legacy GET SSE endpoint handshake)
 */

export type McpTransportType = 'stdio' | 'http' | 'sse';
export type McpServerScope = 'user' | 'project' | 'local' | 'cli';

export interface McpServerConfig {
  name: string;
  type: McpTransportType;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
  timeoutSec?: number;
  disabled?: boolean;
  scope: McpServerScope;
  sourceFile: string;
}

export interface McpToolInfo {
  server: string;
  name: string;
  /** Canonical Claude Code name: mcp__<server>__<tool> */
  qualifiedName: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpResourceInfo {
  server: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptInfo {
  server: string;
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpServerState {
  config: McpServerConfig;
  status: 'connected' | 'disconnected' | 'error' | 'disabled' | 'untrusted';
  error?: string;
  serverInfo?: { name?: string; version?: string };
  tools: McpToolInfo[];
  resources: McpResourceInfo[];
  prompts: McpPromptInfo[];
}

export interface McpToolCallResult {
  content: string;
  isError: boolean;
  raw?: unknown;
}

export function sanitizeMcpSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
}

export function toMcpQualifiedToolName(server: string, tool: string): string {
  return `mcp__${sanitizeMcpSegment(server)}__${sanitizeMcpSegment(tool)}`;
}

export function parseMcpQualifiedToolName(value: string): { server: string; tool: string } | undefined {
  const match = value.trim().match(/^mcp__([a-zA-Z0-9_-]+)__([a-zA-Z0-9_.*-]+)$/);
  if (!match) {
    return undefined;
  }
  return { server: match[1], tool: match[2] };
}

/**
 * Canonical slash-menu command token for an MCP prompt (`/<server>:<skill>`).
 */
export function formatMcpPromptSlashCommand(server: string, promptName: string): string {
  return `/${server.trim()}:${promptName.trim()}`;
}

/**
 * Parses CLI / slash-menu argument text into MCP `prompts/get` `Record<string, string>`.
 * Supports `key=value`, `key="quoted value"`, or positional text mapped to the first declared argument.
 */
export function parseMcpPromptArgs(
  rawArgs: string,
  argDefs?: Array<{ name: string; required?: boolean }>
): Record<string, string> {
  const trimmed = rawArgs.trim();
  if (!trimmed) return {};

  const out: Record<string, string> = {};
  const kvRegex = /([A-Za-z_][\w.-]*)=("([^"\\]|\\.)*"|'([^'\\]|\\.)*'|\S+)/g;
  let matchedAnyKv = false;
  let consumed = '';
  let match: RegExpExecArray | null;
  while ((match = kvRegex.exec(trimmed)) !== null) {
    matchedAnyKv = true;
    const key = match[1];
    let val = match[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).replace(/\\(["'\\])/g, '$1');
    }
    out[key] = val;
    consumed += match[0];
  }
  if (matchedAnyKv && consumed.replace(/\s+/g, '').length >= trimmed.replace(/\s+/g, '').length * 0.6) {
    return out;
  }

  if (argDefs && argDefs.length > 0) {
    return { [argDefs[0].name]: trimmed };
  }
  return { input: trimmed };
}

/**
 * Matches a slash command like `/github:review_pr pr=42` against discovered MCP prompts.
 */
export function resolveMcpPromptSlashCommand(
  line: string,
  prompts: McpPromptInfo[]
): { prompt: McpPromptInfo; args: Record<string, string>; rawArgs: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('/')) return undefined;
  const firstSpace = trimmed.search(/\s/);
  const token = (firstSpace === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpace)).trim();
  const rawArgs = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();
  const colonIdx = token.indexOf(':');
  if (colonIdx <= 0 || colonIdx === token.length - 1) return undefined;
  const serverPart = token.slice(0, colonIdx);
  const promptPart = token.slice(colonIdx + 1);
  const found = prompts.find(
    (entry) =>
      (entry.server === serverPart || sanitizeMcpSegment(entry.server) === sanitizeMcpSegment(serverPart))
      && (entry.name === promptPart || sanitizeMcpSegment(entry.name) === sanitizeMcpSegment(promptPart))
  );
  if (!found) return undefined;
  return {
    prompt: found,
    args: parseMcpPromptArgs(rawArgs, found.arguments),
    rawArgs,
  };
}

// Windows path syntax belongs only to stdio fields, never URLs, headers or OAuth data.
function expandStdio(value: string, env: NodeJS.ProcessEnv): string {
  if (windowsCompat()) {
    value = value.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (literal, name) => winEnv(env, name) ?? literal);
    value = value.replace(/^~(?=[\\/]|$)/, () => winEnv(env, 'USERPROFILE') || os.homedir());
  }
  return expandMcpEnv(value, env);
}

/** Expands Claude Code style placeholders in strings. */
export function expandMcpEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name: string, fallback?: string) => {
    const current = isWindows() ? winEnv(env, name) : env[name];
    if (current !== undefined && current !== '') {
      return current;
    }
    return fallback !== undefined ? fallback : '';
  });
}

function expandStringMap(input: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = expandMcpEnv(String(v), env);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseServerEntry(
  name: string,
  raw: unknown,
  scope: McpServerScope,
  sourceFile: string,
  env: NodeJS.ProcessEnv
): McpServerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : typeof obj.transport === 'string' ? obj.transport.trim().toLowerCase() : '';
  const url = typeof obj.url === 'string' && obj.url.trim() ? expandMcpEnv(obj.url.trim(), env) : undefined;
  const command = typeof obj.command === 'string' && obj.command.trim() ? expandStdio(obj.command.trim(), env) : undefined;
  if (!url && !command) {
    return undefined;
  }
  const type: McpTransportType = rawType === 'sse'
    ? 'sse'
    : (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamable_http' || (!command && Boolean(url)))
      ? 'http'
      : 'stdio';
  const args = Array.isArray(obj.args)
    ? obj.args.filter((item): item is string | number => typeof item === 'string' || typeof item === 'number').map((item) => expandStdio(String(item), env))
    : undefined;
  const serverEnv = expandStringMap(obj.env as Record<string, unknown> | undefined, env);
  const headers = expandStringMap(obj.headers as Record<string, unknown> | undefined, env);
  const cwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? expandStdio(obj.cwd.trim(), env) : undefined;
  const timeoutSec = typeof obj.timeout === 'number' && obj.timeout > 0
    ? obj.timeout
    : typeof obj.timeoutSec === 'number' && obj.timeoutSec > 0
      ? obj.timeoutSec
      : undefined;
  const disabled = obj.disabled === true || obj.enabled === false;
  let oauth: McpOAuthConfig | undefined;
  if (obj.oauth && typeof obj.oauth === 'object' && !Array.isArray(obj.oauth)) {
    const rawOAuth = obj.oauth as Record<string, unknown>;
    oauth = {
      authorizationUrl: typeof rawOAuth.authorizationUrl === 'string' && rawOAuth.authorizationUrl.trim()
        ? expandMcpEnv(rawOAuth.authorizationUrl.trim(), env)
        : undefined,
      tokenUrl: typeof rawOAuth.tokenUrl === 'string' && rawOAuth.tokenUrl.trim()
        ? expandMcpEnv(rawOAuth.tokenUrl.trim(), env)
        : undefined,
      registrationUrl: typeof rawOAuth.registrationUrl === 'string' && rawOAuth.registrationUrl.trim()
        ? expandMcpEnv(rawOAuth.registrationUrl.trim(), env)
        : undefined,
      clientId: typeof rawOAuth.clientId === 'string' && rawOAuth.clientId.trim()
        ? expandMcpEnv(rawOAuth.clientId.trim(), env)
        : undefined,
      scopes: Array.isArray(rawOAuth.scopes)
        ? rawOAuth.scopes.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).map((s) => s.trim())
        : undefined,
    };
  }

  return {
    name: name.trim(),
    type,
    command,
    args,
    env: serverEnv,
    cwd,
    url,
    headers,
    oauth,
    timeoutSec,
    disabled,
    scope,
    sourceFile,
  };
}

/** Dedicated MCP files (`.mcp.json`, `mcp.json`, `.mcp.local.json`, `--mcp-config`) may be a bare server map. */
function isDedicatedMcpFile(file: string): boolean {
  return file === '--mcp-config' || /(^|[\\/.])mcp(\.local)?\.json$/i.test(path.basename(file));
}

function extractServersMap(parsed: unknown, allowBareMap: boolean): Record<string, unknown> | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
    return obj.mcpServers as Record<string, unknown>;
  }
  if (!allowBareMap) {
    // settings.json: blocks such as `verify: { command: "npm test" }` are not MCP servers.
    return undefined;
  }
  // Support top-level map in dedicated .mcp.json files when keys look like server objects
  const entries = Object.entries(obj).filter(([key, val]) =>
    key !== '$schema' && val && typeof val === 'object' && !Array.isArray(val)
    && ('command' in (val as Record<string, unknown>) || 'url' in (val as Record<string, unknown>))
  );
  if (entries.length > 0) {
    return Object.fromEntries(entries);
  }
  return undefined;
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

export interface LoadMcpConfigOptions {
  home?: string;
  extraConfigs?: string[];
  env?: NodeJS.ProcessEnv;
  /** Extra credentials bound to this server and source file, never shared with other servers. */
  serverEnv?: (name: string, scope: McpServerScope, sourceFile: string, rawSpec: unknown) => NodeJS.ProcessEnv;
  /** Only use servers from `extraConfigs` (Claude Code `--strict-mcp-config`). */
  strict?: boolean;
}

export function mcpProjectEntry<T>(projects: Record<string, T> | undefined, cwd: string): T | undefined {
  if (!projects || projects[cwd] || !isWindows()) return projects?.[cwd];
  const canonical = (s: string) => path.win32.normalize(s).replace(/\\$/, '').toLowerCase();
  const current = canonical(cwd);
  const key = Object.keys(projects).find((key) => canonical(key) === current);
  return key ? projects[key] : undefined;
}

export function loadMcpServers(cwd: string, options: LoadMcpConfigOptions = {}): McpServerConfig[] {
  const home = options.home || os.homedir();
  const env = options.env || process.env;
  const resolvedCwd = path.resolve(cwd);
  const byName = new Map<string, McpServerConfig>();

  const addFromMap = (map: Record<string, unknown> | undefined, scope: McpServerScope, sourceFile: string) => {
    if (!map) return;
    for (const [name, raw] of Object.entries(map)) {
      if (!name.trim()) continue;
      const scopedEnv = options.serverEnv?.(name, scope, sourceFile, raw);
      const entry = parseServerEntry(name, raw, scope, sourceFile, scopedEnv ? mergeSpawnEnv(env, scopedEnv) : env);
      if (entry) {
        byName.set(entry.name, entry);
      }
    }
  };

  if (!options.strict) {
    // 1. ~/.claude.json (root mcpServers + projects[cwd].mcpServers)
    const claudeJsonPath = path.join(home, '.claude.json');
    const claudeJson = readJsonFile(claudeJsonPath) as Record<string, unknown> | undefined;
    if (claudeJson && typeof claudeJson === 'object') {
      if (claudeJson.mcpServers && typeof claudeJson.mcpServers === 'object' && !Array.isArray(claudeJson.mcpServers)) {
        addFromMap(claudeJson.mcpServers as Record<string, unknown>, 'user', claudeJsonPath);
      }
      const projects = claudeJson.projects as Record<string, unknown> | undefined;
      const projectEntry = mcpProjectEntry(projects, resolvedCwd) as Record<string, unknown> | undefined;
      if (projectEntry?.mcpServers && typeof projectEntry.mcpServers === 'object' && !Array.isArray(projectEntry.mcpServers)) {
        addFromMap(projectEntry.mcpServers as Record<string, unknown>, 'local', claudeJsonPath);
      }
    }

    // 2. User-level MCP files & settings
    const userFiles = [
      path.join(home, '.claude', '.mcp.json'),
      path.join(home, '.claude', 'mcp.json'),
      path.join(home, '.perplexicode', 'mcp.json'),
      path.join(home, '.claude', 'settings.json'),
      path.join(home, '.perplexicode', 'settings.json'),
    ];
    for (const file of userFiles) {
      addFromMap(extractServersMap(readJsonFile(file), isDedicatedMcpFile(file)), 'user', file);
    }

    // 3. Project-level MCP files & settings
    const projectFiles = [
      path.join(resolvedCwd, '.mcp.json'),
      path.join(resolvedCwd, '.claude', '.mcp.json'),
      path.join(resolvedCwd, '.claude', 'mcp.json'),
      path.join(resolvedCwd, '.perplexicode', 'mcp.json'),
      path.join(resolvedCwd, '.claude', 'settings.json'),
      path.join(resolvedCwd, '.perplexicode', 'settings.json'),
    ];
    for (const file of projectFiles) {
      addFromMap(extractServersMap(readJsonFile(file), isDedicatedMcpFile(file)), 'project', file);
    }

    // 4. Local-level MCP files & settings
    const localFiles = [
      path.join(resolvedCwd, '.mcp.local.json'),
      path.join(resolvedCwd, '.claude', 'settings.local.json'),
      path.join(resolvedCwd, '.perplexicode', 'settings.local.json'),
    ];
    for (const file of localFiles) {
      addFromMap(extractServersMap(readJsonFile(file), isDedicatedMcpFile(file)), 'local', file);
    }
  }

  // 5. Extra CLI --mcp-config files or inline JSON strings
  for (const item of options.extraConfigs || []) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      try {
        addFromMap(extractServersMap(JSON.parse(trimmed), true), 'cli', '--mcp-config');
      } catch {
        // Ignore malformed inline JSON
      }
    } else {
      const resolvedFile = path.resolve(resolvedCwd, trimmed);
      addFromMap(extractServersMap(readJsonFile(resolvedFile), true), 'cli', resolvedFile);
    }
  }

  return [...byName.values()];
}

export function projectDefinesStdioMcpServers(cwd: string, options: LoadMcpConfigOptions = {}): boolean {
  return loadMcpServers(cwd, options).some((server) =>
    !server.disabled && server.type === 'stdio' && (server.scope === 'project' || server.scope === 'local')
  );
}

export function saveMcpServerConfig(
  cwd: string,
  name: string,
  spec: {
    type?: McpTransportType;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    url?: string;
    headers?: Record<string, string>;
    timeoutSec?: number;
    disabled?: boolean;
  },
  scope: 'project' | 'user' | 'local' = 'project',
  home = os.homedir()
): string {
  const cleanName = name.trim();
  if (!cleanName || !/^[a-zA-Z0-9_.-]+$/.test(cleanName)) {
    throw new Error('MCP server name may only contain letters, digits, dots, hyphens, and underscores.');
  }
  const targetFile = scope === 'user'
    ? path.join(home, '.perplexicode', 'mcp.json')
    : scope === 'local'
      ? path.join(path.resolve(cwd), '.perplexicode', 'settings.local.json')
      : path.join(path.resolve(cwd), '.mcp.json');

  let root: Record<string, unknown> = {};
  const existing = readJsonFile(targetFile);
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    root = { ...(existing as Record<string, unknown>) };
  }
  const servers: Record<string, unknown> = root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
    ? { ...(root.mcpServers as Record<string, unknown>) }
    : {};

  const entry: Record<string, unknown> = {};
  const type = spec.type || (spec.url && !spec.command ? 'http' : 'stdio');
  entry.type = type;
  if (spec.command) entry.command = spec.command;
  if (spec.args && spec.args.length > 0) entry.args = spec.args;
  if (spec.env && Object.keys(spec.env).length > 0) entry.env = spec.env;
  if (spec.cwd) entry.cwd = spec.cwd;
  if (spec.url) entry.url = spec.url;
  if (spec.headers && Object.keys(spec.headers).length > 0) entry.headers = spec.headers;
  if (spec.timeoutSec) entry.timeout = spec.timeoutSec;
  if (spec.disabled) entry.disabled = true;

  servers[cleanName] = entry;
  root.mcpServers = servers;

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  return targetFile;
}

export function removeMcpServerConfig(
  cwd: string,
  name: string,
  scope?: 'project' | 'user' | 'local',
  home = os.homedir()
): { removed: boolean; files: string[] } {
  const resolvedCwd = path.resolve(cwd);
  const candidates = scope === 'user'
    ? [path.join(home, '.perplexicode', 'mcp.json'), path.join(home, '.claude', 'mcp.json'), path.join(home, '.claude', '.mcp.json')]
    : scope === 'local'
      ? [path.join(resolvedCwd, '.mcp.local.json'), path.join(resolvedCwd, '.perplexicode', 'settings.local.json'), path.join(resolvedCwd, '.claude', 'settings.local.json')]
      : scope === 'project'
        ? [path.join(resolvedCwd, '.mcp.json'), path.join(resolvedCwd, '.perplexicode', 'mcp.json'), path.join(resolvedCwd, '.claude', 'mcp.json')]
        : [
          path.join(resolvedCwd, '.mcp.json'),
          path.join(resolvedCwd, '.perplexicode', 'mcp.json'),
          path.join(resolvedCwd, '.claude', 'mcp.json'),
          path.join(resolvedCwd, '.mcp.local.json'),
          path.join(resolvedCwd, '.perplexicode', 'settings.local.json'),
          path.join(home, '.perplexicode', 'mcp.json'),
          path.join(home, '.claude', 'mcp.json'),
        ];

  const modifiedFiles: string[] = [];
  for (const file of candidates) {
    const parsed = readJsonFile(file);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
      const servers = { ...(obj.mcpServers as Record<string, unknown>) };
      if (name in servers) {
        delete servers[name];
        obj.mcpServers = servers;
        fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
        modifiedFiles.push(file);
      }
    } else if (/(^|[\\/])\.?mcp(\.local)?\.json$/.test(file) && name in obj && isServerLikeEntry(obj[name])) {
      // Bare server maps (no "mcpServers" wrapper) are only accepted in dedicated mcp.json files.
      delete obj[name];
      fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      modifiedFiles.push(file);
    }
  }
  return { removed: modifiedFiles.length > 0, files: modifiedFiles };
}

function isServerLikeEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return typeof entry.command === 'string' || typeof entry.url === 'string';
}

// ---------------------------------------------------------------------------------------------
// JSON-RPC 2.0 Transport Connections (stdio and HTTP/SSE)
// ---------------------------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface McpConnection {
  initialize(): Promise<{ serverInfo?: { name?: string; version?: string } }>;
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
  isAlive(): boolean;
}

class StdioMcpConnection implements McpConnection {
  private child?: cp.ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number | string, { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private stdoutBuffer = Buffer.alloc(0);
  private stderrTail = '';
  private closed = false;

  constructor(private readonly config: McpServerConfig, private readonly defaultCwd: string) {}

  isAlive(): boolean {
    return Boolean(this.child && !this.closed && this.child.exitCode === null && !this.child.killed);
  }

  async initialize(): Promise<{ serverInfo?: { name?: string; version?: string } }> {
    if (!this.config.command) {
      throw new Error(`MCP server '${this.config.name}' has no command.`);
    }
    const cwd = this.config.cwd ? path.resolve(this.defaultCwd, this.config.cwd) : this.defaultCwd;
    const launchDir = fs.existsSync(cwd) ? cwd : this.defaultCwd;
    const { command, args, env, windowsVerbatimArguments } = windowsSpawnSpec(
      this.config.command, this.config.args || [], mergeSpawnEnv(process.env, this.config.env || {}), launchDir
    );
    const child = cp.spawn(command, args, {
      cwd: launchDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments,
      windowsHide: true,
    });
    this.child = child;
    child.stdin.on('error', (err) => this._failAll(err));

    child.stdout.on('data', (chunk: Buffer) => {
      this._onStdout(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    child.on('error', (err) => {
      this._failAll(new Error(`MCP server '${this.config.name}' failed to start: ${err.message}`));
    });
    child.on('close', (code) => {
      this.closed = true;
      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : '';
      this._failAll(new Error(`MCP server '${this.config.name}' exited (${code ?? 'killed'})${detail}`));
    });

    const timeoutMs = (this.config.timeoutSec || 30) * 1000;
    const initResult = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'perplexicode-kilo', version: '3.4.0' },
    }, timeoutMs) as Record<string, unknown> | undefined;

    await this.notify('notifications/initialized', {});
    const serverInfo = initResult?.serverInfo && typeof initResult.serverInfo === 'object'
      ? initResult.serverInfo as { name?: string; version?: string }
      : undefined;
    return { serverInfo };
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = (this.config.timeoutSec || 60) * 1000): Promise<unknown> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`MCP server '${this.config.name}' is not running.`));
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' on '${this.config.name}' timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this._writeMessage(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.child || this.closed) return;
    const payload: JsonRpcRequest = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    await new Promise<void>((resolve) => {
      this._writeMessage(payload, () => resolve());
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this._failAll(new Error(`MCP server '${this.config.name}' closed.`));
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    if (windowsCompat() && child.pid && child.exitCode === null && !child.signalCode && !child.killed) {
      // Killing only cmd.exe can leave the actual stdio server running with inherited pipes.
      // Request tree shutdown before closing stdin, while the wrapper PID is still available.
      const taskkill = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
      const pid = String(child.pid);
      const stopped = await new Promise<boolean>((resolve) => {
        cp.execFile(taskkill, ['/PID', pid, '/T', '/F'], { windowsHide: true, timeout: 2500 }, (err) => resolve(!err));
      });
      if (stopped) return;
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode === null && !child.signalCode && !child.killed) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 500);
        child.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private _writeMessage(message: JsonRpcRequest, cb: (err?: Error | null) => void): void {
    try {
      this.child!.stdin.write(`${JSON.stringify(message)}\n`, 'utf8', cb);
    } catch (err) {
      cb(err as Error);
    }
  }

  private _onStdout(chunk: Buffer): void {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    for (;;) {
      // Support Content-Length framed messages if a server emits them
      const headerMatch = this.stdoutBuffer.toString('latin1', 0, Math.min(this.stdoutBuffer.length, 128)).match(/^Content-Length:\s*(\d+)\r?\n\r?\n/i);
      if (headerMatch) {
        const headerByteLen = Buffer.byteLength(headerMatch[0], 'latin1');
        const bodyLen = Number(headerMatch[1]);
        if (this.stdoutBuffer.length < headerByteLen + bodyLen) {
          return;
        }
        const rawJson = this.stdoutBuffer.subarray(headerByteLen, headerByteLen + bodyLen).toString('utf8');
        this.stdoutBuffer = this.stdoutBuffer.subarray(headerByteLen + bodyLen);
        this._handleJsonLine(rawJson);
        continue;
      }

      const newlineIdx = this.stdoutBuffer.indexOf(0x0a); // '\n'
      if (newlineIdx === -1) {
        return;
      }
      const line = this.stdoutBuffer.subarray(0, newlineIdx).toString('utf8').trim();
      this.stdoutBuffer = this.stdoutBuffer.subarray(newlineIdx + 1);
      if (!line) continue;
      this._handleJsonLine(line);
    }
  }

  private _handleJsonLine(line: string): void {
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const incoming = parsed as JsonRpcResponse & { method?: string; params?: Record<string, unknown> };
    if (typeof incoming.method === 'string') {
      // Server → client request or notification (ping, roots/list, sampling, logging, list_changed).
      if (incoming.id !== undefined && incoming.id !== null) {
        this._answerServerRequest(incoming.id, incoming.method);
      } else if (incoming.method === 'notifications/tools/list_changed' || incoming.method === 'notifications/resources/list_changed' || incoming.method === 'notifications/prompts/list_changed') {
        this.onListChanged?.();
      }
      return;
    }
    if (parsed.id !== undefined && parsed.id !== null) {
      const pending = this.pending.get(parsed.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(parsed.id);
      if (parsed.error) {
        pending.reject(new Error(parsed.error.message || `MCP error ${parsed.error.code ?? ''}`));
      } else {
        pending.resolve(parsed.result);
      }
    }
  }

  /** Fired when the server announces that its tool/resource/prompt list changed. */
  onListChanged?: () => void;

  private _answerServerRequest(id: number | string, method: string): void {
    let response: Record<string, unknown>;
    if (method === 'ping') {
      response = { jsonrpc: '2.0', id, result: {} };
    } else if (method === 'roots/list') {
      const uri = `file://${this.defaultCwd.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}`;
      response = { jsonrpc: '2.0', id, result: { roots: [{ uri, name: path.basename(this.defaultCwd) || this.defaultCwd }] } };
    } else {
      response = { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not supported by this client: ${method}` } };
    }
    try {
      this.child?.stdin.write(`${JSON.stringify(response)}\n`, 'utf8');
    } catch {
      // ignore: the server is going away
    }
  }

  private _failAll(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}

class HttpMcpConnection implements McpConnection {
  private nextId = 1;
  private sessionId?: string;
  private postEndpoint: string;
  private closed = false;

  constructor(
    private readonly config: McpServerConfig,
    private readonly oauthProvider?: McpOAuthRuntimeProvider
  ) {
    this.postEndpoint = config.url || '';
  }

  isAlive(): boolean {
    return !this.closed;
  }

  async initialize(): Promise<{ serverInfo?: { name?: string; version?: string } }> {
    if (!this.config.url) {
      throw new Error(`MCP server '${this.config.name}' has no url.`);
    }
    this.postEndpoint = this.config.url;
    const timeoutMs = (this.config.timeoutSec || 30) * 1000;
    const initResult = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'perplexicode-kilo', version: '3.8.0' },
    }, timeoutMs) as Record<string, unknown> | undefined;

    await this.notify('notifications/initialized', {}).catch(() => undefined);
    const serverInfo = initResult?.serverInfo && typeof initResult.serverInfo === 'object'
      ? initResult.serverInfo as { name?: string; version?: string }
      : undefined;
    return { serverInfo };
  }

  async request(method: string, params?: Record<string, unknown>, timeoutMs = (this.config.timeoutSec || 60) * 1000): Promise<unknown> {
    if (this.closed) {
      throw new Error(`MCP server '${this.config.name}' is closed.`);
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    const response = await this._postJson(payload, timeoutMs);
    if (!response) {
      return {};
    }
    if (response.error) {
      throw new Error(response.error.message || `MCP HTTP error ${response.error.code ?? ''}`);
    }
    return response.result;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const payload: JsonRpcRequest = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    await this._postJson(payload, 10_000).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private _hasExplicitAuthHeader(): boolean {
    if (!this.config.headers) return false;
    return Object.keys(this.config.headers).some((k) => k.toLowerCase() === 'authorization');
  }

  private async _postJson(payload: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse | undefined> {
    const explicitAuth = this._hasExplicitAuthHeader();
    const initialToken = !explicitAuth && this.oauthProvider
      ? await this.oauthProvider.getAccessToken(this.config.name, this.postEndpoint)
      : undefined;
    try {
      return await this._postJsonOnce(payload, timeoutMs, initialToken);
    } catch (err) {
      const status = (err as Error & { httpStatus?: number }).httpStatus;
      if (status === 401 && !explicitAuth && this.oauthProvider) {
        const refreshedToken = await this.oauthProvider.onUnauthorized(this.config.name, this.postEndpoint);
        if (refreshedToken) {
          this.sessionId = undefined;
          return this._postJsonOnce(payload, timeoutMs, refreshedToken);
        }
      }
      throw err;
    }
  }

  private _postJsonOnce(payload: JsonRpcRequest, timeoutMs: number, bearerToken?: string): Promise<JsonRpcResponse | undefined> {
    return new Promise((resolve, reject) => {
      let targetUrl: URL;
      try {
        targetUrl = new URL(this.postEndpoint);
      } catch {
        reject(new Error(`Invalid MCP server URL: ${this.postEndpoint}`));
        return;
      }
      const body = JSON.stringify(payload);
      const client = targetUrl.protocol === 'https:' ? https : http;
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Content-Length': Buffer.byteLength(body),
        ...(this.config.headers || {}),
      };
      if (bearerToken) {
        headers['Authorization'] = `Bearer ${bearerToken}`;
      }
      if (this.sessionId) {
        headers['Mcp-Session-Id'] = this.sessionId;
      }

      const req = client.request(
        {
          method: 'POST',
          hostname: targetUrl.hostname,
          port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const sid = res.headers['mcp-session-id'];
          if (typeof sid === 'string' && sid.trim()) {
            this.sessionId = sid.trim();
          }
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            raw += chunk;
          });
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 400) {
              const httpErr = new Error(`MCP server '${this.config.name}' returned HTTP ${res.statusCode}: ${raw.slice(0, 300)}`) as Error & { httpStatus?: number };
              httpErr.httpStatus = res.statusCode;
              reject(httpErr);
              return;
            }
            const trimmed = raw.trim();
            if (!trimmed) {
              resolve(undefined);
              return;
            }
            // Handle SSE formatted response (data: {...})
            const contentType = String(res.headers['content-type'] || '').toLowerCase();
            if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
              const dataLines = trimmed
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.replace(/^data:\s?/, '').trim())
                .filter(Boolean);
              for (let i = dataLines.length - 1; i >= 0; i -= 1) {
                try {
                  const parsed = JSON.parse(dataLines[i]) as JsonRpcResponse;
                  if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
                    resolve(parsed);
                    return;
                  }
                } catch {
                  // try earlier line
                }
              }
              resolve(undefined);
              return;
            }
            try {
              resolve(JSON.parse(trimmed) as JsonRpcResponse);
            } catch (err) {
              reject(new Error(`Invalid JSON from MCP server '${this.config.name}': ${(err as Error).message}`));
            }
          });
        }
      );
      req.on('error', (err) => reject(err));
      req.on('timeout', () => {
        req.destroy(new Error(`MCP HTTP request '${payload.method}' timed out`));
      });
      req.write(body);
      req.end();
    });
  }
}

// ---------------------------------------------------------------------------------------------
// MCP Registry (manages servers, tools, resources, prompts for a workspace)
// ---------------------------------------------------------------------------------------------

export interface McpRegistryOptions {
  cwd: string;
  home?: string;
  trustProject?: boolean;
  extraConfigs?: string[];
  /** Only use servers from `extraConfigs` (Claude Code `--strict-mcp-config`). */
  strict?: boolean;
  env?: NodeJS.ProcessEnv;
  serverEnv?: LoadMcpConfigOptions['serverEnv'];
  oauthProvider?: McpOAuthRuntimeProvider;
  log?: (line: string) => void;
}

export class McpRegistry {
  private readonly cwd: string;
  private readonly home: string;
  private trustProject: boolean;
  private readonly extraConfigs: string[];
  private readonly strict: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly serverEnv?: LoadMcpConfigOptions['serverEnv'];
  private readonly oauthProvider?: McpOAuthRuntimeProvider;
  private readonly log: (line: string) => void;
  private readonly connections = new Map<string, McpConnection>();
  private readonly states = new Map<string, McpServerState>();
  private readonly connecting = new Map<string, Promise<McpServerState>>();

  constructor(options: McpRegistryOptions) {
    this.cwd = path.resolve(options.cwd);
    this.home = options.home || os.homedir();
    this.trustProject = options.trustProject ?? true;
    this.extraConfigs = options.extraConfigs || [];
    this.strict = options.strict ?? false;
    this.env = options.env || process.env;
    this.serverEnv = options.serverEnv;
    this.oauthProvider = options.oauthProvider;
    this.log = options.log || (() => undefined);
    this.reloadConfigs();
  }

  setTrustProject(trusted: boolean): void {
    this.trustProject = trusted;
  }

  reloadConfigs(): McpServerConfig[] {
    const configs = loadMcpServers(this.cwd, {
      home: this.home,
      extraConfigs: this.extraConfigs,
      strict: this.strict,
      env: this.env,
      serverEnv: this.serverEnv,
    });
    const seen = new Set<string>();
    for (const config of configs) {
      seen.add(config.name);
      const prev = this.states.get(config.name);
      const isUntrustedStdio = !this.trustProject && config.type === 'stdio' && (config.scope === 'project' || config.scope === 'local');
      if (config.disabled) {
        this.states.set(config.name, {
          config,
          status: 'disabled',
          tools: [],
          resources: [],
          prompts: [],
        });
      } else if (isUntrustedStdio) {
        this.states.set(config.name, {
          config,
          status: 'untrusted',
          error: 'Project stdio MCP server skipped until project is trusted.',
          tools: [],
          resources: [],
          prompts: [],
        });
      } else if (prev && prev.status === 'connected' && this.connections.get(config.name)?.isAlive()) {
        this.states.set(config.name, { ...prev, config });
      } else {
        this.states.set(config.name, {
          config,
          status: prev?.status === 'error' ? 'error' : 'disconnected',
          error: prev?.error,
          tools: prev?.tools || [],
          resources: prev?.resources || [],
          prompts: prev?.prompts || [],
        });
      }
    }
    for (const name of [...this.states.keys()]) {
      if (!seen.has(name)) {
        this.states.delete(name);
        const conn = this.connections.get(name);
        if (conn) {
          this.connections.delete(name);
          void conn.close();
        }
      }
    }
    return configs;
  }

  getStates(): McpServerState[] {
    return [...this.states.values()];
  }

  getAllTools(): McpToolInfo[] {
    return this.getStates().flatMap((state) => state.tools);
  }

  getAllResources(): McpResourceInfo[] {
    return this.getStates().flatMap((state) => state.resources);
  }

  getAllPrompts(): McpPromptInfo[] {
    return this.getStates().flatMap((state) => state.prompts);
  }

  findTool(serverOrQualified: string, toolName?: string): { state: McpServerState; tool: McpToolInfo } | undefined {
    if (!toolName) {
      const parsed = parseMcpQualifiedToolName(serverOrQualified);
      if (!parsed) return undefined;
      for (const state of this.states.values()) {
        if (sanitizeMcpSegment(state.config.name) === parsed.server || state.config.name === parsed.server) {
          const tool = state.tools.find((t) => sanitizeMcpSegment(t.name) === parsed.tool || t.name === parsed.tool || t.qualifiedName === serverOrQualified);
          if (tool) return { state, tool };
        }
      }
      return undefined;
    }
    const state = this._findServerState(serverOrQualified);
    if (!state) return undefined;
    const tool = state.tools.find((t) => t.name === toolName || sanitizeMcpSegment(t.name) === sanitizeMcpSegment(toolName));
    return tool ? { state, tool } : undefined;
  }

  /** Any server configured for this workspace (connected or not). */
  hasServers(): boolean {
    return this.states.size > 0;
  }

  async connectAll(): Promise<McpServerState[]> {
    this.reloadConfigs();
    const names = [...this.states.keys()];
    await Promise.all(names.map((name) => this.connectServer(name).catch(() => undefined)));
    return this.getStates();
  }

  /**
   * Connects every server that has not been tried yet (status "disconnected"). Servers that failed
   * stay in "error" until `reconnect`/`connectAll`, so a broken server does not delay every request.
   */
  async ensureConnected(): Promise<void> {
    const pending = this.getStates().filter((state) => state.status === 'disconnected' && !state.config.disabled);
    if (pending.length === 0) {
      return;
    }
    await Promise.all(pending.map((state) => this.connectServer(state.config.name).catch(() => undefined)));
  }

  /** Resources of one server or of all connected servers (connects on demand). */
  async listResources(server?: string): Promise<McpResourceInfo[]> {
    if (server) {
      const state = await this._ensureServerConnected(server);
      if (state.status !== 'connected') {
        throw new Error(`MCP server '${state.config.name}' is not connected${state.error ? `: ${state.error}` : ''}.`);
      }
      return state.resources;
    }
    await this.ensureConnected();
    return this.getAllResources();
  }

  async connectServer(name: string): Promise<McpServerState> {
    const state = this._findServerState(name);
    if (!state) {
      throw new Error(`Unknown MCP server '${name}'.`);
    }
    const inFlight = this.connecting.get(state.config.name);
    if (inFlight) {
      return inFlight;
    }
    const attempt = this._connect(state).finally(() => this.connecting.delete(state.config.name));
    this.connecting.set(state.config.name, attempt);
    return attempt;
  }

  private async _connect(state: McpServerState): Promise<McpServerState> {
    if (state.config.disabled) {
      state.status = 'disabled';
      return state;
    }
    if (!this.trustProject && state.config.type === 'stdio' && (state.config.scope === 'project' || state.config.scope === 'local')) {
      state.status = 'untrusted';
      state.error = 'Project stdio MCP server skipped until project is trusted.';
      return state;
    }

    const existing = this.connections.get(state.config.name);
    if (existing && existing.isAlive() && state.status === 'connected') {
      return state;
    }
    if (existing) {
      this.connections.delete(state.config.name);
      await existing.close().catch(() => undefined);
    }

    const conn: McpConnection = state.config.type === 'stdio'
      ? new StdioMcpConnection(state.config, this.cwd)
      : new HttpMcpConnection(state.config, this.oauthProvider);
    if (conn instanceof StdioMcpConnection) {
      conn.onListChanged = () => {
        void this.refreshServer(state.config.name).catch(() => undefined);
      };
    }

    try {
      const { serverInfo } = await conn.initialize();
      this.connections.set(state.config.name, conn);

      const toolsRes = await conn.request('tools/list', {}).catch(() => ({ tools: [] })) as { tools?: Array<Record<string, unknown>> } | undefined;
      const resourcesRes = await conn.request('resources/list', {}).catch(() => ({ resources: [] })) as { resources?: Array<Record<string, unknown>> } | undefined;
      const promptsRes = await conn.request('prompts/list', {}).catch(() => ({ prompts: [] })) as { prompts?: Array<Record<string, unknown>> } | undefined;

      const tools: McpToolInfo[] = (Array.isArray(toolsRes?.tools) ? toolsRes!.tools : [])
        .filter((t) => t && typeof t.name === 'string' && t.name.trim())
        .map((t) => ({
          server: state.config.name,
          name: String(t.name).trim(),
          qualifiedName: toMcpQualifiedToolName(state.config.name, String(t.name).trim()),
          description: typeof t.description === 'string' ? t.description.trim() : undefined,
          inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema as Record<string, unknown> : undefined,
        }));

      const resources: McpResourceInfo[] = (Array.isArray(resourcesRes?.resources) ? resourcesRes!.resources : [])
        .filter((r) => r && typeof r.uri === 'string' && r.uri.trim())
        .map((r) => ({
          server: state.config.name,
          uri: String(r.uri).trim(),
          name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : String(r.uri).trim(),
          description: typeof r.description === 'string' ? r.description.trim() : undefined,
          mimeType: typeof r.mimeType === 'string' ? r.mimeType.trim() : undefined,
        }));

      const prompts: McpPromptInfo[] = (Array.isArray(promptsRes?.prompts) ? promptsRes!.prompts : [])
        .filter((p) => p && typeof p.name === 'string' && p.name.trim())
        .map((p) => ({
          server: state.config.name,
          name: String(p.name).trim(),
          description: typeof p.description === 'string' ? p.description.trim() : undefined,
          arguments: Array.isArray(p.arguments)
            ? (p.arguments as Array<Record<string, unknown>>)
              .filter((a) => a && typeof a.name === 'string')
              .map((a) => ({
                name: String(a.name),
                description: typeof a.description === 'string' ? a.description : undefined,
                required: a.required === true,
              }))
            : undefined,
        }));

      const nextState: McpServerState = {
        config: state.config,
        status: 'connected',
        serverInfo,
        tools,
        resources,
        prompts,
      };
      this.states.set(state.config.name, nextState);
      return nextState;
    } catch (error) {
      await conn.close().catch(() => undefined);
      const message = (error as Error).message || String(error);
      this.log(`[mcp] ${state.config.name}: ${message}`);
      const nextState: McpServerState = {
        config: state.config,
        status: 'error',
        error: message,
        tools: [],
        resources: [],
        prompts: [],
      };
      this.states.set(state.config.name, nextState);
      return nextState;
    }
  }

  /** Re-reads tools/resources/prompts of a connected server (after a list_changed notification). */
  async refreshServer(name: string): Promise<McpServerState | undefined> {
    const state = this._findServerState(name);
    const conn = state ? this.connections.get(state.config.name) : undefined;
    if (!state || !conn || !conn.isAlive() || state.status !== 'connected') {
      return state;
    }
    const toolsRes = await conn.request('tools/list', {}).catch(() => undefined) as { tools?: Array<Record<string, unknown>> } | undefined;
    if (Array.isArray(toolsRes?.tools)) {
      state.tools = toolsRes!.tools
        .filter((t) => t && typeof t.name === 'string' && String(t.name).trim())
        .map((t) => ({
          server: state.config.name,
          name: String(t.name).trim(),
          qualifiedName: toMcpQualifiedToolName(state.config.name, String(t.name).trim()),
          description: typeof t.description === 'string' ? t.description.trim() : undefined,
          inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema as Record<string, unknown> : undefined,
        }));
    }
    const resourcesRes = await conn.request('resources/list', {}).catch(() => undefined) as { resources?: Array<Record<string, unknown>> } | undefined;
    if (Array.isArray(resourcesRes?.resources)) {
      state.resources = resourcesRes!.resources
        .filter((r) => r && typeof r.uri === 'string' && String(r.uri).trim())
        .map((r) => ({
          server: state.config.name,
          uri: String(r.uri).trim(),
          name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : String(r.uri).trim(),
          description: typeof r.description === 'string' ? r.description.trim() : undefined,
          mimeType: typeof r.mimeType === 'string' ? r.mimeType.trim() : undefined,
        }));
    }
    const promptsRes = await conn.request('prompts/list', {}).catch(() => undefined) as { prompts?: Array<Record<string, unknown>> } | undefined;
    if (Array.isArray(promptsRes?.prompts)) {
      state.prompts = promptsRes!.prompts
        .filter((p) => p && typeof p.name === 'string' && String(p.name).trim())
        .map((p) => ({
          server: state.config.name,
          name: String(p.name).trim(),
          description: typeof p.description === 'string' ? p.description.trim() : undefined,
          arguments: Array.isArray(p.arguments)
            ? (p.arguments as Array<Record<string, unknown>>)
              .filter((a) => a && typeof a.name === 'string')
              .map((a) => ({
                name: String(a.name),
                description: typeof a.description === 'string' ? a.description : undefined,
                required: a.required === true,
              }))
            : undefined,
        }));
    }
    return state;
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
    const state = await this._ensureServerConnected(serverName);
    const conn = this.connections.get(state.config.name);
    if (!conn) {
      throw new Error(`MCP server '${state.config.name}' is not connected${state.error ? `: ${state.error}` : ''}.`);
    }
    const resolvedTool = state.tools.find((t) => t.name === toolName || sanitizeMcpSegment(t.name) === sanitizeMcpSegment(toolName));
    const actualToolName = resolvedTool ? resolvedTool.name : toolName;
    const raw = await conn.request('tools/call', {
      name: actualToolName,
      arguments: args,
    }) as Record<string, unknown> | undefined;

    const isError = raw?.isError === true;
    const content = formatMcpContent(raw?.content ?? raw);
    return { content, isError, raw };
  }

  async readResource(serverName: string, uri: string): Promise<string> {
    const state = await this._ensureServerConnected(serverName);
    const conn = this.connections.get(state.config.name);
    if (!conn) {
      throw new Error(`MCP server '${state.config.name}' is not connected${state.error ? `: ${state.error}` : ''}.`);
    }
    const raw = await conn.request('resources/read', { uri }) as { contents?: Array<Record<string, unknown>> } | undefined;
    const contents = Array.isArray(raw?.contents) ? raw!.contents : [];
    if (contents.length === 0) {
      return formatMcpContent(raw);
    }
    return contents.map((item) => {
      if (typeof item.text === 'string') return item.text;
      if (typeof item.blob === 'string') return `[Binary resource ${item.uri || uri} (${item.mimeType || 'application/octet-stream'}), ${item.blob.length} base64 chars]`;
      return JSON.stringify(item);
    }).join('\n\n');
  }

  async getPrompt(serverName: string, promptName: string, args: Record<string, string> = {}): Promise<string> {
    const state = await this._ensureServerConnected(serverName);
    const conn = this.connections.get(state.config.name);
    if (!conn) {
      throw new Error(`MCP server '${state.config.name}' is not connected${state.error ? `: ${state.error}` : ''}.`);
    }
    const raw = await conn.request('prompts/get', { name: promptName, arguments: args }) as {
      description?: string;
      messages?: Array<{ role?: string; content?: unknown }>;
    } | undefined;
    const messages = Array.isArray(raw?.messages) ? raw!.messages : [];
    if (messages.length === 0) {
      return formatMcpContent(raw);
    }
    return messages.map((m) => formatMcpContent(m.content)).join('\n\n');
  }

  async closeAll(): Promise<void> {
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(conns.map((c) => c.close().catch(() => undefined)));
    for (const [name, state] of this.states.entries()) {
      if (state.status === 'connected') {
        this.states.set(name, { ...state, status: 'disconnected' });
      }
    }
  }

  /**
   * Formats connected MCP servers, tools, and resources for the agent system prompt.
   * Caps total length so large MCP catalogs (e.g. 100+ tools) never crowd out the user's task.
   */
  formatSystemPromptSection(maxChars = 10_000): string {
    const connected = this.getStates().filter((s) => s.status === 'connected' && (s.tools.length > 0 || s.resources.length > 0));
    if (connected.length === 0) {
      return '';
    }
    const hardLimit = Math.max(1500, maxChars);
    const detailBudget = Math.floor(hardLimit * 0.78);
    const lines: string[] = [
      '# Connected MCP Servers (Model Context Protocol)',
      'You can call MCP tools with `<use_mcp_tool>` (or directly via `<mcp__server__tool>`) and read MCP resources with `<access_mcp_resource>`.',
    ];
    let usedChars = lines.join('\n').length;

    for (const state of connected) {
      const serverHeader = `\n## MCP Server: ${state.config.name} (${state.config.type})`;
      if (usedChars + serverHeader.length > hardLimit - 120) {
        lines.push(`\n[Additional MCP server '${state.config.name}' (${state.tools.length} tools) omitted to preserve task context budget.]`);
        break;
      }
      lines.push(serverHeader);
      usedChars += serverHeader.length + 1;

      if (state.tools.length > 0) {
        lines.push('Tools:');
        usedChars += 7;
        const compactRemaining: string[] = [];
        for (const tool of state.tools) {
          if (usedChars >= detailBudget) {
            compactRemaining.push(tool.name);
            continue;
          }
          const schemaProps = tool.inputSchema && typeof tool.inputSchema.properties === 'object' && tool.inputSchema.properties
            ? Object.keys(tool.inputSchema.properties as Record<string, unknown>)
            : [];
          const required = Array.isArray(tool.inputSchema?.required)
            ? (tool.inputSchema!.required as string[])
            : [];
          const shownProps = schemaProps.slice(0, 8);
          const extraProps = schemaProps.length > 8 ? `, +${schemaProps.length - 8} more` : '';
          const paramsDesc = shownProps.length > 0
            ? ` (params: ${shownProps.map((p) => required.includes(p) ? `${p}*` : p).join(', ')}${extraProps})`
            : '';
          const cleanDesc = tool.description
            ? tool.description.replace(/\s+/g, ' ').trim()
            : '';
          const shortDesc = cleanDesc.length > 120 ? `${cleanDesc.slice(0, 117)}…` : cleanDesc;
          const line = `- ${tool.name} [${tool.qualifiedName}]${paramsDesc}${shortDesc ? `: ${shortDesc}` : ''}`;
          if (usedChars + line.length + 1 > detailBudget) {
            compactRemaining.push(tool.name);
            continue;
          }
          lines.push(line);
          usedChars += line.length + 1;
        }
        if (compactRemaining.length > 0) {
          const remainingBudget = Math.max(120, hardLimit - usedChars - 120);
          let summary = `Other tools on ${state.config.name} (${compactRemaining.length}): ${compactRemaining.join(', ')}`;
          if (summary.length > remainingBudget) {
            summary = `${summary.slice(0, Math.max(80, remainingBudget - 40))}… (${compactRemaining.length} total)`;
          }
          lines.push(summary);
          usedChars += summary.length + 1;
        }
      }

      if (state.resources.length > 0 && usedChars < hardLimit - 160) {
        lines.push('Resources:');
        usedChars += 11;
        let omittedResources = 0;
        for (const res of state.resources) {
          const cleanDesc = res.description ? res.description.replace(/\s+/g, ' ').trim() : '';
          const shortDesc = cleanDesc.length > 100 ? `${cleanDesc.slice(0, 97)}…` : cleanDesc;
          const line = `- ${res.uri} (${res.name})${shortDesc ? `: ${shortDesc}` : ''}`;
          if (usedChars + line.length + 1 > hardLimit - 80) {
            omittedResources += 1;
            continue;
          }
          lines.push(line);
          usedChars += line.length + 1;
        }
        if (omittedResources > 0) {
          const note = `[+${omittedResources} more resource(s); call <list_mcp_resources> to view all]`;
          lines.push(note);
          usedChars += note.length + 1;
        }
      }
    }
    return lines.join('\n');
  }

  private _findServerState(nameOrSanitized: string): McpServerState | undefined {
    const direct = this.states.get(nameOrSanitized);
    if (direct) return direct;
    const sanitized = sanitizeMcpSegment(nameOrSanitized);
    for (const state of this.states.values()) {
      if (sanitizeMcpSegment(state.config.name) === sanitized) {
        return state;
      }
    }
    return undefined;
  }

  private async _ensureServerConnected(name: string): Promise<McpServerState> {
    const state = this._findServerState(name);
    if (!state) {
      throw new Error(`Unknown MCP server '${name}'. Configured servers: ${[...this.states.keys()].join(', ') || 'none'}`);
    }
    const conn = this.connections.get(state.config.name);
    if (state.status === 'connected' && conn?.isAlive()) {
      return state;
    }
    return this.connectServer(state.config.name);
  }
}

function formatMcpContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (!item || typeof item !== 'object') return String(item);
      const obj = item as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.text === 'string') {
        return obj.text;
      }
      if (obj.type === 'resource' && obj.resource && typeof obj.resource === 'object') {
        const res = obj.resource as Record<string, unknown>;
        if (typeof res.text === 'string') return res.text;
      }
      if (obj.type === 'image') {
        return `[MCP Image: ${obj.mimeType || 'image/png'}]`;
      }
      return JSON.stringify(obj);
    }).join('\n');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    return JSON.stringify(obj, null, 2);
  }
  return String(content ?? '');
}
