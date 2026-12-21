/**
 * 4.5.1: Perplexity chat message budget.
 *
 * A Perplexity chat message (`query_str`) is accepted only up to ~40 000 characters; anything
 * longer is cut by the platform, usually at the end — exactly where the latest tool result and the
 * "write your next message" instruction live. `maxPromptChars` (60 000 before 4.5.1) was therefore
 * a number the backend never honoured.
 *
 * Every outgoing message — first message of a thread, self-contained resend and thread follow-up —
 * now fits `messageCharLimit` minus a small reserve. Content that does not fit is not cut in the
 * middle any more: it is cut at a line boundary from the head and replaced by a pointer that tells
 * the model which file and which `start_line` to read next (see contextDocuments.ts).
 */

/** Observed hard limit of one Perplexity chat message, in characters. */
export const PERPLEXITY_MESSAGE_CHAR_LIMIT = 40_000;
/** Kept free for the follow-up reminder, Project-mode note and Perplexity's own wrapping. */
export const MESSAGE_LIMIT_RESERVE = 1_500;
/** Default size of one tool result / read_file page kept in the conversation. */
export const DEFAULT_TOOL_RESULT_MAX_CHARS = 8_000;
/** Default inline budget for AGENTS.md, CLAUDE.md, .kilocode/rules and custom instructions. */
export const DEFAULT_RULES_INLINE_MAX_CHARS = 6_000;
/** Default maxPromptChars since 4.5.1 (was 60 000). */
export const DEFAULT_MAX_PROMPT_CHARS = PERPLEXITY_MESSAGE_CHAR_LIMIT - MESSAGE_LIMIT_RESERVE;
/**
 * 4.5.2: how much content one Perplexity thread carries before the agent starts a new one.
 * Counted as everything sent into the thread plus every reply. Below it the thread is continued
 * with follow-ups (no auto-compaction, no new thread on model or mode switches); at the limit the
 * transcript is compacted into a summary and the task continues in a fresh thread.
 */
export const DEFAULT_THREAD_CONTEXT_CHARS = 200_000;
/** 4.5.2: requests (messages) one Perplexity thread takes before the task moves to a new one. */
export const DEFAULT_THREAD_MAX_MESSAGES = 100;

export interface MessageBudgetSettings {
  maxPromptChars: number;
  messageCharLimit?: number;
  toolResultMaxChars?: number;
  rulesInlineMaxChars?: number;
  repoMapMaxChars?: number;
  threadContextChars?: number;
  threadMaxMessages?: number;
}

export interface ResolvedMessageBudget {
  /** Hard ceiling for any single outgoing message. */
  messageLimit: number;
  /** Budget used to assemble the self-contained prompt (≤ messageLimit − reserve). */
  promptBudget: number;
  /** One tool result or one read_file page. */
  toolResultMax: number;
  /** Rules / instructions kept inline in the system prompt. */
  rulesInlineMax: number;
  /** Repository map kept in the system prompt. */
  repoMapMax: number;
  /** Content one Perplexity thread may accumulate before a new thread is started (4.5.2). */
  threadContextChars: number;
  /** Requests one Perplexity thread may take before a new thread is started (4.5.2). */
  threadMaxMessages: number;
}

