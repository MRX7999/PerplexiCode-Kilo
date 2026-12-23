import hljs from 'highlight.js/lib/common';
import { Marked, Renderer } from 'marked';
import { BRAND_MARK, icons, modeIcon, providerIcon } from './icons';
import {
  isImeComposingEvent,
  isMacPlatform,
  linkifyInlineFileCodes,
  modeCycleShortcutHint,
  preserveWindowsPathsInMarkdown,
} from './winHelpers';
import './styles.css';

// -------------------------------------------------------------------------------------------------
// Types mirrored from the extension (kept loose on purpose: the webview is a separate bundle)
// -------------------------------------------------------------------------------------------------

type AskKind = 'tool' | 'command' | 'followup' | 'completion_result' | 'mode_switch' | 'new_task' | 'request_limit' | 'mistake_limit' | 'api_failed' | 'resume_task';

interface DiffLine { type: ' ' | '+' | '-' | '@'; text: string }

interface UiMessage {
  id: string;
  ts: number;
  type: 'user' | 'text' | 'reasoning' | 'tool' | 'command' | 'completion' | 'followup' | 'error' | 'info' | 'checkpoint' | 'subtask' | 'api_req';
  text?: string;
  partial?: boolean;
  tool?: { name: string; path?: string; title: string; content?: string; diff?: DiffLine[]; added?: number; removed?: number; isNewFile?: boolean; mode?: string; reason?: string; outsideWorkspace?: boolean; server?: string; url?: string };
  command?: { command: string; cwd?: string; output?: string; exitCode?: number | null; running?: boolean; unconfirmed?: boolean };
  suggestions?: Array<{ text: string; mode?: string }>;
  ask?: { kind: AskKind; resolved: boolean; response?: string; autoApproved?: boolean };
  status?: 'pending' | 'approved' | 'rejected' | 'done' | 'error' | 'running';
  meta?: { model?: string; account?: string; citations?: string[]; promptChars?: number; setupChars?: number; setupMessages?: number; followUp?: boolean; durationMs?: number; routeLine?: string; routedRole?: string };
  checkpoint?: { seq: number; restored?: boolean };
}

interface TodoItem { text: string; status: 'pending' | 'in_progress' | 'completed' }

interface ModelEntry {
  id: string; label: string; description: string; category: string; supportsThinking: boolean;
  requiredPlan: string; isNew: boolean; surfaced: boolean; selectable: boolean; provider: string | null;
}

interface TaskBanner {
  phase: 'waiting_approval' | 'retrying' | 'verifying' | 'needs_attention';
  label: string;
  reason: string;
  rule: string;
}

interface WorktreeCardView {
  worktreeName: string;
  worktreePath: string;
  mainRepoRoot: string;
  baseCommit: string;
  changedFiles: Array<{ path: string; status: string; additions: number; deletions: number }>;
  totalAdditions: number;
  totalDeletions: number;
  unifiedDiff: string;
  verify: { status: string; detail: string; editedFiles: string[] };
  state: 'pending' | 'applied' | 'discarded' | 'conflict';
  conflictFiles: string[];
  statusMessage?: string;
}

interface AppState {
  version: string;
  task: null | {
    id: string; parentId?: string; title: string; mode: string; busy: boolean; todos: TodoItem[];
    status: {
      state: string; askId?: string; askKind?: AskKind; requestCount: number; banner?: TaskBanner; routeLine?: string;
      worktreeName?: string; worktreeWarning?: string; worktreeCard?: WorktreeCardView;
    };
    messages?: UiMessage[]; depth: number; parentTitle?: string; agent?: string;
  };
  mode: string;
  modes: Array<{ slug: string; name: string; description: string; icon: string }>;
  models: ModelEntry[];
  selection: {
    modelId: string; thinking: boolean; webSearch: boolean | null; modelLabel: string; modeWebSearchDefault: boolean;
    computeMode?: string; computeRoute?: { modelId: string; requiredPlan: string; quotaBucket: string };
    activeRoute?: { routed: boolean; role: string | null; modelId: string; thinking: boolean; computeMode: string; label: string };
  };
  modelRoutingMeta?: {
    roles: Array<{ id: string; label: string; shortLabel: string; description: string; category: string }>;
    presets: Array<{ id: string; name: string; requiredPlan: 'pro' | 'max'; description: string; roles: Record<string, { modelId?: string; thinking?: boolean; computeMode?: string }> }>;
  };
  computeModes?: Array<{ id: string; label: string; shortLabel: string; description: string; requiredPlan: string; quotaBucket: string }>;
  mcp?: McpState;
  settings: any;
  general: { subscriptionPlan: string; rotationStrategy: string; revealEditedFiles: boolean; modelsSnapshot: string };
  accounts: Array<{ id: string; alias: string; status: string; plan: string; email?: string; queriesToday: number; queriesTotal: number; lastUsedAt?: string; quotas: Record<string, string> }>;
  history: Array<{ id: string; ts: number; title: string; workspace: string; mode: string; status: string; requestCount: number }>;
  workspace: string | null;
  library?: LibraryState;
  permissionMode?: string;
  worktree?: { enabled: boolean; preStartWarning?: string };
  project?: {
    enabled: boolean;
    projectUuid?: string;
    projectSlug?: string;
    projectTitle?: string;
    projectUrl?: string;
    accountId?: string;
    syncedFileCount: number;
    syncedFiles: string[];
    lastSyncedAt?: number;
    lastError?: string;
  };
}

interface McpServerEntry {
  name: string; type: string; scope: string; sourceFile: string; target: string; status: string; error?: string;
  serverInfo?: { name?: string; version?: string };
  oauthAuthenticated?: boolean;
  tools: Array<{ name: string; qualifiedName: string; description: string }>;
  resources: Array<{ uri: string; name: string; description: string }>;
  prompts: Array<{ name: string; description: string; arguments?: Array<{ name: string; description?: string; required?: boolean }> }>;
}
type McpCatalogCategory = 'development' | 'web' | 'productivity' | 'security' | 'pentest';
interface McpCatalogEntry {
  id: string; title: string; description: string; category: McpCatalogCategory; docsUrl: string;
  requirements: string[]; notes: string; risk: 'standard' | 'sensitive' | 'active';
  inputs: Array<{ key: string; label: string; secret: boolean; required: boolean; default?: string }>;
  checkedAt: string; installable: boolean; installed: boolean;
}
interface McpState { enabled: boolean; trusted: boolean; servers: McpServerEntry[]; catalog?: McpCatalogEntry[] }

type LibraryScope = 'project' | 'user';
interface LibraryState {
  workspace: string | null;
  agents: Array<{ name: string; description: string; mode?: string; file: string; scope: LibraryScope; tools: string[] | null; preset: boolean }>;
  skills: Array<{ name: string; description: string; file: string; scope: LibraryScope; preset: boolean; origin?: string }>;
  agentPresets: Array<{ id: string; description: string; mode: string; tools: string[] | null; tags: string[]; installed: LibraryScope | null }>;
  skillPresets: Array<{ id: string; description: string; tags: string[]; installed: LibraryScope | null }>;
  taskPresets: Array<{ id: string; title: string; description: string; mode: string; prompt: string; agent?: string; icon?: string; inputRequired?: boolean; source: 'builtin' | 'user' | 'project'; missing: { agents: string[]; skills: string[] } }>;
}

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): any; setState(state: any): void };
const vscode = acquireVsCodeApi();

// -------------------------------------------------------------------------------------------------
// Markdown
// -------------------------------------------------------------------------------------------------

const escapeHtml = (value: string) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const renderer = new Renderer();
renderer.html = (html: string) => escapeHtml(html);
renderer.code = (code: string, info: string | undefined) => {
  const lang = (info || '').trim().split(/\s+/)[0];
  if (lang === 'mermaid') {
    return `<div class="code-block mermaid-block"><div class="code-toolbar"><span>mermaid</span><button class="icon-btn" data-copy="${escapeHtml(code)}" title="Copy">${icons.copy}</button></div><pre><code>${escapeHtml(code)}</code></pre></div>`;
  }
  let highlighted: string;
  try {
    highlighted = lang && hljs.getLanguage(lang)
      ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
      : hljs.highlightAuto(code).value;
  } catch {
    highlighted = escapeHtml(code);
  }
  return `<div class="code-block"><div class="code-toolbar"><span>${escapeHtml(lang || 'text')}</span><span class="spacer"></span><button class="icon-btn" data-insert="${escapeHtml(code)}" title="Insert at cursor">${icons.insert}</button><button class="icon-btn" data-copy="${escapeHtml(code)}" title="Copy">${icons.copy}</button></div><pre><code class="hljs">${highlighted}</code></pre></div>`;
};
renderer.link = (href: string, title: string | null | undefined, text: string) => {
  const safe = /^(https?:|mailto:)/i.test(href || '') ? href : '#';
  return `<a href="${escapeHtml(safe)}" data-url="${escapeHtml(safe)}" title="${escapeHtml(title || href || '')}">${text}</a>`;
};
renderer.image = (href: string, _title: string | null, text: string) => `<a data-url="${escapeHtml(href || '')}" href="#">${escapeHtml(text || href || 'image')}</a>`;

const marked = new Marked({ renderer, gfm: true, breaks: true });

function md(text: string | undefined): string {
  if (!text) {
    return '';
  }
  try {
    const html = marked.parse(preserveWindowsPathsInMarkdown(text), { async: false }) as string;
    // Turn inline `path/to/file.ts:12` or `src\file.ts:12` code spans into clickable file links.
    return linkifyInlineFileCodes(html, escapeHtml);
  } catch {
    return `<p>${escapeHtml(text)}</p>`;
  }
}

// -------------------------------------------------------------------------------------------------
// State
// -------------------------------------------------------------------------------------------------

let state: AppState | undefined;
let messages: UiMessage[] = [];
let currentTaskId: string | undefined;
type ViewName = 'chat' | 'history' | 'settings' | 'library';
let view: ViewName = 'chat';
type LibraryTab = 'presets' | 'agents' | 'skills' | 'mcp';
let libraryTab: LibraryTab = 'presets';
let libraryQuery = '';
/** 4.1 Auto Skill: last online registry search (ClawHub / skills.sh). */
interface OnlineSkill { registry: string; name: string; install: string; description?: string; owner?: string; installs?: number; suspicious?: boolean; url: string }
let onlineSkills: { query: string; loading: boolean; results: OnlineSkill[]; errors: Array<{ registry: string; message: string }> } | undefined;
let mcpCatalogCategory: 'all' | McpCatalogCategory = 'all';
let libraryForm: undefined | 'agent' | 'skill' | 'preset' | 'mcp';
let libraryKey = '';
const formValues: Record<string, string> = {};
/** Preset picked on the welcome screen / library; the next send runs it. */
let activePreset: { id: string; title: string; agent?: string; mode: string; needsInput: boolean } | undefined;
/** Subagent picked in the mode menu; the next new task runs as this agent. */
let activeAgent: string | undefined;
let settingsTab = 'accounts';
let historyQuery = '';
let modelMenuOpen = false;
let computeMenuOpen = false;
let modeMenuOpen = false;
let showMoreModels = false;
let autoApproveOpen = false;
let todosOpen = true;
let titleExpanded = false;
let stickToBottom = true;
let mentionState: { start: number; query: string; items: Array<{ label: string; value: string; kind: string }>; index: number } | undefined;
let slashState: { items: Array<{ label: string; value: string; description: string }>; index: number } | undefined;
interface ContextInspectionItem {
  id: string;
  category: string;
  label: string;
  chars: number;
  originalChars: number;
  status: 'included' | 'compacted' | 'omitted' | 'excluded';
  reason: string;
  compactionDetail?: string;
  canExclude: boolean;
  excluded: boolean;
  preview: string;
  layer?: 'setup' | 'task';
}

interface ContextInspectionReport {
  totalChars: number;
  maxPromptChars: number;
  usageRatio: number;
  autoCompactThresholdRatio: number;
  autoCompactThresholdChars: number;
  compactedCharsSaved: number;
  excludedCount: number;
  items: ContextInspectionItem[];
  setup?: { messages: number; chars: number };
}

let enhancing = false;
let diagnosticsPreviewJson: string | undefined;
let contextInspectionReport: ContextInspectionReport | null | undefined;
let worktreeDiffOpen = false;
const expanded = new Set<string>();
const collapsed = new Set<string>();

const saved = vscode.getState() as { draft?: string } | undefined;
let draft = saved?.draft || '';

const root = document.getElementById('root')!;
root.innerHTML = `
  <div class="app">
    <div id="view-chat" class="view chat-view">
      <div id="task-header"></div>
      <div id="messages" class="messages"></div>
      <div id="welcome" class="welcome"></div>
      <div id="bottom" class="bottom">
        <div id="worktree-card" class="worktree-card-wrap hidden"></div>
        <div id="ask-bar" class="ask-bar"></div>
        <div id="auto-approve" class="auto-approve"></div>
        <div class="composer" id="composer">
          <div id="popup" class="popup hidden"></div>
          <div id="composer-chips" class="composer-chips hidden"></div>
          <textarea id="input" rows="3" placeholder="Type your task here… (@ to add context, / for commands, Shift+Enter for new line)"></textarea>
          <div class="composer-bar">
            <div class="selector-wrap">
              <button id="mode-btn" class="pill"></button>
              <div id="mode-menu" class="menu hidden"></div>
            </div>
            <div class="selector-wrap grow">
              <button id="model-btn" class="pill model-pill"></button>
              <div id="model-menu" class="menu model-menu hidden"></div>
            </div>
            <div class="selector-wrap">
              <button id="compute-btn" class="pill compute-pill" title="Compute mode"></button>
              <div id="compute-menu" class="menu compute-menu hidden"></div>
            </div>
            <button id="worktree-btn" class="pill wt-pill" data-action="toggle-worktree" title="Run the task in a separate git worktree from HEAD"></button>
            <button id="web-btn" class="icon-btn toggle" title="Web search"></button>
            <button id="enhance-btn" class="icon-btn" title="Enhance prompt">${icons.sparkle}</button>
            <button id="send-btn" class="icon-btn send" title="Send (Enter)">${icons.send}</button>
          </div>
        </div>
      </div>
    </div>
    <div id="view-history" class="view hidden"></div>
    <div id="view-settings" class="view hidden"></div>
    <div id="view-library" class="view hidden"></div>
    <div id="diag-modal" class="diag-modal hidden"></div>
    <div id="context-modal" class="diag-modal hidden"></div>
  </div>`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = $<HTMLTextAreaElement>('input');
const messagesEl = $('messages');
input.value = draft;

const messageElements = new Map<string, HTMLElement>();

// -------------------------------------------------------------------------------------------------
// Messaging
// -------------------------------------------------------------------------------------------------

function post(message: Record<string, unknown>): void {
  vscode.postMessage(message);
}

window.addEventListener('message', (event) => {
  const message = event.data;
  switch (message.type) {
    case 'state':
      applyState(message as AppState & { includeMessages: boolean });
      break;
    case 'messageUpdated':
      if (message.taskId === currentTaskId) {
        upsertMessage(message.message);
      }
      break;
    case 'messageRemoved':
      if (message.taskId === currentTaskId) {
        messages = messages.filter((entry) => entry.id !== message.id);
        messageElements.get(message.id)?.remove();
        messageElements.delete(message.id);
      }
      break;
    case 'skillSearchResults':
      if (onlineSkills && onlineSkills.query === message.query) {
        onlineSkills = { query: message.query, loading: false, results: message.results || [], errors: message.errors || [] };
        if (libraryTab === 'skills') renderLibrary();
      }
      break;
    case 'mentionResults':
      if (mentionState && mentionState.query === message.query) {
        mentionState.items = message.results;
        mentionState.index = 0;
        renderPopup();
      }
      break;
    case 'enhancedPrompt':
      enhancing = false;
      if (message.error) {
        showToast(`Enhance failed: ${message.error}`);
      } else if (message.text) {
        input.value = message.text;
        saveDraft();
        autoResize();
      }
      renderComposer();
      break;
    case 'addToInput':
      input.value = `${input.value ? `${input.value}\n` : ''}${message.text}\n`;
      saveDraft();
      autoResize();
      input.focus();
      break;
    case 'view':
      if (message.settingsTab) {
        settingsTab = String(message.settingsTab);
      }
      setView(message.view);
      break;
    case 'focusInput':
      input.focus();
      break;
    case 'toast':
      showToast(String(message.text || ''));
      break;
    case 'libraryCreated':
      libraryForm = undefined;
      for (const key of Object.keys(formValues)) delete formValues[key];
      showToast(`${message.kind === 'skill' ? 'Skill' : 'Subagent'} "${message.name}" created`);
      renderLibrary();
      break;
    case 'diagnosticsPreview':
      diagnosticsPreviewJson = String(message.json || '');
      renderDiagnosticsModal();
      break;
    case 'contextInspection':
      contextInspectionReport = (message.report as ContextInspectionReport | null) ?? null;
      renderContextModal();
      break;
    default:
      break;
  }
});

function applyState(next: AppState & { includeMessages: boolean }): void {
  const previousTaskId = currentTaskId;
  state = next;
  const taskId = next.task?.id;
  if (taskId !== previousTaskId || next.includeMessages) {
    currentTaskId = taskId;
    if (next.task?.messages) {
      messages = next.task.messages.slice();
    } else if (!taskId) {
      messages = [];
    }
    renderAllMessages();
  }
  renderTaskHeader();
  renderWelcome();
  renderWorktreeCard();
  renderAskBar();
  renderAutoApprove();
  renderComposer();
  if (view === 'history') {
    renderHistory();
  }
  if (view === 'settings') {
    const active = document.activeElement as HTMLElement | null;
    const isEditingTextInSettings = Boolean(
      active
      && $('view-settings').contains(active)
      && (active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && (active as HTMLInputElement).type !== 'checkbox'))
    );
    if (!isEditingTextInSettings) {
      renderSettings();
    }
  }
  if (view === 'library') {
    const key = libraryStateKey();
    if (key !== libraryKey) {
      renderLibrary();
    }
  }
}

// -------------------------------------------------------------------------------------------------
// Messages rendering
// -------------------------------------------------------------------------------------------------

function upsertMessage(message: UiMessage): void {
  const index = messages.findIndex((entry) => entry.id === message.id);
  if (index >= 0) {
    messages[index] = message;
  } else {
    messages.push(message);
  }
  renderMessage(message);
  renderAskBar();
  renderWelcome();
  scrollToBottom();
}

function renderAllMessages(): void {
  messagesEl.innerHTML = '';
  messageElements.clear();
  messages.forEach((message) => renderMessage(message));
  stickToBottom = true;
  scrollToBottom(true);
}

function renderMessage(message: UiMessage): void {
  let element = messageElements.get(message.id);
  const html = messageHtml(message);
  if (!html) {
    element?.remove();
    messageElements.delete(message.id);
    return;
  }
  if (!element) {
    element = document.createElement('div');
    element.dataset.id = message.id;
    messagesEl.appendChild(element);
    messageElements.set(message.id, element);
  }
  element.className = `row row-${message.type}${message.partial ? ' partial' : ''}${message.status ? ` status-${message.status}` : ''}`;
  element.innerHTML = html;
}

