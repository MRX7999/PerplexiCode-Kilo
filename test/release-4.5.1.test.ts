import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { buildFollowUpPrompt } from '../src/agent/prompts';
import { AgentTask, CompletionProvider, TaskCallbacks } from '../src/agent/task';
import { readFileTool } from '../src/agent/tools';
import type { AgentSettings, UiMessage } from '../src/agent/types';
import { CONTEXT_DOCS_DIR, digestRules, documentizeToolResult, documentizeUserText } from '../src/core/contextDocuments';
import {
  cutHead,
  DEFAULT_MAX_PROMPT_CHARS,
  enforceMessageLimit,
  PERPLEXITY_MESSAGE_CHAR_LIMIT,
  resolveMessageBudget,
  truncateHead,
  withMessageBudget,
} from '../src/core/messageBudget';
import { NodeAgentHost } from '../src/core/nodeHost';

const LIMIT = PERPLEXITY_MESSAGE_CHAR_LIMIT;

function makeSettings(overrides: Partial<AgentSettings> = {}): AgentSettings {
  return {
    autoApprove: {
      enabled: true,
      read: true,
      readOutsideWorkspace: false,
      write: false,
      execute: false,
      modeSwitch: false,
      subtasks: false,
      todo: true,
      retry: false,
      mcp: false,
      web: false,
    },
    allowedCommands: [],
    deniedCommands: [],
    maxRequests: 10,
    maxReadLines: 500,
    terminalOutputLines: 300,
    commandTimeoutSec: 30,
    // The pre-4.5.1 default: larger than one Perplexity message.
    maxPromptChars: 60_000,
    contextStrategy: 'auto',
    webSearch: 'never',
    diffEnabled: true,
    includeFileListOnStart: false,
    language: 'en',
    customInstructions: '',
    modeInstructions: {},
    repoMapEnabled: false,
    ...overrides,
  };
}

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** A ~17 000-character AGENTS.md with 12 headed sections, like the one that broke real tasks. */
function bigAgentsMd(): string {
  const parts: string[] = ['# Project rules', '', 'RULE-HEAD: always run `npm test` before attempt_completion.', ''];
  for (let s = 1; s <= 12; s += 1) {
    parts.push(`## Section ${s}`, '');
    for (let l = 0; l < 11; l += 1) {
      parts.push(`- Rule ${s}.${l}: keep the code style of module ${s}; never touch generated files under gen/${s}/ and document every public API change.`);
    }
    parts.push('');
  }
  parts.push('RULE-TAIL: reply in English.');
  return parts.join('\n');
}

function autoRespond(): TaskCallbacks {
  const seen = new Map<string, UiMessage>();
  const answered = new Set<string>();
  return {
    onMessage: (_owner, message) => {
      seen.set(message.id, message);
    },
    onState: (owner) => {
      const askId = owner.status.state === 'waiting' ? owner.status.askId : undefined;
      if (!askId || answered.has(askId)) return;
      answered.add(askId);
      queueMicrotask(() => owner.respond(askId, { response: 'yes' }));
    },
  };
}

function scriptedProvider(replies: string[], calls: Array<{ full: string; followUp?: string }>): CompletionProvider {
  let i = 0;
  return {
    async complete(req) {
      calls.push({ full: req.fullPrompt, followUp: req.followUpPrompt });
      const text = replies[i++] || '<attempt_completion><result>Done</result></attempt_completion>';
      req.onText?.(text, text);
      return {
        text,
        meta: { backendUuid: 'thread-451' } as never,
        thread: { accountId: 'a', lastBackendUuid: 'thread-451', modelId: req.baseModelId, searchMode: 'auto' } as never,
        accountAlias: 'a',
        modelLabel: 'Turbo',
        citations: [],
        usedFollowUp: Boolean(req.followUpPrompt && req.thread),
        promptChars: (req.followUpPrompt || req.fullPrompt).length,
      };
    },
  };
}

test('4.5.1: maxPromptChars is capped by the 40 000-char Perplexity message limit', () => {
  const legacy = resolveMessageBudget({ maxPromptChars: 60_000 });
  assert.equal(legacy.messageLimit, 40_000);
  assert.equal(legacy.promptBudget, DEFAULT_MAX_PROMPT_CHARS);
  assert.ok(legacy.promptBudget < LIMIT);
  assert.equal(legacy.toolResultMax, Math.floor(legacy.promptBudget * 0.2));
  assert.ok(legacy.rulesInlineMax <= Math.floor(legacy.promptBudget * 0.15));
  assert.equal(withMessageBudget({ maxPromptChars: 60_000 }).maxPromptChars, DEFAULT_MAX_PROMPT_CHARS);
  // Raising the limit (if Perplexity ever allows more) lifts the ceiling again.
  assert.equal(resolveMessageBudget({ maxPromptChars: 60_000, messageCharLimit: 100_000 }).promptBudget, 60_000);
  // Smaller explicit values are respected.
  assert.equal(resolveMessageBudget({ maxPromptChars: 20_000 }).promptBudget, 20_000);
});

