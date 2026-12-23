import type { CompletionProvider } from '../agent/task';
import type { ThreadSetup } from '../agent/transport';
import type { ApiMessage, ModelSelection, TodoItem } from '../agent/types';
import { buildTranscriptSetup } from './contextLayers';
import { DEFAULT_MAX_PROMPT_CHARS, DEFAULT_THREAD_TOOL_RESULT_MAX_CHARS, truncateHead } from './messageBudget';

/**
 * Conversation compaction (`/compact` and threshold-based structured auto-compaction).
 *
 * When a long coding session approaches `maxPromptChars`, older turns are summarized into a
 * structured state block while preserving the system prompt and the last N steps untouched.
 */

export const COMPACT_INSTRUCTIONS = `You are compacting the transcript of a coding-agent session so the work can continue in a fresh context.
Write a dense, factual Markdown summary using these four structured headings:
## Modified files
- Every file created, modified, or deleted (exact workspace-relative paths and what changed).
## Verified hypotheses
- Files inspected, commands/tests executed, exit codes, and root causes confirmed or ruled out.
## Constraints
- User goal, explicit instructions, architectural constraints, denied actions, and safety boundaries.
## Todo status
- Completed items, in-progress step, and remaining items.

Do not invent anything. Do not call tools. Output only the summary.`;

export interface CompactOptions {
  provider: CompletionProvider;
  selection: ModelSelection;
  messages: ApiMessage[];
  /** Messages kept verbatim at the end (default 2: last tool result + last answer). */
  keepLast?: number;
  focus?: string;
  signal?: AbortSignal;
  maxTranscriptChars?: number;
  todos?: readonly TodoItem[];
  /** 4.6.0: size of one message for providers that send Perplexity chat messages (`supportsSetup`). */
  messageMax?: number;
  /** 4.6.0: false sends a transcript longer than one message shortened instead of in parts. */
  layers?: boolean;
}

export interface CompactionResult {
  before: number;
  after: number;
  summary: string;
  messages: ApiMessage[];
}

export interface StructuredCompactionSections {
  modifiedFiles: string[];
  verifiedHypotheses: string[];
  constraints: string[];
  todoStatus: string[];
}

export interface StructuredCompactionResult extends CompactionResult {
  sections: StructuredCompactionSections;
  compactedMessages: number;
  keptMessages: number;
  keptSteps: number;
}

export interface AutoCompactCheck {
  shouldCompact: boolean;
  estimatedChars: number;
  thresholdChars: number;
  thresholdRatio: number;
}

export function estimateMessagesChars(messages: readonly ApiMessage[]): number {
  return messages.reduce((sum, message) => sum + message.content.length + 32, 0);
}

/**
 * Checks whether the upcoming prompt exceeds `maxPromptChars * thresholdRatio`.
 * `thresholdRatio <= 0` disables auto-compaction.
 */
export function checkAutoCompactThreshold(params: {
  systemChars: number;
  messages: readonly ApiMessage[];
  maxPromptChars: number;
  thresholdRatio: number;
}): AutoCompactCheck {
  const ratio = Number.isFinite(params.thresholdRatio) ? params.thresholdRatio : 0.8;
  if (ratio <= 0 || params.maxPromptChars <= 0) {
    const estimatedChars = params.systemChars + estimateMessagesChars(params.messages);
    return {
      shouldCompact: false,
      estimatedChars,
      thresholdChars: params.maxPromptChars,
      thresholdRatio: ratio,
    };
  }
  const clampedRatio = Math.min(0.98, Math.max(0.3, ratio));
  const thresholdChars = Math.floor(params.maxPromptChars * clampedRatio);
  const estimatedChars = params.systemChars + estimateMessagesChars(params.messages);
  return {
    shouldCompact: estimatedChars >= thresholdChars,
    estimatedChars,
    thresholdChars,
    thresholdRatio: clampedRatio,
  };
}

/** 4.6.0: what the user asked for. Compaction keeps it word for word instead of a one-line digest. */
export interface UserRequests {
  task: string;
  /** Later messages, answers and feedback on a result, oldest first. */
  later: string[];
}

