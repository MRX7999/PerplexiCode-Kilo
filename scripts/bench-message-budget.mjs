// Bundles scripts/bench-message-budget.ts with esbuild and runs it.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcode-bench-'));
const outfile = path.join(outDir, 'bench.cjs');
await build({
  entryPoints: [path.join(root, 'scripts', 'bench-message-budget.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile,
  external: ['vscode', 'puppeteer-core', 'sql.js'],
  logLevel: 'error',
});
const run = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit', cwd: root });
fs.rmSync(outDir, { recursive: true, force: true });
process.exit(run.status ?? 1);
