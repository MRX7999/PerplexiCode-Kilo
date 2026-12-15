import {
  getModelById,
  getModelLabel,
  getComputeModeOption,
  isValidComputeModeInput,
  normalizeComputeMode,
} from '../api/modelCatalog';
import type { ComputeMode } from '../api/types';
import type { ModelSelection } from '../agent/types';

/**
 * 4.4 Multi-Model Action Routing (Multi-Agent Model Matrix).
 *
 * Lets users assign different models, thinking toggles, and Perplexity compute modes to distinct
 * agent roles and actions (Architect, Code, Debug, Review, Ask, Orchestrator, Subagents, Quick Edit,
 * and Context Compaction) under one subscription — shared identically by the VS Code extension and
 * the `pcode` CLI.
 */

export type ModelActionRole =
  | 'architect'
  | 'code'
  | 'debug'
  | 'review'
  | 'ask'
  | 'orchestrator'
  | 'subtask'
  | 'quickEdit'
  | 'compact';

export interface ModelActionRoleMeta {
  id: ModelActionRole;
  label: string;
  shortLabel: string;
  description: string;
  category: 'mode' | 'action';
}

export const MODEL_ACTION_ROLES: ModelActionRoleMeta[] = [
  {
    id: 'architect',
    label: 'Architect / Plan',
    shortLabel: 'Architect',
    description: 'System design, planning and specifications (Architect mode)',
    category: 'mode',
  },
  {
    id: 'code',
    label: 'Code / Implement',
    shortLabel: 'Code',
    description: 'Writing, modifying and refactoring code (Code mode)',
    category: 'mode',
  },
  {
    id: 'debug',
    label: 'Debug / Diagnose',
    shortLabel: 'Debug',
    description: 'Root-cause investigation, logs and bug fixing (Debug mode)',
    category: 'mode',
  },
  {
    id: 'review',
    label: 'Code Review',
    shortLabel: 'Review',
    description: 'Review mode and default reviewer for pre-completion Cross-Model Review',
    category: 'mode',
  },
  {
    id: 'ask',
    label: 'Ask / Explain',
    shortLabel: 'Ask',
    description: 'Questions, explanations and documentation lookups (Ask mode)',
    category: 'mode',
  },
  {
    id: 'orchestrator',
    label: 'Orchestrator',
    shortLabel: 'Orchestrator',
    description: 'Task decomposition and multi-agent coordination (Orchestrator mode)',
    category: 'mode',
  },
  {
    id: 'subtask',
    label: 'Subagents (default)',
    shortLabel: 'Subagent',
    description: 'Fallback model for delegated subtasks when target mode has no override',
    category: 'action',
  },
  {
    id: 'quickEdit',
    label: 'Quick Edit (Cmd/Ctrl+I)',
    shortLabel: 'Quick Edit',
    description: 'Fast inline selection edits directly in the editor',
    category: 'action',
  },
  {
    id: 'compact',
    label: 'Compact (/compact)',
    shortLabel: 'Compact',
    description: 'Summarizing long conversations to reclaim prompt budget',
    category: 'action',
  },
];

export const MODEL_ACTION_ROLE_IDS: ModelActionRole[] = MODEL_ACTION_ROLES.map((r) => r.id);

const MODE_ROLE_SET = new Set<string>(['architect', 'code', 'debug', 'review', 'ask', 'orchestrator']);

export interface ModelRouteRule {
  /** Base model ID (empty / undefined = inherit active picker model). */
  modelId?: string;
  /** Optional Thinking override (undefined = inherit active picker thinking). */
  thinking?: boolean;
  /** Optional Perplexity compute mode override (undefined = inherit active compute mode). */
  computeMode?: ComputeMode;
}

export interface ModelRoutingConfig {
  /** Master toggle for action-based multi-model routing. */
  enabled: boolean;
  /** Per-role overrides; omitted or empty roles inherit the active model picker. */
  roles: Partial<Record<ModelActionRole, ModelRouteRule>>;
}