function finite(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveMessageBudget(settings: MessageBudgetSettings): ResolvedMessageBudget {
  const messageLimit = Math.max(8_000, Math.min(400_000, Math.floor(finite(settings.messageCharLimit, PERPLEXITY_MESSAGE_CHAR_LIMIT))));
  const ceiling = messageLimit - MESSAGE_LIMIT_RESERVE;
  const promptBudget = Math.max(6_000, Math.min(ceiling, Math.floor(finite(settings.maxPromptChars, DEFAULT_MAX_PROMPT_CHARS))));
  // Shares of one message (38 500 chars by default):
  //   system prompt ≤ 55% (base 8–17k + rules ≤ 15% + repo map ≤ 12% + MCP), transcript ≥ 45%,
  //   one tool result / read_file page ≤ 20% so the task and the last two steps always fit.
  const toolResultMax = Math.max(2_000, Math.min(Math.floor(promptBudget * 0.2), Math.floor(finite(settings.toolResultMaxChars, DEFAULT_TOOL_RESULT_MAX_CHARS))));
  const rulesInlineMax = Math.max(1_000, Math.min(Math.floor(promptBudget * 0.15), Math.floor(finite(settings.rulesInlineMaxChars, DEFAULT_RULES_INLINE_MAX_CHARS))));
  const repoMapMax = Math.max(500, Math.min(Math.floor(promptBudget * 0.12), Math.floor(finite(settings.repoMapMaxChars, 6_000))));
  const threadContextChars = Math.max(messageLimit, Math.min(2_000_000, Math.floor(finite(settings.threadContextChars, DEFAULT_THREAD_CONTEXT_CHARS))));
  const threadMaxMessages = Math.max(2, Math.min(1_000, Math.floor(finite(settings.threadMaxMessages, DEFAULT_THREAD_MAX_MESSAGES))));
  return { messageLimit, promptBudget, toolResultMax, rulesInlineMax, repoMapMax, threadContextChars, threadMaxMessages };
}

/** Returns a copy of the settings whose maxPromptChars never exceeds what one message can carry. */
export function withMessageBudget<T extends MessageBudgetSettings>(settings: T): T {
  const budget = resolveMessageBudget(settings);
  if (settings.maxPromptChars === budget.promptBudget) {
    return settings;
  }
  return { ...settings, maxPromptChars: budget.promptBudget };
}

export interface HeadCut {
  text: string;
  truncated: boolean;
  /** 1-based number of the last line fully kept (0 when even the first line was cut). */
  lastLine: number;
  totalLines: number;
}

/**
 * Keeps the head of `text` up to `maxChars`, cut at a line boundary. Unlike truncateMiddle it never
 * drops content between two kept parts, so the reader always knows where to continue.
 */
export function cutHead(text: string, maxChars: number): HeadCut {
  const lines = text.split('\n');
  const totalLines = lines.length;
  if (text.length <= maxChars) {
    return { text, truncated: false, lastLine: totalLines, totalLines };
  }
  const limit = Math.max(0, maxChars);
  let used = 0;
  let kept = 0;
  for (; kept < lines.length; kept += 1) {
    const add = lines[kept].length + (kept > 0 ? 1 : 0);
    if (used + add > limit) {
      break;
    }
    used += add;
  }
  if (kept === 0) {
    // One huge line (minified code, JSON): keep a raw prefix of it.
    return { text: text.slice(0, limit), truncated: true, lastLine: 0, totalLines };
  }
  return { text: lines.slice(0, kept).join('\n'), truncated: true, lastLine: kept, totalLines };
}

/** Head cut with an explicit continuation note appended. The result never exceeds maxChars. */
export function truncateHead(text: string, maxChars: number, note: (cut: HeadCut) => string): string {
  if (text.length <= maxChars) {
    return text;
  }
  const probe = note({ text: '', truncated: true, lastLine: 0, totalLines: text.split('\n').length });
  const cut = cutHead(text, Math.max(200, maxChars - probe.length - 40));
  const suffix = note(cut);
  return `${cut.text}\n\n${suffix}`;
}

/**
 * Last line of defence before a message leaves the machine. Keeps the head (system prompt, task)
 * and the tail (latest tool result and the "respond now" instruction), drops what is between and
 * says so. With a correctly sized prompt this never triggers; it exists so the platform never cuts
 * the tail silently.
 */
export function enforceMessageLimit(prompt: string, limit: number): { prompt: string; cut: number } {
  if (prompt.length <= limit) {
    return { prompt, cut: 0 };
  }
  const marker = (n: number) => `\n\n[... ${n} characters removed to fit the ${limit}-character Perplexity message limit. Re-read files with read_file (start_line/end_line) if you need them ...]\n\n`;
  const probe = marker(prompt.length).length;
  const room = Math.max(0, limit - probe);
  const tailSize = Math.floor(room * 0.45);
  const headSize = room - tailSize;
  const removed = prompt.length - headSize - tailSize;
  return {
    prompt: `${prompt.slice(0, headSize)}${marker(removed)}${prompt.slice(prompt.length - tailSize)}`,
    cut: removed,
  };
}
