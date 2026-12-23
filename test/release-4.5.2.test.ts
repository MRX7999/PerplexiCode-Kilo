import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { AgentTask, TaskCallbacks } from '../src/agent/task';
import { PerplexityTransport, ThreadState } from '../src/agent/transport';
import type { AgentSettings, UiMessage } from '../src/agent/types';
import { RotationEngine } from '../src/api/rotationEngine';
import type { AccountSession, QueryRequestOptions, StreamCallbacks } from '../src/api/types';
import type { CapabilityFetcher } from '../src/api/capabilityFetcher';
import type { AccountManager } from '../src/storage/accountManager';
import { DEFAULT_THREAD_CONTEXT_CHARS, DEFAULT_THREAD_MAX_MESSAGES, resolveMessageBudget } from '../src/core/messageBudget';
import { NodeAgentHost } from '../src/core/nodeHost';

function account(id: string): AccountSession {
  return {
    id,
    alias: id,
    sessionToken: `tok-${id}`,
    csrfToken: `csrf-${id}`,
    status: 'active',
    queriestoday: 0,
    queriesTotalLifetime: 0,
    errorCount: 0,
    addedAt: new Date().toISOString(),
    capabilities: { plan: 'max' },
  } as AccountSession;
}

interface ClientCall {
  query: string;
  model: string;
  followUp?: unknown;
}

function makeTransport(replies: string[], calls: ClientCall[]): PerplexityTransport {
  const acc = account('acc-1');
  const accountManager = {
    getAccounts: () => [acc],
    getAccountById: () => acc,
    recordUsage: async () => undefined,
    recordError: async () => undefined,
    markRateLimited: async () => undefined,
    markExpired: async () => undefined,
    saveMetas: async () => undefined,
  } as unknown as AccountManager;
  const rotation = new RotationEngine();
  (rotation as unknown as { canSendRequest: () => boolean }).canSendRequest = () => true;
  let n = 0;
  return new PerplexityTransport(
    accountManager,
    rotation,
    { refreshAccount: async () => undefined, noteUsage: () => undefined } as unknown as CapabilityFetcher,
    () => ({
      streamQuery(query: string, model: string, callbacks: StreamCallbacks, options?: QueryRequestOptions) {
        calls.push({ query, model, followUp: options?.followUp });
        const text = replies[n++] || '<attempt_completion><result>done</result></attempt_completion>';
        setImmediate(() => {
          callbacks.onChunk(text);
          callbacks.onDone(text, { backendUuid: `backend-${n}`, readWriteToken: 'rw', contextUuid: 'ctx' } as never);
        });
        return new AbortController();
      },
    }) as never,
    async () => undefined
  );
}

function settings(overrides: Partial<AgentSettings> = {}): AgentSettings {
  return {
    autoApprove: { enabled: true, read: true, readOutsideWorkspace: false, write: false, execute: false, modeSwitch: true, subtasks: false, todo: true, retry: false, mcp: false, web: false },
    allowedCommands: [],
    deniedCommands: [],
    maxRequests: 100,
    maxReadLines: 500,
    terminalOutputLines: 300,
    commandTimeoutSec: 30,
    maxPromptChars: 38_500,
    contextStrategy: 'auto',
    webSearch: 'never',
    diffEnabled: true,
    includeFileListOnStart: false,
    language: 'en',
    customInstructions: '',
    modeInstructions: {},
    repoMapEnabled: false,
    autoCompactThreshold: 0.8,
    autoCompactKeepSteps: 4,
    modelRouting: {
      enabled: true,
      roles: { architect: { modelId: 'gpt6_2_sol' }, code: { modelId: 'claude55sonnet' }, debug: { modelId: 'gpt6_2_sol' } },
    },
    ...overrides,
  } as AgentSettings;
}

function autoRespond(seen: UiMessage[] = []): TaskCallbacks {
  const answered = new Set<string>();
  return {
    onMessage: (_owner, message) => {
      seen.push(message);
    },
    onState: (owner) => {
      const askId = owner.status.state === 'waiting' ? owner.status.askId : undefined;
      if (!askId || answered.has(askId)) return;
      answered.add(askId);
      queueMicrotask(() => owner.respond(askId, { response: 'yes' }));
    },
  };
}

