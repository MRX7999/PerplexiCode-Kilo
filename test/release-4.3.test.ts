import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { buildFullPrompt, buildSystemPrompt } from '../src/agent/prompts';
import { getModeBySlug } from '../src/agent/modes';
import { AgentTask, CompletionProvider, TaskCallbacks } from '../src/agent/task';
import { formatRipgrepJson, resolveWorkspacePath, toPosixRelative } from '../src/agent/tools';
import { PerplexityTransport } from '../src/agent/transport';
import type { AgentSettings, ThreadState, UiMessage } from '../src/agent/types';
import {
  buildMultipartBody,
  isSubscribedPlan,
  ProjectHttpFn,
} from '../src/api/projectClient';
import { RotationEngine } from '../src/api/rotationEngine';
import type { AccountSession, QueryRequestOptions, StreamCallbacks } from '../src/api/types';
import type { CapabilityFetcher } from '../src/api/capabilityFetcher';
import type { AccountManager } from '../src/storage/accountManager';
import {
  clearProjectSyncState,
  collectWorkspaceCodeFiles,
  isSecretUploadPath,
  loadProjectSyncState,
  syncWorkspaceToProject,
} from '../src/agent/projectSync';
import { assembleAndInspectPrompt } from '../src/core/contextInspector';
import { McpRegistry } from '../src/core/mcp';
import { NodeAgentHost } from '../src/core/nodeHost';
import { searchSkills, SkillApiBases, SkillHttpFetch, SkillHttpResponse } from '../src/core/skillSources';

function makeSettings(overrides: Partial<AgentSettings> = {}): AgentSettings {
  return {
    autoApprove: {
      enabled: false,
      read: true,
      write: false,
      execute: false,
      browser: false,
      mcp: false,
      modeSwitch: false,
      subtasks: false,
      questions: false,
      retry: false,
    },
    allowedCommands: [],
    deniedCommands: [],
    maxRequests: 10,
    maxReadLines: 200,
    terminalOutputLines: 100,
    commandTimeoutSec: 30,
    maxPromptChars: 60_000,
    contextStrategy: 'auto',
    webSearch: 'auto',
    diffEnabled: true,
    includeFileListOnStart: false,
    language: 'en',
    customInstructions: '',
    modeInstructions: {},
    repoMapEnabled: false,
    ...overrides,
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAccount(id: string, plan: 'free' | 'pro' | 'max' = 'pro'): AccountSession {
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
    capabilities: { plan },
  };
}

function autoRespondCallbacks(onAsk?: (msg: UiMessage) => 'yes' | 'no'): TaskCallbacks {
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
      const pending = seen.get(askId);
      if (pending?.ask?.kind === 'completion_result') {
        queueMicrotask(() => owner.respond(askId, { response: 'yes' }));
        return;
      }
      const decision = pending && onAsk ? onAsk(pending) : 'yes';
      queueMicrotask(() => owner.respond(askId, { response: decision }));
    },
  };
}