export interface ModelRoutingPreset {
  id: 'balanced' | 'flagship' | 'speed';
  name: string;
  requiredPlan: 'pro' | 'max';
  description: string;
  roles: Partial<Record<ModelActionRole, ModelRouteRule>>;
}

export const MODEL_ROUTING_PRESETS: ModelRoutingPreset[] = [
  {
    id: 'balanced',
    name: 'Balanced (Pro)',
    requiredPlan: 'pro',
    description: 'GPT-6.2 Sol Thinking for planning, orchestration and review; Claude Sonnet 5.5 for coding and debugging; Gemini 4 Neon for Ask and compaction.',
    roles: {
      architect: { modelId: 'gpt6_2_sol', thinking: true },
      orchestrator: { modelId: 'gpt6_2_sol', thinking: true },
      code: { modelId: 'claude55sonnet', thinking: false },
      debug: { modelId: 'claude55sonnet', thinking: true },
      review: { modelId: 'gpt6_2_sol', thinking: true },
      ask: { modelId: 'geminineon', thinking: false },
      subtask: { modelId: 'claude55sonnet', thinking: false },
      quickEdit: { modelId: 'claude55sonnet', thinking: false },
      compact: { modelId: 'geminineon', thinking: false },
    },
  },
  {
    id: 'flagship',
    name: 'Flagship (Max)',
    requiredPlan: 'max',
    description: 'Claude Opus 5.5 Thinking for architecture; GPT-6.2 Astra Thinking for orchestration, debugging and cross-family review; Claude Sonnet 5.5 for coding; Gemini for Ask and compaction.',
    roles: {
      architect: { modelId: 'claude55opus', thinking: true },
      orchestrator: { modelId: 'gpt6_2_astra', thinking: true },
      code: { modelId: 'claude55sonnet', thinking: false },
      debug: { modelId: 'gpt6_2_astra', thinking: true },
      review: { modelId: 'gpt6_2_astra', thinking: true },
      ask: { modelId: 'gemini4carbon', thinking: false },
      subtask: { modelId: 'claude55sonnet', thinking: false },
      quickEdit: { modelId: 'claude55sonnet', thinking: false },
      compact: { modelId: 'geminineon', thinking: false },
    },
  },
  {
    id: 'speed',
    name: 'Speed & Quota Saver',
    requiredPlan: 'pro',
    description: 'Reserves Thinking models for Architect and Debug while running Code, Ask, Quick Edit and Compact on fast low-overhead models.',
    roles: {
      architect: { modelId: 'claude55sonnet', thinking: true },
      orchestrator: { modelId: 'claude55sonnet', thinking: false },
      code: { modelId: 'claude55sonnet', thinking: false },
      debug: { modelId: 'gpt6_2_sol', thinking: true },
      review: { modelId: 'gpt6_2_sol', thinking: false },
      ask: { modelId: 'turbo', thinking: false },
      subtask: { modelId: 'geminineon', thinking: false },
      quickEdit: { modelId: 'geminineon', thinking: false },
      compact: { modelId: 'turbo', thinking: false },
    },
  },
];

export function defaultModelRouting(): ModelRoutingConfig {
  return { enabled: false, roles: {} };
}

export function isModelActionRole(value: string | undefined): value is ModelActionRole {
  return Boolean(value && (MODEL_ACTION_ROLE_IDS as string[]).includes(value));
}

export function normalizeRoleKey(raw: string): ModelActionRole | undefined {
  const key = raw.trim();
  if (isModelActionRole(key)) {
    return key;
  }
  const lower = key.toLowerCase().replace(/[\s_-]+/g, '');
  const aliases: Record<string, ModelActionRole> = {
    architect: 'architect',
    plan: 'architect',
    planner: 'architect',
    planning: 'architect',
    code: 'code',
    coding: 'code',
    implement: 'code',
    debug: 'debug',
    debugging: 'debug',
    review: 'review',
    reviewer: 'review',
    ask: 'ask',
    explain: 'ask',
    qa: 'ask',
    orchestrator: 'orchestrator',
    orchestrate: 'orchestrator',
    subtask: 'subtask',
    subtasks: 'subtask',
    subagent: 'subtask',
    subagents: 'subtask',
    quickedit: 'quickEdit',
    inline: 'quickEdit',
    compact: 'compact',
    compaction: 'compact',
    summarize: 'compact',
  };
  return aliases[lower];
}

