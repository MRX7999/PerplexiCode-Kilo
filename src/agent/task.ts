import * as fs from 'fs';
import * as path from 'path';
import { applyDiff, detectCodeOmission, diffStats, lineDiff } from './diffEngine';
import { editAllowedForPath, getModeBySlug, isToolAllowedForMode, MODES, ModeConfig } from './modes';
import {
  ApiMessage,
  buildFollowUpPrompt,
  buildFullPrompt,
  buildSystemPrompt,
  formatEnvironmentDetails,
  skillToolsForMode,
  formatToolResult,
  loadWorkspaceRules,
  NO_TOOL_USED_REMINDER,
  truncateMiddle,
} from './prompts';
import {
  formatTodos,
  ParsedToolUse,
  parseAssistantMessage,
  parseFollowUpSuggestions,
  parseTodos,
  stripWrappingFence,
  TodoItem,
} from './toolParser';
import {
  AgentHost,
  CommandResult,
  globFilesTool,
  insertContent,
  fullAutoCommandBlock,
  isBroadScanRoot,
  isCommandAutoApproved,
  isInsideWorkspace,
  listCodeDefinitionsTool,
  listFilesTool,
  LspOperation,
  matchesCommandPrefix,
  readFileTool,
  resolveWorkspacePath,
  searchAndReplaceContent,
  searchFilesTool,
  SearchReplaceOperation,
  toPosixRelative,
  truncateOutput,
  webFetchTool,
} from './tools';
import { analyzeShellCommand, commandTouchesProtectedConfig, isProtectedAgentConfigPath } from './shellParser';
import { buildRepoMap } from './repoMap';
import { formatProjectFilesNote } from './projectSync';
import { resolveActionModelSelection, ResolvedActionModel } from '../core/modelRouting';
import type { ComputeMode } from '../api/types';
import { buildRouteSummary, CompletionRequest, CompletionResult, ThreadState } from './transport';
import { getComputeModeOption, resolveComputeRoute } from '../api/modelCatalog';
import { computeBackoffWithJitterMs } from '../api/rotationEngine';
import { checkAutoCompactThreshold, estimateMessagesChars, structuredAutoCompact, StructuredCompactionResult } from '../core/compaction';
import { assembleAndInspectPrompt, ContextInspectionReport, PROMPT_FRAME_CHARS } from '../core/contextInspector';
import { buildModeBrief, buildSetupMessages, rememberInstructions, SetupPlan, taskMessagePreamble, ThreadInstructions } from '../core/contextLayers';
import { ContextLayersMode, enforceMessageLimit, MESSAGE_LIMIT_RESERVE, normalizeContextLayers, resolveMessageBudget, shareOfMessage, withMessageBudget } from '../core/messageBudget';
import { digestRules, documentizeToolResult, documentizeUserText, writeContextDocument } from '../core/contextDocuments';
import { collectWorkspaceReviewDiff, runCrossModelReview } from '../core/crossReview';
import { scrubSecretsFromText } from '../core/diagnostics';
import { evaluatePermission } from '../core/permissions';
import { describeResolvedSkill, installResolvedSkill, parseSkillSource, resolveSkillSource, scanResolvedSkill, searchSkills, SkillApiBases, SkillHttpFetch } from '../core/skillSources';
import { installSkillPreset, SKILL_PRESETS, skillFilePath } from '../core/library';
import { loadSettings } from '../core/settings';
import { enforceWorktreeToolCall, runWithConcurrencyLimit } from '../core/worktree';
import type { CoreEvent, GateContext, GateVerdict, ToolGate } from '../core/types';
import { EDIT_TOOLS, READ_TOOLS } from '../core/types';
import {
  AgentSettings,
  AskKind,
  CheckpointRecord,
  ModelSelection,
  PersistedTask,
  TaskBannerLabel,
  TaskBannerPhase,
  TaskStatus,
  ToolInfo,
  UiMessage,
  WorktreeResultCard,
} from './types';

export interface CompletionProvider {
  complete(request: CompletionRequest): Promise<CompletionResult>;
  /**
   * 4.6.0: the provider sends Perplexity chat messages (one holds ~40 000 characters) and can open a
   * thread with setup messages. Without it every request stays one self-contained prompt.
   */
  readonly supportsSetup?: boolean;
}