test('4.3: auto contextStrategy stays in one Perplexity thread across turns instead of opening new chats', async () => {
  const dir = makeTempDir('pcode-43-thread-');
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'hello world\n', 'utf8');
  const seenCalls: Array<{ hasFollowUpPrompt: boolean; threadUuid?: string; fullPrompt: string; followUpPrompt?: string }> = [];
  const replies = [
    '<read_file><path>hello.txt</path></read_file>',
    '<attempt_completion><result>Read hello.txt</result></attempt_completion>',
  ];
  let idx = 0;
  const provider: CompletionProvider = {
    async complete(req) {
      seenCalls.push({
        hasFollowUpPrompt: Boolean(req.followUpPrompt),
        threadUuid: req.thread?.backendUuid,
        fullPrompt: req.fullPrompt,
        followUpPrompt: req.followUpPrompt,
      });
      const text = replies[idx++] || '<attempt_completion><result>Done</result></attempt_completion>';
      req.onText?.(text, text);
      return {
        text,
        meta: { backendUuid: 'thread-uuid-123' },
        thread: {
          accountId: 'acc-1',
          backendUuid: 'thread-uuid-123',
          modelId: req.baseModelId,
          thinking: req.thinking,
          webSearch: req.webSearch,
        },
        accountAlias: 'acc-1',
        modelLabel: 'Turbo',
        citations: [],
        usedFollowUp: Boolean(req.followUpPrompt && req.thread),
        promptChars: (req.followUpPrompt || req.fullPrompt).length,
      };
    },
  };

  try {
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider,
      getSettings: () => makeSettings({ contextStrategy: 'auto' }),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: () => 'Turbo',
      mode: 'code',
      callbacks: autoRespondCallbacks(),
    });
    await task.start('Read hello.txt and summarize it');
    assert.equal(seenCalls.length, 2);
    assert.equal(seenCalls[0].hasFollowUpPrompt, false, 'Turn 1 starts the thread with full context');
    assert.equal(seenCalls[1].hasFollowUpPrompt, true, 'Turn 2 stays in the SAME Perplexity thread via follow-up');
    assert.equal(seenCalls[1].threadUuid, 'thread-uuid-123');
    assert.ok(!(seenCalls[1].followUpPrompt || '').includes('You are PerplexiCode'), 'Follow-up sends incremental delta, not duplicated system prompt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.3: PerplexityTransport resets useFollowUp on account failover and scopes Space UUID to its owning account', async () => {
  const acc1 = makeAccount('acc-1', 'pro');
  const acc2 = makeAccount('acc-2', 'pro');
  const accounts = [acc1, acc2];
  const accountManager = {
    getAccounts: () => accounts,
    getAccountById: (id: string) => accounts.find((a) => a.id === id),
    recordUsage: async () => undefined,
    recordError: async () => undefined,
    markRateLimited: async () => undefined,
    markExpired: async () => undefined,
    saveMetas: async () => undefined,
  } as unknown as AccountManager;
  const rotation = new RotationEngine();
  const capabilityFetcher = {
    refreshAccount: async () => undefined,
    noteUsage: () => undefined,
  } as unknown as CapabilityFetcher;

  const calls: Array<{ accountId: string; query: string; options?: QueryRequestOptions }> = [];

  const transport = new PerplexityTransport(
    accountManager,
    rotation,
    capabilityFetcher,
    (account) => ({
      streamQuery(query: string, _model: string, callbacks: StreamCallbacks, options?: QueryRequestOptions) {
        calls.push({ accountId: account.id, query, options });
        const ac = new AbortController();
        setImmediate(() => {
          if (account.id === 'acc-1') {
            callbacks.onError(new Error('HTTP 429 rate limited'));
            return;
          }
          callbacks.onChunk('<attempt_completion><result>ok</result></attempt_completion>');
          callbacks.onDone('<attempt_completion><result>ok</result></attempt_completion>', { backendUuid: 'acc2-thread' });
        });
        return ac;
      },
    }),
    async () => undefined
  );

  const thread: ThreadState = {
    accountId: 'acc-1',
    backendUuid: 'acc1-thread',
    modelId: 'turbo',
    thinking: false,
    webSearch: false,
    collectionUuid: 'space-acc1',
  };

  const result = await transport.complete({
    fullPrompt: 'FULL SYSTEM PROMPT + FULL CONVERSATION HISTORY',
    followUpPrompt: 'incremental follow-up delta',
    baseModelId: 'turbo',
    thinking: false,
    webSearch: false,
    thread,
    collectionUuid: 'space-acc1',
    projectAccountId: 'acc-1',
    attachments: ['https://s3.example/file1.ts'],
    signal: new AbortController().signal,
  });

  assert.ok(calls.length >= 2);
  assert.equal(calls[0].accountId, 'acc-1');
  assert.equal(calls[0].options?.followUp?.backendUuid, 'acc1-thread');
  assert.equal(calls[0].options?.collectionUuid, 'space-acc1');
  const failoverCall = calls[calls.length - 1];
  assert.equal(failoverCall.accountId, 'acc-2');
  assert.equal(failoverCall.options?.followUp, undefined, 'Failover account must not receive the previous account thread UUID');
  assert.equal(failoverCall.options?.collectionUuid, undefined, 'Failover account must not receive acc-1 Space UUID');
  assert.equal(failoverCall.options?.attachments, undefined, 'Failover account must not receive acc-1 private S3 attachments');
  assert.equal(failoverCall.query, 'FULL SYSTEM PROMPT + FULL CONVERSATION HISTORY', 'Failover account must receive full prompt');
  assert.equal(result.usedFollowUp, false);
});