export function roleForModeSlug(modeSlug: string | undefined): ModelActionRole | undefined {
  if (!modeSlug) {
    return undefined;
  }
  const lower = modeSlug.trim().toLowerCase();
  return MODE_ROLE_SET.has(lower) ? (lower as ModelActionRole) : undefined;
}

export function getModelRoutingPreset(id: string | undefined): ModelRoutingPreset | undefined {
  if (!id) {
    return undefined;
  }
  const lower = id.trim().toLowerCase();
  return MODEL_ROUTING_PRESETS.find((preset) => preset.id === lower);
}

export function applyModelRoutingPreset(id: string): ModelRoutingConfig | undefined {
  const preset = getModelRoutingPreset(id);
  if (!preset) {
    return undefined;
  }
  const roles: Partial<Record<ModelActionRole, ModelRouteRule>> = {};
  for (const [role, rule] of Object.entries(preset.roles) as Array<[ModelActionRole, ModelRouteRule]>) {
    roles[role] = { ...rule };
  }
  return { enabled: true, roles };
}

/**
 * Parses either an object rule `{ modelId, thinking, computeMode }` or a compact string spec such as:
 * - `"claude55opus"`
 * - `"claude55opus:thinking"`
 * - `"claude55sonnet:nothink"`
 * - `"claude55opus:thinking@high"`
 * - `"@research"` (keep active model, override compute mode only)
 */
export function normalizeModelRouteRule(raw: unknown): ModelRouteRule | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'inherit' || trimmed === 'default' || trimmed === 'none') {
      return undefined;
    }
    let rest = trimmed;
    let computeMode: ComputeMode | undefined;
    const atIndex = rest.lastIndexOf('@');
    if (atIndex >= 0) {
      const candidateCompute = rest.slice(atIndex + 1).trim();
      if (isValidComputeModeInput(candidateCompute)) {
        computeMode = normalizeComputeMode(candidateCompute);
        rest = rest.slice(0, atIndex).trim();
      }
    }
    let thinking: boolean | undefined;
    const colonIndex = rest.indexOf(':');
    let modelId: string | undefined = rest || undefined;
    if (colonIndex >= 0) {
      modelId = rest.slice(0, colonIndex).trim() || undefined;
      const flag = rest.slice(colonIndex + 1).trim().toLowerCase();
      if (flag === 'thinking' || flag === 'think' || flag === 'on' || flag === 'true') {
        thinking = true;
      } else if (flag === 'nothink' || flag === 'nothinking' || flag === 'no-thinking' || flag === 'off' || flag === 'false') {
        thinking = false;
      }
    }
    if (modelId === 'inherit' || modelId === 'default') {
      modelId = undefined;
    }
    const rule: ModelRouteRule = {};
    if (modelId) rule.modelId = modelId;
    if (thinking !== undefined) rule.thinking = thinking;
    if (computeMode) rule.computeMode = computeMode;
    return isRuleEmpty(rule) ? undefined : rule;
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rule: ModelRouteRule = {};
  if (typeof obj.modelId === 'string' && obj.modelId.trim()) {
    rule.modelId = obj.modelId.trim();
  } else if (typeof obj.model === 'string' && obj.model.trim()) {
    rule.modelId = obj.model.trim();
  }
  if (typeof obj.thinking === 'boolean') {
    rule.thinking = obj.thinking;
  }
  if (typeof obj.computeMode === 'string' && obj.computeMode.trim() && isValidComputeModeInput(obj.computeMode)) {
    rule.computeMode = normalizeComputeMode(obj.computeMode);
  }
  return isRuleEmpty(rule) ? undefined : rule;
}