/** The most a stored user message has by default; anything longer is in a context document as well. */
const TASK_MAX_CHARS = DEFAULT_THREAD_TOOL_RESULT_MAX_CHARS;
const REQUEST_MAX_CHARS = 1_500;
const REQUESTS_MAX_CHARS = 6_000;
const CARRIED_BLOCKS = /<(original_task|user_request)>\r?\n([\s\S]*?)\r?\n<\/\1>(?:\r?\n)?/g;
/**
 * Only the start of a message counts: the agent writes these markers itself, while the same tags
 * further inside may come from a file or a web page and must not turn into a user request.
 */
const USER_TURN = /^(?:<user_message>|\[ask_followup_question\] Result:\n<answer>|\[attempt_completion\] Result:\nThe user has provided feedback on the results\.[^\n]*\n<feedback>)\n([\s\S]*?)\n<\/(?:user_message|answer|feedback)>/;

export function collectUserRequests(messages: readonly ApiMessage[]): UserRequests {
  const requests: UserRequests = { task: '', later: [] };
  const add = (raw: string) => {
    const text = raw.trim();
    if (!text) {
      return;
    }
    // Said twice, it counts where it was said last: "use tabs", "use spaces", "use tabs" ends with tabs.
    const earlier = requests.later.indexOf(text);
    if (earlier >= 0) {
      requests.later.splice(earlier, 1);
    }
    requests.later.push(text);
  };
  messages.forEach((message, index) => {
    if (message.role !== 'user') {
      return;
    }
    const content = message.content || '';
    if (content.startsWith('<compacted_context')) {
      for (const [, tag, text] of content.matchAll(CARRIED_BLOCKS)) {
        if (tag === 'original_task') {
          requests.task = requests.task || text.trim();
        } else {
          add(text);
        }
      }
      return;
    }
    if (index === 0) {
      requests.task = (/<task>\s*([\s\S]*?)\s*<\/task>/.exec(content)?.[1] ?? content).trim();
      return;
    }
    const turn = USER_TURN.exec(content);
    if (turn) {
      add(turn[1]);
    }
  });
  return requests;
}

function clipRequest(text: string, maxChars: number): string {
  const doc = /\.perplexicode\/context\/[\w./-]*\w/.exec(text)?.[0];
  return truncateHead(text, maxChars, () => `[... the rest of this message was left out of the summary${doc ? `; full text: ${doc}` : ''} ...]`);
}

/** The user's text must not open or close the blocks it is stored in. */
function neutralizeBlocks(text: string): string {
  return text.replace(/<(?=\/?(?:original_task|user_request|compacted_context)\b)/gi, '&lt;');
}

export function renderUserRequests(requests: UserRequests, maxChars: number): string {
  const later = requests.later.map((request) => `<user_request>\n${clipRequest(neutralizeBlocks(request), REQUEST_MAX_CHARS)}\n</user_request>`);
  const blocks: string[] = [];
  if (requests.task) {
    // Later requests take what they need, the task gets the rest and never less than two thirds.
    const laterChars = later.length > 0 ? Math.min(REQUESTS_MAX_CHARS, later.reduce((sum, block) => sum + block.length + 1, 0)) + 80 : 0;
    const share = Math.floor(maxChars * (later.length > 0 ? 0.65 : 1));
    const room = Math.min(TASK_MAX_CHARS, Math.max(share, maxChars - laterChars) - 40);
    blocks.push(`<original_task>\n${clipRequest(neutralizeBlocks(requests.task), Math.max(400, room))}\n</original_task>`);
  }
  let room = Math.min(REQUESTS_MAX_CHARS, maxChars - (blocks[0]?.length || 0) - 80);
  const kept: string[] = [];
  // The newest requests matter most.
  for (const block of [...later].reverse()) {
    if (block.length + 1 > room) {
      break;
    }
    kept.unshift(block);
    room -= block.length + 1;
  }
  const missing = later.length - kept.length;
  if (missing > 0) {
    blocks.push(`[${missing} earlier user request(s) left out for lack of room]`);
  }
  return [...blocks, ...kept].join('\n');
}