function statusIcon(message: UiMessage): string {
  switch (message.status) {
    case 'pending': return `<span class="status pending" title="Waiting for approval">${icons.dot}</span>`;
    case 'running': return `<span class="status running">${icons.spinner}</span>`;
    case 'done': return `<span class="status done" title="Done">${icons.check}</span>`;
    case 'approved': return message.ask?.autoApproved ? '<span class="status auto" title="Auto-approved">auto</span>' : `<span class="status done">${icons.check}</span>`;
    case 'rejected': return `<span class="status rejected" title="Rejected">${icons.x}</span>`;
    case 'error': return `<span class="status error" title="Error">${icons.warning}</span>`;
    default: return '';
  }
}

function toolIcon(name: string): string {
  if (name === 'read_file') return icons.file;
  if (name === 'list_files' || name === 'list_code_definition_names' || name === 'glob_files') return icons.folder;
  if (name === 'search_files') return icons.search;
  if (name === 'write_to_file' || name === 'insert_content') return icons.edit;
  if (name === 'apply_diff' || name === 'search_and_replace') return icons.diff;
  if (name === 'web_fetch') return icons.globe;
  if (name === 'use_mcp_tool' || name === 'access_mcp_resource' || name === 'list_mcp_resources') return icons.plug;
  if (name === 'update_todo_list') return icons.todo;
  if (name === 'switch_mode') return modeIcon(stateModeIcon(''));
  if (name === 'new_task') return icons.subtask;
  return icons.code;
}

function stateModeIcon(slug: string): string {
  return state?.modes.find((mode) => mode.slug === slug)?.icon || 'code';
}

function messageHtml(message: UiMessage): string {
  switch (message.type) {
    case 'user':
      return `<div class="user-bubble">${renderUserText(message.text || '')}</div>`;
    case 'text':
      if (!message.text?.trim()) return '';
      return `<div class="assistant markdown">${md(message.text)}${citationsHtml(message.meta?.citations)}</div>`;
    case 'reasoning': {
      const open = message.partial || expanded.has(message.id);
      return `<div class="reasoning ${open ? 'open' : ''}" data-toggle="${message.id}">
        <div class="reasoning-head">${icons.brain}<span>${message.partial ? 'Thinking…' : 'Thought'}</span>${open ? icons.chevronDown : icons.chevronRight}</div>
        ${open ? `<div class="reasoning-body markdown">${md(message.text)}</div>` : ''}
      </div>`;
    }
    case 'api_req': {
      const meta = message.meta || {};
      const detail = [
        meta.account ? escapeHtml(meta.account) : '',
        meta.durationMs ? `${(meta.durationMs / 1000).toFixed(1)}s` : '',
        meta.promptChars ? `${formatNumber(meta.promptChars)} chars` : '',
        meta.setupMessages ? `setup ${meta.setupMessages} msg, ${formatNumber(meta.setupChars || 0)} chars` : '',
        meta.followUp ? 'thread' : '',
      ].filter(Boolean).join(' · ');
      return `<div class="api-req-wrap"><div class="api-req">${message.partial ? icons.spinner : message.status === 'error' ? `<span class="error-text">${icons.warning}</span>` : icons.api}
        <span class="api-title">${message.partial ? 'API Request…' : message.status === 'error' ? 'API Request Failed' : 'API Request'}</span>
        ${meta.routedRole ? `<span class="badge routed">${escapeHtml(String(meta.routedRole))}</span>` : ''}
        <span class="api-model">${escapeHtml(message.text || '')}</span><span class="muted">${detail}</span></div>
        ${meta.routeLine ? `<div class="api-route muted small">${escapeHtml(meta.routeLine)}</div>` : ''}</div>`;
    }
    case 'tool':
      return toolHtml(message);
    case 'command':
      return commandHtml(message);
    case 'completion':
      return `<div class="completion">
        <div class="completion-head">${icons.completion}<span>Task Completed</span></div>
        <div class="markdown">${md(message.text)}</div>
        ${message.command ? `<div class="completion-cmd"><code>${escapeHtml(message.command.command)}</code><button class="btn secondary small" data-run="${escapeHtml(message.command.command)}">${icons.terminal} Run</button></div>` : ''}
      </div>`;
    case 'followup': {
      const answered = message.ask?.resolved;
      return `<div class="followup">
        <div class="followup-head">${icons.question}<span>PerplexiCode has a question</span></div>
        <div class="markdown">${md(message.text)}</div>
        ${(message.suggestions || []).length > 0 ? `<div class="suggestions">${(message.suggestions || []).map((suggestion) =>
          `<button class="suggestion" ${answered ? 'disabled' : ''} data-suggest="${escapeHtml(suggestion.text)}" data-ask="${message.id}">${escapeHtml(suggestion.text)}${suggestion.mode ? `<span class="mode-chip">${escapeHtml(suggestion.mode)}</span>` : ''}</button>`).join('')}</div>` : ''}
      </div>`;
    }
    case 'error':
      return `<div class="notice error">${icons.warning}<div class="markdown">${md(message.text)}</div></div>`;
    case 'info':
      return `<div class="notice info">${icons.info}<div>${escapeHtml(message.text || '')}</div></div>`;
    case 'checkpoint':
      return `<div class="checkpoint ${message.checkpoint?.restored ? 'restored' : ''}">
        <span class="line"></span>${icons.checkpoint}<span>Checkpoint #${message.checkpoint?.seq}</span>
        <span class="muted path" data-file="${escapeHtml(message.text || '')}">${escapeHtml(message.text || '')}</span>
        ${message.checkpoint?.restored ? '<span class="muted">restored</span>' : `<button class="btn ghost small" data-restore="${message.checkpoint?.seq}" title="Revert all file changes made after this point">${icons.restore} Restore</button>`}
        <span class="line"></span></div>`;
    case 'subtask':
      return `<div class="tool-card subtask">
        <div class="tool-head">${icons.subtask}<span class="tool-title">Subtask in ${escapeHtml(message.tool?.title || '')} mode</span>${statusIcon(message)}</div>
        <div class="tool-body markdown">${md(message.text)}</div>
        ${message.tool?.content ? `<div class="subtask-result"><div class="label">Result</div><div class="markdown">${md(message.tool.content)}</div></div>` : ''}
      </div>`;
    default:
      return '';
  }
}

function renderUserText(text: string): string {
  const escaped = escapeHtml(text);
  return escaped
    .replace(/(^|\s)(@[/\\][^\s]+|@repo|@problems|@git-changes|@selection)/g, '$1<span class="mention">$2</span>')
    .replace(/\r?\n/g, '<br>');
}

function citationsHtml(citations?: string[]): string {
  if (!citations || citations.length === 0) return '';
  return `<div class="citations">${citations.slice(0, 8).map((url, index) => {
    let host = url;
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
    return `<a href="#" data-url="${escapeHtml(url)}" title="${escapeHtml(url)}">${index + 1}. ${escapeHtml(host)}</a>`;
  }).join('')}</div>`;
}

function toolHtml(message: UiMessage): string {
  const tool = message.tool!;
  const isEdit = Boolean(tool.diff);
  const open = message.status === 'pending' ? !collapsed.has(message.id) : expanded.has(message.id);
  const pathHtml = tool.path
    ? `<span class="tool-path" data-file="${escapeHtml(tool.path)}">${escapeHtml(tool.path)}</span>`
    : tool.url && tool.name === 'web_fetch'
      ? `<span class="tool-path"><a href="#" data-url="${escapeHtml(tool.url)}" title="${escapeHtml(tool.url)}">${escapeHtml(tool.url.replace(/^https?:\/\//, '').slice(0, 80))}</a></span>`
      : tool.url
        ? `<span class="tool-path" title="${escapeHtml(tool.url)}">${escapeHtml(tool.url.slice(0, 80))}${tool.server ? ` <span class="muted">(${escapeHtml(tool.server)})</span>` : ''}</span>`
        : tool.server && tool.name === 'list_mcp_resources' ? `<span class="tool-path">${escapeHtml(tool.server)}</span>` : '';
  const stats = isEdit ? `<span class="diff-stats"><span class="add">+${tool.added || 0}</span> <span class="del">-${tool.removed || 0}</span></span>` : '';
  const verb = toolVerb(tool, message);
  let body = '';
  if (open) {
    if (tool.diff) {
      body = `<div class="diff">${tool.diff.map((line) =>
        `<div class="diff-line ${line.type === '+' ? 'add' : line.type === '-' ? 'del' : line.type === '@' ? 'hunk' : ''}"><span class="sign">${line.type === ' ' ? '' : escapeHtml(line.type === '@' ? '' : line.type)}</span><span>${escapeHtml(line.text) || ' '}</span></div>`).join('')}</div>`;
    } else if (tool.name === 'update_todo_list' && tool.content) {
      body = `<div class="todo-inline">${tool.content.split(/\r?\n/).map((line) => `<div>${escapeHtml(line)}</div>`).join('')}</div>`;
    } else if (tool.content) {
      body = `<pre class="tool-output">${escapeHtml(tool.content)}</pre>`;
    } else if (tool.reason) {
      body = `<div class="tool-body">${escapeHtml(tool.reason)}</div>`;
    }
  }
  const canExpand = Boolean(tool.diff || tool.content || tool.reason);
  return `<div class="tool-card ${isEdit ? 'edit' : ''}">
    <div class="tool-head" ${canExpand ? `data-toggle-tool="${message.id}"` : ''}>
      ${toolIcon(tool.name)}<span class="tool-title">${escapeHtml(verb)}</span>${pathHtml}${stats}
      ${tool.outsideWorkspace ? '<span class="badge warn">outside workspace</span>' : ''}
      <span class="spacer"></span>${statusIcon(message)}${canExpand ? (open ? icons.chevronDown : icons.chevronRight) : ''}
    </div>
    ${body}
  </div>`;
}

function toolVerb(tool: NonNullable<UiMessage['tool']>, message: UiMessage): string {
  const pending = message.status === 'pending';
  switch (tool.name) {
    case 'read_file': return pending ? 'PerplexiCode wants to read' : 'Read';
    case 'list_files': return pending ? 'PerplexiCode wants to list files in' : 'Listed';
    case 'search_files': return `${pending ? 'Wants to search' : 'Searched'} /${tool.title.match(/\/(.*)\//)?.[1] || ''}/ in`;
    case 'list_code_definition_names': return pending ? 'Wants to list definitions in' : 'Definitions in';
    case 'write_to_file': return tool.isNewFile ? (pending ? 'PerplexiCode wants to create' : 'Created') : (pending ? 'PerplexiCode wants to rewrite' : 'Rewrote');
    case 'apply_diff': return message.status === 'error' ? 'Edit failed' : pending ? 'PerplexiCode wants to edit' : 'Edited';
    case 'insert_content': return pending ? 'PerplexiCode wants to insert into' : 'Inserted into';
    case 'glob_files': return `${pending ? 'Wants to match' : 'Matched'} ${tool.title.replace(/^Glob\s+/i, '').split(' in ')[0]} in`;
    case 'search_and_replace': return message.status === 'error' ? 'Search & replace failed' : pending ? 'PerplexiCode wants to search & replace in' : 'Replaced in';
    case 'web_fetch': return pending ? 'PerplexiCode wants to fetch' : message.status === 'error' ? 'Fetch failed' : 'Fetched';
    case 'use_mcp_tool': return pending ? `Wants to call ${tool.title.replace(/^MCP\s+/, '')}` : message.status === 'error' ? `${tool.title} failed` : tool.title;
    case 'access_mcp_resource': return pending ? 'Wants to read MCP resource' : 'Read MCP resource';
    case 'list_mcp_resources': return pending ? 'Wants to list MCP resources' : 'Listed MCP resources';
    case 'switch_mode': return tool.title + (tool.mode ? '' : '');
    case 'new_task': return tool.title;
    default: return tool.title;
  }
}

function commandHtml(message: UiMessage): string {
  const command = message.command!;
  const open = command.running || command.unconfirmed || message.status === 'pending' || expanded.has(message.id) || (command.exitCode !== undefined && command.exitCode !== 0 && !collapsed.has(message.id));
  return `<div class="tool-card command">
    <div class="tool-head" data-toggle-tool="${message.id}">${icons.terminal}<span class="tool-title">${message.status === 'pending' ? 'PerplexiCode wants to run' : 'Command'}</span>
      ${command.cwd ? `<span class="muted">in ${escapeHtml(command.cwd)}</span>` : ''}<span class="spacer"></span>
      ${command.unconfirmed ? '<span class="badge warn">outcome not confirmed</span>' : ''}
      ${command.exitCode !== undefined && command.exitCode !== null && !command.running ? `<span class="exit ${command.exitCode === 0 ? 'ok' : 'fail'}">exit ${command.exitCode}</span>` : ''}
      ${statusIcon(message)}${command.output ? (open ? icons.chevronDown : icons.chevronRight) : ''}</div>
    <pre class="command-line"><code>$ ${escapeHtml(command.command)}</code></pre>
    ${open && command.output ? `<pre class="tool-output terminal">${escapeHtml(command.output)}</pre>` : ''}
  </div>`;
}

function scrollToBottom(force = false): void {
  if (!force && !stickToBottom) return;
  requestAnimationFrame(() => {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  });
}

messagesEl.addEventListener('scroll', () => {
  stickToBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 40;
});

// -------------------------------------------------------------------------------------------------
// Task header, todos, welcome
// -------------------------------------------------------------------------------------------------

function renderTaskHeader(): void {
  const el = $('task-header');
  const task = state?.task;
  if (!task) {
    el.innerHTML = '';
    el.className = '';
    return;
  }
  el.className = 'task-header';
  const todos = task.todos || [];
  const done = todos.filter((todo) => todo.status === 'completed').length;
  const current = todos.find((todo) => todo.status === 'in_progress');
  const modeName = state!.modes.find((mode) => mode.slug === task.mode)?.name || task.mode;
  const banner = task.status.banner;
  const bannerIcon = banner
    ? banner.phase === 'retrying'
      ? icons.spinner
      : banner.phase === 'verifying'
        ? icons.check
        : banner.phase === 'needs_attention'
          ? icons.warning
          : icons.dot
    : '';
  el.innerHTML = `
    ${task.depth > 0 ? `<div class="subtask-banner">${icons.subtask}<span>Subtask of: ${escapeHtml(task.parentTitle || 'parent task')}</span></div>` : ''}
    <div class="task-title-row">
      <button class="task-title ${titleExpanded ? 'expanded' : ''}" id="task-title-toggle"><span class="task-label">Task:</span> ${escapeHtml(task.title || 'New task')}</button>
      <button class="icon-btn" id="task-context-inspector" data-action="inspectContext" title="Context Inspector">${icons.review}</button>
      <button class="icon-btn" id="task-diagnostics" data-action="copyDiagnostics" title="Copy Diagnostics">${icons.info}</button>
      <button class="icon-btn" id="task-export" title="Export task as Markdown">${icons.export}</button>
      <button class="icon-btn" id="task-close" title="Close task (start new)">${icons.x}</button>
    </div>
    <div class="task-meta">
      <span class="chip">${modeIcon(stateModeIcon(task.mode))}${escapeHtml(modeName)}</span>
      ${task.agent ? `<span class="chip agent-chip" title="Runs as subagent ${escapeHtml(task.agent)}">${icons.agent}@${escapeHtml(task.agent)}</span>` : ''}
      <span class="chip">${task.status.requestCount} requests</span>
      <span class="chip state-${task.status.state}">${escapeHtml(stateLabel(task.status.state, task.busy))}</span>
    </div>
    ${task.status.routeLine ? `<div class="task-route-line" title="Requested mode → actual, reason">${escapeHtml(task.status.routeLine)}</div>` : ''}
    ${banner ? `<div class="task-state-card phase-${escapeHtml(banner.phase)}">
      <div class="task-state-head">${bannerIcon}<b>${escapeHtml(banner.label)}</b><span class="badge">rule: ${escapeHtml(banner.rule)}</span></div>
      <div class="task-state-reason">${escapeHtml(banner.reason)}</div>
    </div>` : ''}
    ${todos.length > 0 ? `
      <div class="todos ${todosOpen ? 'open' : ''}">
        <button class="todos-head" id="todos-toggle">${icons.todo}<span>${current ? escapeHtml(current.text) : `Todo list`}</span><span class="spacer"></span><span class="muted">${done}/${todos.length}</span>${todosOpen ? icons.chevronDown : icons.chevronRight}</button>
        <div class="progress"><div style="width:${todos.length ? Math.round((done / todos.length) * 100) : 0}%"></div></div>
        ${todosOpen ? `<ul class="todo-list">${todos.map((todo) => `<li class="todo ${todo.status}"><span class="box">${todo.status === 'completed' ? icons.check : todo.status === 'in_progress' ? icons.dot : ''}</span>${escapeHtml(todo.text)}</li>`).join('')}</ul>` : ''}
      </div>` : ''}`;
}

function stateLabel(stateName: string, busy: boolean): string {
  if (busy && stateName === 'running') return 'Running';
  switch (stateName) {
    case 'waiting': return 'Waiting for you';
    case 'completed': return 'Completed';
    case 'aborted': return 'Stopped';
    case 'error': return 'Error';
    case 'running': return 'Running';
    default: return 'Ready';
  }
}

function renderWelcome(): void {
  const el = $('welcome');
  if (!state || state.task || messages.length > 0) {
    el.innerHTML = '';
    el.classList.add('hidden');
    messagesEl.classList.remove('hidden');
    return;
  }
  messagesEl.classList.add('hidden');
  el.classList.remove('hidden');
  const recent = state.history.slice(0, 3);
  const noAccounts = state.accounts.length === 0;
  el.innerHTML = `
    <div class="hero">
      <div class="logo">${BRAND_MARK}</div>
      <h2>PerplexiCode Kilo</h2>
      <p class="muted">Kilo-style coding agent powered by your Perplexity subscription, with Claude Code-compatible subagents, skills and the <code>pcode</code> CLI.</p>
      ${noAccounts ? `<div class="notice warn">${icons.key}<div>No Perplexity account connected.<br><button class="btn primary small" data-action="addAccount">Add account</button></div></div>` : ''}
      ${!state.workspace ? `<div class="notice info">${icons.folder}<div>Open a folder to let the agent read and edit files.</div></div>` : ''}
    </div>
    ${welcomePresetsHtml()}
    <div class="section-title">Modes</div>
    <div class="tips">
      ${state.modes.map((mode) => `<button class="tip ${state!.mode === mode.slug ? 'active' : ''}" data-mode="${mode.slug}">${modeIcon(mode.icon)}<div><b>${escapeHtml(mode.name)}</b><span>${escapeHtml(mode.description)}</span></div></button>`).join('')}
    </div>
    ${recent.length > 0 ? `<div class="recent"><div class="section-title">Recent tasks<button class="link" data-action="history">View all</button></div>${recent.map(historyItemHtml).join('')}</div>` : ''}`;
}