test('4.5.1: head cuts end on a line boundary and never drop text between two kept parts', () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`).join('\n');
  const cut = cutHead(text, 1_000);
  assert.ok(cut.truncated);
  assert.ok(cut.text.length <= 1_000);
  assert.ok(cut.text.endsWith('x'), 'cut at a line end');
  assert.ok(text.startsWith(cut.text));
  const withNote = truncateHead(text, 1_000, (c) => `[next ${c.lastLine + 1}]`);
  assert.ok(withNote.length <= 1_000, `got ${withNote.length}`);
  assert.match(withNote, /\[next \d+\]$/);
});

test('4.5.1: the final guard keeps the head and the tail instruction and fits the limit', () => {
  const prompt = `SYSTEM-HEAD\n${'a'.repeat(60_000)}\nRespond now as the coding agent.`;
  const { prompt: out, cut } = enforceMessageLimit(prompt, LIMIT);
  assert.ok(out.length <= LIMIT);
  assert.ok(cut > 0);
  assert.ok(out.startsWith('SYSTEM-HEAD'));
  assert.ok(out.endsWith('Respond now as the coding agent.'));
  assert.equal(enforceMessageLimit('short', LIMIT).cut, 0);
});

test('4.5.1: a 17k AGENTS.md becomes beginning + outline + path instead of a middle cut', () => {
  const dir = tempDir('pcode-451-rules-');
  try {
    const agents = bigAgentsMd();
    assert.ok(agents.length > 16_500, `AGENTS.md is ${agents.length}`);
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), agents, 'utf8');
    const small = 'Use tabs.';
    const rules = `# Rules from .kilocode/rules/style.md:\n${small}\n\n# Rules from AGENTS.md:\n${agents}`;
    const { text, digested } = digestRules({ rules, cwd: dir, maxChars: 5_000 });
    assert.ok(text.length <= 5_000 + 200, `digest is ${text.length}`);
    assert.deepEqual(digested, ['AGENTS.md']);
    assert.ok(text.includes(small), 'small rule files stay verbatim');
    assert.ok(text.includes('RULE-HEAD'), 'the beginning of AGENTS.md is kept');
    assert.ok(text.includes('read_file path="AGENTS.md"'), 'points at the original file');
    // Outline line numbers match the real file.
    const lines = agents.split('\n');
    const m = /L(\d+) ## Section 7/.exec(text);
    assert.ok(m, 'outline lists Section 7');
    assert.equal(lines[Number(m![1]) - 1], '## Section 7');
    assert.ok(!text.includes('characters truncated'), 'no silent middle cut');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.1: read_file pages by characters, also for explicit ranges, and says where to continue', async () => {
  const dir = tempDir('pcode-451-read-');
  try {
    const body = Array.from({ length: 2_000 }, (_, i) => `const value${i} = ${'"' + 'y'.repeat(60) + '"'};`).join('\n');
    fs.writeFileSync(path.join(dir, 'big.ts'), body, 'utf8');
    fs.writeFileSync(path.join(dir, 'min.js'), 'z'.repeat(50_000), 'utf8');
    const host = new NodeAgentHost(dir);
    const page1 = await readFileTool(host, 'big.ts', { maxLines: 500, maxChars: 7_000 });
    assert.ok(page1.text.length <= 7_000, `page is ${page1.text.length}`);
    const next = Number(/start_line=(\d+)/.exec(page1.text)?.[1]);
    assert.ok(next > 50 && next < 500, `continues at ${next}`);
    const page2 = await readFileTool(host, 'big.ts', { startLine: next, endLine: 2_000, maxLines: 500, maxChars: 7_000 });
    assert.match(page2.text, new RegExp(`^\\s*${next} \\| const value${next - 1} `), 'page 2 starts where page 1 stopped');
    assert.ok(page2.text.length <= 7_000);
    assert.match(page2.text, /end_line=2000/);
    const minified = await readFileTool(host, 'min.js', { maxLines: 500, maxChars: 7_000 });
    assert.ok(minified.text.length <= 7_000);
    assert.match(minified.text, /line 1 is 50000 chars; cut/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.1: big tool output and pasted text go to .perplexicode/context with a git-ignored copy', () => {
  const dir = tempDir('pcode-451-spill-');
  try {
    const output = Array.from({ length: 3_000 }, (_, i) => `log ${i}`).join('\n');
    const res = documentizeToolResult({ cwd: dir, toolName: 'execute_command', result: output, maxChars: 4_000 });
    assert.ok(res.text.length <= 4_000, `kept ${res.text.length}`);
    assert.ok(res.documentPath?.startsWith(CONTEXT_DOCS_DIR));
    assert.equal(fs.readFileSync(path.join(dir, res.documentPath!), 'utf8'), output);
    assert.equal(fs.readFileSync(path.join(dir, CONTEXT_DOCS_DIR, '.gitignore'), 'utf8'), '*\n');
    assert.match(res.text, /<read_file><path>\.perplexicode\/context\/.+<\/path><start_line>\d+<\/start_line><\/read_file>/);

    const pasted = `# Spec\n${'paragraph\n'.repeat(5_000)}## Tail\nend`;
    const user = documentizeUserText(dir, pasted, 6_000);
    assert.ok(user.length <= 6_500);
    assert.match(user, /saved to \.perplexicode\/context\//);
    assert.match(user, /L\d+ ## Tail/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.1: follow-ups are bounded too', () => {
  const latest = { role: 'user' as const, content: 'r'.repeat(70_000), ts: 0 };
  const out = buildFollowUpPrompt(latest, 'Current mode: code.', 38_500);
  assert.ok(out.length <= 38_500, `got ${out.length}`);
  assert.match(out, /Reminder: you are the coding agent/);
});

test('4.5.1: a real task with a 17k AGENTS.md and maxPromptChars 60000 never sends more than 40 000 chars', async () => {
  const dir = tempDir('pcode-451-e2e-');
  const calls: Array<{ full: string; followUp?: string }> = [];
  try {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), bigAgentsMd(), 'utf8');
    fs.writeFileSync(path.join(dir, 'huge.txt'), Array.from({ length: 5_000 }, (_, i) => `row ${i} ${'q'.repeat(50)}`).join('\n'), 'utf8');
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider: scriptedProvider([
        '<read_file><path>huge.txt</path></read_file>',
        '<read_file><path>AGENTS.md</path><start_line>200</start_line></read_file>',
        '<attempt_completion><result>ok</result></attempt_completion>',
      ], calls),
      getSettings: () => makeSettings(),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: () => 'Turbo',
      mode: 'code',
      callbacks: autoRespond(),
    });
    await task.start(`Summarize huge.txt.\n${'Context paragraph. '.repeat(3_000)}`);
    assert.ok(calls.length >= 3, `calls: ${calls.length}`);
    for (const [i, call] of calls.entries()) {
      assert.ok(call.full.length <= LIMIT, `call ${i} full prompt is ${call.full.length}`);
      if (call.followUp) assert.ok(call.followUp.length <= LIMIT, `call ${i} follow-up is ${call.followUp.length}`);
    }
    const first = calls[0].full;
    assert.ok(first.includes('RULE-HEAD'), 'beginning of AGENTS.md is in the system prompt');
    assert.ok(first.includes('read_file path="AGENTS.md"'), 'the model is told where the rest of the rules is');
    assert.ok(first.includes('NEXT ASSISTANT RESPONSE'), 'the closing instruction survives');
    assert.ok(first.includes('.perplexicode/context/'), 'the long task text was turned into a document');
    const second = calls[1].followUp || calls[1].full;
    assert.match(second, /Continue with start_line=\d+/, 'read_file result tells the model the next page');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5.1: settings, version and docs are aligned', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  assert.match(pkg.version, /^4\.(5\.([1-9]|\d{2,})|([6-9]|\d{2,})\.\d+)$/);
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['perplexicodeKilo.agent.maxPromptChars'].default, 38_500);
  assert.equal(props['perplexicodeKilo.agent.messageCharLimit'].default, 40_000);
  assert.equal(props['perplexicodeKilo.agent.toolResultMaxChars'].default, 8_000);
  assert.equal(props['perplexicodeKilo.agent.rulesInlineMaxChars'].default, 6_000);
  const changelog = fs.readFileSync(path.join(process.cwd(), 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /## \[4\.5\.1\]/);
  const readme = fs.readFileSync(path.join(process.cwd(), 'README.md'), 'utf8');
  assert.match(readme, /messageCharLimit/);
});
