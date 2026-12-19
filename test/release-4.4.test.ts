import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getModelById } from '../src/api/modelCatalog';
import { AgentTask, CompletionProvider } from '../src/agent/task';
import type { AgentSettings, ModelSelection, UiMessage } from '../src/agent/types';
import { NodeAgentHost } from '../src/core/nodeHost';
import {
  applyModelRoutingPreset,
  formatModelRouteRule,
  formatModelRoutingSummary,
  mergeModelRouting,
  MODEL_ACTION_ROLES,
  MODEL_ROUTING_PRESETS,
  normalizeModelRouteRule,
  normalizeModelRouting,
  normalizeRoleKey,
  parseModelRouteEntries,
  resolveActionModelSelection,
} from '../src/core/modelRouting';
import { loadSettings } from '../src/core/settings';
import { parseArgs } from '../src/cli/index';

type TestFn = () => Promise<void> | void;
const tests: Array<{ name: string; fn: TestFn }> = [];
const test = (name: string, fn: TestFn) => tests.push({ name, fn });

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function baseSelection(): ModelSelection {
  return {
    baseModelId: 'turbo',
    thinking: false,
    webSearch: false,
    computeMode: 'search',
  };
}

function defaultAgentSettings(overrides: Partial<AgentSettings> = {}): AgentSettings {
  return {
    autoApprove: {
      enabled: true,
      read: true,
      readOutsideWorkspace: false,
      write: true,
      execute: false,
      modeSwitch: true,
      subtasks: true,
      todo: true,
      retry: true,
      mcp: false,
      web: false,
    },
    allowedCommands: [],
    deniedCommands: [],
    maxRequests: 10,
    maxReadLines: 500,
    commandTimeoutSec: 30,
    terminalOutputLines: 200,
    webSearch: 'never',
    contextStrategy: 'full',
    maxPromptChars: 60000,
    language: 'en',
    customInstructions: '',
    modeInstructions: {},
    includeFileListOnStart: false,
    diffEnabled: true,
    ...overrides,
  };
}

test('4.4 presets only reference real models in the bundled catalog and cover all 9 roles', () => {
  assert.equal(MODEL_ACTION_ROLES.length, 9);
  assert.ok(MODEL_ROUTING_PRESETS.length >= 3);

  for (const preset of MODEL_ROUTING_PRESETS) {
    const applied = applyModelRoutingPreset(preset.id);
    assert.ok(applied, `Preset ${preset.id} should resolve`);
    assert.equal(applied.enabled, true);
    for (const [role, rule] of Object.entries(applied.roles)) {
      assert.ok(normalizeRoleKey(role), `Role ${role} should be valid`);
      assert.ok(rule?.modelId, `Preset ${preset.id} role ${role} should define modelId`);
      const model = getModelById(rule.modelId!);
      assert.ok(model, `Preset ${preset.id} model '${rule.modelId}' for role '${role}' must exist in bundledModelsConfig.json`);
    }
  }
  assert.equal(applyModelRoutingPreset('does-not-exist'), undefined);
});

test('4.4 rule normalization, aliases, and CLI spec parsing', () => {
  assert.equal(normalizeRoleKey('quick-edit'), 'quickEdit');
  assert.equal(normalizeRoleKey('planner'), 'architect');
  assert.equal(normalizeRoleKey('reviewer'), 'review');
  assert.equal(normalizeRoleKey('compaction'), 'compact');
  assert.equal(normalizeRoleKey('unknown-role'), undefined);

  assert.deepEqual(normalizeModelRouteRule('claude55sonnet:thinking@high'), {
    modelId: 'claude55sonnet',
    thinking: true,
    computeMode: 'high',
  });
  assert.deepEqual(normalizeModelRouteRule('gpt6_2_sol:nothinking'), {
    modelId: 'gpt6_2_sol',
    thinking: false,
  });
  assert.deepEqual(normalizeModelRouteRule({ modelId: 'geminineon', thinking: true, computeMode: 'research' }), {
    modelId: 'geminineon',
    thinking: true,
    computeMode: 'research',
  });
  assert.match(formatModelRouteRule({ modelId: 'claude55sonnet', thinking: true, computeMode: 'high' }), /Claude Sonnet 5\.5.*High/i);

  const parsed = parseModelRouteEntries(
    'architect=gpt6_2_sol:thinking,quick-edit=geminineon:nothinking,code=claude55sonnet@standard'
  );
  const byRole = Object.fromEntries(parsed.map((e) => [e.role, e.rule]));
  assert.deepEqual(byRole.architect, { modelId: 'gpt6_2_sol', thinking: true });
  assert.deepEqual(byRole.quickEdit, { modelId: 'geminineon', thinking: false });
  assert.deepEqual(byRole.code, { modelId: 'claude55sonnet', computeMode: 'standard' });

  assert.throws(() => parseModelRouteEntries('bad-spec-without-equals'), /Invalid --model-route/);
  assert.throws(() => parseModelRouteEntries('mystery=turbo'), /Unknown routing role/);
});