function workspace(files: number): { dir: string; names: string[] } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pcode-452-')));
  fs.mkdirSync(path.join(dir, 'src'));
  const names = Array.from({ length: files }, (_, i) => `src/m${i}.ts`);
  for (const [i, name] of names.entries()) {
    fs.writeFileSync(path.join(dir, name), Array.from({ length: 110 }, (_, l) => `export const m${i}_${l} = compute(${l}, "${'x'.repeat(30)}");`).join('\n'));
  }
  return { dir, names };
}

function script(names: string[]): string[] {
  return [
    '<switch_mode><mode_slug>code</mode_slug><reason>plan done</reason></switch_mode>',
    ...names.slice(0, -4).map((f) => `<read_file><path>${f}</path></read_file>`),
    '<switch_mode><mode_slug>debug</mode_slug><reason>check</reason></switch_mode>',
    ...names.slice(-4).map((f) => `<read_file><path>${f}</path></read_file>`),
    '<attempt_completion><result>done</result></attempt_completion>',
  ];
}

/** First message after the 4.6.0 setup messages (agent instructions, rules, map) of the thread opened at `index`. */
function taskMessage(calls: ClientCall[], index: number): string {
  let i = index;
  while (calls[i].query.startsWith('[PerplexiCode setup ')) i += 1;
  return calls[i].query;
}

test('4.5.2: threadContextChars defaults to 200 000 and never drops below one message', () => {
  assert.equal(DEFAULT_THREAD_CONTEXT_CHARS, 200_000);
  assert.equal(resolveMessageBudget({ maxPromptChars: 38_500 }).threadContextChars, 200_000);
  assert.equal(resolveMessageBudget({ maxPromptChars: 38_500, threadContextChars: 1_000 }).threadContextChars, 40_000);
  assert.equal(resolveMessageBudget({ maxPromptChars: 38_500, threadContextChars: 500_000 }).threadContextChars, 500_000);
  assert.equal(DEFAULT_THREAD_MAX_MESSAGES, 100);
  assert.equal(resolveMessageBudget({ maxPromptChars: 38_500 }).threadMaxMessages, 100);
  assert.equal(resolveMessageBudget({ maxPromptChars: 38_500, threadMaxMessages: 1 }).threadMaxMessages, 2);
  assert.equal(resolveMessageBudget({ maxPromptChars: 38_500, threadMaxMessages: 5_000 }).threadMaxMessages, 1_000);
});