function clipLine(text: string, maxLen = 180): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) {
    return oneLine;
  }
  return `${oneLine.slice(0, Math.max(20, maxLen - 3)).trimEnd()}...`;
}

function extractModifiedPathKey(item: string): string {
  // Preserve Windows drive letters like `C:\Users\dev\app.ts: modified` instead of splitting at `C:`.
  const sepIdx = item.indexOf(': ');
  const rawPath = (sepIdx > 0 ? item.slice(0, sepIdx) : item).trim();
  return rawPath.replace(/\\/g, '/');
}

function extractStructuredSections(
  headMessages: readonly ApiMessage[],
  todos?: readonly TodoItem[]
): StructuredCompactionSections {
  const modifiedMap = new Map<string, string>();
  const hypotheses: string[] = [];
  const seenHypotheses = new Set<string>();
  const constraints: string[] = [];
  const seenConstraints = new Set<string>();

  const addHypothesis = (line: string) => {
    const cleaned = clipLine(line, 190);
    if (cleaned && !seenHypotheses.has(cleaned) && hypotheses.length < 18) {
      seenHypotheses.add(cleaned);
      hypotheses.push(cleaned);
    }
  };

  const addConstraint = (line: string) => {
    const cleaned = clipLine(line, 190);
    if (cleaned && !seenConstraints.has(cleaned) && constraints.length < 12) {
      seenConstraints.add(cleaned);
      constraints.push(cleaned);
    }
  };

  for (let idx = 0; idx < headMessages.length; idx += 1) {
    const msg = headMessages[idx];
    // The user's own words are carried by renderUserRequests; headings inside them are not sections.
    const content = (msg.content || '').includes('<compacted_context') ? msg.content.replace(CARRIED_BLOCKS, '') : msg.content || '';

    // Carry forward facts from any earlier compacted_context block
    if (content.includes('<compacted_context')) {
      const prevModified = /## (?:Modified files|Изменённые файлы)\r?\n([\s\S]*?)(?=\r?\n## |\r?\n<\/compacted_context>|$)/.exec(content);
      if (prevModified) {
        for (const raw of prevModified[1].split(/\r?\n/)) {
          const item = raw.replace(/^-\s*/, '').trim();
          if (item && item !== '(no modified files)' && item !== '(нет изменённых файлов)') {
            const pathKey = extractModifiedPathKey(item);
            modifiedMap.set(pathKey, item);
          }
        }
      }
      const prevHyp = /## (?:Verified hypotheses|Проверенные гипотезы)\r?\n([\s\S]*?)(?=\r?\n## |\r?\n<\/compacted_context>|$)/.exec(content);
      if (prevHyp) {
        for (const raw of prevHyp[1].split(/\r?\n/)) {
          const item = raw.replace(/^-\s*/, '').trim();
          if (item && item !== '(no verified hypotheses)' && item !== '(нет проверенных гипотез)') {
            addHypothesis(item);
          }
        }
      }
      const prevCon = /## (?:Constraints|Ограничения)\r?\n([\s\S]*?)(?=\r?\n## |\r?\n<\/compacted_context>|$)/.exec(content);
      if (prevCon) {
        for (const raw of prevCon[1].split(/\r?\n/)) {
          const item = raw.replace(/^-\s*/, '').trim();
          if (item && item !== '(no explicit constraints recorded)' && item !== '(явных ограничений не зафиксировано)') {
            addConstraint(item);
          }
        }
      }
      continue;
    }

    if (msg.role === 'assistant') {
      // Detect edit tool calls
      const editToolRegex = /<(write_to_file|apply_diff|search_and_replace|insert_content|delete_file)>\s*[\s\S]*?<path>([^<]+)<\/path>/g;
      let editMatch: RegExpExecArray | null;
      while ((editMatch = editToolRegex.exec(content)) !== null) {
        const toolName = editMatch[1];
        const filePath = editMatch[2].trim().replace(/\\/g, '/');
        if (filePath && !modifiedMap.has(filePath)) {
          modifiedMap.set(filePath, `${filePath}: ${toolName}`);
        }
      }

      // Detect read/search/command hypotheses
      const readRegex = /<read_file>\s*[\s\S]*?<path>([^<]+)<\/path>/g;
      let readMatch: RegExpExecArray | null;
      while ((readMatch = readRegex.exec(content)) !== null) {
        addHypothesis(`Read file ${readMatch[1].trim()}`);
      }
      const searchRegex = /<search_files>\s*[\s\S]*?<regex>([^<]+)<\/regex>/g;
      let searchMatch: RegExpExecArray | null;
      while ((searchMatch = searchRegex.exec(content)) !== null) {
        addHypothesis(`Searched for /${clipLine(searchMatch[1], 60)}/`);
      }
    }

    if (msg.role === 'user') {
      // Successful file edit results with diff stats
      const appliedRegex = /The (new file was created|changes were applied) successfully:\s*([^\s(]+)\s*(\([^)]+\))?/g;
      let appMatch: RegExpExecArray | null;
      while ((appMatch = appliedRegex.exec(content)) !== null) {
        const kind = appMatch[1] === 'new file was created' ? 'created' : 'modified';
        const filePath = appMatch[2].trim().replace(/\\/g, '/');
        const stats = appMatch[3] ? ` ${appMatch[3]}` : '';
        modifiedMap.set(filePath, `${filePath}: ${kind}${stats}`);
      }

      // Command execution outcomes
      const cmdResultRegex = /\[execute_command for '([^']+)'\]\s*Result:\s*([\s\S]*?)(?=\n\n\[|$)/g;
      let cmdMatch: RegExpExecArray | null;
      while ((cmdMatch = cmdResultRegex.exec(content)) !== null) {
        const cmd = clipLine(cmdMatch[1], 80);
        const exitMatch = /Exit code:\s*(-?\d+|null)/i.exec(cmdMatch[2]);
        const exitInfo = exitMatch ? ` (exit ${exitMatch[1]})` : '';
        addHypothesis(`Command \`${cmd}\`${exitInfo}: ${clipLine(cmdMatch[2], 90)}`);
      }

      // Post-edit diagnostics
      if (content.includes('New problems detected after saving the file:')) {
        const diagSnippet = content.split('New problems detected after saving the file:')[1] || '';
        addHypothesis(`Diagnostics after edit: ${clipLine(diagSnippet, 120)}`);
      }

      // Explicit feedback, denials, or rule blocks
      const feedbackMatch = /<feedback>\s*([\s\S]*?)\s*<\/feedback>/.exec(content);
      if (feedbackMatch) {
        addConstraint(`User clarification: ${feedbackMatch[1]}`);
      }
      if (/Permission rule|denied this action|requires explicit confirmation|blocked by SSRF/i.test(content)) {
        addConstraint(`Safety constraint: ${clipLine(content, 150)}`);
      }
    }
  }

  let todoLines: string[] = [];
  if (todos && todos.length > 0) {
    todoLines = todos.map((item) => {
      const mark = item.status === 'completed' ? '[x]' : item.status === 'in_progress' ? '[-]' : '[ ]';
      return `${mark} ${clipLine(item.text, 140)}`;
    });
  } else {
    // Fallback: inspect last <update_todo_list> in compacted messages
    for (let i = headMessages.length - 1; i >= 0; i -= 1) {
      const todoMatch = /<todos>\s*([\s\S]*?)\s*<\/todos>/.exec(headMessages[i].content);
      if (todoMatch) {
        todoLines = todoMatch[1]
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 15);
        break;
      }
    }
  }

  return {
    modifiedFiles: [...modifiedMap.values()],
    verifiedHypotheses: hypotheses,
    constraints,
    todoStatus: todoLines,
  };
}