function welcomePresetsHtml(): string {
  const library = state?.library;
  if (!library) return '';
  const presets = library.taskPresets.slice(0, 6);
  const installedAgents = library.agents.length;
  const installedSkills = library.skills.length;
  return `
    <div class="section-title">Quick start<button class="link" data-action="library-presets">All presets</button></div>
    <div class="preset-grid">${presets.map((preset) => `
      <button class="preset-card ${activePreset?.id === preset.id ? 'active' : ''}" data-preset="${escapeHtml(preset.id)}" title="${escapeHtml(preset.prompt)}">
        <span class="preset-icon">${modeIcon(preset.icon || stateModeIcon(preset.mode))}</span>
        <span class="preset-text"><b>${escapeHtml(preset.title)}</b><span>${escapeHtml(preset.description)}</span></span>
      </button>`).join('')}
    </div>
    <div class="library-strip">
      ${icons.agent}<span><b>${installedAgents}</b> subagents · <b>${installedSkills}</b> skills</span>
      <span class="spacer"></span>
      ${installedAgents === 0 ? '<button class="btn ghost small" data-action="install-starter">Install starter pack</button>' : ''}
      <button class="btn ghost small" data-action="library-agents">${icons.gear} Manage</button>
    </div>`;
}

// -------------------------------------------------------------------------------------------------
// Ask bar (approve / reject buttons) and auto-approve
// -------------------------------------------------------------------------------------------------

function pendingAsk(): UiMessage | undefined {
  const askId = state?.task?.status.askId;
  if (askId) {
    const byId = messages.find((message) => message.id === askId);
    if (byId && byId.ask && !byId.ask.resolved) return byId;
  }
  return [...messages].reverse().find((message) => message.ask && !message.ask.resolved);
}

function renderAskBar(): void {
  const el = $('ask-bar');
  const task = state?.task;
  const ask = pendingAsk();
  let buttons = '';
  if (ask?.ask) {
    const kind = ask.ask.kind;
    const isEdit = Boolean(ask.tool?.diff);
    const labels: Record<string, [string, string | null]> = {
      tool: isEdit ? ['Save', 'Reject'] : ['Approve', 'Reject'],
      command: ['Run Command', 'Reject'],
      followup: ['', null],
      completion_result: ['Start New Task', null],
      mode_switch: ['Approve', 'Reject'],
      new_task: ['Approve', 'Reject'],
      request_limit: ['Continue', 'Stop'],
      mistake_limit: ['Proceed Anyways', 'Start New Task'],
      api_failed: ['Retry', 'Start New Task'],
      resume_task: ['Resume Task', null],
    };
    const [primary, secondary] = labels[kind] || ['Approve', 'Reject'];
    buttons = `${primary ? `<button class="btn primary" data-ask-primary="${ask.id}" data-kind="${kind}">${primary}</button>` : ''}${secondary ? `<button class="btn secondary" data-ask-secondary="${ask.id}" data-kind="${kind}">${secondary}</button>` : ''}`;
  } else if (task?.busy) {
    buttons = `<button class="btn secondary" data-action="abort">${icons.stop} Cancel</button>`;
  } else if (task && (task.status.state === 'aborted' || task.status.state === 'error')) {
    buttons = '<button class="btn secondary" data-action="resume">Resume Task</button><button class="btn ghost" data-action="clearTask">Start New Task</button>';
  } else if (task && task.status.state === 'completed') {
    buttons = '<button class="btn primary" data-action="clearTask">Start New Task</button>';
  }
  el.innerHTML = buttons;
  el.classList.toggle('hidden', !buttons);
}

function renderWorktreeCard(): void {
  const el = $('worktree-card');
  const card = state?.task?.status?.worktreeCard;
  if (!card) {
    el.innerHTML = '';
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');

  const stateLabels: Record<WorktreeCardView['state'], [string, string]> = {
    pending: ['Awaiting decision', 'wt-pending'],
    applied: ['Applied', 'ok-badge'],
    discarded: ['Discarded', 'wt-discarded'],
    conflict: ['Conflict', 'wt-conflict'],
  };
  const [stateLabel, stateClass] = stateLabels[card.state] || stateLabels.pending;

  const verifyLabels: Record<string, [string, string]> = {
    verified: ['Verify: passed', 'ok-badge'],
    failed: ['Verify: failed', 'wt-conflict'],
    blocked: ['Verify: blocked', 'wt-conflict'],
    needs_review: ['Verify: needs review', 'wt-pending'],
    no_changes: ['Verify: no changes', ''],
  };
  const [verifyLabel, verifyClass] = verifyLabels[card.verify.status] || [`Verify: ${card.verify.status}`, ''];

  const filesHtml = card.changedFiles.length === 0
    ? '<div class="muted small">No changed files in the worktree.</div>'
    : `<div class="wt-files">${card.changedFiles.map((file) => `
      <div class="wt-file-row">
        <span class="badge">${escapeHtml(file.status.slice(0, 1).toUpperCase())}</span>
        <code class="wt-file-path">${escapeHtml(file.path)}</code>
        <span class="spacer"></span>
        <span class="diff-stats"><span class="add">+${file.additions}</span> <span class="del">-${file.deletions}</span></span>
      </div>`).join('')}</div>`;

  const conflictHtml = card.state === 'conflict' && card.conflictFiles.length > 0
    ? `<div class="wt-conflict-box">
        <b>Conflict while applying — stopped without merge or push:</b>
        <ul class="wt-conflict-list">${card.conflictFiles.map((f) => `<li><code>${escapeHtml(f)}</code></li>`).join('')}</ul>
      </div>`
    : '';

  const diffPreview = card.unifiedDiff
    ? `<div class="wt-diff-section">
        <button class="btn ghost small" data-action="toggle-worktree-diff">${worktreeDiffOpen ? icons.chevronDown : icons.chevronRight} Diff (${card.changedFiles.length} files, +${card.totalAdditions} / -${card.totalDeletions})</button>
        ${worktreeDiffOpen ? `<pre class="wt-diff-pre">${escapeHtml(card.unifiedDiff.slice(0, 16000))}</pre>` : ''}
      </div>`
    : '';

  const canAct = card.state === 'pending' || card.state === 'conflict';
  const applyDisabled = !canAct || card.changedFiles.length === 0;
  const discardDisabled = card.state === 'applied' || card.state === 'discarded';

  el.innerHTML = `
    <div class="wt-card state-${escapeHtml(card.state)}">
      <div class="wt-head">
        ${icons.diff}
        <b class="wt-title">Worktree result: <code>${escapeHtml(card.worktreeName)}</code></b>
        <span class="badge ${verifyClass}" title="${escapeHtml(card.verify.detail)}">${escapeHtml(verifyLabel)}</span>
        <span class="badge ${stateClass}">${escapeHtml(stateLabel)}</span>
      </div>
      <div class="muted small">${escapeHtml(card.verify.detail)} · base <code>${escapeHtml(card.baseCommit.slice(0, 8))}</code></div>
      ${filesHtml}
      ${conflictHtml}
      ${card.statusMessage ? `<div class="wt-status-msg small">${escapeHtml(card.statusMessage)}</div>` : ''}
      ${diffPreview}
      <div class="wt-actions">
        <span class="muted small">No auto merge or push</span>
        <span class="spacer"></span>
        <button class="btn secondary small" data-action="discard-worktree" ${discardDisabled ? 'disabled' : ''}>Discard</button>
        <button class="btn primary small" data-action="apply-worktree" ${applyDisabled ? 'disabled' : ''}>Apply</button>
      </div>
    </div>`;
}

const AUTO_APPROVE_ITEMS: Array<[string, string, string]> = [
  ['read', 'Read', 'Read files and directories in the workspace'],
  ['write', 'Edit', 'Create and edit files without asking'],
  ['execute', 'Commands', 'Run allowed terminal commands (see Settings)'],
  ['modeSwitch', 'Modes', 'Switch modes'],
  ['subtasks', 'Subtasks', 'Create and complete subtasks'],
  ['retry', 'Retry', 'Retry failed requests automatically'],
  ['readOutsideWorkspace', 'Outside reads', 'Read files outside the workspace'],
  ['mcp', 'MCP', 'Call MCP server tools and read MCP resources'],
  ['web', 'Web', 'Fetch URLs with web_fetch'],
];

function renderAutoApprove(): void {
  const el = $('auto-approve');
  if (!state) return;
  const auto = state.settings.autoApprove;
  const allowAllCommands = state.settings.allowedCommands.includes('*');
  const enabledNames = AUTO_APPROVE_ITEMS.filter(([key]) => auto[key]).map(([, label]) => label);
  if (auto.execute && allowAllCommands) {
    const idx = enabledNames.indexOf('Commands');
    if (idx >= 0) enabledNames[idx] = 'All commands';
  }
  const fullAuto = Boolean(state.settings.fullAuto);
  const fullAutoPill = `<button class="pill fa-pill ${fullAuto ? 'on' : ''}" data-action="toggle-full-auto" aria-pressed="${fullAuto}" title="${fullAuto ? 'Full Auto is on: nothing waits for you. Click to turn it off.' : 'Full Auto: run the whole task without asking. Commands, edits and tools run on their own, the agent answers its own questions and installs clean skills it finds.'}">${icons.preset}<span>Full Auto</span></button>`;
  if (fullAuto) {
    el.innerHTML = `
    <div class="aa-head">
      <button class="aa-toggle" id="aa-toggle"><span>Full Auto:</span> <span class="muted">nothing waits for you</span>${autoApproveOpen ? icons.chevronDown : icons.chevronRight}</button>
      ${fullAutoPill}
    </div>
    ${autoApproveOpen ? `<div class="aa-body"><div class="aa-note muted">Commands, edits, MCP tools and web fetches run without approval. The agent answers its own questions, extends the request limit twice and installs up to 3 skills it finds when their scan is clean.<br>Still refused: deny and ask rules, denied commands, sudo, protected agent configs, secrets, edits outside the workspace.</div></div>` : ''}`;
    return;
  }
  el.innerHTML = `
    <div class="aa-head">
      <label class="switch small" title="Enable auto-approve"><input type="checkbox" data-setting="autoApprove.enabled" ${auto.enabled ? 'checked' : ''}><span></span></label>
      <button class="aa-toggle" id="aa-toggle"><span>Auto-approve:</span> <span class="muted">${auto.enabled ? (enabledNames.join(', ') || 'None') : 'Off'}</span>${autoApproveOpen ? icons.chevronDown : icons.chevronRight}</button>
      ${fullAutoPill}
    </div>
    ${autoApproveOpen ? `<div class="aa-body">${AUTO_APPROVE_ITEMS.map(([key, label, description]) => `
      <label class="aa-item" title="${escapeHtml(description)}"><input type="checkbox" data-setting="autoApprove.${key}" ${auto[key] ? 'checked' : ''}> ${escapeHtml(label)}</label>`).join('')}
      <label class="aa-item" title="Allow all commands (*) except denied prefixes"><input type="checkbox" data-allow-all-commands ${allowAllCommands ? 'checked' : ''}> All commands (*)</label>
      <div class="aa-note muted">Allowed commands: ${state.settings.allowedCommands.length ? state.settings.allowedCommands.map((command: string) => `<code>${escapeHtml(command)}</code>`).join(' ') : 'standard dev/test/git'} · <button class="link" data-action="settings-commands">edit</button></div>
    </div>` : ''}`;
}

// -------------------------------------------------------------------------------------------------
// Composer: mode selector, model picker, web toggle, send
// -------------------------------------------------------------------------------------------------

function renderComposer(): void {
  if (!state) return;
  const mode = state.modes.find((entry) => entry.slug === state!.mode) || state.modes[0];
  $('mode-btn').innerHTML = `${modeIcon(mode.icon)}<span>${escapeHtml(mode.name)}</span>${icons.chevronDown}`;
  const activeRoute = state.selection.activeRoute;
  const effectiveModelId = activeRoute?.routed ? activeRoute.modelId : state.selection.modelId;
  const effectiveLabel = activeRoute?.routed ? activeRoute.label : state.selection.modelLabel;
  const model = state.models.find((entry) => entry.id === effectiveModelId);
  const modelBtn = $('model-btn');
  modelBtn.innerHTML = `${providerIcon(model?.provider, effectiveModelId)}<span class="ellipsis">${escapeHtml(effectiveLabel)}</span>${activeRoute?.routed ? `<span class="badge routed" title="Routed for ${escapeHtml(activeRoute.role || state.mode)}">${escapeHtml(activeRoute.role || 'Routed')}</span>` : ''}${model?.requiredPlan === 'max' ? '<span class="badge max">Max</span>' : ''}${icons.chevronDown}`;
  modelBtn.title = activeRoute?.routed
    ? `Active route for ${activeRoute.role || state.mode}: ${effectiveLabel} (default picker: ${state.selection.modelLabel})`
    : `Model: ${state.selection.modelLabel}`;
  const computeId = state.selection.computeMode || 'search';
  const compute = (state.computeModes || []).find((entry) => entry.id === computeId);
  const computeBtn = $('compute-btn');
  computeBtn.innerHTML = `${icons.cpu}<span class="ellipsis">${escapeHtml(compute?.shortLabel || computeId)}</span>${icons.chevronDown}`;
  computeBtn.classList.toggle('on', computeId !== 'search');
  computeBtn.title = `Compute mode: ${compute?.label || computeId}${state.selection.computeRoute && state.selection.computeRoute.modelId !== state.selection.modelId ? ` → ${state.selection.computeRoute.modelId}` : ''} — click to change`;
  const wtEnabled = Boolean(state.worktree?.enabled || state.settings?.worktreeEnabled);
  const wtActiveName = state.task?.status?.worktreeName;
  const wtBtn = $('worktree-btn');
  wtBtn.innerHTML = `${icons.diff}<span>${wtActiveName ? escapeHtml(wtActiveName) : 'Worktree'}</span>`;
  wtBtn.classList.toggle('on', wtEnabled || Boolean(wtActiveName));
  wtBtn.title = wtActiveName
    ? `Task runs in the isolated git worktree: ${wtActiveName}`
    : `Git worktree isolation: ${wtEnabled ? 'on' : 'off'} (click to toggle)`;
  const webOn = state.selection.webSearch === null ? state.selection.modeWebSearchDefault && state.settings.webSearch !== 'never' || state.settings.webSearch === 'always' : state.selection.webSearch;
  const webBtn = $('web-btn');
  webBtn.innerHTML = icons.globe + (state.selection.webSearch === null ? '<span class="auto-dot"></span>' : '');
  webBtn.classList.toggle('on', Boolean(webOn));
  webBtn.title = `Web search: ${state.selection.webSearch === null ? `auto (${webOn ? 'on' : 'off'} for this mode)` : webOn ? 'on' : 'off'} — click to change`;
  const enhanceBtn = $('enhance-btn');
  enhanceBtn.innerHTML = enhancing ? icons.spinner : icons.sparkle;
  const task = state.task;
  const busy = Boolean(task?.busy && task.status.state !== 'waiting');
  const hasDraftText = input.value.trim().length > 0;
  const showStop = busy && !hasDraftText;
  const sendBtn = $('send-btn');
  sendBtn.innerHTML = showStop ? icons.stop : icons.send;
  sendBtn.title = showStop ? 'Stop' : busy ? 'Queue message for next turn (Enter)' : 'Send (Enter)';
  sendBtn.classList.toggle('stop', showStop);
  input.placeholder = task
    ? (pendingAsk()?.ask?.kind === 'followup' ? 'Type your answer…' : busy ? 'PerplexiCode is working… type to queue a reply' : 'Type a message… (@ to add context)')
    : activePreset
      ? `${activePreset.title}: ${activePreset.needsInput ? 'add details' : 'optional details'}, then Enter to run`
      : activeAgent
        ? `Task for @${activeAgent}… (Enter to start)`
        : 'Type your task here… (@ to add context, / for commands, Shift+Enter for new line)';
  renderComposerChips();
  renderModeMenu();
  renderModelMenu();
  renderComputeMenu();
}

function renderComputeMenu(): void {
  const menu = $('compute-menu');
  menu.classList.toggle('hidden', !computeMenuOpen);
  if (!computeMenuOpen || !state) return;
  const current = state.selection.computeMode || 'search';
  const modes = state.computeModes || [];
  const groups: Array<[string, string[]]> = [
    ['Search', ['search']],
    ['Computer (ASI harness)', ['light', 'standard', 'high', 'ultra', 'computer']],
    ['Research & Labs', ['research', 'agentic_research', 'labs']],
  ];
  const item = (mode: NonNullable<AppState['computeModes']>[number]) => `
    <button class="menu-item ${mode.id === current ? 'selected' : ''}" data-compute="${mode.id}" title="${escapeHtml(mode.description)}">
      ${icons.cpu}<div class="menu-text"><b>${escapeHtml(mode.label)}</b><span>${escapeHtml(mode.description)}</span></div>
      ${mode.requiredPlan === 'max' ? '<span class="badge max">Max</span>' : mode.requiredPlan === 'pro' ? '<span class="badge">Pro</span>' : ''}
      ${mode.id === current ? `<span class="check">${icons.check}</span>` : ''}
    </button>`;
  const route = state.selection.computeRoute;
  menu.innerHTML = groups.map(([title, ids]) => {
    const entries = ids.map((id) => modes.find((mode) => mode.id === id)).filter((mode): mode is NonNullable<typeof mode> => Boolean(mode));
    return entries.length ? `<div class="menu-section">${title}</div>${entries.map(item).join('')}` : '';
  }).join('') + `<div class="menu-foot muted">${route && current !== 'search' ? `Routes to <code>${escapeHtml(route.modelId)}</code> · ${escapeHtml(route.requiredPlan)} plan · falls back to Search when unavailable` : 'Standard Pro search with the selected model'}</div>`;
}

function renderComposerChips(): void {
  const el = $('composer-chips');
  const chips: string[] = [];
  if (!state?.task && activePreset) {
    chips.push(`<span class="chip preset-chip">${icons.preset}Preset: ${escapeHtml(activePreset.title)}<button class="chip-x" data-clear-chip="preset" title="Clear preset">${icons.x}</button></span>`);
  }
  const agent = !state?.task ? (activePreset?.agent || activeAgent) : undefined;
  if (agent) {
    const installed = state?.library?.agents.some((entry) => entry.name === agent);
    chips.push(`<span class="chip agent-chip ${installed ? '' : 'missing'}" title="${installed ? 'Runs as this subagent' : 'Not installed yet: you will be offered to install it'}">${icons.agent}@${escapeHtml(agent)}${activePreset ? '' : `<button class="chip-x" data-clear-chip="agent" title="Clear subagent">${icons.x}</button>`}</span>`);
  }
  const preWarn = !state?.task && state?.worktree?.enabled ? state.worktree.preStartWarning : undefined;
  if (preWarn) {
    chips.push(`<span class="chip wt-warn-chip" title="${escapeHtml(preWarn)}">${icons.warning}${escapeHtml(preWarn)}</span>`);
  }
  el.innerHTML = chips.join('');
  el.classList.toggle('hidden', chips.length === 0);
}

function renderModeMenu(): void {
  const menu = $('mode-menu');
  menu.classList.toggle('hidden', !modeMenuOpen);
  if (!modeMenuOpen || !state) return;
  const agents = state.library?.agents || [];
  const agentItems = state.task ? '' : `
    <div class="menu-section">Subagents</div>
    ${agents.length === 0 ? '<div class="menu-empty muted">None installed yet</div>' : agents.map((agent) => `
      <button class="menu-item ${activeAgent === agent.name ? 'selected' : ''}" data-agent-pick="${escapeHtml(agent.name)}" title="${escapeHtml(agent.description)}">
        ${icons.agent}<div class="menu-text"><b>@${escapeHtml(agent.name)}</b><span>${escapeHtml(agent.description)}</span></div>
        ${activeAgent === agent.name ? `<span class="check">${icons.check}</span>` : ''}
      </button>`).join('')}
    <button class="menu-item" data-action="library-agents">${icons.plus}<div class="menu-text"><b>Add subagents & skills…</b></div></button>`;
  menu.innerHTML = state.modes.map((mode) => `
    <button class="menu-item ${mode.slug === state!.mode ? 'selected' : ''}" data-mode="${mode.slug}">
      ${modeIcon(mode.icon)}<div class="menu-text"><b>${escapeHtml(mode.name)}</b><span>${escapeHtml(mode.description)}</span></div>
      ${mode.slug === state!.mode ? `<span class="check">${icons.check}</span>` : ''}
    </button>`).join('') + agentItems + `<div class="menu-foot muted">${modeCycleShortcutHint(isMacPlatform(navigator.platform, navigator.userAgent))}</div>`;
}

function renderModelMenu(): void {
  const menu = $('model-menu');
  menu.classList.toggle('hidden', !modelMenuOpen);
  if (!modelMenuOpen || !state) return;
  const selected = state.selection.modelId;
  const surfaced = state.models.filter((model) => model.surfaced);
  const more = state.models.filter((model) => !model.surfaced);
  const item = (model: ModelEntry) => {
    const isSelected = model.id === selected;
    return `
      <button class="menu-item model-item ${isSelected ? 'selected' : ''} ${model.selectable ? '' : 'locked'}" data-model="${model.id}" title="${escapeHtml(model.description)}">
        ${providerIcon(model.provider, model.id)}<span class="model-name">${escapeHtml(model.label)}</span>
        ${model.isNew ? '<span class="badge new">New</span>' : ''}${model.requiredPlan === 'max' ? '<span class="badge max">Max</span>' : ''}
        ${model.selectable ? '' : '<span class="badge lock" title="Not available on your plan">locked</span>'}
        <span class="spacer"></span>${isSelected ? `<span class="check">${icons.check}</span>` : ''}
      </button>
      ${isSelected && model.supportsThinking ? `
        <label class="menu-item thinking-row"><span>Thinking</span><span class="spacer"></span>
          <span class="switch"><input type="checkbox" id="thinking-toggle" ${state!.selection.thinking ? 'checked' : ''}><span></span></span></label>` : ''}`;
  };
  menu.innerHTML = `${surfaced.map(item).join('')}
    ${more.length > 0 ? `<button class="menu-item more-toggle" id="more-models">${icons.more}<span>More models</span><span class="spacer"></span><span class="muted">${more.length}</span>${showMoreModels ? icons.chevronDown : icons.chevronRight}</button>
    ${showMoreModels ? `<div class="more-models">${more.map(item).join('')}</div>` : ''}` : ''}
    <div class="menu-foot muted">Model list snapshot ${escapeHtml(state.general.modelsSnapshot)} · <button class="link" data-action="settings-models">Multi-model routing</button> · <button class="link" data-action="refreshAccounts">refresh</button></div>`;
}

function cycleWebSearch(): void {
  if (!state) return;
  const current = state.selection.webSearch;
  const next = current === null ? true : current === true ? false : null;
  post({ type: 'setWebSearch', value: next });
  showToast(`Web search: ${next === null ? 'auto' : next ? 'on' : 'off'}`);
}

function send(fromButton = false): void {
  if (!state) return;
  const text = input.value.trim();
  const task = state.task;
  const busy = Boolean(task?.busy && task.status.state !== 'waiting');
  if (busy && !text) {
    if (fromButton) {
      post({ type: 'abort' });
    }
    return;
  }
  if (!task && activePreset) {
    if (activePreset.needsInput && !text) {
      showToast(`Describe what "${activePreset.title}" should work on`);
      input.focus();
      return;
    }
    post({ type: 'runPreset', id: activePreset.id, text });
    activePreset = undefined;
    activeAgent = undefined;
    input.value = '';
    saveDraft();
    autoResize();
    stickToBottom = true;
    renderComposer();
    return;
  }
  if (!text) return;
  if (text.startsWith('/') && handleSlash(text)) {
    return;
  }
  post({ type: 'sendMessage', text, agent: !task ? activeAgent : undefined });
  if (busy) {
    showToast('Message queued for the next turn');
  }
  if (!task) {
    activeAgent = undefined;
  }
  input.value = '';
  saveDraft();
  autoResize();
  stickToBottom = true;
  renderComposer();
}

const sanitizeMcpSlashSegment = (raw: string) => raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '_');