test('4.4 resolveActionModelSelection enforces precedence: subagent model > role > subtask fallback > default picker', () => {
  const base = baseSelection();
  const routing = normalizeModelRouting({
    enabled: true,
    roles: {
      architect: { modelId: 'gpt6_2_sol', thinking: true, computeMode: 'high' },
      code: { modelId: 'claude55sonnet', thinking: false },
      subtask: { modelId: 'geminineon', thinking: false },
      quickEdit: 'geminineon:nothinking',
      compact: 'turbo',
    },
  });

  // Disabled routing returns base picker unchanged
  const disabled = resolveActionModelSelection({
    baseSelection: base,
    routing: { ...routing, enabled: false },
    mode: 'architect',
  });
  assert.equal(disabled.routed, false);
  assert.equal(disabled.selection.baseModelId, 'turbo');

  // Direct mode override
  const arch = resolveActionModelSelection({ baseSelection: base, routing, mode: 'architect' });
  assert.equal(arch.routed, true);
  assert.equal(arch.role, 'architect');
  assert.equal(arch.selection.baseModelId, 'gpt6_2_sol');
  assert.equal(arch.selection.thinking, true);
  assert.equal(arch.selection.computeMode, 'high');

  // Subtask uses subtask fallback when its mode has no explicit override ('ask' not set)
  const subFallback = resolveActionModelSelection({
    baseSelection: base,
    routing,
    mode: 'ask',
    isSubtask: true,
  });
  assert.equal(subFallback.routed, true);
  assert.equal(subFallback.role, 'subtask');
  assert.equal(subFallback.selection.baseModelId, 'geminineon');

  // Subtask with mode override uses mode override ('code' is set)
  const subCode = resolveActionModelSelection({
    baseSelection: base,
    routing,
    mode: 'code',
    isSubtask: true,
  });
  assert.equal(subCode.routed, true);
  assert.equal(subCode.role, 'code');
  assert.equal(subCode.selection.baseModelId, 'claude55sonnet');

  // Explicit .md subagent model wins even over routing rules (and even if routing disabled)
  const pinnedSubagent = resolveActionModelSelection({
    baseSelection: base,
    routing: { ...routing, enabled: false },
    mode: 'code',
    isSubtask: true,
    subagentModelId: 'claude55opus',
  });
  assert.equal(pinnedSubagent.routed, true);
  assert.equal(pinnedSubagent.source, 'subagent');
  assert.equal(pinnedSubagent.selection.baseModelId, 'claude55opus');

  // Explicit action roles quickEdit & compact
  const qe = resolveActionModelSelection({ baseSelection: base, routing, role: 'quickEdit' });
  assert.equal(qe.routed, true);
  assert.equal(qe.selection.baseModelId, 'geminineon');
  assert.equal(qe.selection.thinking, false);

  const cmp = resolveActionModelSelection({ baseSelection: base, routing, role: 'compact' });
  assert.equal(cmp.routed, true);
  assert.equal(cmp.selection.baseModelId, 'turbo');
});