/** MCP resource entry as shown to the model. */
export interface McpResourceSummary {
  server: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

/**
 * What the agent loop needs from MCP (implemented by core/mcp.ts McpRegistry). Kept as a narrow
 * interface so tests can stub it and the agent does not depend on transport details.
 */
export interface McpToolProvider {
  /** Any server configured (connected or not). When false the MCP tools are hidden from the model. */
  hasServers(): boolean;
  /** Connects servers that were not tried yet. Errors are recorded per server, never thrown. */
  ensureConnected(): Promise<void>;
  /** System prompt section listing connected servers, tools and resources ("" when none). */
  formatSystemPromptSection(): string;
  callTool(server: string, tool: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }>;
  readResource(server: string, uri: string): Promise<string>;
  listResources(server?: string): Promise<McpResourceSummary[]>;
}

export interface AskResponse {
  response: 'yes' | 'no' | 'message';
  text?: string;
  images?: string[];
}

export interface TaskCallbacks {
  onMessage(task: AgentTask, message: UiMessage): void;
  onState(task: AgentTask): void;
  onRemoveMessage?(task: AgentTask, messageId: string): void;
  onModeChanged?(task: AgentTask, mode: string): void;
  /** Runs a child task to completion and resolves with its result text. */
  startSubtask?(parent: AgentTask, mode: string, message: string, todos: TodoItem[]): Promise<string>;
  /** 3.7 (F18): Runs multiple child tasks in parallel (readers in main tree, writers in isolated worktrees). */
  startParallelSubtasks?(
    parent: AgentTask,
    items: Array<{ mode: string; message: string; todos: TodoItem[] }>,
    maxParallel: number
  ): Promise<Array<{ mode: string; result: string; error?: string }>>;
  onCompleted?(task: AgentTask, result: string): void;
  persist?(task: AgentTask): void;
  /** Called after a file was changed so the editor can reveal it. */
  onFileEdited?(absPath: string): void;
  /** Structured 3.0 core events (journal, verification, CLI output). */
  onEvent?(task: AgentTask, event: CoreEvent): void;
}

export interface TaskOptions {
  id?: string;
  host: AgentHost;
  provider: CompletionProvider;
  getSettings: () => AgentSettings;
  getSelection: () => ModelSelection;
  getModelLabel: (modelId: string, thinking: boolean, computeMode?: ComputeMode) => string;
  callbacks: TaskCallbacks;
  mode: string;
  parentId?: string;
  /** 4.4: Optional explicit model from a custom `.md` subagent frontmatter (highest routing priority). */
  subagentModelId?: string;
  restore?: PersistedTask;
  /** 3.0 policy engine: permission rules, modes, hooks, verify-before-done. */
  gate?: ToolGate;
  /** Accept new_task targets that are not built-in modes (file based subagents). */
  isSubtaskTarget?: (slug: string) => boolean;
  /** Maximum read-only tool calls executed from one answer (default 1 = 2.x behaviour). */
  readBatchSize?: () => number;
  /** 3.3: Model Context Protocol servers available to this task. */
  mcp?: McpToolProvider;
  /** 3.7 (F16): Confines all file tools and shell commands to an isolated git worktree. */
  worktreeIsolation?: {
    name: string;
    worktreeRoot: string;
    mainRepoRoot?: string;
    baseCommit?: string;
    warningMessage?: string;
  };
  /** 4.1 Auto Skill: HTTP transport and API bases for find_skill / install_skill (tests inject mocks). */
  skillFetch?: SkillHttpFetch;
  skillApiBases?: Partial<SkillApiBases>;
  /** Home directory for user-scope skills (default os.homedir()). */
  skillHome?: string;
  /** 4.3 Experimental Project Mode: sync workspace files to a Perplexity Project (Space) before requests. */
  prepareProjectContext?: (priorityPaths: string[]) => Promise<{
    collectionUuid?: string;
    projectAccountId?: string;
    projectTitle?: string;
    projectUrl?: string;
    createdProject?: boolean;
    uploadedNow?: string[];
    attachments?: string[];
    attachedPaths?: string[];
    skippedReason?: string;
  } | undefined>;
}

let idCounter = 0;
export function makeId(prefix = 'm'): string {
  idCounter += 1;
  return `${prefix}${Date.now().toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const MAX_CONSECUTIVE_MISTAKES = 3;
/** 4.2 Full Auto: the request limit is extended on its own this many times, then the task stops. */
export const FULL_AUTO_LIMIT_EXTENSIONS = 2;
/** 4.2 Full Auto: skills one task may install without a person. */
export const FULL_AUTO_MAX_SKILL_INSTALLS = 3;
const FULL_AUTO_PREFIX = '[Full Auto]';

/**
 * 4.2 Full Auto: rules that exist to get a human yes. With nobody to ask they are refused,
 * never skipped: protected agent/MCP/hooks configs, explicit `permissions.ask` rules, secrets
 * in commands and hooks that answer "ask".
 */
export function fullAutoRefuses(rule: string | undefined): boolean {
  return Boolean(rule && /^(protected-config:|permissions\.ask:|secrets:|hook:)/.test(rule));
}

function fullAutoRefusalText(rule: string, reason: string): string {
  return `${FULL_AUTO_PREFIX} Not done: ${reason} (rule: ${rule}). Full Auto never asks, so this is final for this task. Do not retry it or work around it; choose another approach, or finish and report it in the result.`;
}

/** 4.6.0: what a request carries besides the task and the transcript. Collected once per request. */
interface ServiceContext {
  /** Project rules from the first to the last line. */
  rules: string;
  /** The same rules within the inline budget of a self-contained prompt. */
  rulesInline: string;
  /** Rule files that are shortened in `rulesInline`. */
  digested: string[];
  /** Instructions of the mode and of the user. */
  instructions: string[];
  mcp: string;
  repoMap?: string;
  repoMapOmittedFiles?: number;
  /** System prompt around the given project rules. */
  renderHarness: (rules: string) => string;
}

type AssembledPrompt = ReturnType<typeof assembleAndInspectPrompt>;

/** 4.6.0: everything one request may send, depending on what the transport can use. */
interface RequestPrompts {
  service: ServiceContext;
  /** Everything in one message; always valid on its own. */
  single: AssembledPrompt;
  /** Setup messages plus a task message. Set when one message is too small for both. */
  layered?: { plan: SetupPlan; task: AssembledPrompt };
}

export class AgentTask {
  readonly id: string;
  readonly parentId?: string;
  readonly createdAt: number;
  title = '';
  mode: string;
  apiMessages: ApiMessage[] = [];
  uiMessages: UiMessage[] = [];
  todos: TodoItem[] = [];
  checkpoints: CheckpointRecord[] = [];
  thread?: ThreadState;
  status: TaskStatus = { state: 'idle', requestCount: 0 };
  completionResult?: string;
  lastModelId?: string;
  worktreePath?: string;
  mainRepoRoot?: string;
  worktreeBaseCommit?: string;

  private abortController = new AbortController();
  private lastRoutedModelKey?: string;
  private pendingAsk?: { id: string; kind: AskKind; resolve: (response: AskResponse) => void };
  private consecutiveMistakes = 0;
  private didAutoMistakeRecovery = false;
  private consecutiveNoTool = 0;
  private apiRetries = 0;
  private looping = false;
  private requestsSinceLimitPrompt = 0;
  /** 4.2 Full Auto: automatic request-limit extensions used so far. */
  private fullAutoLimitExtensions = 0;
  /** 4.2 Full Auto: sources returned by find_skill in this task; only these install without a person. */
  private foundSkillSources = new Set<string>();
  private fullAutoSkillInstalls = 0;
  private checkpointSeq = 0;
  private completionResolvers: Array<(result: string) => void> = [];
  private rulesCache?: { mode: string; text: string };
  private didEditFile = false;
  /** Verdict of the gate for the tool that is currently executing. */
  private gateVerdict?: GateVerdict;
  private stopAttempts = 0;
  /** F02: Commands interrupted before recording exit status; cannot be blindly re-run until state is checked. */
  private readonly unconfirmedCommands = new Set<string>();
  /** F12: Context items manually excluded from outgoing requests via Context Inspector. */
  private readonly excludedContextIds = new Set<string>();
  /** F13: Statistics of the latest auto/manual compaction run, surfaced in Context Inspector. */
  private lastCompactionStats?: { before: number; after: number; compactedMessages: number };
  /** F24: Edited relative file paths, edit generation counter, and latest verify/command summary for cross-model review. */
  private readonly editedFilesSet = new Set<string>();
  private editGeneration = 0;
  private crossReviewedGeneration = 0;
  private lastCommandSummary = '';
  /** F28: Session transcript indices captured before user turns and model steps for `/rewind`. */
  private turnBoundaryApiLen = 0;
  private turnBoundaryUiLen = 0;
  private turnHadCheckpoint = false;
  private stepBoundaryApiLen = 0;
  private stepBoundaryUiLen = 0;
  private started = false;
  /** Queued user replies typed while the agent is actively streaming/executing a step so input is never lost. */
  private queuedUserMessages: Array<{ text: string; images: string[] }> = [];
  /** Tracks which synced project files have already been announced to the model in this task. */
  private announcedProjectFiles = new Set<string>();
  /** Avoids repeating the same Project Mode info/skip notice on every single turn. */
  private lastProjectNotice = '';
  private lastRulesDigestNotice = '';
  /** 4.6.0: what the live thread was told; lets a mode switch send only the difference. */
  private threadInstructions?: ThreadInstructions;
  /** 4.6.0: batched reads share the next message: what is in it already and about how much the later ones need. */
  private sharedMessage?: { used: number; later: number[] };
  /** 4.6.0: settle() waits here for the end of the loop. */
  private loopWaiters: Array<() => void> = [];

  constructor(private readonly options: TaskOptions) {
    const restore = options.restore;
    this.id = restore?.id || options.id || makeId('t');
    this.parentId = restore?.parentId || options.parentId;
    this.createdAt = restore?.createdAt || Date.now();
    this.mode = restore?.mode || options.mode;
    if (restore) {
      this.started = (restore.apiMessages?.length || 0) > 0;
      this.title = restore.title;
      this.apiMessages = restore.apiMessages || [];
      this.uiMessages = (restore.uiMessages || []).map((message) => ({ ...message, partial: false }));
      this.todos = restore.todos || [];
      this.checkpoints = restore.checkpoints || [];
      this.thread = restore.thread && { ...restore.thread, mode: restore.thread.mode || restore.mode };
      this.completionResult = restore.completionResult;
      this.lastModelId = restore.modelId;
      for (const excludedId of restore.excludedContextIds || []) {
        this.excludedContextIds.add(excludedId);
      }
      this.status = {
        state: restore.status === 'running' || restore.status === 'waiting' ? 'idle' : restore.status,
        requestCount: restore.requestCount,
        routeLine: restore.routeLine,
        worktreeName: restore.worktreeName,
        worktreeWarning: restore.worktreeWarning,
        worktreeCard: restore.worktreeCard,
      };
      this.worktreePath = restore.worktreePath;
      this.mainRepoRoot = restore.mainRepoRoot;
      this.worktreeBaseCommit = restore.worktreeBaseCommit;
      this.checkpointSeq = this.checkpoints.reduce((max, record) => Math.max(max, record.seq), 0);
      // Unresolved asks from a previous session cannot be answered any more.
      this.uiMessages.forEach((message) => {
        if (message.ask && !message.ask.resolved) {
          message.ask.resolved = true;
          message.status = message.status === 'pending' ? 'rejected' : message.status;
        }
        if (message.command?.running || message.command?.unconfirmed) {
          message.command.running = false;
          message.command.unconfirmed = true;
          if (!message.command.output?.includes('outcome not confirmed') && !message.command.output?.includes('результат не подтверждён')) {
            message.command.output = message.command.output
              ? `${message.command.output}\n[outcome not confirmed]`
              : '[outcome not confirmed]';
          }
          if (message.command.command) {
            this.unconfirmedCommands.add(message.command.command.trim());
          }
        }
      });
    }
    if (options.worktreeIsolation) {
      this.status.worktreeName = options.worktreeIsolation.name;
      this.status.worktreeWarning = options.worktreeIsolation.warningMessage;
      this.worktreePath = options.worktreeIsolation.worktreeRoot;
      this.mainRepoRoot = options.worktreeIsolation.mainRepoRoot;
      this.worktreeBaseCommit = options.worktreeIsolation.baseCommit;
    }
  }

  get modeConfig(): ModeConfig {
    return getModeBySlug(this.mode);
  }

  get isBusy(): boolean {
    return this.looping;
  }

  get hasStarted(): boolean {
    return this.started;
  }

  /** Resolves when the task finishes with attempt_completion (used by parent tasks). */
  waitForCompletion(): Promise<string> {
    if (this.status.state === 'completed' && this.completionResult !== undefined) {
      return Promise.resolve(this.completionResult);
    }
    return new Promise((resolve) => this.completionResolvers.push(resolve));
  }

  // ---------------------------------------------------------------------------------------------
  // Public API used by the controller
  // ---------------------------------------------------------------------------------------------

  setWorktreeCard(card?: WorktreeResultCard): void {
    this.status.worktreeCard = card;
    this.options.callbacks.onState(this);
    this.options.callbacks.persist?.(this);
  }

  async start(text: string, images: string[] = []): Promise<void> {
    this.started = true;
    this.turnBoundaryApiLen = this.apiMessages.length;
    this.turnBoundaryUiLen = this.uiMessages.length;
    this.turnHadCheckpoint = false;
    this.title = this.title || text.replace(/\s+/g, ' ').trim().slice(0, 140);
    this.emitEvent({ type: 'session_start', mode: this.mode, cwd: this.options.host.cwd, resumed: false });
    if (this.options.worktreeIsolation?.warningMessage) {
      this.say({ type: 'info', text: this.options.worktreeIsolation.warningMessage });
    }
    this.say({ type: 'user', text, images });
    const extra = await this.checkPrompt(text);
    if (extra === null) {
      return;
    }
    const repoExtra = await this.maybeExpandInlineRepoMention(text);
    const content = await this.withEnvironment(`<task>\n${this.fitUserText(text)}\n</task>${this.fitMentions(repoExtra + extra, text)}`, true);
    this.apiMessages.push({ role: 'user', content, ts: Date.now() });
    await this.loop();
  }

  /** Text typed by the user in the chat box while this task is current. */
  async submitUserMessage(text: string, images: string[] = []): Promise<void> {
    if (this.pendingAsk) {
      this.respond(this.pendingAsk.id, { response: 'message', text, images });
      return;
    }
    if (this.status.state === 'waiting') {
      // Recover cleanly from a stale waiting status with no live pendingAsk (e.g. after restore/disconnect).
      this.clearBanner();
      this.setState('idle');
    }
    if (this.looping) {
      this.queuedUserMessages.push({ text, images });
      this.say({ type: 'user', text, images });
      this.say({ type: 'info', text: 'Message queued — it will be sent right after the current step finishes.' });
      return;
    }
    this.turnBoundaryApiLen = this.apiMessages.length;
    this.turnBoundaryUiLen = this.uiMessages.length;
    this.turnHadCheckpoint = false;
    this.say({ type: 'user', text, images });
    if (this.status.state === 'aborted' || this.status.state === 'error' || this.status.state === 'completed') {
      this.abortController = new AbortController();
    }
    this.consecutiveMistakes = 0;
    const extra = await this.checkPrompt(text);
    if (extra === null) {
      return;
    }
    const repoExtra = await this.maybeExpandInlineRepoMention(text);
    const content = await this.withEnvironment(`<user_message>\n${this.fitUserText(text)}\n</user_message>${this.fitMentions(repoExtra + extra, text)}`, false);
    this.apiMessages.push({ role: 'user', content, ts: Date.now() });
    await this.loop();
  }

  /** F12: Returns a detailed inspection of what will go into the next LLM request and why. */
  async inspectContext(): Promise<ContextInspectionReport> {
    const settings = withMessageBudget(this.options.getSettings());
    const { single, layered } = await this.buildPrompts(settings, this.resolveTurnModel(settings).selection, 'inspect');
    return (layered?.task || single).report;
  }

  /** F12: Excludes or re-includes a context item (`rules`, `mcp`, `repo_map`, `msg:<idx>`) from future turns. */
  setContextItemExcluded(id: string, excluded: boolean): void {
    if (id === 'system_base' || id === 'msg:0') {
      return;
    }
    if (excluded) {
      this.excludedContextIds.add(id);
    } else {
      this.excludedContextIds.delete(id);
    }
    // Force full self-contained prompt on next turn so server thread does not retain excluded items
    this.thread = undefined;
    this.options.callbacks.onState(this);
    this.options.callbacks.persist?.(this);
  }

  getExcludedContextIds(): string[] {
    return [...this.excludedContextIds];
  }

  respond(askId: string, response: AskResponse): void {
    if (!this.pendingAsk || this.pendingAsk.id !== askId) {
      return;
    }
    const pending = this.pendingAsk;
    this.pendingAsk = undefined;
    const message = this.uiMessages.find((entry) => entry.id === askId);
    if (message?.ask) {
      message.ask.resolved = true;
      message.ask.response = response.response;
      if (message.status === 'pending') {
        message.status = response.response === 'no' ? 'rejected' : 'approved';
      }
      this.emit(message);
    }
    if (response.response === 'message' && response.text) {
      this.say({ type: 'user', text: response.text, images: response.images });
    }
    if (!(pending.kind === 'api_failed' && response.response === 'no')) {
      this.clearBanner();
    }
    this.setState('running');
    pending.resolve(response);
  }

  /**
   * 4.6.0: makes a finished task idle: a result that waits for feedback is accepted and the turn gets
   * to its end. The loop needs a moment for that; /compact and "restore checkpoint" looked at once and
   * refused with "the task is running" the first time. False: the task works or asks something else.
   */
  async settle(): Promise<boolean> {
    if (this.looping && this.pendingAsk?.kind === 'completion_result') {
      // A message typed during the last step goes to the model next, so the loop does not end here.
      const ended = this.queuedUserMessages.length > 0
        ? undefined
        : new Promise<void>((resolve) => this.loopWaiters.push(resolve));
      this.respond(this.pendingAsk.id, { response: 'yes' });
      await ended;
    }
    return !this.looping;
  }

  /**
   * Re-evaluates a waiting approval prompt when auto-approve settings, allowed commands,
   * or permission mode change while a task is waiting on user confirmation.
   */
  recheckPendingApproval(): void {
    if (!this.pendingAsk) {
      return;
    }
    const settings = this.options.getSettings();
    if (!settings.autoApprove.enabled && !settings.fullAuto) {
      return;
    }
    const pending = this.pendingAsk;
    const message = this.uiMessages.find((entry) => entry.id === pending.id);
    if (!message) {
      return;
    }
    let shouldApprove = false;
    if (settings.fullAuto) {
      // 4.2: switching Full Auto on releases a waiting approval that Full Auto itself would run.
      const rule = this.gateVerdict?.humanRule || this.status.banner?.rule;
      if (pending.kind === 'command' && message.command?.command) {
        shouldApprove = !fullAutoRefuses(rule) && !fullAutoCommandBlock(message.command.command, settings.allowedCommands, settings.deniedCommands);
      } else if (pending.kind === 'mode_switch' || pending.kind === 'new_task') {
        shouldApprove = true;
      } else if (pending.kind === 'tool' && message.tool) {
        shouldApprove = !fullAutoRefuses(rule)
          && message.tool.name !== 'install_skill'
          && !(message.tool.outsideWorkspace && EDIT_TOOLS.has(message.tool.name));
      }
    } else if (pending.kind === 'command' && message.command?.command) {
      shouldApprove =
        settings.autoApprove.execute
        && isCommandAutoApproved(message.command.command, settings.allowedCommands, settings.deniedCommands);
    } else if (pending.kind === 'mode_switch') {
      shouldApprove = settings.autoApprove.modeSwitch;
    } else if (pending.kind === 'new_task') {
      shouldApprove = settings.autoApprove.subtasks;
    } else if (pending.kind === 'tool' && message.tool) {
      const outside = Boolean(message.tool.outsideWorkspace);
      if (READ_TOOLS.has(message.tool.name)) {
        shouldApprove = outside ? settings.autoApprove.readOutsideWorkspace : settings.autoApprove.read;
      } else if (EDIT_TOOLS.has(message.tool.name)) {
        const targetAbs = message.tool.path ? resolveWorkspacePath(this.options.host.cwd, message.tool.path) : undefined;
        const protectedConfig = targetAbs ? isProtectedAgentConfigPath(targetAbs, this.options.host.cwd) : undefined;
        shouldApprove = !protectedConfig && settings.autoApprove.write && (!outside || settings.autoApprove.readOutsideWorkspace);
      }
    }
    if (shouldApprove) {
      if (message.ask) {
        message.ask.autoApproved = true;
      }
      this.respond(pending.id, { response: 'yes' });
    }
  }

  abort(): void {
    this.abortController.abort();
    if (this.pendingAsk) {
      const pending = this.pendingAsk;
      this.pendingAsk = undefined;
      const message = this.uiMessages.find((entry) => entry.id === pending.id);
      if (message?.ask) {
        message.ask.resolved = true;
        if (message.status === 'pending') {
          message.status = 'rejected';
        }
        this.emit(message);
      }
      pending.resolve({ response: 'no' });
    }
      this.uiMessages.filter((message) => message.partial).forEach((message) => {
      message.partial = false;
      this.emit(message);
    });
    this.clearBanner();
    this.setState('aborted');
  }

  async restoreCheckpoint(seq: number): Promise<number> {
    const records = this.checkpoints.filter((record) => record.seq >= seq).sort((a, b) => b.seq - a.seq);
    let restored = 0;
    for (const record of records) {
      try {
        if (record.before === null) {
          if (this.options.host.deleteFile) {
            await this.options.host.deleteFile(record.path);
          } else {
            await fs.promises.rm(record.path, { force: true });
          }
        } else {
          await this.options.host.writeFile(record.path, record.before);
        }
        restored += 1;
      } catch (error) {
        this.say({ type: 'error', text: `Could not restore ${toPosixRelative(this.options.host.cwd, record.path)}: ${(error as Error).message}` });
      }
    }
    this.checkpoints = this.checkpoints.filter((record) => record.seq < seq);
    this.uiMessages.forEach((message) => {
      if (message.type === 'checkpoint' && message.checkpoint && message.checkpoint.seq >= seq) {
        message.checkpoint.restored = true;
        this.emit(message);
      }
    });
    this.thread = undefined;
    const note = `[Files were restored to checkpoint #${seq} by the user. ${restored} file change(s) were reverted. Re-read files before editing them again.]`;
    this.apiMessages.push({ role: 'user', content: note, ts: Date.now() });
    this.apiMessages.push({ role: 'assistant', content: 'Understood. I will re-read the files before making further changes.', ts: Date.now() });
    this.say({ type: 'info', text: `Restored ${restored} file change(s) to checkpoint #${seq}.` });
    this.options.callbacks.persist?.(this);
    return restored;
  }

  /**
   * F28: Rewinds BOTH workspace files and the session transcript (`apiMessages`, `uiMessages`,
   * `checkpoints`, and persisted journal snapshot) back to checkpoint `#seq` (defaults to latest).
   */
  async rewindToCheckpoint(seq?: number): Promise<{
    seq: number;
    restoredFiles: number;
    apiMessagesBefore: number;
    apiMessagesAfter: number;
  }> {
    if (this.looping) {
      throw new Error('Cannot rewind while the task is running; stop the active turn first.');
    }
    if (this.checkpoints.length === 0) {
      throw new Error('No checkpoints available to rewind.');
    }
    const targetSeq = seq !== undefined ? seq : this.checkpoints[this.checkpoints.length - 1].seq;
    const records = this.checkpoints.filter((record) => record.seq >= targetSeq).sort((a, b) => b.seq - a.seq);
    if (records.length === 0) {
      throw new Error(`Checkpoint #${targetSeq} not found (available: ${this.checkpoints.map((c) => `#${c.seq}`).join(', ')}).`);
    }

    let restoredFiles = 0;
    for (const record of records) {
      if (record.before === null) {
        if (this.options.host.deleteFile) {
          await this.options.host.deleteFile(record.path);
        } else {
          await fs.promises.rm(record.path, { force: true });
        }
      } else {
        await this.options.host.writeFile(record.path, record.before);
      }
      restoredFiles += 1;
    }

    const earliest = records[records.length - 1];
    const apiMessagesBefore = this.apiMessages.length;
    if (earliest.apiMessageCount !== undefined && earliest.apiMessageCount >= 0) {
      this.apiMessages = this.apiMessages.slice(0, earliest.apiMessageCount);
    }
    if (earliest.uiMessageCount !== undefined && earliest.uiMessageCount >= 0) {
      this.uiMessages = this.uiMessages.slice(0, earliest.uiMessageCount);
    }

    this.checkpoints = this.checkpoints.filter((record) => record.seq < targetSeq);
    this.editedFilesSet.clear();
    for (const remaining of this.checkpoints) {
      this.editedFilesSet.add(toPosixRelative(this.options.host.cwd, remaining.path));
    }
    this.didEditFile = this.checkpoints.length > 0;
    this.started = this.apiMessages.length > 0;
    this.thread = undefined;
    this.completionResult = undefined;
    this.clearBanner();
    this.setState('idle');
    this.emitEvent({
      type: 'rewind',
      checkpoint: targetSeq,
      restoredFiles,
      apiMessagesAfter: this.apiMessages.length,
    });
    this.options.callbacks.persist?.(this);
    return {
      seq: targetSeq,
      restoredFiles,
      apiMessagesBefore,
      apiMessagesAfter: this.apiMessages.length,
    };
  }

  /**
   * F28: Injects output from a user-initiated `!command` REPL execution into the session context
   * so subsequent model requests see the exact command, exit code, and redacted output.
   */
  injectLocalCommand(command: string, result: CommandResult): void {
    const cleanOut = scrubSecretsFromText(truncateOutput(result.output || '', 200));
    const exitLabel = result.timedOut ? 'timed_out' : String(result.exitCode ?? 'null');
    const block = [
      `<local_command command=${JSON.stringify(command)} exit_code=${JSON.stringify(exitLabel)}>`,
      cleanOut || '(no output)',
      '</local_command>',
    ].join('\n');

    this.say({
      type: 'command',
      command: {
        command,
        cwd: this.options.host.cwd,
        output: cleanOut,
        exitCode: result.exitCode,
        running: false,
      },
      status: result.exitCode === 0 && !result.timedOut ? 'done' : 'error',
    });
    this.apiMessages.push({ role: 'user', content: block, ts: Date.now() });
    this.apiMessages.push({
      role: 'assistant',
      content: 'Recorded local shell command output in session context.',
      ts: Date.now(),
    });
    this.thread = undefined;
    this.options.callbacks.persist?.(this);
  }

  setMode(mode: string): void {
    if (mode === this.mode) {
      return;
    }
    // 4.5.2: keep the Perplexity thread; the next follow-up carries the new mode's instructions
    // (thread.mode differs from this.mode) instead of opening a new thread on every
    // Architect → Code → Debug switch.
    this.mode = mode;
    this.rulesCache = undefined;
    this.emitEvent({ type: 'mode', mode });
    this.options.callbacks.onModeChanged?.(this, mode);
    this.options.callbacks.persist?.(this);
  }

  toJSON(): PersistedTask {
    let checkpointBudget = 20_000_000;
    const checkpoints = [...this.checkpoints].reverse().filter((record) => {
      checkpointBudget -= (record.before || '').length;
      return checkpointBudget > 0;
    }).reverse();
    return {
      version: 1,
      id: this.id,
      parentId: this.parentId,
      createdAt: this.createdAt,
      updatedAt: Date.now(),
      title: this.title,
      workspace: this.options.host.cwd,
      mode: this.mode,
      modelId: this.lastModelId,
      apiMessages: this.apiMessages,
      uiMessages: this.uiMessages,
      todos: this.todos,
      thread: this.thread,
      checkpoints,
      status: this.status.askKind === 'completion_result' ? 'completed' : this.status.state,
      requestCount: this.status.requestCount,
      completionResult: this.completionResult,
      routeLine: this.status.routeLine,
      excludedContextIds: this.excludedContextIds.size > 0 ? [...this.excludedContextIds] : undefined,
      worktreeName: this.status.worktreeName,
      worktreePath: this.worktreePath,
      mainRepoRoot: this.mainRepoRoot,
      worktreeBaseCommit: this.worktreeBaseCommit,
      worktreeWarning: this.status.worktreeWarning,
      worktreeCard: this.status.worktreeCard,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Agent loop
  // ---------------------------------------------------------------------------------------------

  private async loop(): Promise<void> {
    if (this.looping) {
      return;
    }
    this.looping = true;
    this.setState('running');
    try {
      while (!this.abortController.signal.aborted) {
        const settings = this.options.getSettings();
        if (this.requestsSinceLimitPrompt >= settings.maxRequests) {
          this.setBanner(
            'needs_attention',
            'needs attention',
            `Reached the limit of ${this.requestsSinceLimitPrompt} requests in a row`,
            `maxRequests=${settings.maxRequests}`
          );
          const autoExtend = Boolean(settings.fullAuto) && this.fullAutoLimitExtensions < FULL_AUTO_LIMIT_EXTENSIONS;
          if (autoExtend) {
            this.fullAutoLimitExtensions += 1;
            this.say({ type: 'info', text: `Full Auto: ${this.requestsSinceLimitPrompt} requests in a row, continuing (${this.fullAutoLimitExtensions}/${FULL_AUTO_LIMIT_EXTENSIONS} automatic extensions).` });
            this.clearBanner();
          }
          const answer: AskResponse = autoExtend ? { response: 'yes' } : await this.ask('request_limit', {
            type: 'info',
            text: `The task has made ${this.requestsSinceLimitPrompt} requests in a row. Continue?`,
          });
          if (answer.response === 'no') {
            this.setState('idle');
            return;
          }
          this.requestsSinceLimitPrompt = 0;
          if (answer.response === 'message' && answer.text) {
            this.apiMessages.push({ role: 'user', content: `<user_message>\n${answer.text}\n</user_message>`, ts: Date.now() });
          }
        }

        const result = await this.request(settings);
        if (!result) {
          return; // aborted or the user gave up after an API failure
        }

        const outcome = await this.handleAssistantResponse(result, settings);
        if (this.queuedUserMessages.length > 0 && !this.abortController.signal.aborted) {
          const queued = this.queuedUserMessages.splice(0);
          const mergedText = queued.map((entry) => entry.text).filter(Boolean).join('\n\n');
          if (mergedText) {
            this.consecutiveMistakes = 0;
            const extra = await this.checkPrompt(mergedText);
            if (extra !== null) {
              const repoExtra = await this.maybeExpandInlineRepoMention(mergedText);
              const content = await this.withEnvironment(`<user_message>\n${this.fitUserText(mergedText)}\n</user_message>${this.fitMentions(repoExtra + extra, mergedText)}`, false);
              this.apiMessages.push({ role: 'user', content, ts: Date.now() });
              continue;
            }
          }
        }
        if (outcome === 'stop') {
          return;
        }
      }
    } catch (error) {
      if (!this.abortController.signal.aborted) {
        this.say({ type: 'error', text: (error as Error).message || String(error) });
        this.setState('error');
      }
    } finally {
      this.looping = false;
      this.loopWaiters.splice(0).forEach((resolve) => resolve());
      if (this.status.state === 'running') {
        this.setState('idle');
      }
      this.options.callbacks.persist?.(this);
    }
  }

  private async maybeExpandInlineRepoMention(text: string): Promise<string> {
    if (text.includes('<repo_map>')) {
      return '';
    }
    if (!/(^|\s)@repo(?=\s|$|[,.;:!?])/.test(text)) {
      return '';
    }
    const settings = this.options.getSettings();
    const host = this.options.host;
    const editedInTask = [...new Set(this.checkpoints.map((cp) => toPosixRelative(host.cwd, cp.path)))];
    const map = await buildRepoMap({
      cwd: host.cwd,
      maxChars: settings.repoMapMaxChars ?? 6000,
      activeFile: host.activeFile?.(),
      openFiles: host.openTabs?.() || host.visibleFiles?.(),
      changedFiles: editedInTask.length > 0 ? editedInTask : undefined,
      queryText: text,
    });
    return `\n\n<repo_map>\n${map.text}\n</repo_map>`;
  }

  /** 4.6.0: rules, MCP list, project map and harness for the current mode. */
  private async collectServiceContext(settings: AgentSettings): Promise<ServiceContext> {
    const selection = this.options.getSelection();
    const mode = this.modeConfig;
    const host = this.options.host;
    const webSearch = selection.webSearch !== undefined
      ? selection.webSearch
      : settings.webSearch === 'always' ? true : settings.webSearch === 'never' ? false : mode.webSearchDefault;
    const budget = resolveMessageBudget(settings);
    const instructions = [mode.customInstructions, settings.modeInstructions[mode.slug], settings.customInstructions]
      .filter((text): text is string => Boolean(text));
    const customLen = instructions.reduce((sum, text) => sum + text.length, 0);
    const rules = await this.getRules();
    // 4.5.1: AGENTS.md / CLAUDE.md / rules beyond the inline budget become outline + head + path.
    const inline = digestRules({ rules, cwd: host.cwd, maxChars: Math.max(1_000, budget.rulesInlineMax - customLen) });
    const mcp = await this.mcpSection();

    const rulesExcluded = this.excludedContextIds.has('rules');
    const mcpExcluded = this.excludedContextIds.has('mcp');
    const renderHarness = (rulesText: string) => buildSystemPrompt({
      mode,
      cwd: host.cwd,
      settings: {
        customInstructions: rulesExcluded ? '' : settings.customInstructions,
        modeInstructions: rulesExcluded ? {} : settings.modeInstructions,
        language: settings.language,
        maxPromptChars: settings.maxPromptChars,
        diffEnabled: settings.diffEnabled,
      },
      rules: rulesExcluded ? '' : rulesText,
      webSearch,
      mcpSection: mcpExcluded ? '' : mcp,
      autoSkills: settings.autoSkills,
      fullAuto: settings.fullAuto,
    });

    let repoMap: string | undefined;
    let repoMapOmittedFiles: number | undefined;
    const hasInlineRepoMap = this.apiMessages.some((m) => m.content.includes('<repo_map>'));
    if (settings.repoMapEnabled && !hasInlineRepoMap && !isBroadScanRoot(host.cwd)) {
      const editedInTask = [...new Set(this.checkpoints.map((cp) => toPosixRelative(host.cwd, cp.path)))];
      const mapResult = await buildRepoMap({
        cwd: host.cwd,
        maxChars: budget.repoMapMax,
        activeFile: host.activeFile?.(),
        openFiles: host.openTabs?.() || host.visibleFiles?.(),
        changedFiles: editedInTask.length > 0 ? editedInTask : undefined,
        queryText: this.apiMessages[0]?.content || this.title,
      });
      repoMap = mapResult.text;
      repoMapOmittedFiles = mapResult.omittedFiles;
    }
    return { rules, rulesInline: inline.text, digested: inline.digested, instructions, mcp, repoMap, repoMapOmittedFiles, renderHarness };
  }

  /** One message with everything in it or, with `plan`, the task message that follows the setup. */
  private assemblePrompt(settings: AgentSettings, service: ServiceContext, messages: readonly ApiMessage[], plan?: SetupPlan): AssembledPrompt {
    const rules = plan ? service.rules : service.rulesInline;
    return assembleAndInspectPrompt({
      baseSystemPrompt: service.renderHarness(rules),
      systemIncludesRulesAndMcp: true,
      rulesBlock: [...service.instructions, rules].filter(Boolean).join('\n\n') || undefined,
      mcpSection: service.mcp || undefined,
      repoMapBlock: service.repoMap,
      repoMapReason: settings.repoMapEnabled
        ? 'Added automatically by repoMapEnabled (active file and current diff first)'
        : 'Added by an @repo mention in the message',
      repoMapOmittedFiles: service.repoMapOmittedFiles,
      messages,
      maxPromptChars: settings.maxPromptChars,
      autoCompactThresholdRatio: settings.autoCompactThreshold ?? 0.8,
      autoCompactKeepSteps: settings.autoCompactKeepSteps ?? 4,
      excludedIds: this.excludedContextIds,
      lastCompactionStats: this.lastCompactionStats,
      setupLayer: plan && {
        preamble: taskMessagePreamble(plan),
        messages: plan.messages.length,
        chars: plan.messages.reduce((sum, message) => sum + message.length, 0),
        repoMapIncluded: plan.repoMapIncluded,
      },
    });
  }

  private fitPrompt(settings: AgentSettings, service: ServiceContext, messages: readonly ApiMessage[], plan?: SetupPlan): AssembledPrompt {
    const { promptBudget } = resolveMessageBudget(settings);
    let maxPromptChars = settings.maxPromptChars;
    let assembled = this.assemblePrompt(settings, service, messages, plan);
    // The assembler keeps a few minimums (system prompt floor, last two steps); when they add up
    // to more than one message, rebuild with a tighter budget instead of letting Perplexity cut it.
    for (let shrink = 0; shrink < 3 && assembled.fullPrompt.length > promptBudget; shrink += 1) {
      maxPromptChars = Math.max(6_000, maxPromptChars - (assembled.fullPrompt.length - promptBudget) - 1_000);
      assembled = this.assemblePrompt({ ...settings, maxPromptChars }, service, messages, plan);
    }
    return assembled;
  }

  /**
   * 4.6.0: whether requests of this task may put the harness and service files into setup messages.
   * Setup messages belong to a thread, so requests that never reuse one keep everything in one message.
   */
  private layersMode(settings: AgentSettings, selection: ModelSelection): ContextLayersMode {
    const mode = normalizeContextLayers(settings.contextLayers);
    if (mode === 'off' || !this.options.provider.supportsSetup || !this.canReuseThread(settings)) {
      return 'off';
    }
    return resolveComputeRoute(selection.baseModelId, selection.thinking, selection.computeMode).searchMode === 'search' ? mode : 'off';
  }

  private canReuseThread(settings: AgentSettings): boolean {
    return settings.contextStrategy !== 'full' && this.excludedContextIds.size === 0;
  }

  /**
   * 4.6.0: builds what a new thread would get. The service files move into setup messages when one
   * message cannot hold them next to the task and the transcript; when even that is not enough, older
   * turns are compacted. A live thread already holds the history, so there (`live`) all of this is
   * only the fallback for a thread that breaks, and the transcript itself stays as it is.
   */
  private async buildPrompts(
    settings: AgentSettings,
    selection: ModelSelection,
    purpose: 'new' | 'rotated' | 'live' | 'inspect'
  ): Promise<RequestPrompts> {
    const service = await this.collectServiceContext(settings);
    const layers = this.layersMode(settings, selection);
    const plan = layers === 'off'
      ? undefined
      : buildSetupMessages({
          renderHarness: service.renderHarness,
          rules: service.rules,
          cwd: this.options.host.cwd,
          repoMap: service.repoMap,
          messageMax: resolveMessageBudget(settings).promptBudget,
        });
    const build = (messages: readonly ApiMessage[]): RequestPrompts => {
      const single = this.fitPrompt(settings, service, messages);
      const crowded = service.digested.length > 0
        || single.systemTrimmed
        || single.transcriptCut
        || single.report.totalChars >= single.report.autoCompactThresholdChars;
      return plan && (layers === 'always' || crowded)
        ? { service, single, layered: { plan, task: this.fitPrompt(settings, service, messages, plan) } }
        : { service, single };
    };
    const prompts = build(this.apiMessages);
    if (purpose === 'inspect') {
      return prompts;
    }
    const compacted = this.compactTranscript((prompts.layered?.task || prompts.single).systemPrompt.length, settings, purpose === 'rotated');
    if (!compacted) {
      return prompts;
    }
    if (purpose !== 'live') {
      this.applyCompaction(compacted);
    }
    return build(compacted.messages);
  }

  /** Summarizes older turns when the prompt is over the threshold (or `force`d). Changes nothing itself. */
  private compactTranscript(systemChars: number, settings: AgentSettings, force: boolean): StructuredCompactionResult | undefined {
    const thresholdRatio = settings.autoCompactThreshold ?? 0.8;
    const check = checkAutoCompactThreshold({
      systemChars,
      messages: this.apiMessages,
      maxPromptChars: settings.maxPromptChars,
      thresholdRatio,
    });
    // `force`: the thread hit threadContextChars; the new thread starts from a summary (unless
    // auto-compaction is switched off with autoCompactThreshold = 0).
    if (!(check.shouldCompact || (force && thresholdRatio > 0))) {
      return undefined;
    }
    // The assembler gives the first message 45 % of the room next to the system prompt, or more when
    // the other messages leave it free.
    const room = Math.max(8_000, settings.maxPromptChars - systemChars - PROMPT_FRAME_CHARS);
    // 4.6.0: steps that do not fit are summarized; the window used to drop them without a trace.
    for (let keepSteps = Math.max(1, Math.floor(settings.autoCompactKeepSteps ?? 4)); keepSteps >= 1; keepSteps -= 1) {
      const compacted = structuredAutoCompact({
        messages: this.apiMessages,
        todos: this.todos,
        keepSteps,
        maxSummaryChars: Math.max(1500, Math.floor(settings.maxPromptChars * 0.2)),
        maxEnvelopeChars: Math.floor(room * 0.45),
        maxTotalChars: room,
      });
      if (compacted.compactedMessages === 0) {
        if (estimateMessagesChars(this.apiMessages) <= room) {
          return undefined;
        }
        continue;
      }
      if (keepSteps === 1 || estimateMessagesChars(compacted.messages) <= room) {
        return compacted.after < compacted.before ? compacted : undefined;
      }
    }
    return undefined;
  }

  private applyCompaction(compacted: StructuredCompactionResult): void {
    this.apiMessages = compacted.messages;
    this.lastCompactionStats = {
      before: compacted.before,
      after: compacted.after,
      compactedMessages: compacted.compactedMessages,
    };
    this.thread = undefined;
    this.emitEvent({ type: 'compacted', before: compacted.before, after: compacted.after });
    this.say({
      type: 'info',
      text: `Context auto-compacted (${compacted.before} → ${compacted.after} chars, last ${compacted.keptSteps} steps kept).`,
    });
  }

  /** 4.6.0: tells the user when rule files did not go out in full. */
  private noteShortenedRules(prompts: RequestPrompts, settings: AgentSettings): void {
    const files = prompts.layered ? prompts.layered.plan.digested : prompts.service.digested;
    const key = `${prompts.layered ? 'setup' : 'inline'}:${files.join('|')}`;
    if (files.length === 0 || this.lastRulesDigestNotice === key) {
      return;
    }
    this.lastRulesDigestNotice = key;
    this.say({
      type: 'info',
      text: prompts.layered
        ? `Project rules are longer than the setup messages allow: ${files.join(', ')} sent as outline + beginning; the agent reads the rest with read_file.`
        : `Project rules exceed the inline budget (${resolveMessageBudget(settings).rulesInlineMax} chars): ${files.join(', ')} sent as outline + beginning; the agent reads the rest with read_file.`,
    });
  }

  /** 4.6.0: what a live thread has to hear after a mode switch; empty when nothing changed for it. */
  private modeBrief(prompts: RequestPrompts, settings: AgentSettings, selection: ModelSelection): string {
    const mode = this.modeConfig;
    if (!this.thread || this.thread.mode === mode.slug) {
      return '';
    }
    const full = `[Mode switched to ${mode.name} (${mode.slug}). The instructions below replace the earlier system instructions of this thread; follow them from now on.]\n\n${prompts.single.systemPrompt}\n\n[End of the updated instructions. Latest message:]\n\n`;
    const previous = this.threadInstructions;
    if (!previous || this.layersMode(settings, selection) === 'off') {
      return full;
    }
    const latest = this.apiMessages[this.apiMessages.length - 1]?.content.length || 0;
    const brief = buildModeBrief({
      mode,
      previous,
      harness: prompts.service.renderHarness(''),
      rules: prompts.service.rules,
      cwd: this.options.host.cwd,
      maxChars: Math.max(6_000, resolveMessageBudget(settings).promptBudget - latest - 1_000),
    });
    return brief.length < full.length ? brief : full;
  }

  private resolveTurnModel(settings: AgentSettings): ResolvedActionModel {
    return resolveActionModelSelection({
      baseSelection: this.options.getSelection(),
      routing: settings.modelRouting,
      mode: this.mode,
      isSubtask: Boolean(this.parentId),
      subagentModelId: this.options.subagentModelId,
    });
  }

  private async request(rawSettings: AgentSettings): Promise<CompletionResult | undefined> {
    // 4.5.1: one Perplexity message holds ~40 000 chars; maxPromptChars above that was never honoured.
    const settings = withMessageBudget(rawSettings);
    const messageBudget = resolveMessageBudget(rawSettings);
    while (!this.abortController.signal.aborted) {
      const resolvedModel = this.resolveTurnModel(settings);
      const selection = resolvedModel.selection;
      const routedRole = resolvedModel.routed
        ? (resolvedModel.source === 'subagent' ? 'subagent' : resolvedModel.role)
        : undefined;
      const routeKey = `${selection.baseModelId}:${selection.thinking}:${selection.computeMode || 'search'}`;
      if (resolvedModel.routed && this.lastRoutedModelKey && this.lastRoutedModelKey !== routeKey) {
        this.say({
          type: 'info',
          text: `Model routing [${routedRole || this.mode}]: switched to ${this.options.getModelLabel(selection.baseModelId, selection.thinking, selection.computeMode)}.`,
        });
      }
      this.lastRoutedModelKey = routeKey;
      const mode = this.modeConfig;
      const webSearch = selection.webSearch !== undefined
        ? selection.webSearch
        : settings.webSearch === 'always' ? true : settings.webSearch === 'never' ? false : mode.webSearchDefault;
      // 4.5.2: one Perplexity thread is used until it carries threadContextChars (200 000 by
      // default). Before, auto-compaction at 80 % of maxPromptChars (~31k since 4.5.1) dropped the
      // thread every few steps, so almost every task opened several new Perplexity threads.
      const threadReusable = this.canReuseThread(settings);
      let threadRotated = false;
      if (this.thread && threadReusable) {
        const used = this.thread.contextChars || 0;
        const sent = this.thread.messages || 0;
        const latestForEstimate = this.apiMessages[this.apiMessages.length - 1];
        const nextChars = Math.min(messageBudget.messageLimit, (latestForEstimate?.content.length || 0) + 600);
        const charsFull = used + nextChars > messageBudget.threadContextChars;
        const messagesFull = sent >= messageBudget.threadMaxMessages;
        if (charsFull || messagesFull) {
          this.thread = undefined;
          threadRotated = true;
          this.say({
            type: 'info',
            text: messagesFull
              ? `Perplexity thread has ${sent} of ${messageBudget.threadMaxMessages} messages. Continuing in a new thread with a summary of the work so far.`
              : `Perplexity thread holds ${used} of ${messageBudget.threadContextChars} chars. Continuing in a new thread with a summary of the work so far.`,
          });
          this.emitEvent({
            type: 'thread_rotated',
            chars: used,
            limit: messageBudget.threadContextChars,
            messages: sent,
            maxMessages: messageBudget.threadMaxMessages,
          });
        }
      }
      // Inside a live thread Perplexity already holds the history: compaction would only throw the
      // thread away. It runs for self-contained prompts and when a full thread is rotated.
      const prompts = await this.buildPrompts(settings, selection, threadRotated ? 'rotated' : this.thread && threadReusable ? 'live' : 'new');
      let projectCollectionUuid: string | undefined;
      let projectAccountId: string | undefined;
      let projectAttachments: string[] | undefined;
      let projectNote = '';
      if (settings.projectMode && this.options.prepareProjectContext) {
        try {
          const priorityPaths = [
            ...(this.options.host.activeFile?.() ? [this.options.host.activeFile()!] : []),
            ...(this.options.host.openTabs?.() || []),
            ...this.editedFilesSet,
          ];
          const synced = await this.options.prepareProjectContext(priorityPaths);
          if (synced?.skippedReason) {
            if (this.lastProjectNotice !== synced.skippedReason) {
              this.lastProjectNotice = synced.skippedReason;
              this.say({ type: 'info', text: synced.skippedReason });
            }
          } else if (synced?.collectionUuid) {
            projectCollectionUuid = synced.collectionUuid;
            projectAccountId = synced.projectAccountId;
            const newlyAttached = (synced.attachedPaths || []).filter((p) => !this.announcedProjectFiles.has(p));
            const shouldAttachNow = !this.thread || (synced.uploadedNow && synced.uploadedNow.length > 0) || newlyAttached.length > 0;
            if (shouldAttachNow && synced.attachments && synced.attachments.length > 0) {
              projectAttachments = synced.attachments;
              for (const rel of synced.attachedPaths || []) {
                this.announcedProjectFiles.add(rel);
              }
              projectNote = formatProjectFilesNote(synced.projectTitle || 'Workspace', synced.attachedPaths || []);
            }
            const noticeKey = `${synced.collectionUuid}:${synced.createdProject ? 'created' : 'ok'}:${(synced.uploadedNow || []).join(',')}`;
            if (this.lastProjectNotice !== noticeKey && (synced.createdProject || (synced.uploadedNow && synced.uploadedNow.length > 0))) {
              this.lastProjectNotice = noticeKey;
              const parts: string[] = [];
              if (synced.createdProject) {
                parts.push(`Created Perplexity Project "${synced.projectTitle}"`);
              } else {
                parts.push(`Project "${synced.projectTitle}"`);
              }
              if (synced.uploadedNow && synced.uploadedNow.length > 0) {
                parts.push(`uploaded ${synced.uploadedNow.length} code file(s)`);
              }
              this.say({ type: 'info', text: `${parts.join(' · ')}.` });
            }
          }
        } catch (error) {
          const msg = `Experimental Project Mode fell back to standard prompt: ${(error as Error).message}`;
          if (this.lastProjectNotice !== msg) {
            this.lastProjectNotice = msg;
            this.say({ type: 'info', text: msg });
          }
        }
      }

      const latest = this.apiMessages[this.apiMessages.length - 1];
      // Last line of defence: never hand Perplexity a message it will cut at the end.
      const guard = (text: string) => enforceMessageLimit(projectNote ? `${text}\n\n${projectNote}` : text, messageBudget.messageLimit);
      const continues = Boolean(threadReusable && this.thread && latest?.role === 'user');
      const modeBrief = continues ? this.modeBrief(prompts, settings, selection) : '';
      const followUp = continues
        ? guard(modeBrief + buildFollowUpPrompt(latest, `Current mode: ${mode.slug}.`, messageBudget.messageLimit - MESSAGE_LIMIT_RESERVE - projectNote.length - modeBrief.length))
        : undefined;
      const full = guard(prompts.single.fullPrompt);
      const task = prompts.layered ? guard(prompts.layered.task.fullPrompt) : undefined;
      const setup = prompts.layered && task ? { messages: prompts.layered.plan.messages, workPrompt: task.prompt } : undefined;
      if (!followUp) {
        this.noteShortenedRules(prompts, settings);
      }
      const trimmed = (followUp || task || full).cut;
      if (trimmed > 0) {
        this.say({
          type: 'info',
          text: `Message trimmed by ${trimmed} chars to stay under the ${messageBudget.messageLimit}-character Perplexity limit.`,
        });
      }

      const startedAt = Date.now();
      this.stepBoundaryApiLen = this.apiMessages.length;
      this.stepBoundaryUiLen = this.uiMessages.length;
      const reqMessage = this.say({
        type: 'api_req',
        text: this.options.getModelLabel(selection.baseModelId, selection.thinking, selection.computeMode),
        partial: true,
        meta: routedRole ? { routedRole } : {},
      });
      let streamMessage: UiMessage | undefined;
      let reasoningMessage: UiMessage | undefined;
      let lastEmit = 0;

      const onText = (fullText: string) => {
        if (fullText === '') {
          if (streamMessage) {
            streamMessage.text = '';
            this.emit(streamMessage);
          }
          return;
        }
        const now = Date.now();
        if (now - lastEmit < 80) {
          return;
        }
        lastEmit = now;
        const parsed = parseAssistantMessage(fullText, { partial: true });
        if (parsed.reasoning) {
          reasoningMessage = reasoningMessage || this.say({ type: 'reasoning', text: '', partial: true });
          reasoningMessage.text = parsed.reasoning;
          this.emit(reasoningMessage);
        }
        const preview = parsed.text + (parsed.tool ? `\n\n_${toolActivityLabel(parsed.tool.name)}…_` : '');
        if (preview.trim()) {
          streamMessage = streamMessage || this.say({ type: 'text', text: '', partial: true });
          streamMessage.text = preview;
          this.emit(streamMessage);
        }
      };

      this.emitEvent({ type: 'request_start', model: selection.baseModelId });
      try {
        const result = await this.options.provider.complete({
          fullPrompt: full.prompt,
          setup,
          followUpPrompt: followUp?.prompt,
          thread: this.thread,
          baseModelId: selection.baseModelId,
          thinking: selection.thinking,
          computeMode: selection.computeMode,
          stopOnFallback: Boolean(settings.stopOnFallback),
          webSearch,
          collectionUuid: projectCollectionUuid,
          projectAccountId,
          attachments: projectAttachments,
          signal: this.abortController.signal,
          onText,
          onInfo: (text) => this.say({ type: 'info', text }),
          onRetry: ({ reason, rule }) => {
            this.setBanner('retrying', 'retrying request', reason, rule);
          },
          onAccount: (account, model) => {
            reqMessage.meta = { ...reqMessage.meta, account, model };
            reqMessage.text = model;
            this.emit(reqMessage);
          },
        });
        if (this.status.banner?.phase === 'retrying') {
          this.clearBanner();
        }
        const requestedComputeLabel = getComputeModeOption(selection.computeMode).label;
        const requestedModelLabel = this.options.getModelLabel(selection.baseModelId, selection.thinking, selection.computeMode);
        const routeSummary = result.route || buildRouteSummary({
          requestedModeLabel: requestedComputeLabel,
          requestedModelLabel,
          actualModeLabel: requestedComputeLabel,
          reportedModel: result.meta?.reportedModel,
        });
        this.status.routeLine = routeSummary.line;
        const setupMessages = result.setupMessages || 0;
        this.status.requestCount += 1 + setupMessages;
        this.apiRetries = 0;
        this.requestsSinceLimitPrompt += 1;
        this.lastModelId = selection.baseModelId;
        // 4.5.2: count what the thread carries (sent + received) to know when to start a new one.
        const carried = result.usedFollowUp ? (this.thread?.contextChars || 0) : 0;
        const carriedMessages = result.usedFollowUp ? (this.thread?.messages || 0) : 0;
        const nextThread = result.thread || this.thread;
        this.thread = nextThread
          ? {
              ...nextThread,
              contextChars: carried + (result.setupChars || 0) + (result.promptChars || 0) + (result.text?.length || 0),
              messages: carriedMessages + setupMessages + 1,
              // The mode this request was built for: the user may have switched while it was running.
              mode: mode.slug,
            }
          : undefined;
        if (!result.usedFollowUp || modeBrief) {
          // A new thread knows what it was opened with, unless the system prompt had to be shortened.
          const complete = result.usedFollowUp || setupMessages > 0 || !prompts.single.systemTrimmed;
          this.threadInstructions = complete
            ? rememberInstructions(prompts.service.renderHarness(''), prompts.service.rules, result.usedFollowUp ? this.threadInstructions : undefined)
            : undefined;
        }
        reqMessage.partial = false;
        reqMessage.meta = {
          ...reqMessage.meta,
          model: result.modelLabel,
          account: result.accountAlias,
          citations: result.citations.slice(0, 20),
          promptChars: result.promptChars,
          setupChars: result.setupChars,
          setupMessages: result.setupMessages,
          followUp: result.usedFollowUp,
          durationMs: Date.now() - startedAt,
          routeLine: routeSummary.line,
        };
        reqMessage.text = result.modelLabel;
        this.emit(reqMessage);
        this.options.callbacks.onState(this);
        this.emitEvent({
          type: 'request_end',
          model: result.modelLabel,
          account: result.accountAlias,
          promptChars: result.promptChars,
          setupChars: result.setupChars,
          setupMessages: result.setupMessages,
          durationMs: Date.now() - startedAt,
          followUp: result.usedFollowUp,
          ok: true,
          routeLine: routeSummary.line,
        });
        // The streamed preview is replaced by the final parsed content.
        this.removeMessage(streamMessage);
        this.removeMessage(reasoningMessage);
        return result;
      } catch (error) {
        this.removeMessage(streamMessage);
        this.removeMessage(reasoningMessage);
        reqMessage.partial = false;
        this.emit(reqMessage);
        const typed = error as Error & { kind?: string; rule?: string };
        this.emitEvent({ type: 'request_end', model: selection.baseModelId, promptChars: (followUp || task || full).prompt.length, durationMs: Date.now() - startedAt, followUp: Boolean(followUp), ok: false, error: typed.message });
        if (this.abortController.signal.aborted || typed.kind === 'aborted') {
          this.removeMessage(reqMessage);
          return undefined;
        }
        reqMessage.status = 'error';
        this.emit(reqMessage);
        if (
          (settings.fullAuto || (settings.autoApprove.enabled && settings.autoApprove.retry))
          && typed.kind !== 'no_account'
          && typed.kind !== 'fallback_blocked'
          && this.apiRetries < 4
        ) {
          this.apiRetries += 1;
          const retryDelayMs = computeBackoffWithJitterMs(this.apiRetries - 1);
          this.setBanner(
            'retrying',
            'retrying request',
            `Request failed (${typed.message}), retry ${this.apiRetries}/4`,
            'autoApprove.retry'
          );
          this.say({ type: 'info', text: `Request failed: ${typed.message}. Retrying (${this.apiRetries}/4)…` });
          await delay(retryDelayMs, this.abortController.signal);
          continue;
        }
        const failRule = typed.rule
          || (typed.kind === 'fallback_blocked'
            ? 'stopOnFallback'
            : typed.kind === 'no_account'
              ? 'accounts.none'
              : 'transport.api_failed');
        this.setBanner(
          'needs_attention',
          'needs attention',
          typed.message || 'The model request failed',
          failRule
        );
        const answer = await this.ask('api_failed', { type: 'error', text: typed.message || 'Request failed.' });
        if (answer.response === 'no') {
          this.setState('error');
          return undefined;
        }
        if (answer.response === 'message' && answer.text) {
          this.apiMessages.push({ role: 'user', content: `<user_message>\n${answer.text}\n</user_message>`, ts: Date.now() });
        }
      }
    }
    return undefined;
  }

  private async handleAssistantResponse(result: CompletionResult, settings: AgentSettings): Promise<'continue' | 'stop'> {
    const parsed = parseAssistantMessage(result.text);
    if (parsed.reasoning) {
      this.say({ type: 'reasoning', text: parsed.reasoning });
    }
    if (parsed.text) {
      this.say({ type: 'text', text: parsed.text, meta: { citations: result.citations.slice(0, 20) } });
    }

    const tool = parsed.tool;
    const batchLimit = Math.max(1, this.options.readBatchSize?.() ?? 1);
    const batch = tool && !tool.partial && READ_TOOLS.has(tool.name) && batchLimit > 1
      ? (parsed.readBatch || []).slice(0, batchLimit - 1)
      : [];
    const parallelSubtasks = tool
      && !tool.partial
      && tool.name === 'new_task'
      && (parsed.subtaskBatch?.length ?? 0) > 0
      && (this.mode === 'orchestrator' || Boolean(this.options.callbacks.startParallelSubtasks))
      ? (parsed.subtaskBatch || [])
      : [];
    // Store a normalized assistant message: prose + the executed tool call(s).
    const source = parsed.source ?? result.text;
    const executedCalls = tool ? [tool, ...batch, ...parallelSubtasks] : [];
    const assistantContent = tool
      ? `${parsed.text ? `${parsed.text}\n\n` : ''}${executedCalls.map((entry) => source.slice(entry.start, entry.end)).join('\n')}`
      : result.text.trim();
    this.apiMessages.push({ role: 'assistant', content: assistantContent, ts: Date.now() });
    this.emitEvent({ type: 'assistant', text: parsed.text.slice(0, 4000), tools: executedCalls.map((entry) => entry.name) });

    if (!tool) {
      return this.handleNoTool(parsed.text);
    }
    this.consecutiveNoTool = 0;

    if (tool.partial) {
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, 'The tool call was cut off before its closing tag. Send the complete tool call again (for large files, split the change into several apply_diff / insert_content calls).', settings);
    }

    if (!isToolAllowedForMode(tool.name, this.modeConfig) && !skillToolsForMode(this.modeConfig, Boolean(settings.autoSkills), Boolean(settings.fullAuto)).includes(tool.name)) {
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, `Tool '${tool.name}' is not available in ${this.modeConfig.name} mode. Use switch_mode to change to a mode that allows it, or use another tool.`, settings);
    }

    if (parallelSubtasks.length > 0) {
      const parOutcome = await this.executeParallelSubtasks([tool, ...parallelSubtasks], settings);
      if (parOutcome === 'stop') {
        return 'stop';
      }
      const ignoredAfterSubtasks = parsed.ignoredToolCount - parallelSubtasks.length;
      if (ignoredAfterSubtasks > 0) {
        this.appendToLastUser(`\n\n[Note: ${parallelSubtasks.length + 1} parallel new_task calls were executed; ${ignoredAfterSubtasks} additional non-new_task call(s) were ignored.]`);
      }
      return 'continue';
    }

    // 4.6.0: results of batched reads share one message: small files take what they need, large ones split the rest.
    const needs = await Promise.all(batch.map((call) => this.expectedReadChars(call)));
    const firstResult = this.apiMessages.length;
    this.sharedMessage = batch.length > 0 ? { used: 0, later: needs } : undefined;
    const result_ = await this.executeGated(tool, settings).finally(() => {
      this.sharedMessage = undefined;
    });
    if (result_ === 'stop') {
      return 'stop';
    }
    // Batched read-only calls: results are merged into one USER message, in order.
    for (const [index, extra] of batch.entries()) {
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      const before = this.apiMessages.length;
      const used = this.apiMessages.slice(firstResult).reduce((sum, message) => sum + message.content.length, 0);
      this.sharedMessage = { used, later: needs.slice(index + 1) };
      const outcome = await this.executeGated(extra, settings).finally(() => {
        this.sharedMessage = undefined;
      });
      const added = this.apiMessages.splice(before);
      if (added.length > 0) {
        this.appendToLastUser(`\n\n${added.map((message) => message.content).join('\n\n')}`);
      }
      if (outcome === 'stop') {
        return 'stop';
      }
    }
    const ignored = parsed.ignoredToolCount - batch.length;
    if (ignored > 0) {
      this.appendToLastUser(`\n\n[Note: only ${batch.length > 0 ? `the first ${batch.length + 1} read-only tool calls` : 'the first tool call'} of your message ${batch.length > 0 ? 'were' : 'was'} executed. ${ignored} additional tool call(s) were ignored. Batch only read-only tools (read_file, list_files, search_files, list_code_definition_names, glob_files, lsp); use one tool per message otherwise.]`);
    }
    if (this.consecutiveMistakes >= MAX_CONSECUTIVE_MISTAKES) {
      if ((settings.fullAuto || (settings.autoApprove.enabled && settings.autoApprove.retry)) && !this.didAutoMistakeRecovery) {
        this.didAutoMistakeRecovery = true;
        this.consecutiveMistakes = 0;
        this.appendToLastUser('\n\n[System recovery: Multiple consecutive tool calls failed. Re-read the target file with read_file to inspect its current contents before editing, verify all required XML parameter tags are closed, and use smaller apply_diff or write_to_file steps.]');
        return 'continue';
      }
      this.setBanner(
        'needs_attention',
        'needs attention',
        'Several tool calls in a row failed',
        `mistake_limit=${MAX_CONSECUTIVE_MISTAKES}`
      );
      const answer = await this.ask('mistake_limit', {
        type: 'error',
        text: 'The model is having trouble using tools correctly. You can give guidance (for example "read the file first" or "split the change into smaller steps") or try a different model.',
      });
      this.consecutiveMistakes = 0;
      this.didAutoMistakeRecovery = false;
      if (answer.response === 'no') {
        this.setState('idle');
        return 'stop';
      }
      if (answer.response === 'message' && answer.text) {
        this.appendToLastUser(`\n\n<user_message>\n${answer.text}\n</user_message>`);
      }
    }
    return 'continue';
  }

  private async handleNoTool(text: string): Promise<'continue' | 'stop'> {
    const previousUser = [...this.apiMessages].reverse().find((message, index) => index > 0 && message.role === 'user');
    const midTask = Boolean(previousUser && /^\[[a-z_]+( for '.*')?\] Result:/.test(previousUser.content));
    const tail = text.slice(-500);
    const looksUnfinished =
      /(?:^|[^\p{L}\p{N}_])(let me|i will|i'll|i am going to|i'm going to|next,? i|now i|сейчас|теперь|далее|давайте|приступим|перейдем|перейдём|проверю|проверим|исправлю|исправим|обновлю|обновим|создам|создадим|запущу|запустим|добавлю|добавим|выполню|выполним|прочитаю|прочитаем|посмотрю|посмотрим)(?=$|[^\p{L}\p{N}_])/iu.test(tail)
      || /[:…]\s*$/.test(tail.trim())
      || /\.\.\.\s*$/.test(tail.trim())
      || /<(read_file|write_to_file|apply_diff|insert_content|search_and_replace|execute_command|list_files|search_files|list_code_definition_names|glob_files|lsp|web_fetch|use_mcp_tool|access_mcp_resource|list_mcp_resources|mcp__[a-z0-9_-]+|update_todo_list|switch_mode|new_task|attempt_completion)\b/i.test(text);
    const hasIncompleteTodos = this.todos.some((todo) => todo.status !== 'completed');
    // 4.2 Full Auto: a plain mid-task reply would wait for a person, so the agent is told to go on.
    const fullAuto = Boolean(this.options.getSettings().fullAuto);
    if (midTask && (fullAuto || looksUnfinished || hasIncompleteTodos) && this.consecutiveNoTool < 2) {
      this.consecutiveNoTool += 1;
      this.apiMessages.push({ role: 'user', content: `${NO_TOOL_USED_REMINDER}${fullAuto ? '\n\nFull Auto is on: nobody will reply. Continue with a tool, or finish with attempt_completion and state your assumptions.' : ''}`, ts: Date.now() });
      return 'continue';
    }
    this.consecutiveNoTool = 0;
    // A plain answer: show it and wait for the user, like a chat reply.
    if (!text.trim()) {
      this.say({ type: 'error', text: 'The model returned an empty response.' });
    }
    this.setState('idle');
    return 'stop';
  }

  private pushToolError(toolName: string, message: string, _settings: AgentSettings): 'continue' {
    this.say({ type: 'error', text: `${toolName}: ${message}` });
    this.apiMessages.push({ role: 'user', content: formatToolResult(toolName, undefined, `[ERROR] ${message}`), ts: Date.now() });
    return 'continue';
  }

  /**
   * 4.5.1: keeps one tool result inside the Perplexity message budget. Over the limit, the full
   * output is saved to .perplexicode/context/ and the conversation keeps its head plus a pointer
   * (read_file path + start_line), instead of losing the middle.
   */
  private fitToolOutput(toolName: string, output: string, settings?: AgentSettings, max = this.pageMax(settings)): string {
    if (output.length <= max) {
      return output;
    }
    if (toolName === 'read_file') {
      // readFileTool already pages by characters; this only guards very wide numbered lines.
      return documentizeToolResult({ cwd: '', toolName, result: output, maxChars: max }).text;
    }
    return documentizeToolResult({ cwd: this.options.host.cwd, toolName, result: output, maxChars: max }).text;
  }

  /**
   * 4.6.0: size of one tool result or read_file page right now. A follow-up in a live thread carries
   * nothing else, so its pages are larger; a self-contained prompt shares the message with the harness.
   */
  private pageMax(settings: AgentSettings = this.options.getSettings()): number {
    const budget = resolveMessageBudget(settings);
    const live = Boolean(this.thread) && this.canReuseThread(settings);
    const page = live && this.layersPossible(settings) ? budget.threadToolResultMax : budget.toolResultMax;
    if (!this.sharedMessage) {
      return page;
    }
    const room = (live ? budget.promptBudget - 2_500 : Math.floor(budget.promptBudget / 2)) - this.sharedMessage.used;
    return Math.max(2_000, Math.min(page, shareOfMessage(room, this.sharedMessage.later)));
  }

  /**
   * 4.6.0: about how many characters a batched call will return. The call may still need an approval,
   * so the file is not opened: its size plus a third for line numbers. A guess that is too low would
   * cut a small file, one that is too high only takes a little from the large ones.
   */
  private async expectedReadChars(tool: ParsedToolUse): Promise<number> {
    if (tool.name !== 'read_file') {
      return Number.POSITIVE_INFINITY; // a list or a search may fill its whole page
    }
    const stat = await fs.promises.stat(resolveWorkspacePath(this.options.host.cwd, tool.params.path || '')).catch(() => undefined);
    if (!stat?.isFile()) {
      return 500; // an error message
    }
    const start = Number(tool.params.start_line) || 1;
    const end = Number(tool.params.end_line) || 0;
    const range = end >= start ? (end - start + 1) * 120 : Number.POSITIVE_INFINITY;
    return 300 + Math.ceil(Math.min(stat.size * 1.35, range));
  }

  private layersPossible(settings: AgentSettings): boolean {
    return this.layersMode(settings, this.resolveTurnModel(settings).selection) !== 'off';
  }

  private pushToolResult(toolName: string, detail: string | undefined, result: string, extra?: { images?: string[] }): void {
    // Safety net for the ~40 other call sites: nothing larger than one page enters the transcript.
    const page = this.pageMax();
    const bounded = result.length > page + 2_000 ? this.fitToolOutput(toolName, result, undefined, page) : result;
    const content = formatToolResult(toolName, detail, bounded);
    void extra;
    this.apiMessages.push({ role: 'user', content, ts: Date.now() });
  }

  /**
   * 4.5.1: a pasted log or spec larger than one page becomes a context document plus its beginning.
   * 4.6.0: with layers the task has a message of its own, so twice as much stays in it word for word;
   * the saved copy is for later, when the task has been compacted.
   */
  private fitUserText(text: string): string {
    const settings = this.options.getSettings();
    const budget = resolveMessageBudget(settings);
    const cwd = this.options.host.cwd;
    if (text.length <= budget.toolResultMax || text.length > budget.threadToolResultMax || !this.layersPossible(settings)) {
      return documentizeUserText(cwd, text, this.layersPossible(settings) ? budget.threadToolResultMax : budget.toolResultMax);
    }
    const saved = writeContextDocument(cwd, 'user-message', text, 'md');
    return saved ? `${text}\n\n[This text is also saved in ${saved}.]` : text;
  }

  /** Files and hook context attached to a user message: they share it with the text and the environment. */
  private fitMentions(attached: string, userText: string): string {
    const settings = this.options.getSettings();
    const budget = resolveMessageBudget(settings);
    const room = this.layersPossible(settings)
      ? Math.max(budget.toolResultMax, Math.min(budget.threadToolResultMax, budget.promptBudget - Math.min(userText.length, budget.threadToolResultMax) - 10_000))
      : budget.toolResultMax;
    return this.fitToolOutput('mentions', attached, settings, room);
  }

  private appendToLastUser(text: string): void {
    const last = this.apiMessages[this.apiMessages.length - 1];
    if (last && last.role === 'user') {
      last.content += text;
    }
  }

  get gateContext(): GateContext {
    return { taskId: this.id, parentId: this.parentId, mode: this.mode, cwd: this.options.host.cwd };
  }

  /** 3.7 (F18): Executes multiple `new_task` calls in parallel bounded by `maxParallelSubtasks`. */
  private async executeParallelSubtasks(
    calls: ParsedToolUse[],
    settings: AgentSettings
  ): Promise<'continue' | 'stop'> {
    if (!this.options.callbacks.startSubtask && !this.options.callbacks.startParallelSubtasks) {
      return this.pushToolError('new_task', 'Subtasks are not supported in this context.', settings);
    }

    const specs: Array<{ mode: string; message: string; todos: TodoItem[]; call: ParsedToolUse }> = [];
    for (const call of calls) {
      const modeSlug = call.params.mode?.trim();
      const message = call.params.message?.trim();
      if (!modeSlug) {
        return this.pushToolError('new_task', 'Missing required parameter <mode>.', settings);
      }
      if (!message) {
        return this.pushToolError('new_task', 'Missing required parameter <message>.', settings);
      }
      if (!MODES.some((mode) => mode.slug === modeSlug) && !this.options.isSubtaskTarget?.(modeSlug)) {
        return this.pushToolError('new_task', `Unknown mode or subagent '${modeSlug}'.`, settings);
      }
      const gate = this.options.gate;
      if (gate?.preToolUse) {
        const verdict = await gate.preToolUse(this.gateContext, { name: call.name, params: call.params });
        if (verdict.stopTask) {
          this.setBanner('needs_attention', 'needs attention', verdict.reason || 'Stopped by a hook', verdict.source || 'hook.PreToolUse');
          this.say({ type: 'info', text: `Stopped by hook: ${verdict.reason || 'continue=false'}` });
          this.setState('idle');
          return 'stop';
        }
        if (verdict.decision === 'deny') {
          this.consecutiveMistakes += 1;
          return this.pushToolError('new_task', verdict.reason || 'Denied by policy.', settings);
        }
      }
      specs.push({
        mode: modeSlug,
        message,
        todos: call.params.todos ? parseTodos(call.params.todos) : [],
        call,
      });
    }

    const maxParallel = Math.max(1, Math.min(16, Math.round(settings.maxParallelSubtasks ?? 3)));
    const summaryLines = specs.map((spec, idx) => `${idx + 1}. [${spec.mode}] ${spec.message.replace(/\s+/g, ' ').slice(0, 140)}`).join('\n');
    const approved = await this.approve('new_task', settings.autoApprove.subtasks, {
      name: 'new_task',
      title: `Parallel subtasks (${specs.length}, limit ${maxParallel})`,
      mode: specs.map((s) => s.mode).join(', '),
      content: summaryLines,
    });
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied('new_task', specs.map((s) => s.mode).join(', '), approved.text);
    }

    const uiCards = specs.map((spec) =>
      this.say({
        type: 'subtask',
        text: spec.message,
        tool: {
          name: 'new_task',
          title: MODES.some((mode) => mode.slug === spec.mode) ? getModeBySlug(spec.mode).name : spec.mode,
          mode: spec.mode,
        },
        status: 'running',
      })
    );

    this.setState('waiting');
    let outcomes: Array<{ mode: string; result: string; error?: string }>;
    if (this.options.callbacks.startParallelSubtasks) {
      outcomes = await this.options.callbacks.startParallelSubtasks(
        this,
        specs.map(({ mode, message, todos }) => ({ mode, message, todos })),
        maxParallel
      );
    } else {
      outcomes = await runWithConcurrencyLimit(specs, maxParallel, async (spec) => {
        try {
          const res = await this.options.callbacks.startSubtask!(this, spec.mode, spec.message, spec.todos);
          return { mode: spec.mode, result: res };
        } catch (err) {
          return { mode: spec.mode, result: '', error: (err as Error).message };
        }
      });
    }

    if (this.abortController.signal.aborted) {
      return 'stop';
    }
    this.setState('running');

    const formattedBlocks: string[] = [];
    for (let i = 0; i < specs.length; i += 1) {
      const outcome = outcomes[i] || { mode: specs[i].mode, result: '', error: 'Missing outcome' };
      const card = uiCards[i];
      if (outcome.error) {
        card.status = 'error';
        card.tool = { ...card.tool!, content: outcome.error };
        this.emit(card);
        formattedBlocks.push(`### Subtask ${i + 1} (${outcome.mode}) — ERROR\n${outcome.error}`);
      } else {
        card.status = 'done';
        card.tool = { ...card.tool!, content: outcome.result };
        this.emit(card);
        formattedBlocks.push(`### Subtask ${i + 1} (${outcome.mode})\n${outcome.result}`);
      }
    }

    this.pushToolResult(
      'new_task',
      `parallel (${specs.length})`,
      `Parallel subtasks completed (${specs.length}, max concurrency ${maxParallel}):\n\n${formattedBlocks.join('\n\n')}`
    );
    await this.appendEnvironment();
    return 'continue';
  }

  /** Runs one tool through the 3.0 gate: PreToolUse policy/hooks, execution, PostToolUse hooks. */
  private async executeGated(tool: ParsedToolUse, settings: AgentSettings): Promise<'continue' | 'stop'> {
    if (this.worktreePath && tool.name !== 'attempt_completion') {
      const iso = enforceWorktreeToolCall(
        { name: tool.name, params: tool.params },
        { worktreeRoot: this.worktreePath, mainRepoRoot: this.mainRepoRoot }
      );
      if (!iso.ok) {
        const reason = iso.reason || 'Blocked by git worktree isolation.';
        this.consecutiveMistakes += 1;
        this.say({
          type: 'tool',
          tool: {
            name: tool.name,
            path: tool.params.path,
            title: `Blocked: ${toolActivityLabel(tool.name)}${tool.params.path ? ` ${tool.params.path}` : tool.params.command ? ` \`${tool.params.command}\`` : ''}`,
            content: `${reason}\n(worktree.isolation)`,
          },
          status: 'rejected',
        });
        this.emitEvent({ type: 'denied', tool: tool.name, reason, source: 'worktree.isolation' });
        this.pushToolResult(tool.name, tool.params.path || tool.params.command, `[ERROR] ${reason}`);
        return 'continue';
      }
    }
    const gate = this.options.gate;
    this.gateVerdict = undefined;
    if (gate?.preToolUse && tool.name !== 'attempt_completion') {
      const verdict = await gate.preToolUse(this.gateContext, { name: tool.name, params: tool.params });
      if (verdict.stopTask) {
        this.setBanner('needs_attention', 'needs attention', verdict.reason || 'Stopped by a hook', verdict.source || 'hook.PreToolUse');
        this.say({ type: 'info', text: `Stopped by hook: ${verdict.reason || 'continue=false'}` });
        this.emitEvent({ type: 'denied', tool: tool.name, reason: verdict.reason || 'stopped', source: verdict.source || 'hook' });
        this.setState('idle');
        return 'stop';
      }
      if (verdict.decision === 'deny') {
        const reason = verdict.reason || 'Denied by policy.';
        this.consecutiveMistakes += 1;
        this.say({ type: 'tool', tool: { name: tool.name, path: tool.params.path, title: `Blocked: ${toolActivityLabel(tool.name)}${tool.params.path ? ` ${tool.params.path}` : tool.params.command ? ` \`${tool.params.command}\`` : ''}`, content: `${reason}${verdict.source ? `\n(${verdict.source})` : ''}` }, status: 'rejected' });
        this.emitEvent({ type: 'denied', tool: tool.name, reason, source: verdict.source || 'policy' });
        this.pushToolResult(tool.name, tool.params.path || tool.params.command, `[DENIED] ${reason}\nDo not retry the same call. Choose another approach or ask the user.`);
        return 'continue';
      }
      this.gateVerdict = verdict;
    }
    this.emitEvent({ type: 'tool_start', tool: tool.name, params: tool.params });
    const before = this.apiMessages.length;
    let outcome: 'continue' | 'stop';
    try {
      outcome = await this.executeTool(tool, settings);
    } finally {
      this.gateVerdict = undefined;
    }
    const resultMessage = this.apiMessages.length > before ? this.apiMessages[this.apiMessages.length - 1] : undefined;
    const output = resultMessage?.role === 'user' ? resultMessage.content : '';
    const isError = /\] Result:\n?\[(ERROR|DENIED)\]/.test(output) || output.includes('The user denied this operation');
    this.emitEvent({ type: 'tool_end', tool: tool.name, ok: !isError, summary: output.slice(0, 300) });
    if (gate?.postToolUse && outcome === 'continue' && resultMessage && !isError && tool.name !== 'attempt_completion') {
      const post = await gate.postToolUse(this.gateContext, { name: tool.name, params: tool.params }, { output, isError });
      if (post.blockReason) {
        this.appendToLastUser(`\n\n[PostToolUse hook feedback — fix this before continuing]\n${post.blockReason}`);
        this.say({ type: 'info', text: `Hook feedback: ${post.blockReason.slice(0, 500)}` });
      }
      if (post.additionalContext) {
        this.appendToLastUser(`\n\n${post.additionalContext}`);
      }
    }
    return outcome;
  }

  private async executeTool(tool: ParsedToolUse, settings: AgentSettings): Promise<'continue' | 'stop'> {
    const params = tool.params;
    const missing = (name: string) => {
      this.consecutiveMistakes += 1;
      this.pushToolError(tool.name, `Missing value for required parameter '${name}'. Please retry with complete parameters.`, settings);
      return 'continue' as const;
    };

    switch (tool.name) {
      case 'read_file':
      case 'list_files':
      case 'search_files':
      case 'list_code_definition_names':
      case 'glob_files':
        return this.runReadTool(tool, settings, missing);
      case 'lsp':
        return this.runLspTool(tool, settings, missing);
      case 'write_to_file':
      case 'apply_diff':
      case 'insert_content':
      case 'search_and_replace':
        return this.runEditTool(tool, settings, missing);
      case 'execute_command':
        return this.runCommandTool(tool, settings, missing);
      case 'web_fetch':
        return this.runWebFetchTool(tool, settings, missing);
      case 'find_skill':
        return this.runFindSkillTool(tool, settings, missing);
      case 'install_skill':
        return this.runInstallSkillTool(tool, settings, missing);
      case 'use_mcp_tool':
      case 'access_mcp_resource':
      case 'list_mcp_resources':
        return this.runMcpTool(tool, settings, missing);
      case 'ask_followup_question': {
        const question = params.question?.trim();
        if (!question) {
          return missing('question');
        }
        const suggestions = parseFollowUpSuggestionsWithMode(params.follow_up);
        this.setBanner(
          'needs_attention',
          'needs attention',
          question.slice(0, 180),
          'ask_followup_question'
        );
        let answer: AskResponse;
        if (settings.fullAuto) {
          // 4.2 Full Auto: nobody answers questions; the agent takes its own first suggestion or decides.
          const pick = suggestions[0]?.text;
          answer = {
            response: 'message',
            text: pick || `${FULL_AUTO_PREFIX} Nobody is available to answer. Choose the most reasonable option yourself, continue, and list the assumption in the final result.`,
          };
          this.say({ type: 'info', text: `Full Auto answered a question on its own: "${question.slice(0, 200)}" → ${pick ? `"${pick.slice(0, 200)}"` : 'decide and state the assumption'}` });
          this.clearBanner();
        } else {
          answer = await this.ask('followup', { type: 'followup', text: question, suggestions });
        }
        if (this.abortController.signal.aborted) {
          return 'stop';
        }
        this.consecutiveMistakes = 0;
        const reply = answer.text || (answer.response === 'yes' ? 'Yes' : 'No answer');
        const chosen = suggestions.find((entry) => entry.text === reply);
        if (chosen?.mode && MODES.some((mode) => mode.slug === chosen.mode)) {
          this.setMode(chosen.mode);
        }
        this.pushToolResult(tool.name, undefined, `<answer>\n${reply}\n</answer>`);
        await this.appendEnvironment();
        return 'continue';
      }
      case 'attempt_completion': {
        const resultText = params.result?.trim();
        if (!resultText) {
          return missing('result');
        }
        this.consecutiveMistakes = 0;
        if (this.options.gate?.stop) {
          this.setBanner(
            'verifying',
            'verifying result',
            'Verifying the result before completing the task',
            'verify.command / hooks.Stop'
          );
          let stop: Awaited<ReturnType<NonNullable<ToolGate['stop']>>>;
          try {
            stop = await this.options.gate.stop(this.gateContext, resultText, this.stopAttempts);
          } finally {
            if (this.status.banner?.phase === 'verifying') {
              this.clearBanner();
            }
          }
          if (stop.continueReason && !this.abortController.signal.aborted) {
            this.stopAttempts += 1;
            this.say({ type: 'info', text: `Not done yet: ${stop.continueReason.split('\n')[0].slice(0, 300)}` });
            this.pushToolResult(tool.name, undefined, `[NOT ACCEPTED] ${stop.continueReason}`);
            return 'continue';
          }
        }
        // F24: Cross-model review before attempt_completion (opt-in, default false).
        if (
          settings.crossModelReview === true
          && !this.parentId
          && this.didEditFile
          && this.crossReviewedGeneration < this.editGeneration
          && !this.abortController.signal.aborted
        ) {
          this.crossReviewedGeneration = this.editGeneration;
          const selection = this.resolveTurnModel(settings).selection;
          const preferredReviewer =
            settings.crossModelReviewModel
            || (settings.modelRouting?.enabled ? settings.modelRouting.roles?.review?.modelId : undefined);
          this.setBanner(
            'verifying',
            'verifying result',
            'Cross-model review of the diff and verify result by a model from another family',
            'crossModelReview'
          );
          try {
            const diff = await collectWorkspaceReviewDiff(this.options.host.cwd, this.editedFilesSet);
            const verifySummary = [
              this.options.gate?.stop ? 'Stop/verify gate: PASSED' : 'Stop/verify gate: not configured',
              this.lastCommandSummary,
            ].filter(Boolean).join('\n\n');
            const review = await runCrossModelReview({
              provider: this.options.provider,
              authorModelId: selection.baseModelId,
              preferredReviewerModelId: preferredReviewer,
              diff,
              verifySummary,
              completionSummary: resultText,
              signal: this.abortController.signal,
            });
            if (!this.abortController.signal.aborted) {
              const header = `Cross-model review (${review.authorModelId} [${review.authorFamily}] → ${review.reviewerModelId} [${review.reviewerFamily}]): ${review.approved ? 'APPROVE' : 'REQUEST_CHANGES'}`;
              this.say({ type: 'info', text: `${header} — ${review.summary}` });
              if (!review.approved) {
                this.stopAttempts += 1;
                const bullets = review.findings.map((f) => `- ${f}`).join('\n');
                this.pushToolResult(
                  tool.name,
                  undefined,
                  `[NOT ACCEPTED — ${header}]\n${bullets || review.summary}\n\nAddress the blocking defects above and then call attempt_completion again.`
                );
                return 'continue';
              }
            }
          } catch (reviewErr) {
            if (!this.abortController.signal.aborted) {
              this.say({
                type: 'info',
                text: `Cross-model review skipped due to error: ${(reviewErr as Error).message || String(reviewErr)}`,
              });
            }
          } finally {
            if (this.status.banner?.rule === 'crossModelReview') {
              this.clearBanner();
            }
          }
        }
        if (this.parentId) {
          this.say({ type: 'completion', text: resultText });
          this.finishCompletion(resultText);
          return 'stop';
        }
        this.completionResult = resultText;
        const answer = await this.ask('completion_result', {
          type: 'completion',
          text: resultText,
          command: params.command ? { command: params.command } : undefined,
        });
        if (this.abortController.signal.aborted) {
          return 'stop';
        }
        if (answer.response === 'message' && answer.text) {
          this.status.state = 'running';
          this.pushToolResult(tool.name, undefined, `The user has provided feedback on the results. Consider their input to continue the task, and then attempt completion again.\n<feedback>\n${answer.text}\n</feedback>`);
          await this.appendEnvironment();
          return 'continue';
        }
        this.finishCompletion(resultText);
        return 'stop';
      }
      case 'switch_mode': {
        const slug = params.mode_slug?.trim();
        if (!slug) {
          return missing('mode_slug');
        }
        const target = MODES.find((mode) => mode.slug === slug);
        if (!target) {
          return this.pushToolError(tool.name, `Unknown mode '${slug}'. Valid modes: ${MODES.map((mode) => mode.slug).join(', ')}.`, settings);
        }
        if (target.slug === this.mode) {
          this.pushToolResult(tool.name, slug, `Already in ${target.name} mode.`);
          return 'continue';
        }
        const approved = await this.approve('mode_switch', settings.autoApprove.modeSwitch, {
          name: tool.name,
          title: `Switch to ${target.name} mode`,
          mode: target.slug,
          reason: params.reason,
        });
        if (approved.response === 'no' || this.abortController.signal.aborted) {
          return this.denied(tool.name, slug, approved.text);
        }
        const from = this.modeConfig.name;
        this.setMode(target.slug);
        this.pushToolResult(tool.name, slug, `Successfully switched from ${from} mode to ${target.name} mode${params.reason ? ` because: ${params.reason}` : ''}.${approved.text ? `\n<feedback>\n${approved.text}\n</feedback>` : ''}`);
        await this.appendEnvironment();
        return 'continue';
      }
      case 'new_task': {
        const modeSlug = params.mode?.trim();
        const message = params.message?.trim();
        if (!modeSlug) {
          return missing('mode');
        }
        if (!message) {
          return missing('message');
        }
        if (!MODES.some((mode) => mode.slug === modeSlug) && !this.options.isSubtaskTarget?.(modeSlug)) {
          return this.pushToolError(tool.name, `Unknown mode or subagent '${modeSlug}'.`, settings);
        }
        if (!this.options.callbacks.startSubtask) {
          return this.pushToolError(tool.name, 'Subtasks are not supported in this context.', settings);
        }
        const approved = await this.approve('new_task', settings.autoApprove.subtasks, {
          name: tool.name,
          title: MODES.some((mode) => mode.slug === modeSlug) ? `New subtask in ${getModeBySlug(modeSlug).name} mode` : `Delegate to subagent ${modeSlug}`,
          mode: modeSlug,
          content: message,
        });
        if (approved.response === 'no' || this.abortController.signal.aborted) {
          return this.denied(tool.name, modeSlug, approved.text);
        }
        const subtaskMessage = this.say({ type: 'subtask', text: message, tool: { name: tool.name, title: MODES.some((mode) => mode.slug === modeSlug) ? getModeBySlug(modeSlug).name : modeSlug, mode: modeSlug }, status: 'running' });
        this.setState('waiting');
        let childResult: string;
        try {
          childResult = await this.options.callbacks.startSubtask(this, modeSlug, message, params.todos ? parseTodos(params.todos) : []);
        } catch (error) {
          subtaskMessage.status = 'error';
          this.emit(subtaskMessage);
          return this.pushToolError(tool.name, `Subtask failed: ${(error as Error).message}`, settings);
        }
        if (this.abortController.signal.aborted) {
          return 'stop';
        }
        this.setState('running');
        subtaskMessage.status = 'done';
        subtaskMessage.tool = { ...subtaskMessage.tool!, content: childResult };
        this.emit(subtaskMessage);
        this.pushToolResult(tool.name, modeSlug, `Subtask completed. Result:\n${childResult}`);
        await this.appendEnvironment();
        return 'continue';
      }
      case 'update_todo_list': {
        const todos = parseTodos(params.todos || '');
        if (todos.length === 0) {
          return this.pushToolError(tool.name, 'The todo list is empty or not a markdown checklist ([ ], [-], [x]).', settings);
        }
        this.todos = todos;
        this.consecutiveMistakes = 0;
        this.options.callbacks.onState(this);
        this.say({ type: 'tool', tool: { name: tool.name, title: 'Updated todo list', content: formatTodos(todos) }, status: 'done' });
        this.pushToolResult(tool.name, undefined, 'Todo list updated successfully.');
        return 'continue';
      }
      default:
        return this.pushToolError(tool.name, `Unknown tool '${tool.name}'.`, settings);
    }
  }

  private async runReadTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const params = tool.params;
    const host = this.options.host;
    const relPath = (params.path || '').trim() || (tool.name === 'read_file' ? '' : '.');
    if (!relPath) {
      return missing('path');
    }
    if (tool.name === 'search_files' && !params.regex) {
      return missing('regex');
    }
    if (tool.name === 'glob_files' && !(params.pattern || '').trim()) {
      return missing('pattern');
    }
    const absPath = resolveWorkspacePath(host.cwd, relPath);
    const outside = !isInsideWorkspace(host.cwd, absPath);
    const displayPath = outside ? absPath : toPosixRelative(host.cwd, absPath);
    const startLine = params.start_line ? Number(params.start_line) : undefined;
    const endLine = params.end_line ? Number(params.end_line) : undefined;
    const info: ToolInfo = {
      name: tool.name,
      path: displayPath,
      outsideWorkspace: outside,
      regex: params.regex,
      title: tool.name === 'read_file'
        ? `Read ${displayPath}${startLine || endLine ? ` (lines ${startLine || 1}-${endLine || 'end'})` : ''}`
        : tool.name === 'list_files'
          ? `List files in ${displayPath}${params.recursive === 'true' ? ' (recursive)' : ''}`
          : tool.name === 'search_files'
            ? `Search ${displayPath} for /${params.regex}/${params.file_pattern ? ` in ${params.file_pattern}` : ''}`
            : tool.name === 'glob_files'
              ? `Glob ${params.pattern} in ${displayPath}`
              : `List definitions in ${displayPath}`,
    };
    const autoApproved = settings.autoApprove.read && (!outside || settings.autoApprove.readOutsideWorkspace);
    const approved = await this.approve('tool', autoApproved, info);
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, displayPath, approved.text);
    }
    const message = approved.message;
    try {
      let output: string;
      if (tool.name === 'read_file') {
        output = (await readFileTool(host, absPath, { startLine, endLine, maxLines: settings.maxReadLines, maxChars: this.pageMax(settings) })).text;
      } else if (tool.name === 'list_files') {
        output = await listFilesTool(host, absPath, params.recursive === 'true');
      } else if (tool.name === 'search_files') {
        output = await searchFilesTool(host, absPath, params.regex!, params.file_pattern, this.abortController.signal);
      } else if (tool.name === 'glob_files') {
        output = await globFilesTool(host, relPath, params.pattern!.trim());
      } else {
        output = await listCodeDefinitionsTool(host, absPath);
      }
      this.consecutiveMistakes = 0;
      if (this.unconfirmedCommands.size > 0) {
        this.unconfirmedCommands.clear();
        if (this.status.banner?.rule === 'resume.unconfirmed_command') {
          this.clearBanner();
        }
      }
      message.status = 'done';
      message.tool = { ...message.tool!, content: truncateMiddle(output, 4000) };
      this.emit(message);
      this.pushToolResult(tool.name, displayPath, `${this.fitToolOutput(tool.name, output, settings)}${approved.text ? `\n\n<feedback>\n${approved.text}\n</feedback>` : ''}`);
    } catch (error) {
      this.consecutiveMistakes += 1;
      message.status = 'error';
      message.tool = { ...message.tool!, content: (error as Error).message };
      this.emit(message);
      this.pushToolResult(tool.name, displayPath, `[ERROR] ${(error as Error).message}`);
    }
    return 'continue';
  }

  private async runLspTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const params = tool.params;
    const host = this.options.host;
    const opRaw = (params.operation || '').trim().toLowerCase();
    if (!opRaw) {
      return missing('operation');
    }
    const validOps = new Set<LspOperation>(['definition', 'references', 'hover', 'diagnostics']);
    if (!validOps.has(opRaw as LspOperation)) {
      this.consecutiveMistakes += 1;
      this.pushToolResult(
        tool.name,
        opRaw,
        `[ERROR] Invalid LSP operation '${opRaw}'. Expected one of: definition, references, hover, diagnostics.`
      );
      return 'continue';
    }
    const operation = opRaw as LspOperation;
    const relPath = (params.path || '').trim();
    if (operation !== 'diagnostics' && !relPath) {
      return missing('path');
    }
    if (operation !== 'diagnostics' && !(params.line || '').trim()) {
      return missing('line');
    }

    const line = params.line ? Number(params.line) : undefined;
    const character = params.character ? Number(params.character) : 1;
    if (operation !== 'diagnostics' && (!Number.isFinite(line) || (line ?? 0) < 1)) {
      this.consecutiveMistakes += 1;
      this.pushToolResult(tool.name, relPath, `[ERROR] Parameter 'line' must be a positive 1-based integer.`);
      return 'continue';
    }

    const absPath = relPath ? resolveWorkspacePath(host.cwd, relPath) : host.cwd;
    const outside = relPath ? !isInsideWorkspace(host.cwd, absPath) : false;
    const displayPath = relPath ? (outside ? absPath : toPosixRelative(host.cwd, absPath)) : '.';
    const posSuffix = line ? `:${line}:${Number.isFinite(character) && (character ?? 1) >= 1 ? character : 1}` : '';
    const info: ToolInfo = {
      name: tool.name,
      path: displayPath,
      outsideWorkspace: outside,
      title: `LSP ${operation} ${displayPath}${posSuffix}`,
    };

    const autoApproved = settings.autoApprove.read && (!outside || settings.autoApprove.readOutsideWorkspace);
    const approved = await this.approve('tool', autoApproved, info);
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, displayPath, approved.text);
    }
    const message = approved.message;

    if (!host.lspQuery) {
      message.status = 'error';
      const errMsg = 'LSP tool is not supported by the current host.';
      message.tool = { ...message.tool!, content: errMsg };
      this.emit(message);
      this.pushToolResult(tool.name, displayPath, `[ERROR] ${errMsg}`);
      return 'continue';
    }

    try {
      const output = await host.lspQuery({
        operation,
        path: relPath || undefined,
        line,
        character: Number.isFinite(character) && (character ?? 1) >= 1 ? character : 1,
      });
      this.consecutiveMistakes = 0;
      message.status = 'done';
      message.tool = { ...message.tool!, content: truncateMiddle(output, 4000) };
      this.emit(message);
      this.pushToolResult(
        tool.name,
        displayPath,
        `${this.fitToolOutput(tool.name, output, settings)}${approved.text ? `\n\n<feedback>\n${approved.text}\n</feedback>` : ''}`
      );
    } catch (error) {
      this.consecutiveMistakes += 1;
      message.status = 'error';
      message.tool = { ...message.tool!, content: (error as Error).message };
      this.emit(message);
      this.pushToolResult(tool.name, displayPath, `[ERROR] ${(error as Error).message}`);
    }
    return 'continue';
  }

  private async runEditTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const params = tool.params;
    const host = this.options.host;
    const relPath = (params.path || '').trim();
    if (!relPath) {
      return missing('path');
    }
    const absPath = resolveWorkspacePath(host.cwd, relPath);
    const outside = !isInsideWorkspace(host.cwd, absPath);
    const displayPath = outside ? absPath : toPosixRelative(host.cwd, absPath);
    if (!editAllowedForPath(this.modeConfig, displayPath)) {
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, `${this.modeConfig.name} mode cannot edit '${displayPath}'. Allowed: ${this.modeConfig.groups.map((entry) => (Array.isArray(entry) ? `${entry[0]} (${entry[1].description || entry[1].fileRegex})` : entry)).join(', ')}. Use switch_mode to change mode.`, settings);
    }

    let original: string | null = null;
    try {
      original = await host.readFile(absPath);
    } catch {
      original = null;
    }

    let next: string;
    if (tool.name === 'write_to_file') {
      if (params.content === undefined) {
        return missing('content');
      }
      next = stripWrappingFence(params.content);
      next = next.replace(/^\r?\n/, '');
      const nextLf = next.replace(/\r\n/g, '\n');
      const nextLines = nextLf.split('\n');
      if (/^\s*\d+ \| /.test(nextLf) && nextLines.every((line) => !line.trim() || /^\s*\d+ \| /.test(line))) {
        next = nextLines.map((line) => line.replace(/^\s*\d+ \| /, '')).join('\n');
      } else {
        next = nextLf;
      }
      if (original !== null && original.endsWith('\n') && !next.endsWith('\n')) {
        next += '\n';
      } else if (original === null && next.length > 0 && !next.endsWith('\n')) {
        next += '\n';
      }
      if (original !== null && detectCodeOmission(original, next)) {
        this.consecutiveMistakes += 1;
        return this.pushToolError(tool.name, 'The content contains a placeholder such as "// rest of code unchanged". write_to_file requires the COMPLETE file. Provide the full content, or use apply_diff for targeted edits.', settings);
      }
      const expected = params.line_count ? Number(params.line_count) : undefined;
      const actualLines = next.replace(/\n$/, '').split('\n').length;
      if (expected && expected > 50 && actualLines < expected * 0.7) {
        this.consecutiveMistakes += 1;
        return this.pushToolError(tool.name, `The content looks truncated: line_count says ${expected} but only ${actualLines} lines were received. Split the file into smaller edits (write a smaller file, then use insert_content / apply_diff).`, settings);
      }
      if (original !== null) {
        if (original.includes('\r\n')) {
          next = next.replace(/\n/g, '\r\n');
        }
        if (original.startsWith('\uFEFF') && !next.startsWith('\uFEFF')) {
          next = `\uFEFF${next}`;
        }
      }
    } else if (tool.name === 'apply_diff') {
      if (!params.diff) {
        return missing('diff');
      }
      if (original === null) {
        this.consecutiveMistakes += 1;
        return this.pushToolError(tool.name, `File '${displayPath}' does not exist. Use write_to_file to create it.`, settings);
      }
      const applied = applyDiff(original, stripWrappingFence(params.diff));
      if (!applied.content) {
        this.consecutiveMistakes += 1;
        const failureMessage = this.say({ type: 'tool', tool: { name: tool.name, path: displayPath, title: `Edit failed: ${displayPath}`, content: applied.failures.join('\n') }, status: 'error' });
        void failureMessage;
        this.pushToolResult(tool.name, displayPath, `[ERROR] Unable to apply diff:\n${applied.failures.join('\n')}\n\nUse read_file to get the latest content, then retry with SEARCH blocks that match exactly.`);
        return 'continue';
      }
      next = applied.content;
      if (applied.failures.length > 0) {
        this.say({ type: 'info', text: `${applied.applied} block(s) applied, ${applied.failures.length} failed.` });
      }
      (tool as ParsedToolUse & { partialFailures?: string[] }).partialFailures = applied.failures;
    } else if (tool.name === 'search_and_replace') {
      if (original === null) {
        this.consecutiveMistakes += 1;
        return this.pushToolError(tool.name, `File '${displayPath}' does not exist. Use write_to_file to create it.`, settings);
      }
      const operations = parseSearchReplaceOperationsParam(params.operations);
      if (operations === null) {
        this.consecutiveMistakes += 1;
        return this.pushToolError(tool.name, 'The <operations> parameter must be a JSON array of {"search", "replace"} objects.', settings);
      }
      if (operations.length === 0 && !params.search) {
        return missing('search');
      }
      try {
        const replaced = searchAndReplaceContent(original, {
          search: params.search,
          replace: params.replace,
          useRegex: params.use_regex === 'true',
          ignoreCase: params.ignore_case === 'true',
          startLine: params.start_line ? Number(params.start_line) : undefined,
          endLine: params.end_line ? Number(params.end_line) : undefined,
          operations,
        });
        next = replaced.content;
        (tool as ParsedToolUse & { replacements?: number }).replacements = replaced.replacements;
      } catch (error) {
        this.consecutiveMistakes += 1;
        this.say({ type: 'tool', tool: { name: tool.name, path: displayPath, title: `Replace failed: ${displayPath}`, content: (error as Error).message }, status: 'error' });
        this.pushToolResult(tool.name, displayPath, `[ERROR] ${(error as Error).message}\nUse read_file to check the current content, then retry with a search string that matches exactly (or use apply_diff).`);
        return 'continue';
      }
    } else {
      if (params.content === undefined) {
        return missing('content');
      }
      if (params.line === undefined || Number.isNaN(Number(params.line))) {
        return missing('line');
      }
      next = insertContent(original ?? '', Number(params.line), stripWrappingFence(params.content));
    }

    if (original !== null && original === next) {
      this.pushToolResult(tool.name, displayPath, 'No changes were needed: the new content is identical to the current file.');
      return 'continue';
    }

    const stats = diffStats(original ?? '', next);
    const info: ToolInfo = {
      name: tool.name,
      path: displayPath,
      outsideWorkspace: outside,
      isNewFile: original === null,
      title: `${original === null ? 'Create' : 'Edit'} ${displayPath}`,
      diff: lineDiff(original ?? '', next, 3).slice(0, 1500),
      added: stats.added,
      removed: stats.removed,
    };
    const protectedConfig = isProtectedAgentConfigPath(absPath, host.cwd);
    const canAutoWrite = !protectedConfig && settings.autoApprove.write && (!outside || settings.autoApprove.readOutsideWorkspace);
    const approved = await this.approve(
      'tool',
      canAutoWrite,
      info,
      protectedConfig
        ? {
          reason: `Protected config (${protectedConfig}) always requires explicit approval.`,
          rule: `protected-config: ${protectedConfig}`,
        }
        : undefined
    );
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, displayPath, approved.text);
    }
    const message = approved.message;

    try {
      const seq = ++this.checkpointSeq;
      const rollbackApiLen = this.turnHadCheckpoint ? this.stepBoundaryApiLen : this.turnBoundaryApiLen;
      const rollbackUiLen = this.turnHadCheckpoint ? this.stepBoundaryUiLen : this.turnBoundaryUiLen;
      this.turnHadCheckpoint = true;
      this.checkpoints.push({
        seq,
        path: absPath,
        before: original,
        ts: Date.now(),
        apiMessageCount: rollbackApiLen,
        uiMessageCount: rollbackUiLen,
      });
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
      await host.writeFile(absPath, next);
      this.didEditFile = true;
      this.editedFilesSet.add(displayPath);
      this.editGeneration += 1;
      this.options.callbacks.onFileEdited?.(absPath);
      message.status = 'done';
      this.emit(message);
      this.say({ type: 'checkpoint', checkpoint: { seq }, text: displayPath });
      this.emitEvent({ type: 'file_edit', path: displayPath, created: original === null, added: stats.added, removed: stats.removed, checkpoint: seq });
      this.consecutiveMistakes = 0;
      let problems = '';
      if (host.getDiagnostics) {
        this.setBanner('verifying', 'verifying result', `Checking IDE diagnostics for ${displayPath}`, 'ide.diagnostics');
        try {
          problems = await host.getDiagnostics(absPath);
        } finally {
          if (this.status.banner?.rule === 'ide.diagnostics') {
            this.clearBanner();
          }
        }
      }
      const partialFailures = (tool as ParsedToolUse & { partialFailures?: string[] }).partialFailures || [];
      const replacements = (tool as ParsedToolUse & { replacements?: number }).replacements;
      const lines = [
        `The ${original === null ? 'new file was created' : 'changes were applied'} successfully: ${displayPath} (+${stats.added} -${stats.removed})${replacements ? `, ${replacements} replacement(s)` : ''}.`,
        partialFailures.length > 0 ? `However, some SEARCH blocks failed and were NOT applied:\n${partialFailures.join('\n')}` : '',
        problems ? `New problems detected after saving the file:\n${problems}` : '',
        approved.text ? `<feedback>\n${approved.text}\n</feedback>` : '',
      ].filter(Boolean);
      this.pushToolResult(tool.name, displayPath, lines.join('\n\n'));
    } catch (error) {
      this.consecutiveMistakes += 1;
      message.status = 'error';
      this.emit(message);
      this.pushToolResult(tool.name, displayPath, `[ERROR] Could not write the file: ${(error as Error).message}`);
    }
    return 'continue';
  }

  private async runCommandTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const command = (tool.params.command || '').trim();
    if (!command) {
      return missing('command');
    }
    if (this.unconfirmedCommands.has(command)) {
      this.setBanner(
        'verifying',
        'verifying result',
        `Re-running '${command.slice(0, 80)}' is on hold: the outcome of the previous run is not confirmed`,
        'resume.unconfirmed_command'
      );
      this.say({
        type: 'info',
        text: `Command \`${command}\` is marked "outcome not confirmed" after the interruption. Check the actual state first (read_file / list_files / search_files).`,
      });
      this.pushToolResult(
        tool.name,
        command,
        `[outcome not confirmed] Command \`${command}\` was already started before the stream interruption and its outcome was not confirmed. Do NOT re-run it yet; inspect the actual workspace state first using read_file, list_files, or search_files.`
      );
      return 'continue';
    }
    const host = this.options.host;
    const cwd = tool.params.cwd ? resolveWorkspacePath(host.cwd, tool.params.cwd) : host.cwd;
    const protectedCmdHit = commandTouchesProtectedConfig(command);
    const shellParsed = analyzeShellCommand(command);
    const gateDecision = this.gateVerdict?.decision;
    const legacyAuto = !protectedCmdHit
      && shellParsed.valid
      && settings.autoApprove.enabled
      && settings.autoApprove.execute
      && isCommandAutoApproved(command, settings.allowedCommands, settings.deniedCommands);
    let autoApproved = !protectedCmdHit && shellParsed.valid && (gateDecision === 'allow' || (gateDecision !== 'ask' && legacyAuto));
    if (!autoApproved && settings.fullAuto) {
      // 4.2 Full Auto: run it, dynamic shell syntax included, unless a guardrail refuses it.
      const gateRule = gateDecision === 'ask' ? (this.gateVerdict?.humanRule || this.gateVerdict?.source) : undefined;
      const block = fullAutoRefuses(gateRule)
        ? { rule: gateRule!, reason: this.gateVerdict?.humanRule ? 'The command hits a rule that needs a person to approve.' : (this.gateVerdict?.reason || 'This rule needs a person to approve.') }
        : fullAutoCommandBlock(command, settings.allowedCommands, settings.deniedCommands);
      if (block) {
        return this.fullAutoRefusal(tool.name, command, { name: tool.name, title: `Blocked: \`${command.slice(0, 120)}\`` }, block.rule, block.reason);
      }
      autoApproved = true;
    }
    const askId = makeId();
    const commandMessage: UiMessage = {
      id: askId,
      ts: Date.now(),
      type: 'command',
      command: { command, cwd: cwd === host.cwd ? undefined : toPosixRelative(host.cwd, cwd) },
      status: autoApproved ? 'approved' : 'pending',
    };
    let feedback: string | undefined;
    if (autoApproved) {
      commandMessage.ask = { kind: 'command', resolved: true, autoApproved: true };
      this.pushUi(commandMessage);
    } else {
      const cmdRule = this.gateVerdict?.source
        || (protectedCmdHit
          ? `protected-config: ${protectedCmdHit}`
          : !shellParsed.valid
            ? 'shell.unparseable'
            : matchesCommandPrefix(command, settings.deniedCommands)
              ? 'deniedCommands'
              : !settings.autoApprove.enabled
                ? 'autoApprove.enabled=false'
                : !settings.autoApprove.execute
                  ? 'autoApprove.execute=false'
                  : 'allowedCommands');
      const cmdReason = this.gateVerdict?.reason
        || (protectedCmdHit
          ? `The command touches a protected config (${protectedCmdHit})`
          : !shellParsed.valid
            ? (shellParsed.reason || 'Unparseable shell syntax requires approval')
            : `Running this command requires approval: ${command.slice(0, 100)}`);
      this.setBanner('waiting_approval', 'waiting for approval', cmdReason, cmdRule);
      commandMessage.ask = { kind: 'command', resolved: false };
      const answer = await this.waitAsk(commandMessage);
      if (answer.response === 'no' || this.abortController.signal.aborted) {
        return this.denied(tool.name, command, answer.text);
      }
      feedback = answer.text;
    }

    commandMessage.command!.running = true;
    commandMessage.command!.output = '';
    commandMessage.status = 'running';
    this.emit(commandMessage);
    let lastEmit = 0;
    this.emitEvent({ type: 'command_start', command, cwd: toPosixRelative(host.cwd, cwd) });
    const result = await host.runCommand(command, cwd, {
      signal: this.abortController.signal,
      timeoutMs: settings.commandTimeoutSec * 1000,
      onOutput: (chunk) => {
        commandMessage.command!.output = truncateOutput((commandMessage.command!.output || '') + chunk, 400);
        const now = Date.now();
        if (now - lastEmit > 150) {
          lastEmit = now;
          this.emit(commandMessage);
        }
      },
    });
    commandMessage.command!.running = false;
    commandMessage.command!.exitCode = result.exitCode;
    commandMessage.command!.output = truncateOutput(result.output, 400);
    commandMessage.status = result.exitCode === 0 ? 'done' : 'error';
    this.emit(commandMessage);
    this.emitEvent({ type: 'command_end', command, exitCode: result.exitCode, timedOut: result.timedOut, outputTail: result.output.trim().split('\n').slice(-40).join('\n').slice(-4000) });
    if (this.abortController.signal.aborted) {
      return 'stop';
    }
    const output = truncateOutput(result.output.trim(), settings.terminalOutputLines) || '(no output)';
    const status = result.timedOut
      ? `The command timed out after ${settings.commandTimeoutSec}s and was terminated.`
      : `Exit code: ${result.exitCode}`;
    this.lastCommandSummary = `Command: ${command}\n${status}\nOutput:\n${output.slice(0, 2000)}`;
    this.consecutiveMistakes = 0;
    this.pushToolResult(tool.name, command, `Command executed in ${toPosixRelative(host.cwd, cwd)}.\n${status}\nOutput:\n${output}${feedback ? `\n\n<feedback>\n${feedback}\n</feedback>` : ''}`);
    return 'continue';
  }

  private async runWebFetchTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const url = (tool.params.url || '').trim();
    if (!url) {
      return missing('url');
    }
    if (!/^https?:\/\//i.test(url)) {
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, `web_fetch needs a full http:// or https:// URL (got '${url}').`, settings);
    }
    const info: ToolInfo = { name: tool.name, url, title: `Fetch ${url}` };
    const approved = await this.approve('tool', settings.autoApprove.web, info);
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, url, approved.text);
    }
    const message = approved.message;
    message.status = 'running';
    this.emit(message);
    try {
      const text = await webFetchTool(url, { signal: this.abortController.signal, maxChars: Math.max(10_000, Math.floor(settings.maxPromptChars * 0.3)) });
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      this.consecutiveMistakes = 0;
      message.status = 'done';
      message.tool = { ...message.tool!, content: truncateMiddle(text, 3000) };
      this.emit(message);
      const prompt = (tool.params.prompt || '').trim();
      this.pushToolResult(tool.name, url, `${prompt ? `<prompt>${prompt}</prompt>\n` : ''}<content url="${url}">\n${text}\n</content>${approved.text ? `\n\n<feedback>\n${approved.text}\n</feedback>` : ''}`);
    } catch (error) {
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      this.consecutiveMistakes += 1;
      message.status = 'error';
      message.tool = { ...message.tool!, content: (error as Error).message };
      this.emit(message);
      this.pushToolResult(tool.name, url, `[ERROR] ${(error as Error).message}`);
    }
    return 'continue';
  }

  /** 4.1 Auto Skill: search ClawHub / skills.sh. Network call, approved like web_fetch. */
  private async runFindSkillTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const query = (tool.params.query || '').trim();
    if (!query) {
      return missing('query');
    }
    const info: ToolInfo = { name: tool.name, title: `Search skill registries for "${query.slice(0, 80)}"` };
    const approved = await this.approve('tool', settings.autoApprove.web || Boolean(settings.autoSkills), info);
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, query, approved.text);
    }
    const message = approved.message;
    message.status = 'running';
    this.emit(message);
    try {
      const found = await searchSkills(query, { fetch: this.options.skillFetch, bases: this.options.skillApiBases, registries: settings.skillRegistries, limit: 8 });
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      for (const item of found.results) {
        this.foundSkillSources.add(item.install.toLowerCase());
        try {
          const parsed = parseSkillSource(item.install, this.options.host.cwd);
          this.foundSkillSources.add(parsed.spec.toLowerCase());
        } catch {
          // Keep raw install spec.
        }
      }
      const catalog = this.matchCatalogSkills(query);
      const catalogLines = catalog.map((preset) => `- ${preset.id} — source: catalog:${preset.id} · bundled with PerplexiCode, no download\n   ${preset.description}`);
      const lines = found.results.map((item, index) => `${index + 1}. ${item.name} — source: ${item.install}${item.installs !== undefined ? ` · ${item.installs} installs` : ''}${item.suspicious ? ' · FLAGGED SUSPICIOUS by the registry' : ''}\n   ${item.description || '(no description in search results)'}\n   ${item.url}`);
      const errors = found.errors.map((entry) => `[${entry.registry} unavailable] ${entry.message}`);
      const text = lines.length || catalogLines.length
        ? `${catalogLines.length ? `Bundled catalog (prefer these when one fits):\n${catalogLines.join('\n')}\n\n` : ''}${lines.join('\n')}${errors.length ? `\n\n${errors.join('\n')}` : ''}\n\nTo install one, call install_skill with its source. Prefer well-known publishers and skills with many installs; skip suspicious ones.`
        : `No skills found for "${query}".${errors.length ? `\n${errors.join('\n')}` : ''} Continue without a skill.`;
      this.consecutiveMistakes = 0;
      message.status = 'done';
      message.tool = { ...message.tool!, content: truncateMiddle(text, 3000) };
      this.emit(message);
      this.pushToolResult(tool.name, query, text);
    } catch (error) {
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      this.consecutiveMistakes += 1;
      message.status = 'error';
      message.tool = { ...message.tool!, content: (error as Error).message };
      this.emit(message);
      this.pushToolResult(tool.name, query, `[ERROR] ${(error as Error).message}`);
    }
    return 'continue';
  }

  /** 4.2: bundled catalog skills that match the query and are not installed yet. */
  private matchCatalogSkills(query: string): typeof SKILL_PRESETS {
    const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3);
    const paths = { cwd: this.options.host.cwd, home: this.options.skillHome };
    return SKILL_PRESETS
      .map((preset) => {
        const haystack = `${preset.id} ${preset.tags.join(' ')} ${preset.description}`.toLowerCase();
        return { preset, score: words.filter((word) => haystack.includes(word)).length };
      })
      .filter((entry) => entry.score > 0
        && !fs.existsSync(skillFilePath(entry.preset.id, 'project', paths))
        && !fs.existsSync(skillFilePath(entry.preset.id, 'user', paths)))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((entry) => entry.preset);
  }

  /** 4.2: install a skill from the bundled catalog (`catalog:<id>`): trusted text, no download. */
  private async runInstallCatalogSkill(tool: ParsedToolUse, settings: AgentSettings, id: string, scope: 'project' | 'user'): Promise<'continue' | 'stop'> {
    const preset = SKILL_PRESETS.find((entry) => entry.id === id);
    if (!preset) {
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, `Unknown catalog skill "${id}". Known: ${SKILL_PRESETS.map((entry) => entry.id).join(', ')}.`, settings);
    }
    const cwd = this.options.host.cwd;
    const info: ToolInfo = { name: tool.name, title: `Install bundled skill "${preset.id}" (${scope === 'user' ? 'global' : 'project'})`, content: preset.description };
    const approved = await this.approve('tool', false, info, settings.fullAuto ? undefined : { reason: `Installing the bundled skill ${preset.id} writes a SKILL.md to the skills folder.`, rule: 'skills.install (always ask)' });
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, `catalog:${id}`, approved.text);
    }
    const message = approved.message;
    try {
      const written = installSkillPreset(preset.id, scope, { cwd, home: this.options.skillHome });
      this.consecutiveMistakes = 0;
      message.status = 'done';
      message.tool = { ...message.tool!, path: written.file };
      this.emit(message);
      this.pushToolResult(tool.name, `catalog:${id}`, `Installed bundled skill "${preset.id}" to ${toPosixRelative(cwd, written.file)}. Read it now with read_file and follow it.`);
    } catch (error) {
      const exists = (error as NodeJS.ErrnoException).code === 'EEXIST';
      if (!exists) this.consecutiveMistakes += 1;
      message.status = exists ? 'done' : 'error';
      message.tool = { ...message.tool!, content: (error as Error).message };
      this.emit(message);
      this.pushToolResult(tool.name, `catalog:${id}`, exists ? `The bundled skill "${preset.id}" is already installed. Read its SKILL.md and follow it.` : `[ERROR] ${(error as Error).message}`);
    }
    return 'continue';
  }

  /**
   * 4.1 Auto Skill: download, scan and install a skill. The download only reads into memory; the
   * write always asks the user (never auto-approved) and shows source, pinned commit, files and scan.
   * 4.2 Full Auto: nobody is asked. Only sources returned by find_skill in this task with a clean
   * scan are installed, at most FULL_AUTO_MAX_SKILL_INSTALLS per task; anything else is refused.
   */
  private async runInstallSkillTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const source = (tool.params.source || '').trim();
    if (!source) {
      return missing('source');
    }
    const scope = (tool.params.scope || '').trim().toLowerCase() === 'user' ? 'user' : 'project';
    const cwd = this.options.host.cwd;
    const fullAuto = Boolean(settings.fullAuto);
    const skillInfo: ToolInfo = { name: tool.name, title: `Blocked: install skill from ${source.slice(0, 120)}` };
    if (fullAuto && this.fullAutoSkillInstalls >= FULL_AUTO_MAX_SKILL_INSTALLS) {
      return this.fullAutoRefusal(tool.name, source, skillInfo, 'skills.install limit', `Full Auto installs at most ${FULL_AUTO_MAX_SKILL_INSTALLS} skills per task.`);
    }
    if (/^catalog:/i.test(source)) {
      const outcome = await this.runInstallCatalogSkill(tool, settings, source.slice('catalog:'.length).trim(), scope);
      if (fullAuto) this.fullAutoSkillInstalls += 1;
      return outcome;
    }
    let spec;
    try {
      spec = parseSkillSource(source, cwd);
      if (spec.kind === 'local') throw new Error('install_skill only accepts remote sources (clawhub:, skills-sh:, git:, https://…/SKILL.md). Local skills are already loaded from .perplexicode/skills and .claude/skills.');
    } catch (error) {
      if (fullAuto && !this.foundSkillSources.has(source.toLowerCase())) {
        return this.fullAutoRefusal(tool.name, source, skillInfo, 'skills.install source', 'Full Auto installs only skills returned by find_skill in this task. Call find_skill first and use the source exactly as listed.');
      }
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, (error as Error).message, settings);
    }
    if (fullAuto && !this.foundSkillSources.has(source.toLowerCase()) && !this.foundSkillSources.has(spec.spec.toLowerCase())) {
      return this.fullAutoRefusal(tool.name, source, skillInfo, 'skills.install source', 'Full Auto installs only skills returned by find_skill in this task. Call find_skill first and use the source exactly as listed.');
    }
    let resolved;
    try {
      resolved = await resolveSkillSource(spec, { fetch: this.options.skillFetch, bases: this.options.skillApiBases, cwd });
    } catch (error) {
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, `Could not download ${spec.spec}: ${(error as Error).message}`, settings);
    }
    const scan = scanResolvedSkill(resolved);
    const summary = describeResolvedSkill(resolved, scan);
    if (scan.verdict === 'blocked') {
      this.say({ type: 'tool', tool: { name: tool.name, title: `Blocked skill ${resolved.name} from ${spec.spec}`, content: summary }, status: 'rejected' });
      this.pushToolResult(tool.name, spec.spec, `[DENIED] The skill was not installed: the security scan found high-risk patterns.\n${summary}\nDo not retry. Continue without it or suggest a different skill to the user.`);
      return 'continue';
    }
    const name = (tool.params.name || '').trim() || resolved.name;
    const info: ToolInfo = { name: tool.name, title: `Install skill "${name}" from ${spec.spec} (${scope === 'user' ? 'global' : 'project'})`, content: summary };
    if (fullAuto && scan.verdict !== 'clean') {
      return this.fullAutoRefusal(tool.name, spec.spec, { ...info, title: `Blocked skill ${name} from ${spec.spec}` }, 'skills.install scan', `The security scan wants a person to review this skill before it is installed.\n${summary}`);
    }
    if (fullAuto) this.fullAutoSkillInstalls += 1;
    const approved = await this.approve('tool', false, info, fullAuto ? undefined : { reason: `Installing a skill from ${spec.spec} writes ${resolved.files.length} file(s) to the skills folder.`, rule: 'skills.install (always ask)' });
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, spec.spec, approved.text);
    }
    const message = approved.message;
    try {
      const installed = installResolvedSkill(resolved, { scope, paths: { cwd, home: this.options.skillHome }, as: tool.params.name, overwrite: false, scan });
      this.consecutiveMistakes = 0;
      message.status = 'done';
      message.tool = { ...message.tool!, path: installed.file };
      this.emit(message);
      this.pushToolResult(tool.name, spec.spec, `Installed skill "${installed.name}" to ${toPosixRelative(cwd, installed.file)} (source ${spec.spec}, sha256 ${resolved.sha256.slice(0, 12)}…, scan ${scan.verdict}). Read it now with read_file and follow it. Scripts it mentions are not run automatically; run them only with execute_command when needed.${approved.text ? `\n\n<feedback>\n${approved.text}\n</feedback>` : ''}`);
    } catch (error) {
      this.consecutiveMistakes += 1;
      message.status = 'error';
      message.tool = { ...message.tool!, content: (error as Error).message };
      this.emit(message);
      const exists = (error as NodeJS.ErrnoException).code === 'EEXIST';
      this.pushToolResult(tool.name, spec.spec, `[ERROR] ${exists ? `A skill named "${name}" is already installed. Use it, or pass another <name>.` : (error as Error).message}`);
    }
    return 'continue';
  }

  private async runMcpTool(tool: ParsedToolUse, settings: AgentSettings, missing: (name: string) => 'continue'): Promise<'continue' | 'stop'> {
    const mcp = this.options.mcp;
    const params = tool.params;
    if (!mcp || !mcp.hasServers()) {
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, 'No MCP servers are configured. Add one with `pcode mcp add <name> -- <command>` (or .mcp.json / ~/.claude.json) and start a new task.', settings);
    }
    const server = (params.server_name || '').trim();
    if (tool.name !== 'list_mcp_resources' && !server) {
      return missing('server_name');
    }

    // F23: Ensure layered permissions.deny / ask rules apply to MCP calls even when no external gate
    // was wired and even when settings.autoApprove.mcp === true.
    let standaloneMcpVerdict: GateVerdict | undefined;
    if (!this.options.gate) {
      const layered = loadSettings(this.options.host.cwd);
      standaloneMcpVerdict = evaluatePermission(
        {
          allow: layered.permissions.allow,
          ask: layered.permissions.ask,
          deny: layered.permissions.deny,
          mode: layered.permissions.defaultMode,
          protectSecrets: layered.permissions.protectSecrets,
          additionalDirectories: layered.permissions.additionalDirectories,
        },
        { name: tool.name, params: tool.params },
        this.options.host.cwd
      );
    }
    const effectiveMcpVerdict = this.gateVerdict || standaloneMcpVerdict;
    if (effectiveMcpVerdict?.decision === 'deny') {
      const reason = effectiveMcpVerdict.reason || 'Denied by MCP permission policy.';
      this.consecutiveMistakes += 1;
      this.say({
        type: 'tool',
        tool: {
          name: tool.name,
          server: server || undefined,
          title: `Blocked: ${toolActivityLabel(tool.name)}${server ? ` ${server}` : ''}${params.tool_name ? `/${params.tool_name}` : ''}`,
          content: `${reason}${effectiveMcpVerdict.source ? `\n(${effectiveMcpVerdict.source})` : ''}`,
        },
        status: 'rejected',
      });
      this.emitEvent({ type: 'denied', tool: tool.name, reason, source: effectiveMcpVerdict.source || 'permissions.deny' });
      this.pushToolResult(tool.name, server || undefined, `[DENIED] ${reason}`);
      return 'continue';
    }
    if (standaloneMcpVerdict && !this.gateVerdict) {
      this.gateVerdict = standaloneMcpVerdict;
    }

    if (tool.name === 'list_mcp_resources') {
      const info: ToolInfo = { name: tool.name, server: server || undefined, title: server ? `List MCP resources of ${server}` : 'List MCP resources' };
      const approved = await this.approve('tool', settings.autoApprove.mcp || settings.autoApprove.read, info);
      if (approved.response === 'no' || this.abortController.signal.aborted) {
        return this.denied(tool.name, server || undefined, approved.text);
      }
      const message = approved.message;
      try {
        const resources = await mcp.listResources(server || undefined);
        const text = resources.length === 0
          ? 'No resources are exposed by the connected MCP servers.'
          : resources.map((entry) => `- ${entry.uri} [${entry.server}] ${entry.name}${entry.mimeType ? ` (${entry.mimeType})` : ''}${entry.description ? `: ${entry.description}` : ''}`).join('\n');
        this.consecutiveMistakes = 0;
        message.status = 'done';
        message.tool = { ...message.tool!, content: truncateMiddle(text, 3000) };
        this.emit(message);
        this.pushToolResult(tool.name, server || undefined, this.fitToolOutput(tool.name, text, settings));
      } catch (error) {
        this.consecutiveMistakes += 1;
        message.status = 'error';
        message.tool = { ...message.tool!, content: (error as Error).message };
        this.emit(message);
        this.pushToolResult(tool.name, server || undefined, `[ERROR] ${(error as Error).message}`);
      }
      return 'continue';
    }

    if (tool.name === 'access_mcp_resource') {
      const uri = (params.uri || '').trim();
      if (!uri) {
        return missing('uri');
      }
      const info: ToolInfo = { name: tool.name, server, url: uri, title: `Read MCP resource ${uri} from ${server}` };
      const approved = await this.approve('tool', settings.autoApprove.mcp, info);
      if (approved.response === 'no' || this.abortController.signal.aborted) {
        return this.denied(tool.name, `${server}:${uri}`, approved.text);
      }
      const message = approved.message;
      message.status = 'running';
      this.emit(message);
      try {
        const text = await mcp.readResource(server, uri);
        if (this.abortController.signal.aborted) {
          return 'stop';
        }
        this.consecutiveMistakes = 0;
        message.status = 'done';
        message.tool = { ...message.tool!, content: truncateMiddle(text, 3000) };
        this.emit(message);
        this.pushToolResult(tool.name, `${server}:${uri}`, `${this.fitToolOutput(tool.name, text, settings)}${approved.text ? `\n\n<feedback>\n${approved.text}\n</feedback>` : ''}`);
      } catch (error) {
        if (this.abortController.signal.aborted) {
          return 'stop';
        }
        this.consecutiveMistakes += 1;
        message.status = 'error';
        message.tool = { ...message.tool!, content: (error as Error).message };
        this.emit(message);
        this.pushToolResult(tool.name, `${server}:${uri}`, `[ERROR] ${(error as Error).message}`);
      }
      return 'continue';
    }

    // use_mcp_tool
    const toolName = (params.tool_name || '').trim();
    if (!toolName) {
      return missing('tool_name');
    }
    const parsedArgs = parseMcpArgumentsParam(params.arguments);
    if (parsedArgs === null) {
      this.consecutiveMistakes += 1;
      return this.pushToolError(tool.name, 'The <arguments> parameter must be a JSON object, for example {"query": "hello"}. Use {} when the tool takes no parameters.', settings);
    }
    const argsPreview = JSON.stringify(parsedArgs, null, 2);
    const info: ToolInfo = {
      name: tool.name,
      server,
      title: `MCP ${server} / ${toolName}`,
      content: argsPreview === '{}' ? undefined : argsPreview,
    };
    const approved = await this.approve('tool', settings.autoApprove.mcp, info);
    if (approved.response === 'no' || this.abortController.signal.aborted) {
      return this.denied(tool.name, `${server}/${toolName}`, approved.text);
    }
    const message = approved.message;
    message.status = 'running';
    this.emit(message);
    try {
      const result = await mcp.callTool(server, toolName, parsedArgs);
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      const body = result.content.trim() || '(the tool returned no content)';
      message.status = result.isError ? 'error' : 'done';
      message.tool = { ...message.tool!, content: truncateMiddle(`${argsPreview === '{}' ? '' : `${argsPreview}\n\n`}${body}`, 4000) };
      this.emit(message);
      if (result.isError) {
        this.consecutiveMistakes += 1;
        this.pushToolResult(tool.name, `${server}/${toolName}`, `[ERROR] The MCP tool reported an error:\n${truncateMiddle(body, 8000)}`);
      } else {
        this.consecutiveMistakes = 0;
        this.pushToolResult(tool.name, `${server}/${toolName}`, `${this.fitToolOutput(`${server}-${toolName}`, body, settings)}${approved.text ? `\n\n<feedback>\n${approved.text}\n</feedback>` : ''}`);
      }
    } catch (error) {
      if (this.abortController.signal.aborted) {
        return 'stop';
      }
      this.consecutiveMistakes += 1;
      message.status = 'error';
      message.tool = { ...message.tool!, content: (error as Error).message };
      this.emit(message);
      this.pushToolResult(tool.name, `${server}/${toolName}`, `[ERROR] ${(error as Error).message}`);
    }
    return 'continue';
  }

  /** MCP section of the system prompt; connects configured servers on first use. */
  private async mcpSection(): Promise<string> {
    const mcp = this.options.mcp;
    if (!mcp || !mcp.hasServers()) {
      return '';
    }
    try {
      await mcp.ensureConnected();
    } catch {
      // Connection problems are reported per server inside the section / tool results.
    }
    return mcp.formatSystemPromptSection();
  }

  private denied(toolName: string, detail: string | undefined, feedback?: string): 'continue' | 'stop' {
    if (this.abortController.signal.aborted) {
      return 'stop';
    }
    if (feedback?.startsWith(FULL_AUTO_PREFIX)) {
      this.pushToolResult(toolName, detail, `[DENIED] ${feedback}`);
      return 'continue';
    }
    this.pushToolResult(
      toolName,
      detail,
      feedback
        ? `The user denied this operation and provided the following feedback:\n<feedback>\n${feedback}\n</feedback>`
        : 'The user denied this operation.'
    );
    return 'continue';
  }

  /** 4.2 Full Auto: shows a refused action in the chat and tells the model it is final. */
  private fullAutoRefusal(toolName: string, detail: string | undefined, info: ToolInfo, rule: string, reason: string): 'continue' | 'stop' {
    this.say({ type: 'tool', tool: { ...info, content: `${reason}\n(Full Auto · ${rule})` }, status: 'rejected' });
    this.emitEvent({ type: 'denied', tool: toolName, reason, source: `fullAuto: ${rule}` });
    return this.denied(toolName, detail, fullAutoRefusalText(rule, reason));
  }

  private finishCompletion(result: string): void {
    this.completionResult = result;
    this.clearBanner();
    this.emitEvent({ type: 'completion', result });
    this.setState('completed');
    const resolvers = this.completionResolvers;
    this.completionResolvers = [];
    resolvers.forEach((resolve) => resolve(result));
    this.options.callbacks.onCompleted?.(this, result);
  }

  // ---------------------------------------------------------------------------------------------
  // Asks and UI helpers
  // ---------------------------------------------------------------------------------------------

  private async approve(
    kind: AskKind,
    autoApproved: boolean,
    info: ToolInfo,
    forceAsk?: { reason: string; rule: string }
  ): Promise<AskResponse & { message: UiMessage }> {
    const settings = this.options.getSettings();
    const message: UiMessage = { id: makeId(), ts: Date.now(), type: 'tool', tool: info, status: 'pending' };
    const gateDecision = kind === 'tool' || kind === 'new_task' ? this.gateVerdict?.decision : undefined;
    const explicitOutsideAllow =
      !info.outsideWorkspace
      || !READ_TOOLS.has(info.name)
      || (settings.autoApprove.enabled && settings.autoApprove.readOutsideWorkspace)
      || this.gateVerdict?.source === 'mode: bypassPermissions'
      || Boolean(this.gateVerdict?.source?.includes('('));
    const auto = !forceAsk && (
      (gateDecision === 'allow' && explicitOutsideAllow)
      || (gateDecision !== 'ask' && info.name === 'find_skill' && Boolean(settings.autoSkills))
      || (gateDecision !== 'ask' && autoApproved && settings.autoApprove.enabled)
    );
    if (auto) {
      message.status = 'approved';
      message.ask = { kind, resolved: true, autoApproved: true };
      this.pushUi(message);
      return { response: 'yes', message };
    }
    if (settings.fullAuto) {
      // 4.2 Full Auto: never wait. Guardrails that need a human yes are refused; the rest runs.
      const rule = forceAsk?.rule || (gateDecision === 'ask' ? this.gateVerdict?.source : undefined);
      const outsideEdit = Boolean(info.outsideWorkspace) && EDIT_TOOLS.has(info.name);
      if (fullAutoRefuses(rule) || outsideEdit) {
        const refusedRule = fullAutoRefuses(rule) ? rule! : 'workspace.outside';
        const reason = fullAutoRefuses(rule)
          ? (forceAsk?.reason || this.gateVerdict?.reason || 'This rule needs a person to approve.')
          : 'Edits outside the workspace need a person to approve (or a permission rule that allows the path).';
        message.status = 'rejected';
        message.ask = { kind, resolved: true, response: 'no', autoApproved: true };
        message.tool = { ...info, content: `${reason}\n(Full Auto · ${refusedRule})` };
        this.pushUi(message);
        this.emitEvent({ type: 'denied', tool: info.name, reason, source: `fullAuto: ${refusedRule}` });
        return { response: 'no', text: fullAutoRefusalText(refusedRule, reason), message };
      }
      message.status = 'approved';
      message.ask = { kind, resolved: true, autoApproved: true };
      this.pushUi(message);
      return { response: 'yes', message };
    }
    const askRule = forceAsk?.rule
      || this.gateVerdict?.source
      || (info.outsideWorkspace
        ? 'workspace.outside'
        : !settings.autoApprove.enabled
          ? 'autoApprove.enabled=false'
          : EDIT_TOOLS.has(info.name)
            ? 'autoApprove.write=false'
            : READ_TOOLS.has(info.name)
              ? 'autoApprove.read=false'
              : kind === 'mode_switch'
                ? 'autoApprove.modeSwitch=false'
                : kind === 'new_task'
                  ? 'autoApprove.subtasks=false'
                  : 'autoApprove.tool=false');
    const askReason = forceAsk?.reason
      || this.gateVerdict?.reason
      || `Waiting for approval: ${info.title}`;
    this.setBanner('waiting_approval', 'waiting for approval', askReason, askRule);
    message.ask = { kind, resolved: false };
    const answer = await this.waitAsk(message);
    return { ...answer, message };
  }

  private ask(kind: AskKind, partial: Partial<UiMessage> & { type: UiMessage['type'] }): Promise<AskResponse> {
    const message: UiMessage = { id: makeId(), ts: Date.now(), ...partial, ask: { kind, resolved: false } };
    return this.waitAsk(message);
  }

  private waitAsk(message: UiMessage): Promise<AskResponse> {
    if (this.abortController.signal.aborted) {
      return Promise.resolve({ response: 'no' });
    }
    this.pushUi(message);
    return new Promise((resolve) => {
      this.pendingAsk = { id: message.id, kind: message.ask!.kind, resolve };
      this.status.askId = message.id;
      this.status.askKind = message.ask!.kind;
      this.setState('waiting');
      this.options.callbacks.persist?.(this);
    });
  }

  say(partial: Partial<UiMessage> & { type: UiMessage['type'] }): UiMessage {
    const message: UiMessage = { id: makeId(), ts: Date.now(), ...partial };
    this.pushUi(message);
    return message;
  }

  private pushUi(message: UiMessage): void {
    this.uiMessages.push(message);
    this.emit(message);
  }

  private removeMessage(message: UiMessage | undefined): void {
    if (!message) {
      return;
    }
    const index = this.uiMessages.indexOf(message);
    if (index >= 0) {
      this.uiMessages.splice(index, 1);
      this.options.callbacks.onRemoveMessage?.(this, message.id);
    }
  }

  private emit(message: UiMessage): void {
    this.options.callbacks.onMessage(this, message);
  }

  private setState(state: TaskStatus['state']): void {
    if (this.status.state !== state) {
      this.emitEvent({ type: 'state', state });
    }
    this.status.state = state;
    if (state !== 'waiting') {
      this.status.askId = undefined;
      this.status.askKind = undefined;
    }
    this.options.callbacks.onState(this);
  }

  private async getRules(): Promise<string> {
    if (this.rulesCache && this.rulesCache.mode === this.mode) {
      return this.rulesCache.text;
    }
    const rules = await loadWorkspaceRules(this.options.host.cwd, this.mode).catch(() => '');
    const extra = this.options.gate?.sessionContext ? await this.options.gate.sessionContext(this.gateContext).catch(() => '') : '';
    const text = [rules, extra].filter(Boolean).join('\n\n');
    this.rulesCache = { mode: this.mode, text };
    return text;
  }

  /** UserPromptSubmit hooks. Returns extra context, or null when the prompt was blocked. */
  private async checkPrompt(text: string): Promise<string | null> {
    this.emitEvent({ type: 'user', text: text.slice(0, 4000) });
    if (!this.options.gate?.userPromptSubmit) {
      return '';
    }
    const outcome = await this.options.gate.userPromptSubmit(this.gateContext, text);
    if (outcome.block) {
      this.say({ type: 'error', text: `Prompt blocked by hook: ${outcome.block}` });
      this.setState('idle');
      this.options.callbacks.persist?.(this);
      return null;
    }
    return outcome.additionalContext ? `\n\n<hook_context>\n${outcome.additionalContext}\n</hook_context>` : '';
  }

  private emitEvent(event: CoreEvent): void {
    this.options.callbacks.onEvent?.(this, event);
  }

  /** Adds a note for the model, for example after a resume (used by the core runner). */
  addNote(text: string): void {
    this.apiMessages.push({ role: 'user', content: text, ts: Date.now() });
    this.apiMessages.push({ role: 'assistant', content: 'Understood.', ts: Date.now() });
    this.options.callbacks.persist?.(this);
  }

  /**
   * Replaces the model transcript (used by /compact). The Perplexity thread is reset.
   * `summarized` is how many messages were there when the summary was requested: writing it takes a
   * while, and what the user typed meanwhile comes after them and stays.
   */
  replaceHistory(messages: ApiMessage[], summarized = this.apiMessages.length): void {
    this.apiMessages = [...messages, ...this.apiMessages.slice(summarized)];
    this.thread = undefined;
    this.rulesCache = undefined;
    this.options.callbacks.persist?.(this);
  }

  /** Signals session start for resumed tasks (journal). */
  markResumed(): void {
    this.emitEvent({ type: 'session_start', mode: this.mode, cwd: this.options.host.cwd, resumed: true });
  }

  /** F02: Registers interrupted commands whose outcome was not confirmed before a disconnect. */
  markUnconfirmedCommands(commands: string[]): void {
    for (const raw of commands) {
      const cmd = raw.trim();
      if (!cmd) continue;
      this.unconfirmedCommands.add(cmd);
      for (const message of this.uiMessages) {
        if (message.command && message.command.command.trim() === cmd && message.command.exitCode === undefined) {
          message.command.running = false;
          message.command.unconfirmed = true;
          if (!message.command.output?.includes('outcome not confirmed') && !message.command.output?.includes('результат не подтверждён')) {
            message.command.output = message.command.output
              ? `${message.command.output}\n[outcome not confirmed]`
              : '[outcome not confirmed]';
          }
        }
      }
    }
    if (this.unconfirmedCommands.size > 0) {
      this.setBanner(
        'verifying',
        'verifying result',
        `Outcome not confirmed after the interruption for: ${[...this.unconfirmedCommands].join(', ').slice(0, 140)}`,
        'resume.unconfirmed_command'
      );
    }
  }

  setBanner(phase: TaskBannerPhase, label: TaskBannerLabel, reason: string, rule: string): void {
    const next = { phase, label, reason, rule };
    const prev = this.status.banner;
    if (prev && prev.phase === next.phase && prev.label === next.label && prev.reason === next.reason && prev.rule === next.rule) {
      return;
    }
    this.status.banner = next;
    this.emitEvent({ type: 'banner', phase, label, reason, rule });
    this.options.callbacks.onState(this);
  }

  clearBanner(): void {
    if (!this.status.banner) {
      return;
    }
    this.status.banner = undefined;
    this.options.callbacks.onState(this);
  }

  private async withEnvironment(content: string, includeFiles: boolean): Promise<string> {
    const settings = this.options.getSettings();
    const env = await this.environmentDetails(includeFiles && settings.includeFileListOnStart);
    return `${content}\n\n${env}`;
  }

  private async appendEnvironment(): Promise<void> {
    this.appendToLastUser(`\n\n${await this.environmentDetails(false)}`);
  }

  private async environmentDetails(includeFiles: boolean): Promise<string> {
    const host = this.options.host;
    const selection = this.resolveTurnModel(this.options.getSettings()).selection;
    let fileList: string | undefined;
    if (includeFiles && !isBroadScanRoot(host.cwd)) {
      fileList = await listFilesTool(host, host.cwd, true, 200).catch(() => undefined);
    }
    return formatEnvironmentDetails({
      cwd: host.cwd,
      mode: this.modeConfig,
      modelLabel: this.options.getModelLabel(selection.baseModelId, selection.thinking, selection.computeMode),
      visibleFiles: host.visibleFiles?.() || [],
      openTabs: host.openTabs?.() || [],
      todos: this.todos.length > 0 ? formatTodos(this.todos) : undefined,
      includeFileList: fileList,
    });
  }

  /** Whether the task changed files (used by the UI to offer "Review changes"). */
  get hasEdits(): boolean {
    return this.didEditFile || this.checkpoints.length > 0;
  }
}

