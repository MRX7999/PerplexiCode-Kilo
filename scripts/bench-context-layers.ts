// Who takes the room in a Perplexity message: the harness and service files, or the task and code?
//
// Real PerplexityTransport + AgentTask, faked Perplexity client (no network). The project has a
// 14 000-character AGENTS.md and enough sources for a full repository map; the task is to read six
// files of ~12 000 characters. The fake model behaves like an obedient agent: it first reads the
// parts of AGENTS.md it was told to read, then every work file page by page, then finishes. It only
// knows what was sent into the current thread, so a new thread makes it start over.
//
// Two runs: an undisturbed thread, and one where Perplexity drops the thread halfway.
// Run: npm run bench:layers   (add --json for raw numbers)
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentTask } from '../src/agent/task';
import { PerplexityTransport } from '../src/agent/transport';
import { RotationEngine } from '../src/api/rotationEngine';
import { NodeAgentHost } from '../src/core/nodeHost';

const LIMIT = 40_000;
const AGENTS_CHARS = 14_000;
const WORK_FILES = 6;
const WORK_LINES = 300;

function agentsMd(): string {
  const parts: string[] = ['# Project rules', ''];
  let size = parts.join('\n').length;
  let n = 0;
  for (let s = 1; size < AGENTS_CHARS - 150; s += 1) {
    parts.push(`## Section ${s}`, '');
    size += `## Section ${s}`.length + 2;
    for (let l = 0; l < 10 && size < AGENTS_CHARS - 150; l += 1) {
      const line = `- RULE_${String(n++).padStart(3, '0')}: keep the code style of module ${s}, never touch generated files, document every public API change.`;
      parts.push(line);
      size += line.length + 1;
    }
    parts.push('');
    size += 1;
  }
  return parts.join('\n');
}

const workName = (f: number) => `src/work/file${f}.ts`;
const codeLine = (f: number, l: number) => `const w${f}_${String(l).padStart(3, '0')} = step(${l}, 'aaaaaa');`;

interface Sent {
  chars: number;
  followUp: boolean;
  rules: number;
  map: number;
  code: number;
  task: number;
  harness: number;
  action: string;
}

const TASK = 'Find why the invoice total is wrong. Read every file in src/work completely, then report.';

function measure(query: string): Omit<Sent, 'followUp' | 'action'> {
  let rules = 0;
  let code = 0;
  for (const line of query.split('\n')) {
    if (/RULE_\d{3}:/.test(line)) rules += line.length + 1;
    else if (/const w\d_\d{3} = /.test(line)) code += line.length + 1;
  }
  // The map may be cut before </repo_map>, so count up to whichever end comes first.
  const map = (/<repo_map>[\s\S]*?(?:<\/repo_map>|\[\.\.\. repository map cut[^\]]*\])/.exec(query)?.[0].length || 0)
    + (/# Current Workspace Directory \([^\n]*\) Files\n[\s\S]*?(?=<\/environment_details>)/.exec(query)?.[0].length || 0);
  const task = query.includes(TASK) ? TASK.length : 0;
  return { chars: query.length, rules, map, code, task, harness: query.length - rules - map - code - task };
}