test('4.4 settings.json merges modelRouting layers across user and project scopes', () => {
  const home = tmpDir('pcode-home-44-');
  const cwd = tmpDir('pcode-proj-44-');
  try {
    fs.mkdirSync(path.join(home, '.perplexicode'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.perplexicode', 'settings.json'),
      JSON.stringify({
        modelRouting: {
          enabled: true,
          roles: {
            architect: 'gpt6_2_sol:thinking',
            code: 'claude55sonnet',
          },
        },
      }),
      'utf8'
    );
    fs.mkdirSync(path.join(cwd, '.perplexicode'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, '.perplexicode', 'settings.json'),
      JSON.stringify({
        modelRouting: {
          roles: {
            review: { modelId: 'geminineon', thinking: true },
          },
        },
      }),
      'utf8'
    );

    const loaded = loadSettings(cwd, { home });
    assert.ok(loaded.modelRouting);
    assert.equal(loaded.modelRouting.enabled, true);
    assert.equal(loaded.modelRouting.roles.architect?.modelId, 'gpt6_2_sol');
    assert.equal(loaded.modelRouting.roles.architect?.thinking, true);
    assert.equal(loaded.modelRouting.roles.code?.modelId, 'claude55sonnet');
    assert.equal(loaded.modelRouting.roles.review?.modelId, 'geminineon');
    assert.equal(loaded.modelRouting.roles.review?.thinking, true);
    assert.match(formatModelRoutingSummary(loaded.modelRouting), /architect=GPT-6\.2 Sol/);

    // mergeModelRouting preserves base roles when overlay adds a new role
    const merged = mergeModelRouting(loaded.modelRouting, {
      enabled: true,
      roles: { debug: { modelId: 'gpt6_2_astra', thinking: true } },
    });
    assert.equal(merged.roles.architect?.modelId, 'gpt6_2_sol');
    assert.equal(merged.roles.debug?.modelId, 'gpt6_2_astra');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('4.4 AgentTask dynamically switches routed models across mode handoffs and tags api_req', async () => {
  const cwd = tmpDir('pcode-task-44-');
  const seenSelections: Array<{ model: string; thinking: boolean; computeMode?: string }> = [];
  const seenMessages: UiMessage[] = [];
  let turn = 0;

  const provider: CompletionProvider = {
    async complete(req) {
      seenSelections.push({
        model: req.baseModelId,
        thinking: req.thinking,
        computeMode: req.computeMode,
      });
      turn += 1;
      const text =
        turn === 1
          ? '<switch_mode><mode_slug>code</mode_slug><reason>Ready to implement</reason></switch_mode>'
          : '<attempt_completion><result>Implemented after multi-model handoff.</result></attempt_completion>';
      req.onText?.(text, text);
      return {
        text,
        citations: [],
        meta: {},
        accountAlias: 'test',
        durationMs: 120,
      };
    },
  };

  try {
    const answered = new Set<string>();
    const task = new AgentTask({
      host: new NodeAgentHost(cwd),
      provider,
      getSettings: () =>
        defaultAgentSettings({
          modelRouting: {
            enabled: true,
            roles: {
              architect: { modelId: 'gpt6_2_sol', thinking: true, computeMode: 'high' },
              code: { modelId: 'claude55sonnet', thinking: false, computeMode: 'search' },
            },
          },
        }),
      getSelection: baseSelection,
      getModelLabel: (modelId, thinking, compute) =>
        `${modelId}${thinking ? ' (Thinking)' : ''}${compute && compute !== 'search' ? ` · ${compute}` : ''}`,
      mode: 'architect',
      callbacks: {
        onMessage: (_owner, msg) => {
          seenMessages.push(msg);
        },
        onState: (owner) => {
          const askId = owner.status.state === 'waiting' ? owner.status.askId : undefined;
          if (!askId || answered.has(askId)) return;
          answered.add(askId);
          queueMicrotask(() => owner.respond(askId, { response: 'yes' }));
        },
      },
    });

    await task.start('Design and implement a helper');

    assert.equal(seenSelections.length, 2);
    assert.deepEqual(seenSelections[0], { model: 'gpt6_2_sol', thinking: true, computeMode: 'high' });
    assert.deepEqual(seenSelections[1], { model: 'claude55sonnet', thinking: false, computeMode: undefined });

    const apiReqs = task.uiMessages.filter((m) => m.type === 'api_req');
    assert.equal(apiReqs.length, 2);
    assert.equal(apiReqs[0].meta?.routedRole, 'architect');
    assert.equal(apiReqs[1].meta?.routedRole, 'code');

    const switchNotice = seenMessages.find((m) => m.type === 'info' && /Model routing \[code\]: switched to/i.test(m.text));
    assert.ok(switchNotice, 'Expected an info message announcing the routed model handoff');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('4.4 CLI parseArgs and pcode --help / doctor support multi-model routing flags', () => {
  const parsed = parseArgs([
    '--model-routing-preset',
    'balanced',
    '--model-route',
    'architect=gpt6_2_sol:thinking',
    '--model-route',
    'code=claude55sonnet',
    '--no-model-routing',
    'hello',
  ]);
  assert.equal(parsed.modelRoutingPreset, 'balanced');
  assert.deepEqual(parsed.modelRoutes, ['architect=gpt6_2_sol:thinking', 'code=claude55sonnet']);
  assert.equal(parsed.modelRouting, false);

  const cliPath = path.join(process.cwd(), 'out', 'cli.js');
  const help = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout + help.stderr, /--model-routing-preset/);
  assert.match(help.stdout + help.stderr, /--model-route/);
  assert.match(help.stdout + help.stderr, /--no-model-routing/);
});

test('4.4 package.json, package-lock.json, and CHANGELOG.md are aligned (4.4.0 or later)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8'));
  const changelog = fs.readFileSync(path.join(process.cwd(), 'CHANGELOG.md'), 'utf8');

  assert.match(pkg.version, /^4\.([4-9]|\d{2,})\.\d+$/);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.ok(pkg.contributes.configuration.properties['perplexicodeKilo.agent.modelRouting.enabled']);
  assert.ok(pkg.contributes.configuration.properties['perplexicodeKilo.agent.modelRouting.roles']);
  assert.ok(
    pkg.contributes.commands.some((c: { command: string }) => c.command === 'perplexicodeKilo.configureModelRouting')
  );
  assert.match(changelog, /^## \[4\.4\.0\]/m);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok  ${t.name}`);
    } catch (error) {
      failed += 1;
      console.error(`  FAIL ${t.name}`);
      console.error(error);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed (release 4.4)`);
  process.exit(failed > 0 ? 1 : 0);
})();