interface SlashCommandItem {
  label: string;
  value: string;
  description: string;
  requiredArgs?: string[];
}

const SLASH_COMMANDS = (): SlashCommandItem[] => [
  ...(state?.modes || []).map((mode) => ({ label: `/${mode.slug}`, value: `mode:${mode.slug}`, description: `Switch to ${mode.name} mode` })),
  { label: '/newtask', value: 'newtask', description: 'Start a new task with the following text' },
  { label: '/context', value: 'context', description: 'Context Inspector: what goes into the next request, why, and what to exclude' },
  { label: '/history', value: 'history', description: 'Open task history' },
  { label: '/settings', value: 'settings', description: 'Open settings' },
  { label: '/web', value: 'web', description: 'Toggle web search (auto → on → off)' },
  { label: '/compute', value: 'compute', description: `Compute mode: ${(state?.computeModes || []).map((mode) => mode.id).join(', ') || 'search, light, standard, high, ultra, research, labs'}` },
  { label: '/mcp', value: 'library:mcp', description: 'MCP servers, tools and resources' },
  { label: '/presets', value: 'library:presets', description: 'Task presets' },
  { label: '/agents', value: 'library:agents', description: 'Install or create subagents' },
  { label: '/skills', value: 'library:skills', description: 'Install or create skills' },
  ...(state?.library?.taskPresets || []).map((preset) => ({ label: `/${preset.id}`, value: `preset:${preset.id}`, description: `Preset: ${preset.title}` })),
  ...(state?.mcp?.servers || []).flatMap((server) =>
    (server.prompts || []).map((prompt) => {
      const label = `/${sanitizeMcpSlashSegment(server.name)}:${sanitizeMcpSlashSegment(prompt.name)}`;
      const argsList = prompt.arguments || [];
      const argsHint = argsList.length > 0
        ? ` (${argsList.map((a) => (a.required ? `${a.name}*` : a.name)).join(', ')})`
        : '';
      return {
        label,
        value: `mcpPrompt:${encodeURIComponent(server.name)}:${encodeURIComponent(prompt.name)}`,
        description: `MCP ${server.name}: ${prompt.description || prompt.name}${argsHint}`,
        requiredArgs: argsList.filter((a) => a.required).map((a) => a.name),
      };
    })
  ),
];

function handleSlash(text: string): boolean {
  const [command, ...rest] = text.split(/\s+/);
  const restText = text.slice(command.length).trim();
  const lowerCmd = command.toLowerCase();
  const entry = SLASH_COMMANDS().find((item) => item.label.toLowerCase() === lowerCmd);
  if (!entry) return false;
  applySlash(entry.value, restText, true);
  void rest;
  return true;
}

function applySlash(value: string, restText = '', fromSubmit = false): void {
  if (value.startsWith('mode:')) {
    post({ type: 'setMode', mode: value.slice(5) });
    input.value = restText;
  } else if (value === 'newtask') {
    post({ type: 'clearTask' });
    if (restText) {
      setTimeout(() => post({ type: 'sendMessage', text: restText }), 50);
    }
    input.value = '';
  } else if (value === 'history') {
    setView('history');
    input.value = '';
  } else if (value === 'context') {
    post({ type: 'requestContextInspection', taskId: state?.task?.id });
    input.value = '';
  } else if (value === 'settings') {
    setView('settings');
    input.value = '';
  } else if (value === 'web') {
    cycleWebSearch();
    input.value = restText;
  } else if (value === 'compute') {
    const wanted = restText.trim().split(/\s+/)[0]?.toLowerCase();
    const modes = state?.computeModes || [];
    if (!wanted) {
      computeMenuOpen = true;
      modeMenuOpen = false;
      modelMenuOpen = false;
      renderComposer();
      input.value = '';
    } else {
      const aliases: Record<string, string> = { computer: 'standard', compute: 'standard', asi: 'standard', max: 'ultra', default: 'search', auto: 'search', deep_research: 'research', agentic: 'agentic_research', studio: 'labs' };
      const id = modes.some((mode) => mode.id === wanted) ? wanted : aliases[wanted];
      if (id) {
        post({ type: 'setComputeMode', mode: id });
        showToast(`Compute mode: ${modes.find((mode) => mode.id === id)?.label || id}`);
        input.value = restText.slice(wanted.length).trim();
      } else {
        showToast(`Unknown compute mode "${wanted}" (${modes.map((mode) => mode.id).join(', ')})`);
        input.value = '';
      }
    }
  } else if (value.startsWith('library:')) {
    libraryTab = value.slice(8) as LibraryTab;
    setView('library');
    input.value = '';
  } else if (value.startsWith('preset:')) {
    selectPreset(value.slice(7));
    input.value = restText;
  } else if (value.startsWith('mcpPrompt:')) {
    const parts = value.slice('mcpPrompt:'.length).split(':');
    const serverName = decodeURIComponent(parts[0] || '');
    const promptName = decodeURIComponent(parts.slice(1).join(':') || '');
    const entry = SLASH_COMMANDS().find((item) => item.value === value);
    if (!fromSubmit && !restText && entry?.requiredArgs && entry.requiredArgs.length > 0) {
      input.value = `${entry.label} `;
      showToast(`Enter arguments: ${entry.requiredArgs.map((a) => `${a}=…`).join(' ')} and press Enter`);
    } else {
      post({ type: 'runMcpPrompt', server: serverName, name: promptName, rawArgs: restText });
      setView('chat');
      input.value = '';
    }
  }
  saveDraft();
  autoResize();
}

// -------------------------------------------------------------------------------------------------
// @ mentions and / popup
// -------------------------------------------------------------------------------------------------

function updatePopups(): void {
  const value = input.value;
  const caret = input.selectionStart || 0;
  const before = value.slice(0, caret);
  const slashMatch = /^\/([\w.:-]*)$/.exec(before);
  if (slashMatch) {
    const query = slashMatch[1].toLowerCase();
    slashState = { items: SLASH_COMMANDS().filter((item) => item.label.slice(1).toLowerCase().startsWith(query)), index: 0 };
    mentionState = undefined;
    renderPopup();
    return;
  }
  slashState = undefined;
  const mentionMatch = /(^|\s)@([^\s@]*)$/.exec(before);
  if (mentionMatch) {
    const query = mentionMatch[2].replace(/^[/\\]/, '');
    const start = caret - mentionMatch[2].length - 1;
    if (!mentionState || mentionState.query !== query) {
      mentionState = { start, query, items: mentionState?.items || [], index: 0 };
      post({ type: 'searchMentions', query });
    }
    renderPopup();
    return;
  }
  mentionState = undefined;
  renderPopup();
}

function renderPopup(): void {
  const popup = $('popup');
  if (slashState && slashState.items.length > 0) {
    popup.innerHTML = slashState.items.map((item, index) => `<button class="popup-item ${index === slashState!.index ? 'active' : ''}" data-slash="${item.value}">${icons.slash}<b>${escapeHtml(item.label)}</b><span class="muted">${escapeHtml(item.description)}</span></button>`).join('');
    popup.classList.remove('hidden');
    return;
  }
  if (mentionState && mentionState.items.length > 0) {
    popup.innerHTML = mentionState.items.map((item, index) => `<button class="popup-item ${index === mentionState!.index ? 'active' : ''}" data-mention="${escapeHtml(item.value)}">${item.kind === 'file' ? icons.file : icons.at}<span class="ellipsis">${escapeHtml(item.label)}</span></button>`).join('');
    popup.classList.remove('hidden');
    return;
  }
  popup.classList.add('hidden');
  popup.innerHTML = '';
}

function insertMention(value: string): void {
  if (!mentionState) return;
  const caret = input.selectionStart || 0;
  const before = input.value.slice(0, mentionState.start);
  const after = input.value.slice(caret);
  input.value = `${before}${value} ${after}`;
  const position = before.length + value.length + 1;
  input.setSelectionRange(position, position);
  mentionState = undefined;
  renderPopup();
  saveDraft();
  input.focus();
}

// -------------------------------------------------------------------------------------------------
// History view
// -------------------------------------------------------------------------------------------------

function historyItemHtml(item: AppState['history'][number]): string {
  const date = new Date(item.ts);
  const mode = state?.modes.find((entry) => entry.slug === item.mode);
  return `<div class="history-item" data-open-task="${item.id}">
    <div class="history-top"><span class="muted">${date.toLocaleDateString()} ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
      <span class="spacer"></span><span class="chip">${modeIcon(mode?.icon || 'code')}${escapeHtml(mode?.name || item.mode)}</span>
      <button class="icon-btn" data-export-task="${item.id}" title="Export">${icons.export}</button>
      <button class="icon-btn" data-delete-task="${item.id}" title="Delete">${icons.trash}</button></div>
    <div class="history-title">${escapeHtml(item.title)}</div>
    <div class="muted small">${escapeHtml(item.workspace.split(/[\\/]/).pop() || '')} · ${item.requestCount} requests · ${escapeHtml(item.status)}</div>
  </div>`;
}

function renderHistory(): void {
  const el = $('view-history');
  const items = (state?.history || []).filter((item) => !historyQuery || item.title.toLowerCase().includes(historyQuery.toLowerCase()));
  el.innerHTML = `
    <div class="view-header"><button class="icon-btn" data-action="chat">${icons.chevronLeft}</button><h3>History</h3><span class="spacer"></span>
      <button class="btn ghost small" data-action="clearHistory">${icons.trash} Clear</button><button class="btn primary small" data-action="chat">Done</button></div>
    <div class="view-body">
      <input class="search" id="history-search" placeholder="Search history…" value="${escapeHtml(historyQuery)}">
      ${items.length === 0 ? '<div class="empty muted">No tasks yet.</div>' : items.map(historyItemHtml).join('')}
    </div>`;
}

// -------------------------------------------------------------------------------------------------
// Settings view
// -------------------------------------------------------------------------------------------------

const SETTINGS_TABS: Array<[string, string, string]> = [
  ['accounts', 'Accounts', icons.account],
  ['models', 'Models', icons.sparkle],
  ['autoApprove', 'Auto-Approve', icons.check],
  ['commands', 'Terminal', icons.terminal],
  ['context', 'Context', icons.file],
  ['prompts', 'Prompts', icons.edit],
  ['about', 'About', icons.info],
];

