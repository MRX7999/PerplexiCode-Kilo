// Counts how many Perplexity threads one agent task opens.
// Real PerplexityTransport + AgentTask, faked Perplexity client (no network):
// Architect plans, switches to Code, reads 14 files of ~6 000 chars, switches to Debug,
// reads 4 more, finishes. Multi-model routing: architect / code / debug on different models.
// Run: npm run bench:threads
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentTask } from '../src/agent/task';
import { PerplexityTransport } from '../src/agent/transport';
import { RotationEngine } from '../src/api/rotationEngine';
import { NodeAgentHost } from '../src/core/nodeHost';

(async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-threads-')));
  const files = Array.from({ length: 18 }, (_, i) => `src/m${i}.ts`);
  fs.mkdirSync(path.join(dir, 'src'));
  for (const [i, f] of files.entries()) {
    fs.writeFileSync(path.join(dir, f), Array.from({ length: 110 }, (_, l) => `export const m${i}_${l} = compute(${l}, "${'x'.repeat(30)}");`).join('\n'));
  }
  const replies = [
    '<switch_mode><mode_slug>code</mode_slug><reason>plan done</reason></switch_mode>',
    ...files.slice(0, 14).map((f) => `<read_file><path>${f}</path></read_file>`),
    '<switch_mode><mode_slug>debug</mode_slug><reason>check</reason></switch_mode>',
    ...files.slice(14).map((f) => `<read_file><path>${f}</path></read_file>`),
    '<attempt_completion><result>done</result></attempt_completion>',
  ];
  const account = { id: 'acc', alias: 'acc', sessionToken: 't', csrfToken: 'c', status: 'active', queriestoday: 0, queriesTotalLifetime: 0, errorCount: 0, addedAt: new Date().toISOString(), capabilities: { plan: 'max' } };
  const accountManager = { getAccounts: () => [account], getAccountById: () => account, recordUsage: async () => undefined, recordError: async () => undefined, markRateLimited: async () => undefined, markExpired: async () => undefined, saveMetas: async () => undefined } as any;
  const calls: Array<{ followUp: boolean; chars: number; model: string }> = [];
  let n = 0;
  const rotation = new RotationEngine();
  (rotation as any).canSendRequest = () => true;
  (rotation as any).getMsUntilPoolSlot = () => 0;
  const transport = new PerplexityTransport(accountManager, rotation, { refreshAccount: async () => undefined, noteUsage: () => undefined } as any, () => ({
    streamQuery(query: string, model: string, cb: any, options?: any) {
      calls.push({ followUp: Boolean(options?.followUp), chars: query.length, model });
      const text = replies[n++] || '<attempt_completion><result>done</result></attempt_completion>';
      setImmediate(() => { cb.onChunk(text); cb.onDone(text, { backendUuid: `b${n}`, readWriteToken: 'rw', contextUuid: 'ctx' }); });
      return new AbortController();
    },
  }) as any, async () => undefined);
  const settings: any = {
    autoApprove: { enabled: true, read: true, readOutsideWorkspace: false, write: false, execute: false, modeSwitch: true, subtasks: false, todo: true, retry: false, mcp: false, web: false },
    allowedCommands: [], deniedCommands: [], maxRequests: 100, maxReadLines: 500, terminalOutputLines: 300, commandTimeoutSec: 30,
    maxPromptChars: 38500, contextStrategy: 'auto', webSearch: 'never', diffEnabled: true, includeFileListOnStart: false, language: 'en',
    customInstructions: '', modeInstructions: {}, repoMapEnabled: false, autoCompactThreshold: 0.8, autoCompactKeepSteps: 4,
    modelRouting: { enabled: true, roles: { architect: { modelId: 'gpt6_2_sol' }, code: { modelId: 'claude55sonnet' }, debug: { modelId: 'gpt6_2_sol' } } },
  };
  const task = new AgentTask({
    host: new NodeAgentHost(dir),
    provider: transport as any,
    getSettings: () => settings,
    getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
    getModelLabel: (id: string) => id,
    mode: 'architect',
    callbacks: { onMessage: () => undefined, onState: (o: any) => { if (o.status.state === 'waiting' && o.status.askId) { const id = o.status.askId; queueMicrotask(() => o.respond(id, { response: 'yes' })); } } } as any,
  });
  await task.start('Plan, then read every file under src/ and report what each module exports.');
  const threads = calls.filter((c) => !c.followUp).length;
  const sent = calls.reduce((a, c) => a + c.chars, 0);
  console.log(`requests: ${calls.length} · new Perplexity threads: ${threads} · chars sent: ${sent} · largest message: ${Math.max(...calls.map((c) => c.chars))}`);
  console.log(calls.map((c, i) => `${i + 1}${c.followUp ? '' : '*'}`).join(' '), ' (* = new thread)');
  if (process.argv.includes('--json')) console.log(JSON.stringify({ requests: calls.length, threads, sent, calls }));
  fs.rmSync(dir, { recursive: true, force: true });
})();