test('4.5.2: one task stays in one Perplexity thread across auto-compaction, model routing and mode switches', async () => {
  const { dir, names } = workspace(18);
  const calls: ClientCall[] = [];
  try {
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider: makeTransport(script(names), calls),
      getSettings: () => settings(),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: (id) => id,
      mode: 'architect',
      callbacks: autoRespond(),
    });
    await task.start('Plan, then read every file under src/ and report what each module exports.');
    assert.ok(calls.length >= 20, `requests: ${calls.length}`);
    const fresh = calls.filter((c) => !c.followUp).length;
    assert.equal(fresh, 1, `new threads: ${fresh} (${calls.map((c) => (c.followUp ? '.' : '*')).join('')})`);
    assert.ok(new Set(calls.map((c) => c.model)).size >= 2, 'routing really switched models inside the thread');
    for (const call of calls) assert.ok(call.query.length <= 40_000, `message of ${call.query.length} chars`);
    const brief = calls.find((c) => c.followUp && c.query.includes('[Mode switched to'));
    assert.ok(brief, 'the follow-up after a mode switch carries the new mode instructions');
    // 4.6.0: the brief carries what differs from the instructions already in the thread, not all of them.
    assert.match(brief!.query, /# Role\nYou are PerplexiCode, a highly skilled software engineer/, 'the brief names the role of the new mode');
    assert.match(brief!.query, /## execute_command\n/, 'the brief documents the tools Architect did not have');
    const thread = (task as unknown as { thread?: ThreadState }).thread;
    assert.ok(thread && (thread.contextChars || 0) > 100_000, `thread usage is tracked: ${thread?.contextChars}`);
    assert.equal(thread!.messages, calls.length, 'every request of the thread is counted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.2: at threadContextChars the task continues in a new thread from a summary', async () => {
  const { dir, names } = workspace(18);
  const calls: ClientCall[] = [];
  const seen: UiMessage[] = [];
  try {
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider: makeTransport(script(names), calls),
      getSettings: () => settings({ threadContextChars: 60_000 }),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: (id) => id,
      mode: 'architect',
      callbacks: autoRespond(seen),
    });
    await task.start('Plan, then read every file under src/ and report what each module exports.');
    const freshIdx = calls.map((c, i) => (c.followUp ? -1 : i)).filter((i) => i >= 0);
    const pattern = calls.map((c) => (c.followUp ? '.' : '*')).join('');
    // ~180k of content with a 60k thread: a handful of threads, each serving several requests.
    assert.ok(freshIdx.length >= 2 && freshIdx.length <= calls.length / 2, `threads: ${freshIdx.length} (${pattern})`);
    assert.ok(!pattern.includes('**'), `no thread is used for a single request only (${pattern})`);
    assert.ok(seen.some((m) => m.type === 'info' && /Continuing in a new thread/.test(m.text || '')), 'the rotation is announced');
    assert.match(taskMessage(calls, freshIdx[1]), /compacted_context/, 'the new thread starts from the structured summary');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.2: at threadMaxMessages the task continues in a new thread', async () => {
  const { dir, names } = workspace(18);
  const calls: ClientCall[] = [];
  const seen: UiMessage[] = [];
  try {
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider: makeTransport(script(names), calls),
      getSettings: () => settings({ threadMaxMessages: 8 }),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: (id) => id,
      mode: 'architect',
      callbacks: autoRespond(seen),
    });
    await task.start('Plan, then read every file under src/ and report what each module exports.');
    const freshIdx = calls.map((c, i) => (c.followUp ? -1 : i)).filter((i) => i >= 0);
    const pattern = calls.map((c) => (c.followUp ? '.' : '*')).join('');
    assert.equal(freshIdx[0], 0, pattern);
    assert.equal(freshIdx[1], 8, `the first thread takes exactly 8 messages (${pattern})`);
    for (let i = 1; i < freshIdx.length; i++) assert.ok(freshIdx[i] - freshIdx[i - 1] <= 8, pattern);
    assert.ok(seen.some((m) => m.type === 'info' && /8 of 8 messages/.test(m.text || '')), 'the rotation names the message limit');
    assert.match(taskMessage(calls, 8), /compacted_context/, 'the new thread starts from the structured summary');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.2: contextStrategy "full" still sends self-contained prompts', async () => {
  const { dir, names } = workspace(6);
  const calls: ClientCall[] = [];
  try {
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider: makeTransport(names.slice(0, 3).map((f) => `<read_file><path>${f}</path></read_file>`), calls),
      getSettings: () => settings({ contextStrategy: 'full', modelRouting: undefined }),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: (id) => id,
      mode: 'code',
      callbacks: autoRespond(),
    });
    await task.start('Read three files.');
    assert.ok(calls.length >= 4);
    assert.ok(calls.every((c) => !c.followUp));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.2: settings, version and docs are aligned', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  assert.match(pkg.version, /^4\.(5\.([2-9]|\d{2,})|([6-9]|\d{2,})\.\d+)$/);
  assert.equal(pkg.contributes.configuration.properties['perplexicodeKilo.agent.threadContextChars'].default, 200_000);
  assert.match(fs.readFileSync(path.join(process.cwd(), 'CHANGELOG.md'), 'utf8'), /## \[4\.5\.2\]/);
  const readme = fs.readFileSync(path.join(process.cwd(), 'README.md'), 'utf8');
  assert.match(readme, /threadContextChars/);
  assert.match(readme, /PCODE_THREAD_CONTEXT_CHARS/);
  assert.equal(pkg.contributes.configuration.properties['perplexicodeKilo.agent.threadMaxMessages'].default, 100);
  assert.match(readme, /threadMaxMessages/);
  assert.match(readme, /PCODE_THREAD_MAX_MESSAGES/);
});
