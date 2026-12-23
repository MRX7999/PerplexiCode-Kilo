import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const outDir = path.join(process.cwd(), 'out', 'test');
mkdirSync(outDir, { recursive: true });

// Session journals of the tests go to a temporary home, not to the developer's ~/.perplexicode/sessions.
const home = mkdtempSync(path.join(os.tmpdir(), 'pcode-test-home-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
const env = { ...process.env, PERPLEXICODE_HOME: home };

const common = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  logLevel: 'warning',
};

const suites = [
  {
    entry: 'agent.test.ts',
    outfile: 'agent.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // settingsStore runs against a small `vscode` mock that rejects unregistered keys like the editor does.
    entry: 'settings.test.ts',
    outfile: 'settings.test.cjs',
    options: { alias: { vscode: path.join(process.cwd(), 'test', 'mocks', 'vscode-settings.ts') } },
  },
  {
    // 3.0 headless core + CLI: real files, real sh hooks, mock OpenAI server, spawns out/cli.js.
    entry: 'core.test.ts',
    outfile: 'core.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 3.3 MCP client (stdio + HTTP test servers), compute-mode CLI flags, new tools; reuses out/cli.js built above.
    entry: 'mcp.test.ts',
    outfile: 'mcp.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    entry: 'mcp-catalog.test.ts',
    outfile: 'mcp-catalog.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    entry: 'mcp-credentials.test.ts',
    outfile: 'mcp-credentials.test.cjs',
    options: {},
  },
  {
    // 3.5 transport hardening, safe resume, task banners, route visibility, SSRF, shell parser, SHA256 installers, redacted diagnostics, protected configs.
    entry: 'release-3.5.test.ts',
    outfile: 'release-3.5.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 3.6 IDE post-edit diagnostics, structural @repo map, context inspector, threshold auto-compaction, 24-task benchmark, jittered backoff & per-account RPM.
    entry: 'release-3.6.test.ts',
    outfile: 'release-3.6.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 3.7 git worktree isolation, result card Apply/Discard/Conflict, parallel Orchestrator subagents, WorktreeCreate/WorktreeRemove hooks, and pcode -p CI exit codes.
    entry: 'release-3.7.test.ts',
    outfile: 'release-3.7.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 3.8 MCP OAuth + PKCE loopback & SecretStorage/keychain, /server:skill prompts in REPL, MCP argument permission rules, and cross-model review.
    entry: 'release-3.8.test.ts',
    outfile: 'release-3.8.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.0 pcode serve (Unix socket + WebSocket + local sessions), lsp tool (.lsp.json + IDE), REPL (!cmd, /rewind, timer), canary workflow, SHA-256 catalog updater, Cmd/Ctrl+I quick-edit.
    entry: 'release-4.0.test.ts',
    outfile: 'release-4.0.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.1 Auto Skill: ClawHub / skills.sh / GitHub sources, scan, lock file, find_skill / install_skill, pcode skills install.
    entry: 'release-4.1.test.ts',
    outfile: 'release-4.1.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.2 Full Auto: no approvals, guardrails refused instead of asked, self-answered questions, automatic skills.
    entry: 'release-4.2.test.ts',
    outfile: 'release-4.2.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.3 Bug fixes & Experimental Project Mode: single-thread context, MCP/system budget cap, Windows paths/queueing, Auto Skill fallbacks, Perplexity Project Space & file sync.
    entry: 'release-4.3.test.ts',
    outfile: 'release-4.3.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.4 Multi-Model Action Routing (Multi-Agent Model Matrix): presets, rule parsing, precedence, settings layering, live AgentTask mode handoff, CLI flags.
    entry: 'release-4.4.test.ts',
    outfile: 'release-4.4.test.cjs',
    prebuild: true,
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5 release: experimental Windows compatibility switch (default on, precedence), version and docs alignment, Windows CI job.
    entry: 'release-4.5.test.ts',
    outfile: 'release-4.5.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5 Windows parity (shell): execute_command shell selection, encoding, process tree, system prompt environment.
    entry: 'release-4.5-shell.test.ts',
    outfile: 'release-4.5-shell.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5 Windows parity (approval): command parsing and permission rules for cmd / PowerShell.
    entry: 'release-4.5-approval.test.ts',
    outfile: 'release-4.5-approval.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5 Windows parity (files): paths, CRLF/BOM-safe edits, repo map, project sync, task store.
    entry: 'release-4.5-files.test.ts',
    outfile: 'release-4.5-files.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5 Windows parity (core): headless core, CLI, hooks, worktrees, pcode serve, LSP.
    entry: 'release-4.5-core.test.ts',
    outfile: 'release-4.5-core.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5 Windows parity (mcp): MCP stdio spawn, OAuth storage, catalog, skill sources.
    entry: 'release-4.5-mcp.test.ts',
    outfile: 'release-4.5-mcp.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5 Windows parity (ide): extension host, login/cookies, webview, installers.
    entry: 'release-4.5-ide.test.ts',
    outfile: 'release-4.5-ide.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5.1 hotfix: 40 000-char Perplexity message limit, rules digest, read_file paging, context documents.
    entry: 'release-4.5.1.test.ts',
    outfile: 'release-4.5.1.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.5.2 hotfix: one Perplexity thread per task up to threadContextChars (200 000).
    entry: 'release-4.5.2.test.ts',
    outfile: 'release-4.5.2.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
  {
    // 4.6 context layers: harness, rules and project map in setup messages, the task in a message of its own; compaction keeps the task word for word.
    entry: 'release-4.6.0.test.ts',
    outfile: 'release-4.6.0.test.cjs',
    options: { external: ['vscode', 'puppeteer-core', 'sql.js'] },
  },
];

const only = process.argv[2];
let failed = false;
for (const suite of suites) {
  if (only && !suite.entry.startsWith(only)) continue;
  if (suite.prebuild && !process.env.SKIP_PREBUILD) {
    // The CLI e2e tests spawn out/cli.js, so build it from the current sources first.
    const built = spawnSync(process.execPath, ['esbuild.js'], { stdio: 'inherit' });
    if (built.status !== 0) {
      console.error('esbuild.js failed');
      process.exit(1);
    }
  }
  const outfile = path.join(outDir, suite.outfile);
  await build({ ...common, ...suite.options, entryPoints: [path.join(process.cwd(), 'test', suite.entry)], outfile });
  const result = spawnSync(process.execPath, [outfile], { stdio: 'inherit', env });
  if (result.status !== 0) {
    console.error(`${suite.entry} failed with exit code ${result.status}`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