export function isRuleEmpty(rule: ModelRouteRule | undefined): boolean {
  if (!rule) {
    return true;
  }
  return !rule.modelId && rule.thinking === undefined && !rule.computeMode;
}

export function normalizeModelRouting(raw: unknown): ModelRoutingConfig {
  const out = defaultModelRouting();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled === 'boolean') {
    out.enabled = obj.enabled;
  }
  const rawRoles = obj.roles && typeof obj.roles === 'object' && !Array.isArray(obj.roles)
    ? (obj.roles as Record<string, unknown>)
    : obj;
  for (const [key, value] of Object.entries(rawRoles)) {
    if (key === 'enabled' || key === 'roles') {
      continue;
    }
    const role = normalizeRoleKey(key);
    if (!role) {
      continue;
    }
    const rule = normalizeModelRouteRule(value);
    if (rule) {
      out.roles[role] = rule;
    }
  }
  return out;
}

export function mergeModelRouting(
  base: ModelRoutingConfig | undefined,
  incoming: unknown
): ModelRoutingConfig {
  const merged: ModelRoutingConfig = {
    enabled: base?.enabled ?? false,
    roles: { ...(base?.roles || {}) },
  };
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return merged;
  }
  const obj = incoming as Record<string, unknown>;
  if (typeof obj.enabled === 'boolean') {
    merged.enabled = obj.enabled;
  }
  const rawRoles = obj.roles && typeof obj.roles === 'object' && !Array.isArray(obj.roles)
    ? (obj.roles as Record<string, unknown>)
    : obj;
  for (const [key, value] of Object.entries(rawRoles)) {
    if (key === 'enabled' || key === 'roles') {
      continue;
    }
    const role = normalizeRoleKey(key);
    if (!role) {
      continue;
    }
    if (value === null || value === '' || value === 'inherit') {
      delete merged.roles[role];
      continue;
    }
    const rule = normalizeModelRouteRule(value);
    if (rule) {
      merged.roles[role] = rule;
    }
  }
  return merged;
}

/**
 * Parses CLI `--model-route` specifications such as:
 *   `architect=claude55opus:thinking,code=claude55sonnet`
 */
export function parseModelRouteEntries(spec: string): Array<{ role: ModelActionRole; rule: ModelRouteRule | undefined }> {
  const out: Array<{ role: ModelActionRole; rule: ModelRouteRule | undefined }> = [];
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      throw new Error(`Invalid --model-route '${trimmed}'. Expected role=model[:thinking][@compute], e.g. architect=claude55opus:thinking.`);
    }
    const rawRole = trimmed.slice(0, eq).trim();
    const rawRule = trimmed.slice(eq + 1).trim();
    const role = normalizeRoleKey(rawRole);
    if (!role) {
      throw new Error(`Unknown routing role '${rawRole}'. Valid roles: ${MODEL_ACTION_ROLE_IDS.join(', ')}.`);
    }
    out.push({ role, rule: normalizeModelRouteRule(rawRule) });
  }
  return out;
}

export interface ResolveActionModelOptions {
  baseSelection: ModelSelection;
  routing?: ModelRoutingConfig;
  /** Explicit action role (quickEdit, compact, review, etc.). Takes precedence over `mode`. */
  role?: ModelActionRole;
  /** Active Kilo mode slug (architect, code, debug, review, ask, orchestrator). */
  mode?: string;
  /** True when executing inside a delegated subtask (`new_task`). */
  isSubtask?: boolean;
  /** Explicit `model:` from a custom `.md` subagent frontmatter (highest priority). */
  subagentModelId?: string;
}

export interface ResolvedActionModel {
  selection: ModelSelection;
  routed: boolean;
  source: 'subagent' | 'role' | 'subtask' | 'default';
  role?: ModelActionRole;
  matchedRule?: ModelRouteRule;
}