function renderSettings(): void {
  const el = $('view-settings');
  if (!state) return;
  const s = state.settings;
  const field = (key: string, label: string, description: string, control: string) =>
    `<div class="field"><div class="field-label"><b>${escapeHtml(label)}</b><span class="muted">${escapeHtml(description)}</span></div>${control}</div>`;
  const checkbox = (key: string, value: boolean) => `<label class="switch"><input type="checkbox" data-setting="${key}" ${value ? 'checked' : ''}><span></span></label>`;
  const number = (key: string, value: number, min: number, max: number) => `<input type="number" class="num" data-setting-number="${key}" value="${value}" min="${min}" max="${max}">`;
  const select = (key: string, value: string, options: Array<[string, string]>) => `<select data-setting-select="${key}">${options.map(([v, l]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select>`;

  let body = '';
  switch (settingsTab) {
    case 'accounts':
      body = `
        <div class="section-title">Perplexity accounts<span class="spacer"></span><button class="btn ghost small" data-action="refreshAccounts">${icons.refresh} Refresh</button><button class="btn primary small" data-action="addAccount">${icons.plus} Add</button></div>
        <p class="muted small">Sessions are stored in the editor's secure storage. Accounts from PerplexiCode 1.x are migrated automatically.</p>
        ${state.accounts.length === 0 ? '<div class="empty muted">No accounts yet.</div>' : state.accounts.map((account) => `
          <div class="account-card status-${account.status}">
            <div class="account-top">${icons.account}<b>${escapeHtml(account.alias)}</b><span class="badge ${account.plan === 'max' ? 'max' : ''}">${escapeHtml(account.plan)}</span><span class="badge state">${escapeHtml(account.status.replace('_', ' '))}</span><span class="spacer"></span>
              <button class="icon-btn" data-toggle-account="${account.id}" title="${account.status === 'disabled' ? 'Enable' : 'Disable'}">${account.status === 'disabled' ? icons.check : icons.x}</button>
              <button class="icon-btn" data-remove-account="${account.id}" title="Remove">${icons.trash}</button></div>
            ${account.email ? `<div class="muted small">${escapeHtml(account.email)}</div>` : ''}
            <div class="quota-grid">
              <span>Pro searches</span><b>${escapeHtml(account.quotas.pro)}</b>
              <span>Research</span><b>${escapeHtml(account.quotas.research)}</b>
              <span>Labs</span><b>${escapeHtml(account.quotas.labs)}</b>
              <span>Computer</span><b>${escapeHtml(account.quotas.computer || 'Unknown')}</b>
              <span>Today / total</span><b>${account.queriesToday} / ${account.queriesTotal}</b>
            </div>
          </div>`).join('')}
        <button class="btn ghost small" data-action="manageAccounts">${icons.gear} Manage (refresh session, re-login)…</button>
        ${field('', 'Rotation strategy', 'How requests are distributed across accounts', `<select data-rotation>${[['round-robin', 'Round robin'], ['least-used', 'Least used'], ['failover-only', 'Failover only']].map(([v, l]) => `<option value="${v}" ${state!.general.rotationStrategy === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`)}`;
      break;
    case 'models': {
      const routing = s.modelRouting || { enabled: false, roles: {} };
      const rolesMeta = state.modelRoutingMeta?.roles || [];
      const presetsMeta = state.modelRoutingMeta?.presets || [];
      const configuredCount = Object.keys(routing.roles || {}).length;
      const selectableModels = state.models.filter((m) => m.selectable);
      const computeOptions: Array<[string, string]> = [
        ['', 'Inherit compute'],
        ...(state.computeModes || []).map((cm): [string, string] => [cm.id, cm.shortLabel || cm.label]),
      ];
      body = `
        <div class="route-card">
          <div class="route-head">
            <div>
              <b>Multi-model action routing (Multi-agent)</b>
              <div class="muted small">Pick a dedicated model, thinking toggle, and compute mode for each action: planning, coding, debugging, review, subagents, Quick Edit, and context compaction.</div>
            </div>
            <label class="switch"><input type="checkbox" data-setting="modelRouting.enabled" ${routing.enabled ? 'checked' : ''}><span></span></label>
          </div>
          <div class="route-presets">
            ${presetsMeta.map((preset) => `
              <button class="btn secondary small" data-route-preset="${escapeHtml(preset.id)}" title="${escapeHtml(preset.description)}">
                ${escapeHtml(preset.name)} <span class="badge ${preset.requiredPlan === 'max' ? 'max' : ''}">${preset.requiredPlan === 'max' ? 'Max' : 'Pro'}</span>
              </button>`).join('')}
            ${configuredCount > 0 ? `<button class="btn ghost small" data-action="resetModelRouting">Clear (${configuredCount})</button>` : ''}
          </div>
          <div class="route-matrix ${routing.enabled ? '' : 'disabled'}">
            ${rolesMeta.map((meta) => {
              const rule = (routing.roles && routing.roles[meta.id]) || {};
              const modelVal = typeof rule.modelId === 'string' ? rule.modelId : '';
              const modelEntry = state!.models.find((m) => m.id === modelVal);
              const thinkingVal = rule.thinking === true ? 'on' : rule.thinking === false ? 'off' : '';
              const computeVal = typeof rule.computeMode === 'string' ? rule.computeMode : '';
              const modelOptions: Array<[string, string]> = [
                ['', 'Default picker'],
                ...selectableModels.map((m): [string, string] => [m.id, `${m.label}${m.requiredPlan === 'max' ? ' (Max)' : ''}`]),
              ];
              if (modelVal && !modelOptions.some(([id]) => id === modelVal)) {
                modelOptions.push([modelVal, `${modelEntry?.label || modelVal} (${modelVal})`]);
              }
              return `<div class="route-row" data-route-row="${escapeHtml(meta.id)}">
                <div class="route-role">
                  <b>${escapeHtml(meta.label)}</b>
                  <span class="muted small">${escapeHtml(meta.description)}</span>
                </div>
                <div class="route-controls">
                  <select data-route-role="${escapeHtml(meta.id)}" data-route-field="modelId" aria-label="${escapeHtml(meta.label)} model">
                    ${modelOptions.map(([v, l]) => `<option value="${escapeHtml(v)}" ${v === modelVal ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}
                  </select>
                  <select data-route-role="${escapeHtml(meta.id)}" data-route-field="thinking" aria-label="${escapeHtml(meta.label)} thinking">
                    <option value="" ${thinkingVal === '' ? 'selected' : ''}>Thinking: inherit</option>
                    <option value="on" ${thinkingVal === 'on' ? 'selected' : ''}>Thinking: on</option>
                    <option value="off" ${thinkingVal === 'off' ? 'selected' : ''}>Thinking: off</option>
                  </select>
                  <select data-route-role="${escapeHtml(meta.id)}" data-route-field="computeMode" aria-label="${escapeHtml(meta.label)} compute mode">
                    ${computeOptions.map(([v, l]) => `<option value="${escapeHtml(v)}" ${v === computeVal ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}
                  </select>
                </div>
              </div>`;
            }).join('')}
          </div>
        </div>
        ${field('root.subscriptionPlan', 'Subscription plan', 'Auto-detect from the account, or force Max to unlock Max-only models when detection fails', select('root.subscriptionPlan', state.general.subscriptionPlan, [['auto', 'Auto-detect'], ['pro', 'Pro'], ['max', 'Max']]))}
        ${field('stopOnFallback', 'Stop instead of falling back', 'Stop the task instead of switching to another mode, model or account when the requested route is not available', checkbox('stopOnFallback', Boolean(s.stopOnFallback)))}
        ${field('webSearch', 'Web search', 'Auto: on for Ask/Architect, off for coding modes. The globe button overrides it per session.', select('webSearch', s.webSearch, [['auto', 'Auto (per mode)'], ['always', 'Always'], ['never', 'Never']]))}
        <div class="section-title">Available models (${state.models.length})</div>
        <div class="model-table">${state.models.map((model) => `<div class="model-row ${model.selectable ? '' : 'locked'}">${providerIcon(model.provider, model.id)}<span>${escapeHtml(model.label)}</span>${model.requiredPlan === 'max' ? '<span class="badge max">Max</span>' : ''}${model.supportsThinking ? '<span class="badge">Thinking</span>' : ''}<span class="spacer"></span><code class="muted">${escapeHtml(model.id)}</code></div>`).join('')}</div>`;
      break;
    }
    case 'autoApprove':
      body = `
        ${field('fullAuto', 'Full Auto', 'Never wait for me: run commands, edits and tools without approval, answer questions on its own and install clean skills it finds. Deny rules, denied commands, sudo, protected configs, secrets and edits outside the workspace are refused instead of asked', checkbox('fullAuto', Boolean(s.fullAuto)))}
        ${field('autoApprove.enabled', 'Enable auto-approve', 'Master switch for every rule below', checkbox('autoApprove.enabled', s.autoApprove.enabled))}
        ${AUTO_APPROVE_ITEMS.map(([key, label, description]) => field(`autoApprove.${key}`, label, description, checkbox(`autoApprove.${key}`, s.autoApprove[key]))).join('')}
        ${field('maxRequestsPerTask', 'Max requests', 'Ask before continuing after this many consecutive requests', number('maxRequestsPerTask', s.maxRequests, 1, 500))}`;
      break;
    case 'commands':
      body = `
        ${field('autoApprove.execute', 'Auto-approve commands', 'Run safe dev/build/test/git commands and allowed prefixes without asking', checkbox('autoApprove.execute', s.autoApprove.execute))}
        ${field('', 'Allow all commands (*)', 'Auto-approve any command except denied prefixes below', `<label class="switch"><input type="checkbox" data-allow-all-commands ${s.allowedCommands.includes('*') ? 'checked' : ''}><span></span></label>`)}
        <div class="field column"><div class="field-label"><b>Allowed command prefixes</b><span class="muted">One per line, for example "npm test" or "git status". "*" allows everything.</span></div>
          <textarea class="setting-text" data-setting-list="allowedCommands" rows="5">${escapeHtml(s.allowedCommands.join('\n'))}</textarea></div>
        <div class="field column"><div class="field-label"><b>Denied command prefixes</b><span class="muted">Always ask for these, even if allowed.</span></div>
          <textarea class="setting-text" data-setting-list="deniedCommands" rows="3">${escapeHtml(s.deniedCommands.join('\n'))}</textarea></div>
        ${field('commandTimeoutSeconds', 'Command timeout (s)', '0 disables the timeout', number('commandTimeoutSeconds', s.commandTimeoutSec, 0, 3600))}
        ${field('terminalOutputLineLimit', 'Output line limit', 'Lines of command output sent to the model', number('terminalOutputLineLimit', s.terminalOutputLines, 20, 5000))}
        ${field('windowsCompat', 'Experimental: Windows compatibility', 'On Windows: run commands in the detected shell (Git Bash, PowerShell 7, Windows PowerShell, cmd), read console output as UTF-8 and run hooks through sh. On by default; no effect on macOS/Linux.', checkbox('windowsCompat', s.windowsCompat !== false))}`;
      break;
    case 'context': {
      const proj = state.project;
      const projSummary = proj?.projectTitle
        ? `Linked Space: ${escapeHtml(proj.projectTitle)} · ${proj.syncedFileCount} file(s) synced${proj.lastError ? ` · ${escapeHtml(proj.lastError)}` : ''}`
        : proj?.lastError
          ? escapeHtml(proj.lastError)
          : 'Creates a Perplexity Space automatically for your Pro/Max account on the next task and uploads workspace code files.';
      body = `
        ${field('contextStrategy', 'Context strategy', 'Auto: keep one Perplexity thread for the whole task using follow-ups, falling back to full context on errors or switches. Full: resend everything in a fresh chat each turn. Thread: always use follow-ups.', select('contextStrategy', s.contextStrategy, [['auto', 'Auto (single thread)'], ['full', 'Always full prompt'], ['thread', 'Perplexity thread follow-ups']]))}
        ${field('autoSkills', 'Auto Skill (online search)', 'Allow the agent to search ClawHub, skills.sh and GitHub for task-relevant skills automatically and offer one-click installation', checkbox('autoSkills', s.autoSkills !== false))}
        ${field('projectMode', 'Experimental: Perplexity Project mode', 'Auto-create a Perplexity Project (Space) for this workspace on your Pro/Max subscription and attach workspace code files directly', checkbox('projectMode', Boolean(s.projectMode)))}
        ${field('projectAutoUpload', 'Project: auto-upload workspace files', 'Upload changed code files to the Perplexity Project before starting a task (skips secrets and binaries)', checkbox('projectAutoUpload', s.projectAutoUpload !== false))}
        ${field('projectMaxFiles', 'Project: max files per sync', 'Maximum workspace files uploaded and attached per sync (1..30)', number('projectMaxFiles', s.projectMaxFiles ?? 15, 1, 30))}
        <div class="field column">
          <div class="field-label"><b>Project sync status</b><span class="muted">${projSummary}</span></div>
          <div class="about-actions">
            <button class="btn secondary small" data-action="syncProjectNow">Sync project files now</button>
            ${proj?.projectUrl ? `<a class="btn ghost small" href="${escapeHtml(proj.projectUrl)}" target="_blank" rel="noreferrer">Open Space</a>` : ''}
            ${proj?.projectUuid ? `<button class="btn ghost small" data-action="resetProject">Reset link</button>` : ''}
          </div>
        </div>
        ${field('maxPromptChars', 'Max prompt size (chars)', 'Older steps are dropped when the prompt is larger; capped at the message limit minus 1 500', number('maxPromptChars', s.maxPromptChars, 8000, 400000))}
        ${field('messageCharLimit', 'Perplexity message limit (chars)', 'One chat message is cut by Perplexity above ~40 000 chars; every request, follow-ups included, stays below this', number('messageCharLimit', s.messageCharLimit ?? 40000, 8000, 400000))}
        ${field('contextLayers', 'Service files apart from the task', 'Agent instructions, project rules and the project map go into 1 to 3 setup messages at the start of a thread; the task gets a message of its own. Each setup message is one more request. Auto: only when they do not fit next to the task. Off: everything in one message.', select('contextLayers', s.contextLayers || 'auto', [['auto', 'Auto'], ['always', 'Always'], ['off', 'Off']]))}
        ${field('threadToolResultMaxChars', 'Tool result / read page in a thread (chars)', 'In a live thread a message carries only the latest result, so pages are larger', number('threadToolResultMaxChars', s.threadToolResultMaxChars ?? 16000, 2000, 100000))}
        ${field('toolResultMaxChars', 'Tool result / read page in a full prompt (chars)', 'Larger outputs go to .perplexicode/context/ and are read page by page (max 20% of the prompt)', number('toolResultMaxChars', s.toolResultMaxChars ?? 8000, 2000, 100000))}
        ${field('rulesInlineMaxChars', 'Inline rules budget (chars)', 'AGENTS.md / CLAUDE.md / rules beyond it are sent as beginning + outline with line numbers (max 15% of the prompt)', number('rulesInlineMaxChars', s.rulesInlineMaxChars ?? 6000, 1000, 60000))}
        ${field('threadContextChars', 'One Perplexity thread up to (chars)', 'The task stays in one thread until it carries this much (sent + received); then it continues in a new thread from a summary', number('threadContextChars', s.threadContextChars ?? 200000, 40000, 2000000))}
        ${field('threadMaxMessages', 'One Perplexity thread up to (messages)', 'The task stays in one thread for this many requests; then it continues in a new thread from a summary', number('threadMaxMessages', s.threadMaxMessages ?? 100, 2, 1000))}
        ${field('repoMapEnabled', 'Repository map (@repo)', 'Symbols, signatures, imports and related tests, active file and current diff first', checkbox('repoMapEnabled', s.repoMapEnabled !== false))}
        ${field('repoMapMaxChars', 'Repository map budget (chars)', 'Hard character ceiling for the @repo block', number('repoMapMaxChars', s.repoMapMaxChars ?? 6000, 500, 60000))}
        ${field('autoCompactThreshold', 'Auto-compact threshold (0..0.98)', 'Share of maxPromptChars that triggers structured auto-compaction (0 turns it off)', number('autoCompactThreshold', s.autoCompactThreshold ?? 0.8, 0, 0.98))}
        ${field('autoCompactKeepSteps', 'Steps kept verbatim when compacting', 'The last N steps and the system prompt are never touched', number('autoCompactKeepSteps', s.autoCompactKeepSteps ?? 4, 1, 20))}
        ${field('worktreeEnabled', 'Isolate tasks in a git worktree', 'Create a separate git worktree from HEAD with path, symlink and git -C isolation', checkbox('worktreeEnabled', Boolean(s.worktreeEnabled)))}
        ${field('maxParallelSubtasks', 'Parallel Orchestrator subagents', 'Read-only subagents run in the main tree, writers each get their own worktree', number('maxParallelSubtasks', s.maxParallelSubtasks ?? 3, 1, 16))}
        ${field('crossModelReview', 'Cross-model review before completion', 'Before attempt_completion a model from another family reviews the git diff and the verify result (off by default)', checkbox('crossModelReview', Boolean(s.crossModelReview)))}
        ${field('crossModelReviewModel', 'Cross-review model (optional)', 'Empty = pick a model from another family automatically (Claude ↔ GPT ↔ Gemini)', select('crossModelReviewModel', s.crossModelReviewModel || '', [['', 'Auto (other family)'], ...state.models.filter((m) => m.selectable).map((m): [string, string] => [m.id, `${m.label} (${m.id})`])]))}
        ${field('maxReadFileLines', 'Max lines per file read', 'Larger files are truncated; the model can read ranges', number('maxReadFileLines', s.maxReadLines, 50, 20000))}
        ${field('includeFileListOnStart', 'Include file list', 'Send the workspace file list with the first message', checkbox('includeFileListOnStart', s.includeFileListOnStart))}
        ${field('diffEnabled', 'Diff edits', 'Let the model use apply_diff (targeted SEARCH/REPLACE edits)', checkbox('diffEnabled', s.diffEnabled))}
        ${field('revealEditedFiles', 'Reveal edited files', 'Open files in the editor when the agent changes them', checkbox('revealEditedFiles', state.general.revealEditedFiles))}`;
      break;
    }
    case 'prompts':
      body = `
        ${field('language', 'Language', 'Language for replies (auto = same as your message)', `<input class="text" data-setting-text="language" value="${escapeHtml(s.language)}">`)}
        <div class="field column"><div class="field-label"><b>Custom instructions for all modes</b><span class="muted">Also read from AGENTS.md, .kilocode/rules/, .perplexicode/rules/, .roo/rules/ and .clinerules in the workspace.</span></div>
          <textarea class="setting-text" data-setting-text="customInstructions" rows="5">${escapeHtml(s.customInstructions)}</textarea></div>
        ${state.modes.map((mode) => `<div class="field column"><div class="field-label"><b>${escapeHtml(mode.name)} mode instructions</b></div>
          <textarea class="setting-text" data-mode-instructions="${mode.slug}" rows="3">${escapeHtml(s.modeInstructions[mode.slug] || '')}</textarea></div>`).join('')}`;
      break;
    default:
      body = `
        <div class="about"><div class="logo">${BRAND_MARK}</div><h3>PerplexiCode Kilo ${escapeHtml(state.version)}</h3>
        <p class="muted">Kilo Code-style agent for Perplexity. Fork of yuki-20/PerplexiCode.</p>
        <p class="muted small">Model snapshot: ${escapeHtml(state.general.modelsSnapshot)} · ${state.models.length} models</p>
        <div class="about-actions">
          <button class="btn secondary small" data-action="copyDiagnostics">${icons.copy} Copy Diagnostics</button>
          <button class="btn ghost small" data-action="openSettingsJson">${icons.gear} Open all settings</button>
        </div></div>`;
  }
  el.innerHTML = `
    <div class="view-header"><button class="icon-btn" data-action="chat">${icons.chevronLeft}</button><h3>Settings</h3><span class="spacer"></span><button class="btn primary small" data-action="chat">Done</button></div>
    <div class="settings-layout">
      <nav class="settings-tabs">${SETTINGS_TABS.map(([id, label, icon]) => `<button class="tab ${settingsTab === id ? 'active' : ''}" data-tab="${id}">${icon}<span>${label}</span></button>`).join('')}</nav>
      <div class="settings-body">${body}</div>
    </div>`;
}

// -------------------------------------------------------------------------------------------------
// Library view: task presets, subagents, skills
// -------------------------------------------------------------------------------------------------

function selectPreset(id: string): void {
  const preset = state?.library?.taskPresets.find((entry) => entry.id === id);
  if (!preset) return;
  if (state?.task) {
    post({ type: 'clearTask' });
  }
  activePreset = { id: preset.id, title: preset.title, agent: preset.agent, mode: preset.mode, needsInput: Boolean(preset.inputRequired) };
  activeAgent = undefined;
  if (state && state.mode !== preset.mode) {
    post({ type: 'setMode', mode: preset.mode });
  }
  setView('chat');
  renderWelcome();
  renderComposer();
  input.focus();
}

const LIBRARY_TABS: Array<[LibraryTab, string, string]> = [
  ['presets', 'Task presets', 'preset'],
  ['agents', 'Subagents', 'agent'],
  ['skills', 'Skills', 'skill'],
  ['mcp', 'MCP', 'plug'],
];

const SCOPE_LABEL: Record<LibraryScope, string> = { project: 'project', user: 'global' };

function matchesQuery(...values: Array<string | undefined>): boolean {
  const query = libraryQuery.trim().toLowerCase();
  return !query || values.some((value) => (value || '').toLowerCase().includes(query));
}

function formField(name: string, label: string, control: string, hint = ''): string {
  return `<label class="form-field" data-field-name="${name}"><span class="form-label">${escapeHtml(label)}${hint ? `<span class="muted"> · ${escapeHtml(hint)}</span>` : ''}</span>${control}</label>`;
}

function textInput(name: string, placeholder = ''): string {
  return `<input class="text" data-form-field="${name}" value="${escapeHtml(formValues[name] || '')}" placeholder="${escapeHtml(placeholder)}">`;
}

function textArea(name: string, rows: number, placeholder = ''): string {
  return `<textarea class="setting-text" data-form-field="${name}" rows="${rows}" placeholder="${escapeHtml(placeholder)}">${escapeHtml(formValues[name] || '')}</textarea>`;
}

function selectInput(name: string, options: Array<[string, string]>, fallback: string): string {
  const value = formValues[name] ?? fallback;
  formValues[name] = value;
  return `<select data-form-field="${name}">${options.map(([v, l]) => `<option value="${escapeHtml(v)}" ${v === value ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select>`;
}

function scopeSelect(): string {
  const hasWorkspace = Boolean(state?.library?.workspace);
  return selectInput('scope', hasWorkspace ? [['project', 'This project (.perplexicode/)'], ['user', 'Global (~/.perplexicode/)']] : [['user', 'Global (~/.perplexicode/)']], hasWorkspace ? 'project' : 'user');
}

function installButtons(kind: 'agent' | 'skill', id: string, installed: LibraryScope | null): string {
  if (installed) {
    return `<span class="badge new">installed · ${SCOPE_LABEL[installed]}</span>`;
  }
  const hasWorkspace = Boolean(state?.library?.workspace);
  return `<span class="btn-group">
    <button class="btn primary small" data-install="${kind}" data-id="${escapeHtml(id)}" data-scope="project" ${hasWorkspace ? '' : 'disabled title="Open a folder first"'}>${icons.plus} Project</button>
    <button class="btn secondary small" data-install="${kind}" data-id="${escapeHtml(id)}" data-scope="user">Global</button>
  </span>`;
}

function presetsTabHtml(library: LibraryState): string {
  const modes = state?.modes || [];
  const agentOptions: Array<[string, string]> = [['', '— none (plain mode) —'], ...[...new Set([...library.agents.map((agent) => agent.name), ...library.agentPresets.map((agent) => agent.id)])].map((name): [string, string] => [name, `@${name}`])];
  const form = libraryForm === 'preset' ? `
    <div class="lib-form">
      <div class="section-title">New task preset</div>
      ${formField('title', 'Title', textInput('title', 'e.g. Go service skeleton'))}
      ${formField('description', 'Description', textInput('description', 'Shown under the title'))}
      <div class="form-row">
        ${formField('mode', 'Mode', selectInput('mode', modes.map((mode): [string, string] => [mode.slug, mode.name]), state?.mode || 'code'))}
        ${formField('agent', 'Subagent', selectInput('agent', agentOptions, ''))}
      </div>
      ${formField('prompt', 'Prompt template', textArea('prompt', 6, 'Use {{input}} where your text should go'), '{{input}} = text typed in the chat')}
      ${formField('scope', 'Save to', selectInput('scope', [['user', 'My presets (all projects)'], ...(library.workspace ? [['project', 'This project (.perplexicode/presets.json)'] as [string, string]] : [])], 'user'))}
      <div class="form-actions"><button class="btn ghost small" data-action="lib-cancel">Cancel</button><button class="btn primary small" data-action="lib-submit-preset">Save preset</button></div>
    </div>` : '';
  const presets = library.taskPresets.filter((preset) => matchesQuery(preset.title, preset.description, preset.agent, preset.mode));
  return `
    <div class="lib-toolbar"><span class="muted small">A preset sets the mode, the subagent and a prompt template. Pick one, add details, press Enter.</span><span class="spacer"></span>
      ${libraryForm === 'preset' ? '' : `<button class="btn primary small" data-lib-form="preset">${icons.plus} New preset</button>`}</div>
    ${form}
    <div class="lib-list">${presets.length === 0 ? '<div class="empty muted">No presets match.</div>' : presets.map((preset) => `
      <div class="lib-card">
        <div class="lib-card-top"><div class="lib-title">${modeIcon(preset.icon || stateModeIcon(preset.mode))}<b>${escapeHtml(preset.title)}</b>
          <span class="chip">${escapeHtml(modes.find((mode) => mode.slug === preset.mode)?.name || preset.mode)}</span>
          ${preset.agent ? `<span class="chip agent-chip ${preset.missing.agents.includes(preset.agent) ? 'missing' : ''}">${icons.agent}@${escapeHtml(preset.agent)}</span>` : ''}
          ${preset.source !== 'builtin' ? `<span class="badge">${preset.source === 'project' ? 'project' : 'mine'}</span>` : ''}
          </div><div class="lib-actions">
          ${preset.source !== 'builtin' ? `<button class="icon-btn" data-preset-delete="${escapeHtml(preset.id)}" data-source="${preset.source}" title="Delete preset">${icons.trash}</button>` : ''}
          <button class="btn primary small" data-preset="${escapeHtml(preset.id)}">Use</button>
        </div></div>
        <div class="muted small">${escapeHtml(preset.description)}</div>
        ${preset.missing.agents.length + preset.missing.skills.length > 0 ? `<div class="lib-missing small">${icons.info}<span>Needs ${[...preset.missing.agents.map((name) => `@${name}`), ...preset.missing.skills].map(escapeHtml).join(', ')}, offered on first run</span>
          <button class="link" data-install-bundle="${escapeHtml(preset.id)}">install now</button></div>` : ''}
      </div>`).join('')}
    </div>`;
}

function agentsTabHtml(library: LibraryState): string {
  const modes = state?.modes || [];
  const installed = library.agents.filter((agent) => matchesQuery(agent.name, agent.description));
  const catalog = library.agentPresets.filter((preset) => matchesQuery(preset.id, preset.description, preset.tags.join(' ')));
  const notInstalled = library.agentPresets.filter((preset) => !preset.installed).length;
  const form = libraryForm === 'agent' ? `
    <div class="lib-form">
      <div class="section-title">New subagent</div>
      <div class="form-row">
        ${formField('name', 'Name', textInput('name', 'e.g. go-expert'), 'a-z 0-9 - _')}
        ${formField('mode', 'Mode', selectInput('mode', modes.map((mode): [string, string] => [mode.slug, mode.name]), 'code'))}
      </div>
      ${formField('description', 'When to use', textInput('description', 'The orchestrator reads this to decide when to delegate'))}
      ${formField('tools', 'Allowed tools', textInput('tools', 'Read, Grep, Glob, Edit, Bash(go test:*)'), 'empty = all tools')}
      ${formField('model', 'Model', textInput('model', 'optional, e.g. claude-fable-5-1'), 'optional')}
      ${formField('body', 'System prompt', textArea('body', 7, 'You are … Steps: … Report: …'))}
      ${formField('scope', 'Install to', scopeSelect())}
      <div class="form-actions"><button class="btn ghost small" data-action="lib-cancel">Cancel</button><button class="btn primary small" data-action="lib-submit-agent">Create subagent</button></div>
    </div>` : '';
  return `
    <div class="lib-toolbar"><span class="muted small">Claude Code format (<code>.claude/agents</code> is read too). The Orchestrator delegates to them; you can also start a task as one from the mode menu.</span><span class="spacer"></span>
      ${libraryForm === 'agent' ? '' : `<button class="btn primary small" data-lib-form="agent">${icons.plus} Create</button>`}</div>
    ${form}
    <div class="section-title">Installed <span class="muted">(${library.agents.length})</span></div>
    ${installed.length === 0 ? '<div class="empty-inline muted">No subagents yet. Install one from the catalog below.</div>' : installed.map((agent) => `
      <div class="lib-card">
        <div class="lib-card-top"><div class="lib-title">${icons.agent}<b>@${escapeHtml(agent.name)}</b><span class="badge">${SCOPE_LABEL[agent.scope]}</span>${agent.mode ? `<span class="chip">${escapeHtml(modes.find((mode) => mode.slug === agent.mode)?.name || agent.mode)}</span>` : ''}
          </div><div class="lib-actions">
          <button class="icon-btn" data-lib-open="${escapeHtml(agent.file)}" title="Open file">${icons.edit}</button>
          <button class="icon-btn" data-lib-remove="agent" data-file="${escapeHtml(agent.file)}" data-name="${escapeHtml(agent.name)}" title="Delete">${icons.trash}</button>
          <button class="btn secondary small" data-agent-pick="${escapeHtml(agent.name)}">Start task</button></div></div>
        <div class="muted small">${escapeHtml(agent.description)}</div>
        <div class="muted small tools-line">${agent.tools ? `tools: ${agent.tools.map(escapeHtml).join(', ')}` : 'tools: all'}</div>
      </div>`).join('')}
    <div class="section-title">Catalog <span class="muted">(${library.agentPresets.length})</span><span class="spacer"></span>
      ${notInstalled > 0 ? `<button class="btn ghost small" data-action="install-all-agents">Install all ${library.workspace ? 'to project' : 'globally'}</button>` : ''}</div>
    ${catalog.map((preset) => `
      <div class="lib-card">
        <div class="lib-card-top"><div class="lib-title">${icons.agent}<b>@${escapeHtml(preset.id)}</b><span class="chip">${escapeHtml(modes.find((mode) => mode.slug === preset.mode)?.name || preset.mode)}</span>${preset.tools ? '<span class="badge">limited tools</span>' : ''}
          </div><div class="lib-actions">${installButtons('agent', preset.id, preset.installed)}</div></div>
        <div class="muted small">${escapeHtml(preset.description)}</div>
      </div>`).join('')}`;
}

function skillsTabHtml(library: LibraryState): string {
  const installed = library.skills.filter((skill) => matchesQuery(skill.name, skill.description));
  const catalog = library.skillPresets.filter((preset) => matchesQuery(preset.id, preset.description, preset.tags.join(' ')));
  const notInstalled = library.skillPresets.filter((preset) => !preset.installed).length;
  const form = libraryForm === 'skill' ? `
    <div class="lib-form">
      <div class="section-title">New skill</div>
      ${formField('name', 'Name', textInput('name', 'e.g. go-conventions'), 'a-z 0-9 - _')}
      ${formField('description', 'When to use', textInput('description', 'The agent loads the skill when this matches the task'))}
      ${formField('body', 'Instructions (SKILL.md)', textArea('body', 8, '# Title\n1. …\n2. …'))}
      ${formField('scope', 'Install to', scopeSelect())}
      <div class="form-actions"><button class="btn ghost small" data-action="lib-cancel">Cancel</button><button class="btn primary small" data-action="lib-submit-skill">Create skill</button></div>
    </div>` : '';
  return `
    <div class="lib-toolbar"><span class="muted small">Skills are instructions the agent loads on demand (<code>skills/&lt;name&gt;/SKILL.md</code>, Claude Code compatible).</span><span class="spacer"></span>
      ${libraryForm === 'skill' ? '' : `<button class="btn primary small" data-lib-form="skill">${icons.plus} Create</button>`}</div>
    ${form}
    <div class="section-title">Installed <span class="muted">(${library.skills.length})</span></div>
    ${installed.length === 0 ? `<div class="empty-inline muted">${library.skills.length ? 'No installed skill matches the filter.' : 'No skills yet. Install one from the catalog or online below.'}</div>` : installed.map((skill) => `
      <div class="lib-card">
        <div class="lib-card-top"><div class="lib-title">${icons.skill}<b>${escapeHtml(skill.name)}</b><span class="badge">${SCOPE_LABEL[skill.scope]}</span>${skill.origin ? `<span class="chip" title="${escapeHtml(skill.origin)}">${escapeHtml(skillOriginLabel(skill.origin))}</span>` : ''}</div><div class="lib-actions">
          <button class="icon-btn" data-lib-open="${escapeHtml(skill.file)}" title="Open SKILL.md">${icons.edit}</button>
          <button class="icon-btn" data-lib-remove="skill" data-file="${escapeHtml(skill.file)}" data-name="${escapeHtml(skill.name)}" title="Delete">${icons.trash}</button></div></div>
        <div class="muted small">${escapeHtml(skill.description)}</div>
      </div>`).join('')}
    ${onlineSkillsHtml(library)}
    <div class="section-title">Catalog <span class="muted">(${library.skillPresets.length})</span><span class="spacer"></span>
      ${notInstalled > 0 ? `<button class="btn ghost small" data-action="install-all-skills">Install all ${library.workspace ? 'to project' : 'globally'}</button>` : ''}</div>
    ${catalog.map((preset) => `
      <div class="lib-card">
        <div class="lib-card-top"><div class="lib-title">${icons.skill}<b>${escapeHtml(preset.id)}</b>${preset.tags.map((tag) => `<span class="chip">${escapeHtml(tag)}</span>`).join('')}</div><div class="lib-actions">${installButtons('skill', preset.id, preset.installed)}</div></div>
        <div class="muted small">${escapeHtml(preset.description)}</div>
      </div>`).join('')}`;
}

function skillOriginLabel(origin: string): string {
  if (origin.startsWith('clawhub:')) return 'ClawHub';
  if (origin.startsWith('skills-sh:')) return 'skills.sh';
  if (origin.startsWith('git:') || origin.startsWith('github:')) return 'GitHub';
  return 'URL';
}

function onlineSkillsHtml(library: LibraryState): string {
  const query = libraryQuery.trim();
  const scope = library.workspace ? 'project' : 'user';
  const header = `<div class="section-title">Online<span class="spacer"></span>
      <button class="btn ghost small" data-action="skill-install-source" title="Install from clawhub:, skills-sh:, git: or a SKILL.md URL">From source…</button>
      <button class="btn primary small" data-action="skill-search-online" ${query ? '' : 'disabled'} title="${query ? `Search registries for “${escapeHtml(query)}”` : 'Type in the filter above first'}">Search online</button></div>`;
  if (!onlineSkills) {
    return `${header}<div class="empty-inline muted">Search ClawHub and skills.sh for the text in the filter, or install from a GitHub folder or SKILL.md URL. Every install shows the files and a security scan first.</div>`;
  }
  if (onlineSkills.loading) return `${header}<div class="empty-inline muted">Searching for “${escapeHtml(onlineSkills.query)}”…</div>`;
  const errors = onlineSkills.errors.map((error) => `<div class="notice warn small">${escapeHtml(error.registry)}: ${escapeHtml(error.message)}</div>`).join('');
  if (!onlineSkills.results.length) return `${header}${errors}<div class="empty-inline muted">Nothing found for “${escapeHtml(onlineSkills.query)}”.</div>`;
  return `${header}${errors}${onlineSkills.results.map((item) => `
      <div class="lib-card">
        <div class="lib-card-top"><div class="lib-title">${icons.skill}<b>${escapeHtml(item.name)}</b><span class="chip">${item.registry === 'clawhub' ? 'ClawHub' : 'skills.sh'}</span>${item.installs !== undefined ? `<span class="muted small">${item.installs.toLocaleString('en-US')} installs</span>` : ''}${item.suspicious ? '<span class="badge warn">flagged</span>' : ''}</div><div class="lib-actions">
          <button class="btn ghost small" data-skill-install="${escapeHtml(item.install)}" data-scope="${scope}" title="${escapeHtml(item.install)}">Install</button></div></div>
        <div class="muted small">${escapeHtml(item.description || item.install)}</div>
      </div>`).join('')}`;
}

function renderLibrary(): void {
  const el = $('view-library');
  const library = state?.library;
  libraryKey = libraryStateKey();
  if (!library) {
    el.innerHTML = `<div class="view-header"><button class="icon-btn" data-action="chat">${icons.chevronLeft}</button><h3>Agents, Skills & Presets</h3></div><div class="empty muted">Loading…</div>`;
    return;
  }
  const counts: Record<string, number> = { presets: library.taskPresets.length, agents: library.agents.length, skills: library.skills.length, mcp: state?.mcp?.servers.length || 0 };
  const body = libraryTab === 'presets' ? presetsTabHtml(library) : libraryTab === 'agents' ? agentsTabHtml(library) : libraryTab === 'skills' ? skillsTabHtml(library) : mcpTabHtml();
  el.innerHTML = `
    <div class="view-header"><button class="icon-btn" data-action="chat">${icons.chevronLeft}</button><h3>Agents, Skills & Presets</h3><span class="spacer"></span><button class="btn primary small" data-action="chat">Done</button></div>
    <div class="lib-tabs">${LIBRARY_TABS.map(([id, label, icon]) => `<button class="lib-tab ${libraryTab === id ? 'active' : ''}" data-lib-tab="${id}">${icons[icon]}<span>${label}</span><span class="count">${counts[id]}</span></button>`).join('')}</div>
    <div class="view-body">
      ${!library.workspace ? `<div class="notice info">${icons.folder}<div>No folder open: items are installed globally (~/.perplexicode). Open a folder to install per project.</div></div>` : ''}
      <input class="search" id="library-search" aria-label="${libraryTab === 'mcp' ? 'Search saved MCP servers and catalog' : 'Filter library'}" placeholder="${libraryTab === 'mcp' ? 'Search servers and catalog…' : 'Filter…'}" value="${escapeHtml(libraryQuery)}">
      ${body}
    </div>`;
}

function libraryStateKey(): string {
  return JSON.stringify({ library: state?.library || null, mcp: state?.mcp || null, workspace: state?.workspace || null });
}

const MCP_CATEGORIES: Array<['all' | McpCatalogCategory, string]> = [
  ['all', 'All'], ['development', 'Development'], ['web', 'Web'], ['productivity', 'Productivity'], ['security', 'Security'], ['pentest', 'Pentest'],
];

function mcpCatalogHtml(mcp: McpState): string {
  const all = mcp.catalog || [];
  const entries = all.filter((entry) => (mcpCatalogCategory === 'all' || entry.category === mcpCatalogCategory)
    && matchesQuery(entry.id, entry.title, entry.description, entry.category, ...entry.requirements, entry.notes));
  const riskLabel = { standard: 'Standard access', sensitive: 'Sensitive access', active: 'Active security testing' };
  return `<section class="mcp-catalog" aria-label="MCP catalog">
    <div class="section-title mcp-catalog-heading">Catalog <span class="muted">(${entries.length} of ${all.length})</span><span class="spacer"></span><button class="btn ghost small" data-action="mcp-parrot-guide" data-testid="mcp-parrot-guide">Parrot OS guide ${icons.file}</button></div>
    <div class="notice info mcp-catalog-notice">${icons.info}<div>Adds configuration only. Packages and security tools are not installed or run. Approval rules stay unchanged.</div></div>
    <p class="muted mcp-catalog-connection-note">Enabled servers may connect on your next task and download/run the declared npm or uv package. Review requirements and documentation before connecting.</p>
    <div class="mcp-category-filters" role="group" aria-label="Filter MCP catalog by category">
      ${MCP_CATEGORIES.map(([id, label]) => `<button class="btn ghost small ${mcpCatalogCategory === id ? 'active' : ''}" data-mcp-category="${id}" data-testid="mcp-category-${id}" aria-pressed="${mcpCatalogCategory === id}">${label}</button>`).join('')}
    </div>
    ${entries.length === 0 ? `<div class="empty-inline muted" role="status">${all.length ? 'No catalog entries match this category and search. Choose All or change the search.' : 'No catalog entries available. Add a server manually above.'}</div>` : entries.map((entry) => `
      <article class="lib-card mcp-catalog-card" data-catalog-id="${escapeHtml(entry.id)}" data-category="${escapeHtml(entry.category)}" data-testid="mcp-catalog-${escapeHtml(entry.id)}">
        <div class="lib-card-head"><b>${escapeHtml(entry.title)}</b><span class="badge">${escapeHtml(MCP_CATEGORIES.find(([id]) => id === entry.category)?.[1] || entry.category)}</span>
          ${entry.installed ? '<span class="badge new" data-testid="mcp-installed">Installed</span>' : !entry.installable ? '<span class="badge" data-testid="mcp-setup-guide">Setup guide</span>' : ''}</div>
        <div class="mcp-catalog-description">${escapeHtml(entry.description)}</div>
        <div class="mcp-catalog-detail"><span class="muted">Runtime requirements:</span> ${entry.requirements.length ? escapeHtml(entry.requirements.join(' · ')) : 'See documentation.'}</div>
        ${entry.notes ? `<div class="mcp-catalog-detail"><span class="muted">Notes:</span> ${escapeHtml(entry.notes)}</div>` : ''}
        <div class="mcp-catalog-meta"><span class="mcp-risk ${entry.risk !== 'standard' ? 'mcp-risk-warning' : ''}">${entry.risk !== 'standard' ? icons.warning : icons.info}${riskLabel[entry.risk]}</span><span class="muted">Docs checked ${escapeHtml(entry.checkedAt)}</span></div>
        <div class="mcp-catalog-actions">
          <button class="btn ghost small" data-url="${escapeHtml(entry.docsUrl)}" data-testid="mcp-docs-${escapeHtml(entry.id)}" title="Open documentation for ${escapeHtml(entry.title)}">Docs ${icons.external}</button>
          <span class="spacer"></span>
          ${entry.installable && !entry.installed ? `
            <button class="btn primary small" data-mcp-catalog-install="${escapeHtml(entry.id)}" data-scope="project" data-testid="mcp-install-project-${escapeHtml(entry.id)}" ${state?.workspace ? '' : 'disabled title="Open a folder first"'}>Install in project</button>
            <button class="btn secondary small" data-mcp-catalog-install="${escapeHtml(entry.id)}" data-scope="user" data-testid="mcp-install-global-${escapeHtml(entry.id)}" title="Add configuration for all projects">Global</button>` : ''}
        </div>
      </article>`).join('')}
  </section>`;
}

function mcpTabHtml(): string {
  const mcp = state?.mcp;
  const servers = (mcp?.servers || []).filter((server) => matchesQuery(server.name, server.target, ...server.tools.map((tool) => tool.name)));
  const statusBadge = (server: McpServerEntry) => {
    const label = server.status === 'connected' ? `connected · ${server.tools.length} tools` : server.status === 'untrusted' ? 'untrusted workspace' : server.status;
    return `<span class="badge state mcp-${escapeHtml(server.status)}">${escapeHtml(label)}</span>`;
  };
  const form = libraryForm === 'mcp' ? `
    <div class="lib-form">
      <div class="section-title">Add MCP server</div>
      ${formField('name', 'Name', textInput('name', 'e.g. github'), 'letters, digits, - _ .')}
      ${formField('target', 'Command or URL', textInput('target', 'npx -y @modelcontextprotocol/server-github   or   https://mcp.example.com/mcp'), 'stdio command line, or an http(s) URL for a remote server')}
      ${formField('transport', 'Transport', selectInput('transport', [['auto', 'Auto (command → stdio, URL → http)'], ['stdio', 'stdio'], ['http', 'Streamable HTTP'], ['sse', 'SSE']], 'auto'))}
      ${formField('env', 'Environment / headers', textArea('env', 2, 'GITHUB_TOKEN=${GITHUB_TOKEN}'), 'KEY=VALUE per line for stdio env · "Header: value" per line for http')}
      ${formField('scope', 'Save to', selectInput('scope', [...(state?.workspace ? [['project', '.mcp.json in the workspace (shared, Claude Code compatible)'] as [string, string], ['local', '.perplexicode/settings.local.json (this machine only)'] as [string, string]] : []), ['user', '~/.perplexicode/mcp.json (all projects)']], state?.workspace ? 'project' : 'user'))}
      <div class="form-actions"><button class="btn ghost small" data-action="lib-cancel">Cancel</button><button class="btn primary small" data-action="lib-submit-mcp">Add server</button></div>
    </div>` : '';
  if (!mcp?.enabled) {
    return `<div class="notice info">${icons.info}<div>MCP is disabled (<code>perplexicodeKilo.mcp.enabled</code>).</div></div>`;
  }
  return `
    <div class="section-title mcp-saved-heading">Saved servers<span class="spacer"></span>
      <button class="btn ghost small" data-mcp-connect="" title="Connect every configured server">${icons.refresh} Connect all</button>
      ${libraryForm === 'mcp' ? '' : `<button class="btn primary small" data-lib-form="mcp">${icons.plus} Add server</button>`}</div>
    <p class="muted small">Claude Code compatible: <code>~/.claude.json</code>, <code>~/.claude/.mcp.json</code>, <code>~/.perplexicode/mcp.json</code>, <code>.mcp.json</code>, <code>.mcp.local.json</code> and the <code>mcpServers</code> block of settings files. Tools are exposed to the agent as <code>mcp__&lt;server&gt;__&lt;tool&gt;</code>; permission rules use the same names.</p>
    ${!mcp.trusted ? `<div class="notice info">${icons.warning}<div>This workspace is not trusted: project stdio servers stay off until you trust it (Workspace Trust).</div></div>` : ''}
    ${form}
    ${servers.length === 0 ? `<div class="empty-inline muted">No MCP servers ${libraryQuery ? 'match the search' : 'configured'}. Add one above or choose a catalog entry below.</div>` : servers.map((server) => `
      <div class="lib-card mcp-card">
        <div class="lib-card-head">${icons.plug}<b>${escapeHtml(server.name)}</b>${statusBadge(server)}<span class="badge">${escapeHtml(server.type)}</span><span class="badge">${escapeHtml(server.scope)}</span>${server.type !== 'stdio' && server.oauthAuthenticated ? '<span class="badge new" data-testid="mcp-oauth-active">OAuth ✓</span>' : ''}<span class="spacer"></span>
          ${server.type !== 'stdio' ? (server.oauthAuthenticated
            ? `<button class="btn ghost small" data-mcp-oauth-logout="${escapeHtml(server.name)}" data-testid="mcp-oauth-logout-${escapeHtml(server.name)}" title="Remove the OAuth token from SecretStorage">OAuth Logout</button>`
            : `<button class="btn secondary small" data-mcp-oauth-login="${escapeHtml(server.name)}" data-testid="mcp-oauth-login-${escapeHtml(server.name)}" title="Sign in with OAuth 2.0 + PKCE (SecretStorage)">OAuth Login</button>`) : ''}
          <button class="icon-btn" data-mcp-connect="${escapeHtml(server.name)}" title="${server.status === 'connected' ? 'Reconnect' : 'Connect'}">${icons.refresh}</button>
          <button class="icon-btn" data-mcp-file="${escapeHtml(server.sourceFile)}" title="Open ${escapeHtml(server.sourceFile)}">${icons.file}</button>
          <button class="icon-btn" data-mcp-remove="${escapeHtml(server.name)}" data-scope="${escapeHtml(server.scope)}" title="Remove from config">${icons.trash}</button></div>
        <div class="muted small ellipsis" title="${escapeHtml(server.target)}"><code>${escapeHtml(server.target)}</code></div>
        ${server.error ? `<div class="error-text small">${escapeHtml(server.error)}</div>` : ''}
        ${server.serverInfo?.name ? `<div class="muted small">${escapeHtml(server.serverInfo.name)}${server.serverInfo.version ? ` ${escapeHtml(server.serverInfo.version)}` : ''}</div>` : ''}
        ${server.tools.length ? `<div class="mcp-tools">${server.tools.map((tool) => `<span class="chip" title="${escapeHtml(tool.description)}"><code>${escapeHtml(tool.name)}</code></span>`).join('')}</div>` : ''}
        ${server.resources.length ? `<div class="muted small">${server.resources.length} resource${server.resources.length === 1 ? '' : 's'}: ${server.resources.slice(0, 5).map((resource) => `<code>${escapeHtml(resource.uri)}</code>`).join(', ')}${server.resources.length > 5 ? ', …' : ''}</div>` : ''}
        ${server.prompts.length ? `<div class="muted small">${server.prompts.length} prompt${server.prompts.length === 1 ? '' : 's'} (slash menu): ${server.prompts.slice(0, 8).map((prompt) => `<button class="chip" data-slash="mcpPrompt:${encodeURIComponent(server.name)}:${encodeURIComponent(prompt.name)}" title="${escapeHtml(prompt.description || prompt.name)}"><code>/${escapeHtml(sanitizeMcpSlashSegment(server.name))}:${escapeHtml(sanitizeMcpSlashSegment(prompt.name))}</code></button>`).join(' ')}</div>` : ''}
      </div>`).join('')}
    ${mcpCatalogHtml(mcp)}`;
}

function submitLibraryForm(kind: 'agent' | 'skill' | 'preset' | 'mcp'): void {
  if (kind === 'mcp') {
    if (!(formValues.name || '').trim() || !(formValues.target || '').trim()) {
      showToast('Name and command/URL are required');
      return;
    }
    const isUrl = /^https?:\/\//i.test((formValues.target || '').trim());
    post({
      type: 'mcpAdd',
      name: formValues.name,
      target: formValues.target,
      transport: formValues.transport && formValues.transport !== 'auto' ? formValues.transport : undefined,
      env: isUrl ? undefined : formValues.env,
      headers: isUrl ? formValues.env : undefined,
      scope: formValues.scope || (state?.workspace ? 'project' : 'user'),
    });
    libraryForm = undefined;
    for (const key of Object.keys(formValues)) delete formValues[key];
    renderLibrary();
    return;
  }
  if (kind === 'preset') {
    post({ type: 'savePreset', title: formValues.title || '', description: formValues.description || '', mode: formValues.mode || 'code', agent: formValues.agent || undefined, prompt: formValues.prompt || '', scope: formValues.scope || 'user' });
    libraryForm = undefined;
    for (const key of Object.keys(formValues)) delete formValues[key];
    renderLibrary();
    return;
  }
  if (!(formValues.name || '').trim() || !(formValues.description || '').trim() || !(formValues.body || '').trim()) {
    showToast('Name, description and instructions are required');
    return;
  }
  post({ type: 'createLibraryItem', kind, name: formValues.name, description: formValues.description, body: formValues.body, tools: formValues.tools || '', mode: formValues.mode || '', model: formValues.model || '', scope: formValues.scope || 'project' });
}

function setView(next: ViewName): void {
  view = next;
  $('view-chat').classList.toggle('hidden', view !== 'chat');
  $('view-history').classList.toggle('hidden', view !== 'history');
  $('view-settings').classList.toggle('hidden', view !== 'settings');
  $('view-library').classList.toggle('hidden', view !== 'library');
  if (view === 'history') renderHistory();
  if (view === 'settings') renderSettings();
  if (view === 'library') { post({ type: 'refreshLibrary' }); renderLibrary(); }
  if (view === 'chat') input.focus();
}

// -------------------------------------------------------------------------------------------------
// Events
// -------------------------------------------------------------------------------------------------

document.addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  const el = target.closest('[data-action],[data-route-preset],[data-ctx-toggle],[data-mode],[data-model],[data-toggle],[data-toggle-tool],[data-copy],[data-insert],[data-url],[data-file],[data-restore],[data-suggest],[data-ask-primary],[data-ask-secondary],[data-open-task],[data-delete-task],[data-export-task],[data-tab],[data-slash],[data-mention],[data-remove-account],[data-toggle-account],[data-run],[data-preset],[data-preset-delete],[data-install],[data-install-bundle],[data-skill-install],[data-lib-open],[data-lib-remove],[data-lib-tab],[data-lib-form],[data-agent-pick],[data-clear-chip],#more-models,#mode-btn,#model-btn,#compute-btn,[data-compute],[data-mcp-connect],[data-mcp-oauth-login],[data-mcp-oauth-logout],[data-mcp-remove],[data-mcp-file],[data-mcp-category],[data-mcp-catalog-install],#web-btn,#enhance-btn,#send-btn,#task-title-toggle,#task-export,#task-close,#todos-toggle,#aa-toggle') as HTMLElement | null;

  if (!target.closest('#model-menu') && !target.closest('#model-btn') && modelMenuOpen) {
    modelMenuOpen = false;
    renderModelMenu();
  }
  if (!target.closest('#mode-menu') && !target.closest('#mode-btn') && modeMenuOpen) {
    modeMenuOpen = false;
    renderModeMenu();
  }
  if (!target.closest('#compute-menu') && !target.closest('#compute-btn') && computeMenuOpen) {
    computeMenuOpen = false;
    renderComputeMenu();
  }
  if (!el) return;
  const data = el.dataset;

  if (el.id === 'mode-btn') { modeMenuOpen = !modeMenuOpen; modelMenuOpen = false; computeMenuOpen = false; renderComposer(); return; }
  if (el.id === 'model-btn') { modelMenuOpen = !modelMenuOpen; modeMenuOpen = false; computeMenuOpen = false; renderComposer(); return; }
  if (el.id === 'compute-btn') { computeMenuOpen = !computeMenuOpen; modeMenuOpen = false; modelMenuOpen = false; renderComposer(); return; }
  if (data.compute) {
    post({ type: 'setComputeMode', mode: data.compute });
    computeMenuOpen = false;
    renderComputeMenu();
    const picked = state?.computeModes?.find((mode) => mode.id === data.compute);
    showToast(`Compute mode: ${picked?.label || data.compute}`);
    return;
  }
  if (data.mcpConnect !== undefined) { post({ type: 'mcpConnect', name: data.mcpConnect || undefined }); showToast(data.mcpConnect ? `Connecting ${data.mcpConnect}…` : 'Connecting MCP servers…'); return; }
  if (data.mcpOauthLogin) { post({ type: 'mcpOAuthLogin', name: data.mcpOauthLogin }); showToast(`OAuth login: ${data.mcpOauthLogin}…`); return; }
  if (data.mcpOauthLogout) { post({ type: 'mcpOAuthLogout', name: data.mcpOauthLogout }); return; }
  if (data.mcpRemove) { post({ type: 'mcpRemove', name: data.mcpRemove, scope: data.scope }); return; }
  if (data.mcpFile) { post({ type: 'openMcpFile', file: data.mcpFile }); return; }
  if (data.mcpCategory && MCP_CATEGORIES.some(([id]) => id === data.mcpCategory)) {
    mcpCatalogCategory = data.mcpCategory as typeof mcpCatalogCategory;
    renderLibrary();
    document.querySelector<HTMLButtonElement>(`[data-mcp-category="${mcpCatalogCategory}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (data.mcpCatalogInstall) {
    const entry = state?.mcp?.catalog?.find((item) => item.id === data.mcpCatalogInstall);
    if (entry?.installable && !entry.installed && (data.scope === 'user' || (data.scope === 'project' && state?.workspace))) {
      post({ type: 'mcpCatalogInstall', id: entry.id, scope: data.scope });
    }
    return;
  }
  if (el.id === 'more-models') { showMoreModels = !showMoreModels; renderModelMenu(); return; }
  if (el.id === 'web-btn') { cycleWebSearch(); return; }
  if (el.id === 'enhance-btn') {
    if (!input.value.trim() || enhancing) return;
    enhancing = true;
    renderComposer();
    post({ type: 'enhancePrompt', text: input.value });
    return;
  }
  if (el.id === 'send-btn') { send(true); return; }
  if (el.id === 'task-title-toggle') { titleExpanded = !titleExpanded; renderTaskHeader(); return; }
  if (el.id === 'task-export') { post({ type: 'exportTask', id: state?.task?.id }); return; }
  if (el.id === 'task-close') { post({ type: 'clearTask' }); return; }
  if (el.id === 'todos-toggle') { todosOpen = !todosOpen; renderTaskHeader(); return; }
  if (el.id === 'aa-toggle') { autoApproveOpen = !autoApproveOpen; renderAutoApprove(); return; }

  if (data.mode && !el.closest('.suggestions')) {
    post({ type: 'setMode', mode: data.mode });
    modeMenuOpen = false;
    renderModeMenu();
    return;
  }
  if (data.model) {
    const model = state?.models.find((entry) => entry.id === data.model);
    if (model && !model.selectable) {
      showToast(`${model.label} is not available on your current plan. Set Settings → Models → Subscription plan to Max if your account is Max.`);
    }
    post({ type: 'setModel', modelId: data.model, thinking: model?.supportsThinking ? state?.selection.thinking : false });
    return;
  }
  if (data.toggle) {
    expanded.has(data.toggle) ? expanded.delete(data.toggle) : expanded.add(data.toggle);
    const message = messages.find((entry) => entry.id === data.toggle);
    if (message) renderMessage(message);
    return;
  }
  if (data.toggleTool) {
    const id = data.toggleTool;
    const message = messages.find((entry) => entry.id === id);
    if (!message) return;
    const isOpen = message.status === 'pending' ? !collapsed.has(id) : (expanded.has(id) || (message.command && message.command.exitCode !== 0 && message.command.exitCode !== undefined && !collapsed.has(id)));
    if (isOpen) { expanded.delete(id); collapsed.add(id); } else { collapsed.delete(id); expanded.add(id); }
    renderMessage(message);
    return;
  }
  if (data.copy !== undefined) { post({ type: 'copy', text: data.copy }); showToast('Copied'); return; }
  if (data.insert !== undefined) { post({ type: 'insertCode', text: data.insert }); return; }
  if (data.url) { event.preventDefault(); post({ type: 'openUrl', url: data.url }); return; }
  if (data.file) { post({ type: 'openFile', path: data.file, line: data.line ? Number(data.line) : undefined }); return; }
  if (data.restore) { post({ type: 'restoreCheckpoint', seq: Number(data.restore) }); return; }
  if (data.run) { post({ type: 'runCompletionCommand', command: data.run }); return; }
  if (data.suggest !== undefined && data.ask) {
    post({ type: 'askResponse', askId: data.ask, response: 'message', text: data.suggest });
    return;
  }
  if (data.askPrimary || data.askSecondary) {
    const askId = data.askPrimary || data.askSecondary!;
    const kind = data.kind;
    const text = input.value.trim();
    const isPrimary = Boolean(data.askPrimary);
    if (kind === 'completion_result') {
      post({ type: 'askResponse', askId, response: 'yes' });
      post({ type: 'clearTask' });
    } else if ((kind === 'mistake_limit' || kind === 'api_failed') && !isPrimary) {
      post({ type: 'askResponse', askId, response: 'no' });
      post({ type: 'clearTask' });
    } else {
      post({ type: 'askResponse', askId, response: isPrimary ? 'yes' : 'no', text: text || undefined });
    }
    if (text && kind !== 'completion_result') {
      input.value = '';
      saveDraft();
      autoResize();
    }
    return;
  }
  if (data.openTask && !target.closest('[data-delete-task],[data-export-task]')) { post({ type: 'openTask', id: data.openTask }); setView('chat'); return; }
  if (data.deleteTask) { post({ type: 'deleteTask', id: data.deleteTask }); return; }
  if (data.exportTask) { post({ type: 'exportTask', id: data.exportTask }); return; }
  if (data.routePreset) {
    post({ type: 'applyModelRoutingPreset', presetId: data.routePreset });
    return;
  }
  if (data.tab) { settingsTab = data.tab; renderSettings(); return; }
  if (data.slash) { applySlash(data.slash, ''); slashState = undefined; renderPopup(); input.focus(); return; }
  if (data.mention) { insertMention(data.mention); return; }
  if (data.removeAccount) { post({ type: 'removeAccount', id: data.removeAccount }); return; }
  if (data.presetDelete) { post({ type: 'deletePreset', id: data.presetDelete, source: data.source }); return; }
  if (data.preset) { selectPreset(data.preset); return; }
  if (data.install) { post({ type: 'installPreset', kind: data.install, id: data.id, scope: data.scope }); return; }
  if (data.installBundle) {
    const preset = state?.library?.taskPresets.find((entry) => entry.id === data.installBundle);
    if (preset) post({ type: 'installPresetBundle', agents: preset.missing.agents, skills: preset.missing.skills, scope: state?.library?.workspace ? 'project' : 'user' });
    return;
  }
  if (data.skillInstall) { post({ type: 'skillInstall', source: data.skillInstall, scope: data.scope }); return; }
  if (data.libOpen) { post({ type: 'openLibraryFile', file: data.libOpen }); return; }
  if (data.libRemove) { post({ type: 'removeLibraryItem', kind: data.libRemove, file: data.file, name: data.name }); return; }
  if (data.libTab) { libraryTab = data.libTab as LibraryTab; libraryForm = undefined; renderLibrary(); return; }
  if (data.libForm) {
    libraryForm = data.libForm as typeof libraryForm;
    for (const key of Object.keys(formValues)) delete formValues[key];
    if (libraryForm === 'preset' && input.value.trim()) formValues.prompt = input.value.trim();
    renderLibrary();
    return;
  }
  if (data.agentPick) {
    if (state?.task) post({ type: 'clearTask' });
    activeAgent = activeAgent === data.agentPick ? undefined : data.agentPick;
    activePreset = undefined;
    modeMenuOpen = false;
    setView('chat');
    renderComposer();
    input.focus();
    return;
  }
  if (data.clearChip) {
    if (data.clearChip === 'preset') activePreset = undefined; else activeAgent = undefined;
    renderWelcome();
    renderComposer();
    return;
  }
  if (data.toggleAccount) { post({ type: 'toggleAccount', id: data.toggleAccount }); return; }
  if (data.ctxToggle) {
    post({
      type: 'setContextItemExcluded',
      taskId: state?.task?.id,
      id: data.ctxToggle,
      excluded: data.ctxExcluded !== '1',
    });
    return;
  }

  switch (data.action) {
    case 'mcp-parrot-guide': post({ type: 'mcpParrotGuide' }); break;
    case 'addAccount': post({ type: 'addAccount' }); break;
    case 'manageAccounts': post({ type: 'manageAccounts' }); break;
    case 'refreshAccounts': post({ type: 'refreshAccounts' }); showToast('Refreshing models and quotas…'); break;
    case 'history': setView('history'); break;
    case 'chat': setView('chat'); break;
    case 'settings-commands': settingsTab = 'commands'; setView('settings'); break;
    case 'settings-models': settingsTab = 'models'; modelMenuOpen = false; setView('settings'); break;
    case 'resetModelRouting': post({ type: 'resetModelRouting' }); break;
    case 'clearHistory': post({ type: 'clearHistory' }); break;
    case 'abort': post({ type: 'abort' }); break;
    case 'clearTask': post({ type: 'clearTask' }); break;
    case 'resume': post({ type: 'sendMessage', text: input.value.trim() || 'Continue the task from where you left off.' }); input.value = ''; saveDraft(); break;
    case 'openSettingsJson': post({ type: 'openSettingsJson' }); break;
    case 'copyDiagnostics': post({ type: 'requestDiagnosticsPreview', taskId: state?.task?.id }); break;
    case 'inspectContext': post({ type: 'requestContextInspection', taskId: state?.task?.id }); break;
    case 'toggle-full-auto':
      post({ type: 'toggleFullAuto', enabled: !state?.settings?.fullAuto });
      break;
    case 'toggle-worktree': {
      const next = !(state?.worktree?.enabled || state?.settings?.worktreeEnabled);
      post({ type: 'toggleWorktree', enabled: next });
      showToast(`Git worktree: ${next ? 'on' : 'off'}`);
      break;
    }
    case 'toggle-worktree-diff':
      worktreeDiffOpen = !worktreeDiffOpen;
      renderWorktreeCard();
      break;
    case 'apply-worktree':
      post({ type: 'applyWorktree', taskId: state?.task?.id });
      break;
    case 'discard-worktree':
      post({ type: 'discardWorktree', taskId: state?.task?.id });
      break;
    case 'syncProjectNow':
      post({ type: 'syncProjectNow' });
      showToast('Syncing workspace files to Perplexity Project…');
      break;
    case 'resetProject':
      post({ type: 'resetProject' });
      break;
    case 'ctx-close':
      contextInspectionReport = undefined;
      renderContextModal();
      break;
    case 'diag-close':
      diagnosticsPreviewJson = undefined;
      renderDiagnosticsModal();
      break;
    case 'diag-copy':
      if (diagnosticsPreviewJson) {
        post({ type: 'copy', text: diagnosticsPreviewJson });
        showToast('Diagnostics copied');
      }
      diagnosticsPreviewJson = undefined;
      renderDiagnosticsModal();
      break;
    case 'library-presets': libraryTab = 'presets'; setView('library'); break;
    case 'library-agents': libraryTab = 'agents'; modeMenuOpen = false; setView('library'); break;
    case 'lib-cancel': libraryForm = undefined; renderLibrary(); break;
    case 'lib-submit-preset': submitLibraryForm('preset'); break;
    case 'lib-submit-agent': submitLibraryForm('agent'); break;
    case 'lib-submit-skill': submitLibraryForm('skill'); break;
    case 'lib-submit-mcp': submitLibraryForm('mcp'); break;
    case 'library-mcp': libraryTab = 'mcp'; setView('library'); break;
    case 'install-starter':
      post({ type: 'installPresetBundle', agents: ['code-reviewer', 'test-writer', 'debugger', 'explorer'], skills: ['commit-message', 'write-tests', 'debug-playbook'], scope: state?.workspace ? 'project' : 'user' });
      break;
    case 'install-all-agents':
      post({ type: 'installPresetBundle', agents: (state?.library?.agentPresets || []).filter((entry) => !entry.installed).map((entry) => entry.id), skills: [], scope: state?.library?.workspace ? 'project' : 'user' });
      break;
    case 'skill-search-online': {
      const query = libraryQuery.trim();
      if (!query) break;
      onlineSkills = { query, loading: true, results: [], errors: [] };
      renderLibrary();
      post({ type: 'skillSearch', query });
      break;
    }
    case 'skill-install-source':
      post({ type: 'skillInstall', source: '', scope: state?.library?.workspace ? 'project' : 'user' });
      break;
    case 'install-all-skills':
      post({ type: 'installPresetBundle', agents: [], skills: (state?.library?.skillPresets || []).filter((entry) => !entry.installed).map((entry) => entry.id), scope: state?.library?.workspace ? 'project' : 'user' });
      break;
    default: break;
  }
});

let settingSaveTimer: number | undefined;
function postSettingFromControl(target: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): boolean {
  const data = target.dataset;
  if (target.hasAttribute('data-allow-all-commands')) {
    const checked = (target as HTMLInputElement).checked;
    const current = (state?.settings.allowedCommands || []).filter((item: string) => item !== '*');
    const next = checked ? ['*', ...current] : current;
    post({ type: 'updateSetting', key: 'allowedCommands', value: next });
    if (checked && !state?.settings.autoApprove.execute) {
      post({ type: 'updateSetting', key: 'autoApprove.execute', value: true });
    }
    return true;
  }
  if (data.routeRole && data.routeField) {
    const role = data.routeRole;
    const existing = { ...((state?.settings?.modelRouting?.roles && state.settings.modelRouting.roles[role]) || {}) };
    if (data.routeField === 'modelId') {
      if (target.value) existing.modelId = target.value;
      else delete existing.modelId;
    } else if (data.routeField === 'thinking') {
      if (target.value === 'on') existing.thinking = true;
      else if (target.value === 'off') existing.thinking = false;
      else delete existing.thinking;
    } else if (data.routeField === 'computeMode') {
      if (target.value) existing.computeMode = target.value;
      else delete existing.computeMode;
    }
    post({ type: 'setModelRouteRole', role, rule: existing });
    return true;
  }
  if (data.setting) {
    post({ type: 'updateSetting', key: data.setting, value: (target as HTMLInputElement).checked });
    return true;
  }
  if (data.settingNumber) {
    post({ type: 'updateSetting', key: data.settingNumber, value: Number(target.value) });
    return true;
  }
  if (data.settingSelect) {
    post({ type: 'updateSetting', key: data.settingSelect, value: target.value });
    return true;
  }
  if (data.settingText) {
    post({ type: 'updateSetting', key: data.settingText, value: target.value });
    return true;
  }
  if (data.settingList) {
    post({ type: 'updateSetting', key: data.settingList, value: target.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) });
    return true;
  }
  if (data.modeInstructions) {
    post({ type: 'updateSetting', key: 'modeInstructions', value: { ...(state?.settings.modeInstructions || {}), [data.modeInstructions]: target.value } });
    return true;
  }
  return false;
}

document.addEventListener('change', (event) => {
  const target = event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  if (target.id === 'thinking-toggle') {
    post({ type: 'setThinking', value: (target as HTMLInputElement).checked });
    return;
  }
  const data = target.dataset;
  if (data.formField) {
    formValues[data.formField] = target.value;
    return;
  }
  window.clearTimeout(settingSaveTimer);
  if (postSettingFromControl(target)) {
    return;
  }
  if (target.matches('[data-rotation]')) {
    post({ type: 'setRotation', strategy: target.value });
  }
});

document.addEventListener('input', (event) => {
  const target = event.target as HTMLInputElement;
  if (target.dataset.formField) {
    formValues[target.dataset.formField] = target.value;
    return;
  }
  if (target.dataset.settingList || target.dataset.settingText || target.dataset.settingNumber || target.dataset.modeInstructions) {
    window.clearTimeout(settingSaveTimer);
    settingSaveTimer = window.setTimeout(() => {
      postSettingFromControl(target);
    }, 350);
    return;
  }
  if (target.id === 'library-search') {
    libraryQuery = target.value;
    const caret = target.selectionStart;
    renderLibrary();
    const search = $<HTMLInputElement>('library-search');
    search.focus();
    if (caret !== null) search.setSelectionRange(caret, caret);
    return;
  }
  if (target.id === 'history-search') {
    historyQuery = target.value;
    const caret = target.selectionStart;
    renderHistory();
    const search = $<HTMLInputElement>('history-search');
    search.focus();
    if (caret !== null) search.setSelectionRange(caret, caret);
  }
});

input.addEventListener('input', () => {
  saveDraft();
  autoResize();
  updatePopups();
  if (state?.task?.busy) {
    renderComposer();
  }
});
input.addEventListener('click', updatePopups);

input.addEventListener('keydown', (event) => {
  if (isImeComposingEvent(event)) {
    return;
  }
  const popupItems = slashState?.items.length ? slashState : mentionState?.items.length ? mentionState : undefined;
  if (popupItems) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const length = popupItems.items.length;
      popupItems.index = (popupItems.index + (event.key === 'ArrowDown' ? 1 : -1) + length) % length;
      renderPopup();
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      if (slashState?.items.length) {
        const entry = slashState.items[slashState.index];
        const rest = input.value.replace(/^\/[\w.:-]*/, '').trim();
        slashState = undefined;
        applySlash(entry.value, rest);
        renderPopup();
      } else if (mentionState?.items.length) {
        insertMention(mentionState.items[mentionState.index].value);
      }
      return;
    }
    if (event.key === 'Escape') {
      slashState = undefined;
      mentionState = undefined;
      renderPopup();
      return;
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    send();
  }
});

document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === '.') {
    event.preventDefault();
    if (!state) return;
    const index = state.modes.findIndex((mode) => mode.slug === state!.mode);
    const next = state.modes[(index + (event.shiftKey ? -1 : 1) + state.modes.length) % state.modes.length];
    post({ type: 'setMode', mode: next.slug });
    showToast(`${next.name} mode`);
  }
  if (event.key === 'Escape' && contextInspectionReport !== undefined) {
    contextInspectionReport = undefined;
    renderContextModal();
    return;
  }
  if (event.key === 'Escape' && diagnosticsPreviewJson !== undefined) {
    diagnosticsPreviewJson = undefined;
    renderDiagnosticsModal();
    return;
  }
  if (event.key === 'Escape' && (modelMenuOpen || modeMenuOpen || computeMenuOpen)) {
    computeMenuOpen = false;
    modelMenuOpen = false;
    modeMenuOpen = false;
    renderComposer();
  }
});

function autoResize(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(240, Math.max(64, input.scrollHeight))}px`;
}

function saveDraft(): void {
  draft = input.value;
  vscode.setState({ draft });
}

function renderDiagnosticsModal(): void {
  const modal = $('diag-modal');
  if (diagnosticsPreviewJson === undefined) {
    modal.innerHTML = '';
    modal.classList.add('hidden');
    return;
  }
  modal.classList.remove('hidden');
  modal.innerHTML = `
    <div class="diag-dialog" role="dialog" aria-modal="true" aria-label="Diagnostics preview">
      <div class="diag-head">
        <b>Diagnostics preview</b>
        <span class="spacer"></span>
        <button class="icon-btn" data-action="diag-close" title="Close">${icons.x}</button>
      </div>
      <div class="muted small">No cookies, headers, prompts, code or terminal output. Review the bundle before copying.</div>
      <pre class="diag-preview"><code>${escapeHtml(diagnosticsPreviewJson)}</code></pre>
      <div class="diag-actions">
        <button class="btn ghost small" data-action="diag-close">Cancel</button>
        <button class="btn primary small" data-action="diag-copy">${icons.copy} Copy Diagnostics</button>
      </div>
    </div>`;
}

function renderContextModal(): void {
  const modal = $('context-modal');
  if (contextInspectionReport === undefined) {
    modal.innerHTML = '';
    modal.classList.add('hidden');
    return;
  }
  modal.classList.remove('hidden');
  if (contextInspectionReport === null) {
    modal.innerHTML = `
      <div class="diag-dialog ctx-dialog" role="dialog" aria-modal="true" aria-label="Context Inspector">
        <div class="diag-head">
          <b>Context Inspector</b>
          <span class="spacer"></span>
          <button class="icon-btn" data-action="ctx-close" title="Close">${icons.x}</button>
        </div>
        <div class="muted small">No active task to inspect. Start a task or open one from history.</div>
        <div class="diag-actions">
          <button class="btn primary small" data-action="ctx-close">Close</button>
        </div>
      </div>`;
    return;
  }
  const r = contextInspectionReport;
  const pct = Math.min(100, Math.round(r.usageRatio * 100));
  const thresholdPct = Math.min(100, Math.round((r.autoCompactThresholdChars / Math.max(1, r.maxPromptChars)) * 100));
  const wouldTrigger = r.autoCompactThresholdChars > 0 && r.totalChars >= r.autoCompactThresholdChars;
  const hasCompacted = r.compactedCharsSaved > 0 || r.items.some((item) => item.status === 'compacted');
  const itemsHtml = r.items
    .map((item) => {
      const included = item.status === 'included' || item.status === 'compacted';
      const stateBadge = item.status === 'excluded' || item.excluded
        ? '<span class="badge warn">excluded</span>'
        : item.status === 'compacted'
          ? '<span class="badge">compacted</span>'
          : item.status === 'included'
            ? '<span class="badge ok-badge">in request</span>'
            : '<span class="badge warn">over budget</span>';
      const actionBtn = item.canExclude
        ? `<button class="btn ${item.excluded ? 'secondary' : 'ghost'} small" data-ctx-toggle="${escapeHtml(item.id)}" data-ctx-excluded="${item.excluded ? '1' : '0'}">${item.excluded ? 'Include' : 'Exclude'}</button>`
        : '<span class="muted small">required</span>';
      const reasonLine = item.compactionDetail ? `${item.reason} · ${item.compactionDetail}` : item.reason;
      return `<div class="ctx-item ${included ? '' : 'ctx-excluded'}">
        <div class="ctx-item-head">
          <b class="ctx-item-title">${escapeHtml(item.label)}</b>
          ${stateBadge}
          ${item.layer === 'setup' && included ? '<span class="badge">setup</span>' : ''}
          <span class="muted small">${item.chars.toLocaleString('en-US')} chars</span>
          <span class="spacer"></span>
          ${actionBtn}
        </div>
        <div class="ctx-item-reason">${escapeHtml(reasonLine)}</div>
        ${item.preview ? `<pre class="ctx-item-preview"><code>${escapeHtml(item.preview)}</code></pre>` : ''}
      </div>`;
    })
    .join('');
  modal.innerHTML = `
    <div class="diag-dialog ctx-dialog" role="dialog" aria-modal="true" aria-label="Context Inspector">
      <div class="diag-head">
        <b>Context Inspector</b>
        <span class="badge">${r.items.length} blocks</span>
        ${hasCompacted ? '<span class="badge">auto-compact active</span>' : ''}
        ${r.excludedCount > 0 ? `<span class="badge warn">excluded: ${r.excludedCount}</span>` : ''}
        <span class="spacer"></span>
        <button class="icon-btn" data-action="ctx-close" title="Close">${icons.x}</button>
      </div>
      <div class="ctx-meter-wrap">
        <div class="ctx-meter-labels">
          <span>${r.setup ? 'Task message' : 'Sending'}: <b>${r.totalChars.toLocaleString('en-US')}</b> / ${r.maxPromptChars.toLocaleString('en-US')} chars (${pct}%)</span>
          ${r.setup ? `<span class="muted small">Setup of a new thread: ${r.setup.messages} message(s), ${r.setup.chars.toLocaleString('en-US')} chars, sent once before the task</span>` : ''}
          <span class="muted small">Auto-compact threshold: ${r.autoCompactThresholdChars.toLocaleString('en-US')} chars (${thresholdPct}%)${wouldTrigger ? ' · triggers on the next step' : ''}</span>
        </div>
        <div class="ctx-meter"><div class="ctx-meter-fill ${wouldTrigger ? 'warn' : ''}" style="width:${pct}%"></div></div>
      </div>
      <div class="ctx-list">${itemsHtml}</div>
      <div class="diag-actions">
        <button class="btn primary small" data-action="ctx-close">Done</button>
      </div>
    </div>`;
}

let toastTimer: number | undefined;
function showToast(text: string): void {
  let toast = document.getElementById('toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'toast';
    toast.className = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast!.classList.remove('show'), 2600);
}

function formatNumber(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}k` : String(value);
}

autoResize();
post({ type: 'ready' });