async function run(dropThread: boolean) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-layers-')));
  const rulesText = agentsMd();
  const ruleTotal = (rulesText.match(/RULE_\d{3}:/g) || []).length;
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), rulesText);
  fs.mkdirSync(path.join(dir, 'src', 'work'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true });
  for (let i = 0; i < 90; i += 1) {
    fs.writeFileSync(path.join(dir, 'src', 'lib', `module${i}.ts`), Array.from({ length: 6 }, (_, k) => `export function lib${i}Part${k}(input: string, count: number): string {\n  return input.repeat(count);\n}`).join('\n'));
  }
  for (let f = 0; f < WORK_FILES; f += 1) {
    fs.writeFileSync(path.join(dir, workName(f)), Array.from({ length: WORK_LINES }, (_, l) => codeLine(f, l)).join('\n'));
  }

  // What the model can see: everything sent into the current thread.
  let ruleSeen = new Set<string>();
  let codeSeen = new Set<string>();
  const everCode = new Set<string>();
  const sent: Sent[] = [];
  let broken = false;
  const decide = (query: string, followUp: boolean): string => {
    if (!followUp) {
      ruleSeen = new Set();
      codeSeen = new Set();
    }
    for (const m of query.matchAll(/RULE_(\d{3}):/g)) ruleSeen.add(m[1]);
    for (const m of query.matchAll(/const w(\d)_(\d{3}) = /g)) {
      codeSeen.add(`${m[1]}_${m[2]}`);
      everCode.add(`${m[1]}_${m[2]}`);
    }
    if (/Reply with one word: READY/.test(query)) return 'READY';
    if (ruleSeen.size < ruleTotal) {
      const first = Array.from({ length: ruleTotal }, (_, i) => String(i).padStart(3, '0')).find((id) => !ruleSeen.has(id))!;
      const line = rulesText.split('\n').findIndex((l) => l.includes(`RULE_${first}:`)) + 1;
      return `<read_file><path>AGENTS.md</path><start_line>${line}</start_line></read_file>`;
    }
    for (let f = 0; f < WORK_FILES; f += 1) {
      for (let l = 0; l < WORK_LINES; l += 1) {
        // A summary may still carry the finding; only re-read what this task never saw.
        if (!codeSeen.has(`${f}_${String(l).padStart(3, '0')}`) && !everCode.has(`${f}_${String(l).padStart(3, '0')}`)) {
          return `<read_file><path>${workName(f)}</path>${l > 0 ? `<start_line>${l + 1}</start_line>` : ''}</read_file>`;
        }
      }
    }
    return '<attempt_completion><result>done</result></attempt_completion>';
  };

  const account = { id: 'acc', alias: 'acc', sessionToken: 't', csrfToken: 'c', status: 'active', queriestoday: 0, queriesTotalLifetime: 0, errorCount: 0, addedAt: new Date().toISOString(), capabilities: { plan: 'max' } };
  const accountManager = { getAccounts: () => [account], getAccountById: () => account, recordUsage: async () => undefined, recordError: async () => undefined, markRateLimited: async () => undefined, markExpired: async () => undefined, saveMetas: async () => undefined } as any;
  const rotation = new RotationEngine();
  (rotation as any).canSendRequest = () => true;
  (rotation as any).getMsUntilPoolSlot = () => 0;
  (rotation as any).getMsUntilAccountSlot = () => 0;
  let n = 0;
  const transport = new PerplexityTransport(accountManager, rotation, { refreshAccount: async () => undefined, noteUsage: () => undefined } as any, () => ({
    streamQuery(query: string, _model: string, cb: any, options?: any) {
      const followUp = Boolean(options?.followUp);
      // Halfway through the work, not after a fixed number of requests: versions need different numbers.
      if (dropThread && !broken && followUp && everCode.size >= (WORK_FILES * WORK_LINES) / 2) {
        broken = true;
        setImmediate(() => cb.onError(new Error('thread not found')));
        return new AbortController();
      }
      const text = decide(query, followUp);
      if (process.env.BENCH_DUMP) fs.writeFileSync(path.join(process.env.BENCH_DUMP, `${dropThread ? 'b' : 'a'}-${String(sent.length + 1).padStart(2, '0')}.txt`), query);
      sent.push({ ...measure(query), followUp, action: /<path>([^<]+)</.exec(text)?.[1] || text.replace(/<|>.*/gs, '').slice(0, 20) });
      n += 1;
      setImmediate(() => { cb.onChunk(text); cb.onDone(text, { backendUuid: `b${n}`, readWriteToken: 'rw', contextUuid: 'ctx' }); });
      return new AbortController();
    },
  }) as any, async () => undefined);
  const settings: any = {
    autoApprove: { enabled: true, read: true, readOutsideWorkspace: false, write: false, execute: false, modeSwitch: true, subtasks: false, todo: true, retry: false, mcp: false, web: false },
    allowedCommands: [], deniedCommands: [], maxRequests: 200, maxReadLines: 500, terminalOutputLines: 300, commandTimeoutSec: 30,
    maxPromptChars: 38_500, contextStrategy: 'auto', webSearch: 'never', diffEnabled: true, includeFileListOnStart: true, language: 'en',
    customInstructions: '', modeInstructions: {}, repoMapEnabled: true, repoMapMaxChars: 6_000, autoCompactThreshold: 0.8, autoCompactKeepSteps: 4,
  };
  const task = new AgentTask({
    host: new NodeAgentHost(dir),
    provider: transport as any,
    getSettings: () => settings,
    getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
    getModelLabel: (id: string) => id,
    mode: 'code',
    callbacks: { onMessage: () => undefined, onState: (o: any) => { if (o.status.state === 'waiting' && o.status.askId) { const id = o.status.askId; queueMicrotask(() => o.respond(id, { response: 'yes' })); } } } as any,
  });
  await task.start(TASK);
  fs.rmSync(dir, { recursive: true, force: true });
  return { sent, rulesChars: rulesText.length, completed: task.status.state, codeSeen: everCode.size };
}

(async () => {
  const json: Record<string, unknown> = {};
  for (const [name, dropThread] of [['one thread', false], ['thread dropped by Perplexity halfway', true]] as const) {
    const { sent, rulesChars, completed, codeSeen } = await run(dropThread);
    const taskIdx = sent.findIndex((s) => s.task > 0);
    const first = sent[taskIdx];
    const service = sent.filter((s) => s.task === 0 && s.code === 0).length;
    const codeMsgs = sent.filter((s) => s.code > 0);
    const code = sent.reduce((a, s) => a + s.code, 0);
    const second = sent.map((s, i) => ({ s, i })).filter(({ s }) => s.task > 0)[1];
    console.log(`\n== ${name} ==`);
    console.log(`AGENTS.md ${rulesChars} chars · ${WORK_FILES} work files of ${WORK_LINES} lines · limit ${LIMIT} per message`);
    console.log(`message with the task: ${first.chars} chars = harness ${first.harness} + AGENTS.md ${first.rules} + project map ${first.map} + task ${first.task}; free for code ${LIMIT - first.chars}`);
    if (second) console.log(`message with the task after the drop: ${second.s.chars} chars = harness ${second.s.harness} + AGENTS.md ${second.s.rules} + project map ${second.s.map} + code ${second.s.code}`);
    console.log(`requests: ${sent.length} (service files: ${service}) · code per request: ${Math.round(code / Math.max(1, codeMsgs.length))} chars, ${Math.round(codeSeen / Math.max(1, codeMsgs.length))} lines · largest message: ${Math.max(...sent.map((s) => s.chars))} · finished: ${completed} (${codeSeen}/${WORK_FILES * WORK_LINES} lines read)`);
    console.log('  # | thread | chars | harness | AGENTS.md | map | code | next action');
    sent.forEach((s, i) => console.log(`${String(i + 1).padStart(3)} | ${s.followUp ? '  same' : '   new'} | ${String(s.chars).padStart(5)} | ${String(s.harness).padStart(7)} | ${String(s.rules).padStart(9)} | ${String(s.map).padStart(4)} | ${String(s.code).padStart(5)} | ${s.action}`));
    json[name] = { rulesChars, completed, requests: sent.length, service, sent };
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(json));
})();