function applyRuleToSelection(base: ModelSelection, rule: ModelRouteRule): ModelSelection {
  const baseModelId = rule.modelId || base.baseModelId;
  const catalogEntry = getModelById(baseModelId);
  const rawThinking = rule.thinking !== undefined ? rule.thinking : base.thinking;
  const thinking = catalogEntry ? Boolean(rawThinking && catalogEntry.supportsThinking) : Boolean(rawThinking);
  const computeMode = rule.computeMode !== undefined
    ? (rule.computeMode === 'search' ? undefined : rule.computeMode)
    : base.computeMode;
  return {
    baseModelId,
    thinking,
    webSearch: base.webSearch,
    computeMode,
  };
}

/**
 * Resolves the effective ModelSelection for a specific action or agent turn.
 *
 * Precedence:
 * 1. Explicit custom subagent frontmatter `model:` (preserves 3.1+ subagent contracts)
 * 2. If `routing.enabled` is false → `baseSelection`
 * 3. Direct role override (`routing.roles[role || roleForModeSlug(mode)]`)
 * 4. Generic subtask override (`routing.roles.subtask`) when `isSubtask` is true
 * 5. Active picker `baseSelection`
 */
export function resolveActionModelSelection(options: ResolveActionModelOptions): ResolvedActionModel {
  const { baseSelection, routing, isSubtask } = options;
  const effectiveRole = options.role || roleForModeSlug(options.mode);

  const subagentModel = options.subagentModelId?.trim();
  if (subagentModel) {
    const selection = applyRuleToSelection(baseSelection, { modelId: subagentModel });
    return {
      selection,
      routed: true,
      source: 'subagent',
      role: effectiveRole,
      matchedRule: { modelId: subagentModel },
    };
  }

  if (!routing?.enabled) {
    return { selection: baseSelection, routed: false, source: 'default', role: effectiveRole };
  }

  if (effectiveRole) {
    const roleRule = routing.roles?.[effectiveRole];
    if (roleRule && !isRuleEmpty(roleRule)) {
      return {
        selection: applyRuleToSelection(baseSelection, roleRule),
        routed: true,
        source: 'role',
        role: effectiveRole,
        matchedRule: roleRule,
      };
    }
  }

  if (isSubtask) {
    const subtaskRule = routing.roles?.subtask;
    if (subtaskRule && !isRuleEmpty(subtaskRule)) {
      return {
        selection: applyRuleToSelection(baseSelection, subtaskRule),
        routed: true,
        source: 'subtask',
        role: 'subtask',
        matchedRule: subtaskRule,
      };
    }
  }

  return { selection: baseSelection, routed: false, source: 'default', role: effectiveRole };
}

export function formatModelRouteRule(rule: ModelRouteRule | undefined): string {
  if (!rule || isRuleEmpty(rule)) {
    return 'inherit';
  }
  const parts: string[] = [];
  if (rule.modelId) {
    parts.push(getModelLabel(rule.modelId, rule.thinking === true));
    if (rule.thinking === false) {
      parts.push('no thinking');
    }
  } else if (rule.thinking !== undefined) {
    parts.push(rule.thinking ? 'thinking on' : 'thinking off');
  }
  if (rule.computeMode) {
    parts.push(getComputeModeOption(rule.computeMode).shortLabel);
  }
  return parts.join(' · ');
}

export function countConfiguredRoutes(routing: ModelRoutingConfig | undefined): number {
  if (!routing?.roles) {
    return 0;
  }
  return MODEL_ACTION_ROLE_IDS.filter((role) => !isRuleEmpty(routing.roles[role])).length;
}

export function formatModelRoutingSummary(routing: ModelRoutingConfig | undefined): string {
  if (!routing?.enabled) {
    const count = countConfiguredRoutes(routing);
    return count > 0 ? `off (${count} role override(s) saved)` : 'off';
  }
  const entries = MODEL_ACTION_ROLE_IDS
    .map((role) => {
      const rule = routing.roles[role];
      return !isRuleEmpty(rule) ? `${role}=${formatModelRouteRule(rule)}` : undefined;
    })
    .filter((entry): entry is string => Boolean(entry));
  if (entries.length === 0) {
    return 'on (all roles inherit picker)';
  }
  return `on (${entries.join(', ')})`;
}
