import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { AgentHost, CommandResult, LspQueryRequest, spawnShellCommand } from '../agent/tools';
import { LspManager } from './lsp';
import { isWindows } from './platform';
import { renameWithRetry } from './winCore';

/** AgentHost for plain Node (CLI, CI, SSH sessions on a VPS). No editor required. */
export class NodeAgentHost implements AgentHost {
  private rg?: string | null;
  private lsp?: LspManager;

  constructor(
    readonly cwd: string,
    private readonly env: Record<string, string> = {},
    private readonly home?: string,
    private readonly trustProjectLsp?: boolean
  ) {}

  async readFile(absPath: string): Promise<string> {
    return fs.promises.readFile(absPath, 'utf8');
  }

  async writeFile(absPath: string, content: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    // Write to a temp file and rename, so a crash never leaves a half-written source file.
    const tmp = `${absPath}.pcode-${process.pid}.tmp`;
    let mode: number | undefined;
    try {
      mode = (await fs.promises.stat(absPath)).mode;
    } catch {
      mode = undefined;
    }
    await fs.promises.writeFile(tmp, content, 'utf8');
    if (mode !== undefined) {
      await fs.promises.chmod(tmp, mode & 0o7777).catch(() => undefined);
    }
    try {
      // 4.5: on Windows an editor, the indexer or antivirus can hold the target for a moment (EPERM/EBUSY).
      await renameWithRetry(tmp, absPath);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async deleteFile(absPath: string): Promise<void> {
    await fs.promises.rm(absPath, { force: true });
  }

  runCommand(command: string, cwd: string, options: { signal: AbortSignal; timeoutMs: number; onOutput?: (chunk: string) => void }): Promise<CommandResult> {
    return spawnShellCommand(command, cwd, { ...options, env: { ...process.env, ...this.env, PERPLEXICODE: '1', CI: process.env.CI || '' } });
  }

  async lspQuery(request: LspQueryRequest): Promise<string> {
    if (!this.lsp) {
      this.lsp = new LspManager(this.cwd, { homeDir: this.home, trustProject: this.trustProjectLsp });
    }
    return this.lsp.query(request);
  }

  async dispose(): Promise<void> {
    if (this.lsp) {
      await this.lsp.closeAll();
      this.lsp = undefined;
    }
  }

  ripgrepPath(): string | undefined {
    if (this.rg === undefined) {
      try {
        if (isWindows()) {
          // 4.5: `where` lists every match; prefer a real executable over a `.cmd`/`.ps1` shim that
          // spawn() cannot start without a shell (EINVAL since Node 18.20.2 / 20.12.2).
          const found = cp.execFileSync('where', ['rg'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
            .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          this.rg = found.find((entry) => /\.(exe|com)$/i.test(entry)) || null;
        } else {
          this.rg = cp.execSync('command -v rg', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: '/bin/sh' }).split(/\r?\n/)[0].trim() || null;
        }
      } catch {
        this.rg = null;
      }
    }
    return this.rg || undefined;
  }
}