test('4.3: MCP prompt cap and systemPrompt budget cap prevent giant catalogs from pushing out <task>', () => {
  // 1. McpRegistry caps large MCP tool lists cleanly.
  const registry = new McpRegistry({ cwd: process.cwd(), trustProject: true });
  const fakeTools = Array.from({ length: 140 }, (_, i) => ({
    name: `scan_tool_${i}`,
    description: `Detailed pentest scanner description #${i} with extra long guidance `.repeat(8),
    inputSchema: { type: 'object', properties: { target: { type: 'string' }, flags: { type: 'string' } }, required: ['target'] },
  }));
  (registry as unknown as { states: Map<string, unknown> }).states.set('hexstrike', {
    config: { name: 'hexstrike', type: 'stdio', scope: 'user', sourceFile: 'test', command: 'hexstrike' },
    status: 'connected',
    tools: fakeTools,
    resources: [],
    prompts: [],
  });

  const section = registry.formatSystemPromptSection(4000);
  assert.ok(section.length <= 4000, `MCP section must stay within budget (got ${section.length})`);
  assert.ok(section.includes('hexstrike'));
  assert.ok(section.includes('Other tools on hexstrike'), 'Overflow tools must be summarized compactly');

  // 2. buildFullPrompt & assembleAndInspectPrompt preserve <task> and latest user message even when systemPrompt is huge.
  const hugeSystem = 'SYSTEM_RULES\n' + 'X'.repeat(25_000);
  const full = buildFullPrompt(
    hugeSystem,
    [
      { role: 'user', content: '<task>\nFix the critical bug in auth.ts\n</task>' },
      { role: 'assistant', content: 'I will inspect auth.ts.' },
      { role: 'user', content: 'LATEST_USER_REPLY_MUST_SURVIVE' },
    ],
    12_000
  );
  assert.ok(full.prompt.length <= 12_500);
  assert.ok(full.prompt.includes('Fix the critical bug in auth.ts'), '<task> must never be pushed out by systemPrompt');
  assert.ok(full.prompt.includes('LATEST_USER_REPLY_MUST_SURVIVE'), 'Latest user message must never be dropped');

  const inspected = assembleAndInspectPrompt({
    baseSystemPrompt: 'You are PerplexiCode.\nTOOLS: read_file, write_to_file',
    mcpSection: 'M'.repeat(20_000),
    repoMapBlock: 'R'.repeat(6_000),
    rulesBlock: 'U'.repeat(6_000),
    messages: [
      { role: 'user', content: '<task>\nImportant task text\n</task>' },
      { role: 'user', content: 'Follow-up reply from user' },
    ],
    maxPromptChars: 14_000,
    excludedIds: new Set(),
  });
  assert.ok(inspected.fullPrompt.includes('Important task text'));
  assert.ok(inspected.fullPrompt.includes('Follow-up reply from user'));
  const mcpItem = inspected.report.items.find((item) => item.id === 'mcp');
  assert.equal(mcpItem?.status, 'compacted', 'Oversized MCP block should be marked compacted in Context Inspector');
});