export function formatStructuredCompactionSummary(sections: StructuredCompactionSections, maxChars = 6000): string {
  const renderList = (items: string[], emptyLabel: string) =>
    items.length > 0 ? items.map((item) => `- ${item}`).join('\n') : `- ${emptyLabel}`;

  const raw = [
    '## Modified files',
    renderList(sections.modifiedFiles, '(no modified files)'),
    '',
    '## Verified hypotheses',
    renderList(sections.verifiedHypotheses, '(no verified hypotheses)'),
    '',
    '## Constraints',
    renderList(sections.constraints, '(no explicit constraints recorded)'),
    '',
    '## Todo status',
    renderList(sections.todoStatus, '(todo list is empty)'),
  ].join('\n');

  if (raw.length <= maxChars) {
    return raw;
  }
  return `${raw.slice(0, Math.max(200, maxChars - 32)).trimEnd()}\n... [summary truncated]`;
}

const ACKNOWLEDGEMENT = 'Understood. Continuing the work from the structured context summary.';

/**
 * F13: Deterministic structured auto-compaction triggered when prompt approaches `maxPromptChars`.
 * - System prompt is external and NEVER modified.
 * - The last `keepSteps` steps (each step = 1 assistant turn + 1 user/tool turn, i.e. `2 * keepSteps`
 *   messages when available) are preserved verbatim without touching a single character.
 * - Older turns are replaced by the user's task and requests (4.6.0) and a structured summary with
 *   4 sections: Modified files, Verified hypotheses, Constraints, Todo status.
 */
