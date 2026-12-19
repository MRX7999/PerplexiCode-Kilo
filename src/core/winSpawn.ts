import * as fs from 'fs';
import * as path from 'path';
import { currentPlatform, isWindows } from './platform';

export function mergeSpawnEnv(base: NodeJS.ProcessEnv, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!isWindows()) return { ...base, ...overrides };
  // Node sorts duplicate keys before passing them to Windows. Keep just the last spelling/value.
  const entries = new Map<string, [string, string | undefined]>();
  for (const env of [base, overrides]) {
    for (const [name, value] of Object.entries(env)) entries.set(name.toUpperCase(), [name, value]);
  }
  return Object.fromEntries(entries.values());
}

export function winEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Windows: `npx`, `npm`, `pnpm`, `yarn`, `bunx` and friends are `.cmd` shims that `spawn` can't start
 * directly (ENOENT). Resolve the shim through PATH/PATHEXT so configs copied from Claude Code docs work
 * without wrapping the command in `cmd /c`. Returns the command, args and whether a shell is required.
 */
export function resolveSpawnTarget(command: string, args: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform = currentPlatform(), cwd = process.cwd()): { command: string; args: string[]; shell: boolean } {
  if (platform !== 'win32') {
    return { command, args, shell: false };
  }
  let resolved = command;
  const hasDir = /[\\/]/.test(command);
  const extname = path.win32.extname(command);
  if (!hasDir || !extname) {
    const dirs = hasDir ? [cwd] : (winEnv(env, 'PATH') || '').split(';').map((dir) => dir.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
    const exts = extname ? [''] : (winEnv(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((ext) => ext.trim()).filter(Boolean);
    outer: for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.resolve(cwd, dir, command + ext);
        try {
          if (!fs.statSync(candidate).isFile()) continue;
        } catch {
          // Missing or inaccessible PATH directory; keep searching.
          continue;
        }
        resolved = candidate;
        break outer;
      }
    }
  }
  const needsShell = /\.(cmd|bat)$/i.test(resolved);
  if (!needsShell) {
    return { command: resolved, args, shell: false };
  }
  // Batch wrappers forward %* to native tools. Double trailing slashes inside quotes
  // for the native argv parser. cmd.exe cannot safely quote embedded double quotes.
  const quote = (value: string) => {
    if (/["\r\n\0]/.test(value)) throw new Error('Windows batch arguments cannot contain quotes or line breaks. Use the executable directly.');
    return !value || /[\s&|<>^()%!]/.test(value) ? '"' + value.replace(/\\+$/, (tail) => tail + tail) + '"' : value;
  };
  return { command: quote(resolved), args: args.map(quote), shell: true };
}

/** Launch with shell:false and pass the returned env and windowsVerbatimArguments to spawn. */
export function windowsSpawnSpec(command: string, args: string[], env: NodeJS.ProcessEnv, cwd = process.cwd()) {
  const target = resolveSpawnTarget(command, args, env, currentPlatform(), cwd);
  if (!target.shell) return { command: target.command, args, env, windowsVerbatimArguments: false };
  // Use one explicit cmd /s /c string, not Node's shell:true argument join.
  // A single expansion pass yields literal percent signs even inside double quotes.
  let line = [target.command, ...target.args].join(' ');
  if (line.includes('%')) {
    env = mergeSpawnEnv(env, { PCODE_CMD_PERCENT: '%' });
    line = line.replace(/%/g, '%PCODE_CMD_PERCENT%');
  }
  command = process.env.ComSpec || 'cmd.exe';
  args = ['/d', '/v:off', '/s', '/c', '"' + line + '"'];
  return { command, args, env, windowsVerbatimArguments: true };
}