function parseFollowUpSuggestionsWithMode(value: string | undefined): Array<{ text: string; mode?: string }> {
  if (!value) {
    return [];
  }
  const out: Array<{ text: string; mode?: string }> = [];
  const regex = /<suggest(?:\s+mode="([^"]*)")?>([\s\S]*?)<\/suggest>/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(value)) !== null) {
    const text = match[2].trim();
    if (text) {
      out.push({ text, mode: match[1] || undefined });
    }
  }
  if (out.length === 0) {
    return parseFollowUpSuggestions(value).map((text) => ({ text }));
  }
  return out;
}

export function toolActivityLabel(name: string): string {
  switch (name) {
    case 'read_file': return 'Reading file';
    case 'list_files': return 'Listing files';
    case 'search_files': return 'Searching';
    case 'list_code_definition_names': return 'Listing definitions';
    case 'write_to_file': return 'Writing file';
    case 'apply_diff': return 'Preparing edit';
    case 'insert_content': return 'Inserting content';
    case 'execute_command': return 'Preparing command';
    case 'ask_followup_question': return 'Asking a question';
    case 'attempt_completion': return 'Finishing';
    case 'switch_mode': return 'Switching mode';
    case 'new_task': return 'Creating subtask';
    case 'update_todo_list': return 'Updating todo list';
    case 'glob_files': return 'Finding files';
    case 'lsp': return 'Querying LSP';
    case 'search_and_replace': return 'Preparing replacement';
    case 'web_fetch': return 'Fetching URL';
    case 'find_skill': return 'Searching skills';
    case 'install_skill': return 'Installing skill';
    case 'use_mcp_tool': return 'Calling MCP tool';
    case 'access_mcp_resource': return 'Reading MCP resource';
    case 'list_mcp_resources': return 'Listing MCP resources';
    default: return 'Working';
  }
}