export function structuredAutoCompact(params: {
  messages: ApiMessage[];
  todos?: readonly TodoItem[];
  keepSteps?: number;
  maxSummaryChars?: number;
  /** 4.6.0: room for the whole replacement (task, requests, summary). Unlimited parts by default. */
  maxEnvelopeChars?: number;
  /** 4.6.0: room for the whole transcript; what the kept steps leave free is added to the replacement. */
  maxTotalChars?: number;
}): StructuredCompactionResult {
  const { messages, todos } = params;
  const keepSteps = Math.max(1, Math.floor(params.keepSteps ?? 4));
  const before = messages.reduce((sum, m) => sum + m.content.length, 0);

  // Determine untouched tail: keep last N steps (2 * keepSteps messages, or 2 * keepSteps - 1)
  const desiredTailMessages = keepSteps * 2;
  if (messages.length <= desiredTailMessages + 1) {
    const emptySections = extractStructuredSections([], todos);
    return {
      before,
      after: before,
      summary: '',
      messages: [...messages],
      sections: emptySections,
      compactedMessages: 0,
      keptMessages: messages.length,
      keptSteps: keepSteps,
    };
  }

  let tailStart = messages.length - desiredTailMessages;
  if (tailStart < 1) {
    tailStart = 1;
  }

  const head = messages.slice(0, tailStart);
  const untouchedTail = messages.slice(tailStart);

  const sections = extractStructuredSections(head, todos);
  const maxSummary = params.maxSummaryChars ?? 6000;
  const acknowledged = untouchedTail[0]?.role === 'user';
  const freeChars = (params.maxTotalChars ?? 0) - estimateMessagesChars(untouchedTail) - 32 - (acknowledged ? ACKNOWLEDGEMENT.length + 32 : 0);
  const room = Math.max(1_500, Math.max(params.maxEnvelopeChars ?? TASK_MAX_CHARS + REQUESTS_MAX_CHARS + maxSummary + 300, freeChars) - 140);
  // The user's words get everything the summary does not need.
  const wanted = formatStructuredCompactionSummary(sections, maxSummary).length;
  const requests = renderUserRequests(collectUserRequests(head), Math.max(Math.floor(room * 0.6), room - wanted));
  const summary = formatStructuredCompactionSummary(sections, Math.min(maxSummary, Math.max(600, room - requests.length)));
  const compactedEnvelope = [
    `<compacted_context mode="auto" compacted_messages="${head.length}" kept_steps="${keepSteps}">`,
    ...(requests ? [requests] : []),
    summary,
    '</compacted_context>',
  ].join('\n');

  const now = Date.now();
  const prefix: ApiMessage[] = acknowledged
    ? [
      { role: 'user', content: compactedEnvelope, ts: now },
      { role: 'assistant', content: ACKNOWLEDGEMENT, ts: now },
    ]
    : [{ role: 'user', content: compactedEnvelope, ts: now }];

  const compacted: ApiMessage[] = [...prefix, ...untouchedTail];
  const after = compacted.reduce((sum, m) => sum + m.content.length, 0);

  return {
    before,
    after,
    summary,
    messages: compacted,
    sections,
    compactedMessages: head.length,
    keptMessages: untouchedTail.length,
    keptSteps: keepSteps,
  };
}

