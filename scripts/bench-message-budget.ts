// Measures how big each Perplexity request gets on one scripted agent task:
// a ~17 000-character AGENTS.md, a 45 000-character pasted log, read_file of a
// 5 000-line file and of a 900-line file, then a shell command.
// Run: npm run bench:budget  (no network; the provider is faked).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentTask } from '../src/agent/task';
import { NodeAgentHost } from '../src/core/nodeHost';

function agentsMd(): string {
  const parts: string[] = ['# Project rules', '', 'RULE-HEAD: always run `npm test` before attempt_completion.', ''];
  for (let s = 1; s <= 12; s += 1) {
    parts.push(`## Section ${s}`, '');
    for (let l = 0; l < 11; l += 1) parts.push(`- Rule ${s}.${l}: keep the code style of module ${s}; never touch generated files under gen/${s}/ and document every public API change.`);
    parts.push('');
  }
  parts.push('RULE-TAIL: reply in English.');
  return parts.join('\n');
}
(async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-')));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), agentsMd());
  fs.writeFileSync(path.join(dir, 'huge.txt'), Array.from({ length: 5000 }, (_, i) => `row ${i} ${'q'.repeat(50)}`).join('\n'));
  fs.writeFileSync(path.join(dir, 'app.ts'), Array.from({ length: 900 }, (_, i) => `export const v${i} = compute(${i}, "${'k'.repeat(30)}");`).join('\n'));
  const calls: Array<{ full: number; follow?: number; sent: number; rules: boolean; tail: boolean; mid: boolean }> = [];
  const replies = ['<read_file><path>huge.txt</path></read_file>', '<read_file><path>app.ts</path></read_file>', '<execute_command><command>echo hi</command></execute_command>', '<attempt_completion><result>ok</result></attempt_completion>'];
  let i = 0;
  const task = new AgentTask({
    host: new NodeAgentHost(dir),
    provider: { async complete(req: any) {
      const sent = req.followUpPrompt && req.thread ? req.followUpPrompt : req.fullPrompt;
      calls.push({ full: req.fullPrompt.length, follow: req.followUpPrompt?.length, sent: sent.length, rules: req.fullPrompt.includes('RULE-TAIL') || req.fullPrompt.includes('Section 12'), tail: req.fullPrompt.includes('NEXT ASSISTANT RESPONSE'), mid: req.fullPrompt.includes('characters truncated') });
      const text = replies[i++] || '<attempt_completion><result>ok</result></attempt_completion>';
      req.onText?.(text, text);
      return { text, meta: { backendUuid: 't' }, thread: { accountId: 'a', lastBackendUuid: 't', modelId: 'm', searchMode: 'auto' }, accountAlias: 'a', modelLabel: 'm', citations: [], usedFollowUp: Boolean(req.followUpPrompt && req.thread), promptChars: sent.length };
    } } as any,
    getSettings: () => ({ autoApprove: { enabled: true, read: true, readOutsideWorkspace: false, write: false, execute: true, modeSwitch: false, subtasks: false, todo: true, retry: false, mcp: false, web: false }, allowedCommands: ['*'], deniedCommands: [], maxRequests: 10, maxReadLines: 500, terminalOutputLines: 300, commandTimeoutSec: 30, maxPromptChars: 60000, contextStrategy: 'auto', webSearch: 'never', diffEnabled: true, includeFileListOnStart: false, language: 'en', customInstructions: '', modeInstructions: {}, repoMapEnabled: false }) as any,
    getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
    getModelLabel: () => 'm',
    mode: 'code',
    callbacks: { onMessage: () => undefined, onState: (o: any) => { if (o.status.state === 'waiting' && o.status.askId) { const id = o.status.askId; queueMicrotask(() => o.respond(id, { response: 'yes' })); } } } as any,
  });
  await task.start(`Summarize huge.txt and app.ts.\n${'Pasted log line with details. '.repeat(1500)}`);
  const limit = 40_000;
  console.log(`AGENTS.md: ${agentsMd().length} chars; Perplexity message limit ~${limit}`);
  console.log('turn | full context | thread follow-up | sent | over limit | middle cut');
  calls.forEach((c, n) => console.log(`${n + 1} | ${c.full} | ${c.follow ?? '-'} | ${c.sent} | ${c.full > limit ? 'yes' : 'no'} | ${c.mid ? 'yes' : 'no'}`));
  if (process.argv.includes('--json')) console.log(JSON.stringify({ agents: agentsMd().length, calls }));
  fs.rmSync(dir, { recursive: true, force: true });
})();