test('4.3: Windows path resolution, ripgrep CRLF handling, and queued user messages during busy loop', async () => {
  const home = os.homedir();
  assert.equal(resolveWorkspacePath('/workspace', '~/foo/bar.ts'), path.join(home, 'foo/bar.ts'));
  assert.equal(resolveWorkspacePath('/workspace', '~\\foo\\bar.ts'), path.join(home, 'foo/bar.ts'));
  assert.equal(toPosixRelative('/workspace', '/workspace/src/app.ts'), 'src/app.ts');

  const rgOutput = JSON.stringify({
    type: 'match',
    data: {
      path: { text: 'src\\main.ts' },
      line_number: 7,
      lines: { text: 'const x = 1;\r\n' },
    },
  });
  const formatted = formatRipgrepJson(rgOutput, '/workspace');
  assert.ok(!formatted.includes('\r'), 'Ripgrep output must not contain stray CR characters');
  assert.ok(formatted.includes('const x = 1;'));

  // User reply submitted while AgentTask is actively looping gets queued and delivered to the model.
  const dir = makeTempDir('pcode-43-queue-');
  const seenPrompts: string[] = [];
  let releaseTurn1: (() => void) | undefined;
  const turn1Started = new Promise<void>((resolve) => {
    releaseTurn1 = resolve;
  });
  let unblockTurn1!: () => void;
  const turn1Gate = new Promise<void>((resolve) => {
    unblockTurn1 = resolve;
  });

  let callCount = 0;
  const provider: CompletionProvider = {
    async complete(req) {
      callCount += 1;
      seenPrompts.push(req.followUpPrompt || req.fullPrompt);
      if (callCount === 1) {
        releaseTurn1?.();
        await turn1Gate;
        const text = '<list_files><path>.</path></list_files>';
        req.onText?.(text, text);
        return {
          text,
          meta: {},
          accountAlias: 'acc-1',
          modelLabel: 'Turbo',
          citations: [],
          usedFollowUp: false,
          promptChars: req.fullPrompt.length,
        };
      }
      const text = '<attempt_completion><result>Handled queued message</result></attempt_completion>';
      req.onText?.(text, text);
      return {
        text,
        meta: {},
        accountAlias: 'acc-1',
        modelLabel: 'Turbo',
        citations: [],
        usedFollowUp: false,
        promptChars: req.fullPrompt.length,
      };
    },
  };

  try {
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider,
      getSettings: () => makeSettings({ contextStrategy: 'full' }),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: () => 'Turbo',
      mode: 'code',
      callbacks: autoRespondCallbacks(),
    });
    const runPromise = task.start('Start working');
    await turn1Started;
    // Submit a user message while turn 1 is still in flight (busy === true)
    await task.submitUserMessage('Please also check README.md');
    unblockTurn1();
    await runPromise;

    assert.equal(seenPrompts.length, 2);
    assert.ok(seenPrompts[1].includes('Please also check README.md'), 'Queued user message must be injected into the next model turn');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.3: Auto Skill defaults on, auto-runs find_skill without blocking, and falls back to GitHub search', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['perplexicodeKilo.agent.autoSkills'].default, true);
  assert.equal(props['perplexicodeKilo.agent.projectMode'].default, false);
  assert.equal(props['perplexicodeKilo.agent.projectMaxFiles'].default, 15);

  const sysPrompt = buildSystemPrompt({
    mode: getModeBySlug('code'),
    cwd: '/workspace',
    settings: makeSettings({ autoSkills: true }),
    rules: '',
    webSearch: false,
    autoSkills: true,
    fullAuto: false,
  });
  assert.ok(sysPrompt.includes('AUTO SKILL'), 'System prompt must actively instruct agent to use find_skill when enabled');

  // searchSkills multi-word fallback + GitHub repository fallback
  const bases: SkillApiBases = {
    clawhub: 'https://clawhub.test',
    skillsSh: 'https://skills.test',
    githubApi: 'https://api.github.test',
    githubRaw: 'https://raw.github.test',
  };
  const requestedUrls: string[] = [];
  const fetchMock: SkillHttpFetch = async (url): Promise<SkillHttpResponse> => {
    requestedUrls.push(url);
    if (url.startsWith(`${bases.clawhub}/api/v1/search`)) {
      return { status: 200, contentType: 'application/json', body: Buffer.from(JSON.stringify({ results: [] })), url };
    }
    if (url.startsWith(`${bases.skillsSh}/api/search`)) {
      return { status: 200, contentType: 'application/json', body: Buffer.from(JSON.stringify({ skills: [] })), url };
    }
    if (url.startsWith(`${bases.githubApi}/search/repositories`)) {
      return {
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({
          items: [
            {
              name: 'terraform-skill',
              full_name: 'devops/terraform-skill',
              description: 'Terraform IaC workflow skill with SKILL.md',
              stargazers_count: 85,
              html_url: 'https://github.com/devops/terraform-skill',
              owner: { login: 'devops' },
            },
          ],
        })),
        url,
      };
    }
    return { status: 404, contentType: 'text/plain', body: Buffer.from('not found'), url };
  };

  const found = await searchSkills('terraform aws infrastructure modules', { bases, fetch: fetchMock });
  assert.ok(found.results.some((r) => r.install === 'git:devops/terraform-skill'), 'GitHub fallback must return matching skill repos when registries return 0 hits');
  assert.ok(requestedUrls.some((u) => u.includes('/search/repositories')), 'GitHub search API should be queried as fallback');

  // AgentTask auto-executes read-only find_skill without prompting user even when autoApprove.enabled is false
  const dir = makeTempDir('pcode-43-autoskill-');
  const asks: string[] = [];
  const replies = [
    '<find_skill><query>terraform</query></find_skill>',
    '<attempt_completion><result>Checked skills</result></attempt_completion>',
  ];
  let idx = 0;
  try {
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider: {
        async complete(req) {
          const text = replies[idx++] || '<attempt_completion><result>Done</result></attempt_completion>';
          req.onText?.(text, text);
          return {
            text,
            meta: {},
            accountAlias: 'acc-1',
            modelLabel: 'Turbo',
            citations: [],
            usedFollowUp: false,
            promptChars: req.fullPrompt.length,
          };
        },
      },
      getSettings: () => makeSettings({ autoSkills: true, autoApprove: { ...makeSettings().autoApprove, enabled: false } }),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: () => 'Turbo',
      mode: 'code',
      skillFetch: fetchMock,
      skillApiBases: bases,
      callbacks: autoRespondCallbacks((msg) => {
        asks.push(`${msg.ask?.kind}:${msg.tool?.name || ''}`);
        return 'yes';
      }),
    });
    await task.start('Find terraform skill');
    assert.ok(!asks.includes('tool:find_skill'), 'find_skill is read-only and must auto-run when autoSkills is enabled');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.3: Experimental Project Mode auto-creates Space for Pro/Max accounts, skips Free, dedups uploads by SHA-256, and wires into AgentTask', async () => {
  assert.equal(isSubscribedPlan('pro'), true);
  assert.equal(isSubscribedPlan('max'), true);
  assert.equal(isSubscribedPlan('free'), false);
  assert.equal(isSubscribedPlan('free', 'pro'), true);

  assert.equal(isSecretUploadPath('.env'), true);
  assert.equal(isSecretUploadPath('config/prod.env.local'), true);
  assert.equal(isSecretUploadPath('certs/server.key'), true);
  assert.equal(isSecretUploadPath('.env.example'), false);
  assert.equal(isSecretUploadPath('src/index.ts'), false);

  const multipart = buildMultipartBody(
    { key: 'uploads/a.ts', policy: 'abc' },
    { filename: 'a.ts', contentType: 'text/plain', content: Buffer.from('hello') }
  );
  assert.ok(multipart.body.toString('utf8').includes('name="key"\r\n\r\nuploads/a.ts'));
  assert.ok(multipart.body.toString('utf8').includes('filename="a.ts"'));

  const dir = makeTempDir('pcode-43-project-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo-app"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const value = 42;\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_KEY=do-not-upload\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'private.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');

  const relPaths = await collectWorkspaceCodeFiles(dir, { maxFiles: 10 });
  assert.ok(relPaths.includes('package.json'));
  assert.ok(relPaths.includes('src/index.ts'));
  assert.ok(!relPaths.includes('.env'), 'Secret .env must never be collected for Project upload');
  assert.ok(!relPaths.includes('private.pem'), 'Private keys must never be collected for Project upload');

  const createdCollections: Array<{ title: string; description: string }> = [];
  const uploadedS3Filenames: string[] = [];

  const mockHttp: ProjectHttpFn = async (req) => {
    const url = req.url;
    const bodyText = typeof req.body === 'string' ? req.body : req.body ? req.body.toString('utf8') : '';
    if (url.includes('/rest/collections/list_user_collections')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify(createdCollections.length > 0
          ? [{ uuid: 'space-uuid-999', title: createdCollections[0].title, slug: 'perplexicode-demo' }]
          : []),
      };
    }
    if (url.includes('/rest/collections/create_collection')) {
      const parsed = JSON.parse(bodyText);
      createdCollections.push({ title: parsed.title, description: parsed.description });
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ uuid: 'space-uuid-999', title: parsed.title, slug: 'perplexicode-demo' }),
      };
    }
    if (url.includes('/rest/uploads/batch_create_upload_urls')) {
      const parsed = JSON.parse(bodyText);
      const results: Record<string, unknown> = {};
      for (const [id, meta] of Object.entries<Record<string, string>>(parsed.files || {})) {
        results[id] = {
          s3_bucket_url: 'https://s3.mock.test/upload',
          s3_object_url: `https://ppl-ai-file-upload.s3.amazonaws.com/${id}/${meta.filename}`,
          fields: { key: `${id}/${meta.filename}`, policy: 'mock-policy' },
          rate_limited: false,
        };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ results }) };
    }
    if (url === 'https://s3.mock.test/upload') {
      const m = /filename="([^"]+)"/.exec(bodyText);
      if (m) uploadedS3Filenames.push(m[1]);
      return { status: 204, headers: {}, body: '' };
    }
    if (url.includes('/rest/sse/attachment_processing/subscribe')) {
      return { status: 200, headers: {}, body: 'event: done\ndata: {"status":"ready"}\n\n' };
    }
    return { status: 404, headers: {}, body: 'not found' };
  };

  try {
    // 1. Free plan skips cleanly without creating any Space
    const freeAccount = makeAccount('free-1', 'free');
    const freeResult = await syncWorkspaceToProject({
      workspaceRoot: dir,
      account: freeAccount,
      httpFn: mockHttp,
    });
    assert.ok(freeResult.skippedReason?.includes('Pro or Max'), 'Free accounts should receive a clear subscription skip reason');
    assert.equal(createdCollections.length, 0);

    // 2. Pro account auto-creates the Space and uploads non-secret files on first sync
    const proAccount = makeAccount('pro-1', 'pro');
    const firstSync = await syncWorkspaceToProject({
      workspaceRoot: dir,
      account: proAccount,
      httpFn: mockHttp,
      maxFiles: 10,
    });
    assert.equal(firstSync.collectionUuid, 'space-uuid-999');
    assert.equal(firstSync.createdProject, true);
    assert.equal(firstSync.uploadedNow.length, 2);
    assert.equal(firstSync.attachments.length, 2);
    assert.equal(uploadedS3Filenames.length, 2);

    const saved = await loadProjectSyncState(dir);
    assert.equal(saved?.projectUuid, 'space-uuid-999');

    // 3. Second sync with unchanged files reuses cached SHA-256 hashes without re-uploading
    const secondSync = await syncWorkspaceToProject({
      workspaceRoot: dir,
      account: proAccount,
      httpFn: mockHttp,
      maxFiles: 10,
    });
    assert.equal(secondSync.createdProject, false);
    assert.equal(secondSync.uploadedNow.length, 0, 'Unchanged files must not be re-uploaded');
    assert.equal(secondSync.attachments.length, 2);
    assert.equal(uploadedS3Filenames.length, 2);

    // 4. Editing one file uploads ONLY that modified file
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const value = 99;\n', 'utf8');
    const thirdSync = await syncWorkspaceToProject({
      workspaceRoot: dir,
      account: proAccount,
      httpFn: mockHttp,
      maxFiles: 10,
    });
    assert.deepEqual(thirdSync.uploadedNow, ['src/index.ts']);
    assert.equal(uploadedS3Filenames.length, 3);

    // 5. AgentTask integrates prepareProjectContext and passes collectionUuid + attachments + <project_files> note
    const receivedReqs: Array<{ collectionUuid?: string; attachments?: string[]; prompt: string }> = [];
    const task = new AgentTask({
      host: new NodeAgentHost(dir),
      provider: {
        async complete(req) {
          receivedReqs.push({
            collectionUuid: req.collectionUuid,
            attachments: req.attachments,
            prompt: req.fullPrompt,
          });
          const text = '<attempt_completion><result>Reviewed project files</result></attempt_completion>';
          req.onText?.(text, text);
          return {
            text,
            meta: { backendUuid: 'proj-thread-1' },
            accountAlias: 'pro-1',
            modelLabel: 'Turbo',
            citations: [],
            usedFollowUp: false,
            promptChars: req.fullPrompt.length,
          };
        },
      },
      getSettings: () => makeSettings({ projectMode: true, projectAutoUpload: true }),
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: () => 'Turbo',
      mode: 'code',
      prepareProjectContext: async () => ({
        collectionUuid: thirdSync.collectionUuid,
        projectAccountId: proAccount.id,
        projectTitle: thirdSync.projectTitle,
        projectUrl: thirdSync.projectUrl,
        createdProject: false,
        uploadedNow: thirdSync.uploadedNow,
        attachments: thirdSync.attachments,
        attachedPaths: thirdSync.attachedPaths,
      }),
      callbacks: autoRespondCallbacks(),
    });
    await task.start('Explain src/index.ts');
    assert.equal(receivedReqs.length, 1);
    assert.equal(receivedReqs[0].collectionUuid, 'space-uuid-999');
    assert.deepEqual(receivedReqs[0].attachments, thirdSync.attachments);
    assert.ok(receivedReqs[0].prompt.includes('<project_files'), 'Prompt should list attached Project files');

    await clearProjectSyncState(dir);
    assert.equal(await loadProjectSyncState(dir), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