/** Keeps the beginning (the task) and the end (the current state) of a transcript. */
function shortenTranscript(transcript: string, limit: number): string {
  if (transcript.length <= limit) {
    return transcript;
  }
  const room = Math.max(1_000, limit - 60);
  return `${transcript.slice(0, Math.floor(room * 0.3))}\n\n[... ${transcript.length - room} characters omitted ...]\n\n${transcript.slice(-Math.floor(room * 0.7))}`;
}

export async function compactMessages(options: CompactOptions): Promise<{
  messages: ApiMessage[];
  summary: string;
  before: number;
  after: number;
}> {
  const keep = Math.max(0, options.keepLast ?? 2);
  const head = options.messages.slice(0, Math.max(0, options.messages.length - keep));
  const tail = options.messages.slice(head.length);
  if (head.length === 0) {
    return {
      messages: options.messages,
      summary: '',
      before: options.messages.length,
      after: options.messages.length,
    };
  }
  const limit = options.maxTranscriptChars ?? 120_000;
  let transcript = head
    .map((message) => `[${message.role === 'user' ? 'USER' : 'ASSISTANT'}]\n${message.content}`)
    .join('\n\n');
  transcript = shortenTranscript(transcript, limit);
  const instructions = `${COMPACT_INSTRUCTIONS}${options.focus ? `\nFocus especially on: ${options.focus}` : ''}`;
  const prompt = (body: string) => `${instructions}\n\n====\n\nTRANSCRIPT\n\n${body}\n\n====\n\nWrite the summary now.`;
  // 4.6.0: a Perplexity message holds ~40 000 chars, so a long transcript lost its end — and the
  // instruction to summarize it. It now goes out in parts; one shortened message is the fallback.
  const messageMax = options.provider.supportsSetup ? Math.max(6_000, options.messageMax ?? DEFAULT_MAX_PROMPT_CHARS) : Number.POSITIVE_INFINITY;
  const tooLong = prompt(transcript).length > messageMax;
  const setup: ThreadSetup | undefined = tooLong && options.layers !== false
    ? {
        messages: buildTranscriptSetup(transcript, messageMax),
        workPrompt: `${instructions}\n\nThe transcript is in the messages above. Write the summary now.`,
      }
    : undefined;
  const controller = new AbortController();
  options.signal?.addEventListener('abort', () => controller.abort(), { once: true });
  const result = await options.provider.complete({
    fullPrompt: tooLong ? prompt(shortenTranscript(transcript, messageMax - prompt('').length)) : prompt(transcript),
    setup,
    baseModelId: options.selection.baseModelId,
    thinking: false,
    webSearch: false,
    signal: controller.signal,
  });
  const summary = result.text.replace(/<thinking>[\s\S]*?<\/thinking>/g, '').trim();
  if (!summary) {
    throw new Error('The model returned an empty summary; the transcript was not changed.');
  }
  const now = Date.now();
  const requests = renderUserRequests(collectUserRequests(head), TASK_MAX_CHARS + 2_000);
  const messages: ApiMessage[] = [
    { role: 'user', content: `<compacted_context>\n${requests ? `${requests}\n` : ''}The earlier part of this session was compacted. Summary:\n\n${summary}\n</compacted_context>`, ts: now },
    { role: 'assistant', content: 'Understood. I will continue from this summary and re-read files before editing them.', ts: now },
    ...tail,
  ];
  if (messages[messages.length - 1].role !== 'user') {
    messages.push({ role: 'user', content: '[Context was compacted. Continue the task.]', ts: now });
  }
  return { messages, summary, before: options.messages.length, after: messages.length };
}