/** JSON array of search/replace operations; [] when absent, null when malformed. */
function parseSearchReplaceOperationsParam(raw: string | undefined): SearchReplaceOperation[] | null {
  if (!raw || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return null;
    }
    const ops: SearchReplaceOperation[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') {
        return null;
      }
      const record = entry as Record<string, unknown>;
      const search = record.search ?? record.old_string ?? record.find;
      if (typeof search !== 'string') {
        return null;
      }
      const replace = record.replace ?? record.new_string ?? record.replacement ?? '';
      ops.push({
        search,
        replace: typeof replace === 'string' ? replace : String(replace),
        useRegex: record.use_regex === true || record.useRegex === true || record.regex === true,
        ignoreCase: record.ignore_case === true || record.ignoreCase === true,
      });
    }
    return ops;
  } catch {
    return null;
  }
}

/** MCP tool arguments: JSON object, {} for empty, null when malformed. Loose JSON (single quotes, trailing commas) is repaired. */
export function parseMcpArgumentsParam(raw: string | undefined): Record<string, unknown> | null {
  const text = (raw || '').trim();
  if (!text) {
    return {};
  }
  const attempt = (candidate: string): Record<string, unknown> | null | undefined => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return undefined;
    }
  };
  const direct = attempt(text);
  if (direct !== undefined) {
    return direct;
  }
  // Common model slips: trailing commas, single-quoted strings, unquoted keys.
  const repaired = text
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_all, inner: string) => JSON.stringify(inner.replace(/\\'/g, "'")))
    .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":');
  const second = attempt(repaired);
  return second === undefined ? null : second;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
