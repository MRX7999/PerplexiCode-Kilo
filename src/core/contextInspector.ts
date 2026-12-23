import { truncateMiddle } from '../agent/prompts';
import { HeadCut, truncateHead } from './messageBudget';
import { ApiMessage } from '../agent/types';
import { scrubSecretsFromText } from './diagnostics';

export type ContextItemCategory =
  | 'system'
  | 'rules'
  | 'mcp'
  | 'repo_map'
  | 'compacted'
  | 'message'
  | 'tool_result';

export type ContextItemStatus = 'included' | 'compacted' | 'omitted' | 'excluded';

export interface ContextInspectionItem {
  id: string;
  category: ContextItemCategory;
  label: string;
  chars: number;
  originalChars: number;
  status: ContextItemStatus;
  reason: string;
  compactionDetail?: string;
  canExclude: boolean;
  excluded: boolean;
  preview: string;
  /** 4.6.0: `setup` items open the thread in messages of their own; the rest share the task message. */
  layer?: 'setup' | 'task';
}

export interface ContextInspectionReport {
  /** Size of the task message (of the whole prompt when everything goes out in one message). */
  totalChars: number;
  maxPromptChars: number;
  usageRatio: number;
  autoCompactThresholdRatio: number;
  autoCompactThresholdChars: number;
  compactedCharsSaved: number;
  excludedCount: number;
  items: ContextInspectionItem[];
  /** 4.6.0: messages that open a new thread before the task (harness, rules, map). */
  setup?: { messages: number; chars: number };
}

/** 4.6.0: what already went into setup messages, so the task message does not repeat it. */
export interface SetupLayer {
  /** First lines of the task message; they point at the setup. */
  preamble: string;
  messages: number;
  chars: number;
  repoMapIncluded: boolean;
}

export interface PromptAssemblyInputs {
  baseSystemPrompt: string;
  /** True when `baseSystemPrompt` already embeds non-excluded `rulesBlock` and `mcpSection`. */
  systemIncludesRulesAndMcp?: boolean;
  rulesBlock?: string;
  mcpSection?: string;
  repoMapBlock?: string;
  repoMapReason?: string;
  repoMapOmittedFiles?: number;
  messages: readonly ApiMessage[];
  maxPromptChars: number;
  autoCompactThresholdRatio?: number;
  autoCompactKeepSteps?: number;
  excludedIds?: ReadonlySet<string>;
  lastCompactionStats?: { before: number; after: number; compactedMessages: number };
  /** 4.6.0: set when the service files travel in setup messages; the prompt is then the task message. */
  setupLayer?: SetupLayer;
}

function safePreview(text: string, maxLen = 140): string {
  const scrubbed = scrubSecretsFromText(text || '').replace(/\s+/g, ' ').trim();
  if (scrubbed.length <= maxLen) {
    return scrubbed;
  }
  return `${scrubbed.slice(0, Math.max(20, maxLen - 3)).trimEnd()}...`;
}

function describeMessageLabelAndReason(
  msg: ApiMessage,
  index: number,
  totalMessages: number,
  keepSteps: number
): { category: ContextItemCategory; label: string; reason: string; canExclude: boolean } {
  const content = msg.content || '';
  if (content.includes('<compacted_context')) {
    return {
      category: 'compacted',
      label: `Compacted history summary (#${index})`,
      reason: 'Structured summary of earlier steps (modified files, hypotheses, constraints, todo)',
      canExclude: true,
    };
  }

  if (index === 0) {
    return {
      category: 'message',
      label: 'Original task (#0)',
      reason: 'Task statement and starting context of the working directory',
      canExclude: false,
    };
  }

  const isRecentTail = index >= Math.max(1, totalMessages - keepSteps * 2);
  const isVeryLastUserTurn = index === totalMessages - 1 && msg.role === 'user';

  const toolResultMatch = /\[([a-z_]+)(?:\s+for\s+'([^']+)')?\]\s*Result:/i.exec(content);
  if (toolResultMatch) {
    const toolName = toolResultMatch[1];
    const target = toolResultMatch[2] ? ` (${toolResultMatch[2]})` : '';
    return {
      category: 'tool_result',
      label: `${toolName} result${target} (#${index})`,
      reason: isVeryLastUserTurn
        ? 'Latest tool result for the next step'
        : isRecentTail
          ? `Within the last ${keepSteps} steps (never auto-compacted)`
          : 'Earlier tool result inside the context window',
      canExclude: !isVeryLastUserTurn,
    };
  }

  if (msg.role === 'assistant') {
    const toolCallMatch = /<(read_file|write_to_file|apply_diff|search_and_replace|execute_command|search_files|list_files|attempt_completion|ask_followup_question|web_fetch|use_mcp_tool)\b/.exec(content);
    const callHint = toolCallMatch ? `: ${toolCallMatch[1]}` : '';
    return {
      category: 'message',
      label: `Agent reply${callHint} (#${index})`,
      reason: isRecentTail
        ? `Within the last ${keepSteps} steps (kept verbatim)`
        : 'Earlier agent reasoning and tool call',
      canExclude: true,
    };
  }

  return {
    category: 'message',
    label: `User message (#${index})`,
    reason: isVeryLastUserTurn
      ? 'Current user request to the model'
      : 'User clarification during the conversation',
    canExclude: !isVeryLastUserTurn,
  };
}

const CONVERSATION_HEADER = '==================== CONVERSATION ====================';
const RESPONSE_HEADER = '==================== NEXT ASSISTANT RESPONSE ====================';
const CLOSING_INSTRUCTION = 'Respond now as the coding agent. Remember: emit plain Markdown explanation (optional) followed by AT MOST ONE XML tool call (`read_file`, `write_to_file`, `apply_diff`, `search_and_replace`, `insert_content`, `list_files`, `glob_files`, `search_files`, `list_code_definition_names`, `lsp`, `execute_command`, `web_fetch`, `find_skill`, `install_skill`, `ask_followup_question`, `attempt_completion`, `update_todo_list`, `switch_mode`, `new_task`, `use_mcp_tool`, `access_mcp_resource`, `list_mcp_resources`). Wait for the tool result in the next turn before continuing.';
/** Text around the transcript, including the note about omitted messages. */
export const PROMPT_FRAME_CHARS = CONVERSATION_HEADER.length + RESPONSE_HEADER.length + CLOSING_INSTRUCTION.length + 110;
/** Speaker line and separator of one transcript turn. */
const TURN_FRAME_CHARS = 30;

/**
 * Assembles the exact full prompt for the next LLM turn AND produces the Context Inspector report
 * explaining what goes into the prompt, why, what was compacted/truncated, and what can be excluded.
 */
export function assembleAndInspectPrompt(inputs: PromptAssemblyInputs): {
  fullPrompt: string;
  systemPrompt: string;
  report: ContextInspectionReport;
  /** 4.6.0: the harness, rules, MCP list or map had to be shortened to fit next to the task. */
  systemTrimmed: boolean;
  /** 4.6.0: messages were shortened or left out to fit. */
  transcriptCut: boolean;
} {
  const setupLayer = inputs.setupLayer;
  const serviceLayer = setupLayer ? { layer: 'setup' as const } : {};
  const excludedIds = inputs.excludedIds || new Set<string>();
  const maxPromptChars = Math.max(2000, inputs.maxPromptChars);
  const keepSteps = Math.max(1, inputs.autoCompactKeepSteps ?? 4);
  const thresholdRatio = inputs.autoCompactThresholdRatio ?? 0.8;
  const thresholdChars = thresholdRatio > 0
    ? Math.floor(maxPromptChars * Math.min(0.98, Math.max(0.3, thresholdRatio)))
    : maxPromptChars;

  const items: ContextInspectionItem[] = [];
  let compactedCharsSaved = 0;

  // 1. Base system prompt (never excludable)
  const embeddedRulesLen = inputs.systemIncludesRulesAndMcp && inputs.rulesBlock && !excludedIds.has('rules')
    ? inputs.rulesBlock.length
    : 0;
  const embeddedMcpLen = inputs.systemIncludesRulesAndMcp && inputs.mcpSection && !excludedIds.has('mcp')
    ? inputs.mcpSection.length
    : 0;
  const pureBaseLen = Math.max(0, inputs.baseSystemPrompt.length - embeddedRulesLen - embeddedMcpLen);

  const systemParts: string[] = [setupLayer ? setupLayer.preamble : inputs.baseSystemPrompt];
  items.push({
    id: 'system_base',
    category: 'system',
    label: 'System prompt and tool schemas',
    chars: pureBaseLen,
    originalChars: pureBaseLen,
    status: 'included',
    reason: 'Defines the mode role, XML tool format and safety rules (required)',
    canExclude: false,
    excluded: false,
    preview: safePreview(inputs.baseSystemPrompt),
    ...serviceLayer,
  });

  // 2. Workspace / user rules
  if (inputs.rulesBlock && inputs.rulesBlock.trim()) {
    const rawLen = inputs.rulesBlock.length;
    const isExcluded = excludedIds.has('rules');
    if (!isExcluded && !inputs.systemIncludesRulesAndMcp) {
      systemParts.push(inputs.rulesBlock);
    }
    items.push({
      id: 'rules',
      category: 'rules',
      label: 'Project rules and instructions (CLAUDE.md / rules)',
      chars: isExcluded ? 0 : rawLen,
      originalChars: rawLen,
      status: isExcluded ? 'excluded' : 'included',
      reason: isExcluded
        ? 'Excluded by you in the Context Inspector'
        : 'Local repository rules, skills and custom instructions',
      canExclude: true,
      excluded: isExcluded,
      preview: safePreview(inputs.rulesBlock),
      ...serviceLayer,
    });
  }

  // 3. MCP section
  if (inputs.mcpSection && inputs.mcpSection.trim()) {
    const rawLen = inputs.mcpSection.length;
    const isExcluded = excludedIds.has('mcp');
    if (!isExcluded && !inputs.systemIncludesRulesAndMcp) {
      systemParts.push(inputs.mcpSection);
    }
    items.push({
      id: 'mcp',
      category: 'mcp',
      label: 'MCP tools and resources',
      chars: isExcluded ? 0 : rawLen,
      originalChars: rawLen,
      status: isExcluded ? 'excluded' : 'included',
      reason: isExcluded
        ? 'Excluded by you in the Context Inspector'
        : 'Schemas of connected MCP servers',
      canExclude: true,
      excluded: isExcluded,
      preview: safePreview(inputs.mcpSection),
      ...serviceLayer,
    });
  }

  // 4. Repository map (@repo) — either passed as repoMapBlock or embedded as <repo_map> in messages
  let inlineRepoMapContent: string | undefined;
  if (!inputs.repoMapBlock) {
    for (const m of inputs.messages) {
      const match = /<repo_map>\s*([\s\S]*?)\s*<\/repo_map>/.exec(m.content || '');
      if (match) {
        inlineRepoMapContent = match[1];
        break;
      }
    }
  }
  const effectiveRepoMap = inputs.repoMapBlock || inlineRepoMapContent;
  const repoMapFromSystem = Boolean(inputs.repoMapBlock && inputs.repoMapBlock.trim());
  const repoMapExcluded = excludedIds.has('repo_map');

  if (effectiveRepoMap && effectiveRepoMap.trim()) {
    const wrappedRepo = `<repo_map>\n${effectiveRepoMap}\n</repo_map>`;
    if (repoMapFromSystem && !repoMapExcluded && !setupLayer?.repoMapIncluded) {
      systemParts.push(wrappedRepo);
    }
    const omittedFiles = inputs.repoMapOmittedFiles
      || (/\+(\d+)\s+files omitted/.exec(effectiveRepoMap)?.[1] ? Number(/\+(\d+)\s+files omitted/.exec(effectiveRepoMap)![1]) : 0);
    items.push({
      id: 'repo_map',
      category: 'repo_map',
      label: 'Repository map (@repo)',
      chars: repoMapExcluded ? 0 : wrappedRepo.length,
      originalChars: wrappedRepo.length,
      status: repoMapExcluded ? 'excluded' : omittedFiles > 0 ? 'compacted' : 'included',
      reason: repoMapExcluded
        ? 'Excluded by you in the Context Inspector'
        : inputs.repoMapReason || 'Symbols, signatures, imports and related tests, active file and diff first',
      compactionDetail: !repoMapExcluded && omittedFiles > 0
        ? `${omittedFiles} low-priority files hidden by the map budget`
        : undefined,
      canExclude: true,
      excluded: repoMapExcluded,
      preview: safePreview(effectiveRepoMap),
      ...(setupLayer?.repoMapIncluded ? serviceLayer : {}),
    });
  }

  const systemMaxChars = Math.max(6_000, Math.floor(maxPromptChars * 0.55));
  let systemPrompt = systemParts.join('\n\n');
  const systemTrimmed = systemPrompt.length > systemMaxChars;
  const setupReport = setupLayer ? { setup: { messages: setupLayer.messages, chars: setupLayer.chars } } : {};
  if (systemTrimmed) {
    // Trim optional/large system prompt sections so the user's task & latest messages always fit.
    const trimOrder: Array<'mcp' | 'repo_map' | 'rules'> = ['mcp', 'repo_map', 'rules'];
    for (const itemId of trimOrder) {
      if (systemPrompt.length <= systemMaxChars) {
        break;
      }
      const item = items.find((entry) => entry.id === itemId && !entry.excluded && entry.chars > 1200);
      if (!item) {
        continue;
      }
      const excess = systemPrompt.length - systemMaxChars;
      const targetLen = Math.max(1200, item.chars - excess);
      const rawBlock = itemId === 'mcp'
        ? inputs.mcpSection
        : itemId === 'rules'
          ? inputs.rulesBlock
          : (effectiveRepoMap ? `<repo_map>\n${effectiveRepoMap}\n</repo_map>` : undefined);
      if (rawBlock && systemPrompt.includes(rawBlock)) {
        // 4.5.1: keep the head and say where the rest is; a middle cut silently lost whole rule sections.
        const compacted = truncateHead(rawBlock, targetLen, (cut) => itemId === 'mcp'
          ? `[... MCP list cut at line ${cut.lastLine} of ${cut.totalLines} to fit one Perplexity message; use list_mcp_resources or ask for a specific server's tools ...]`
          : itemId === 'rules'
            ? `[... rules cut at line ${cut.lastLine} of ${cut.totalLines} to fit one Perplexity message; read the files named above with read_file for the rest ...]`
            : `[... repository map cut at line ${cut.lastLine} of ${cut.totalLines}; use list_code_definition_names or search_files for more ...]`);
        systemPrompt = systemPrompt.replace(rawBlock, () => compacted);
        const saved = Math.max(0, rawBlock.length - compacted.length);
        compactedCharsSaved += saved;
        item.chars = compacted.length;
        item.status = 'compacted';
        item.compactionDetail = `Trimmed to preserve task budget (${rawBlock.length} → ${compacted.length} chars)`;
      }
    }
    if (systemPrompt.length > systemMaxChars) {
      const before = systemPrompt.length;
      systemPrompt = truncateMiddle(systemPrompt, systemMaxChars);
      compactedCharsSaved += Math.max(0, before - systemPrompt.length);
    }
  }

  // 5. Messages budget & windowing (strip inline <repo_map> when excluded or avoid double counting)
  const msgs = inputs.messages.map((m) => {
    if (!inlineRepoMapContent || !m.content.includes('<repo_map>')) {
      return m;
    }
    if (repoMapExcluded) {
      return {
        ...m,
        content: m.content.replace(/<repo_map>[\s\S]*?<\/repo_map>\s*/g, '').trim(),
      };
    }
    return m;
  });
  if (msgs.length === 0) {
    return {
      fullPrompt: systemPrompt,
      systemPrompt,
      report: {
        totalChars: systemPrompt.length,
        maxPromptChars,
        usageRatio: Math.min(1, systemPrompt.length / maxPromptChars),
        autoCompactThresholdRatio: thresholdRatio,
        autoCompactThresholdChars: thresholdChars,
        compactedCharsSaved: 0,
        excludedCount: items.filter((i) => i.excluded).length,
        items,
        ...setupReport,
      },
      systemTrimmed,
      transcriptCut: false,
    };
  }

  const budget = Math.max(8_000, maxPromptChars - systemPrompt.length - PROMPT_FRAME_CHARS);
  const lastIndex = msgs.length - 1;
  const firstMsg = msgs[0];
  // 4.6.0: the task gives way only to messages that exist: whatever they leave free is its room.
  const othersChars = msgs.reduce((sum, msg, i) => (i === 0 || excludedIds.has(`msg:${i}`) ? sum : sum + msg.content.length + TURN_FRAME_CHARS), 0);
  const firstMax = Math.max(Math.floor(budget * 0.45), budget - othersChars - TURN_FRAME_CHARS);
  const firstFormatted = formatTurn('USER (TASK)', truncateHead(firstMsg.content, firstMax, messageCutNote));
  const firstTruncated = firstFormatted.length < formatTurn('USER (TASK)', firstMsg.content).length;

  const selectedTailIndices = new Set<number>();
  const renderedByIndex = new Map<number, { formatted: string; wasMiddleTruncated: boolean }>();
  renderedByIndex.set(0, { formatted: firstFormatted, wasMiddleTruncated: firstTruncated });

  let used = firstFormatted.length;
  let omittedMiddleCount = 0;
  // 4.6.0: the latest message (usually the page the agent has just asked for) may take everything the
  // task and the call before it leave free, not only half of the room.
  const callBeforeLatest = lastIndex > 1 ? Math.min(msgs[lastIndex - 1].content.length + TURN_FRAME_CHARS, Math.floor(budget * 0.25)) : 0;
  const latestMax = Math.max(Math.floor(budget * 0.5), budget - used - callBeforeLatest - TURN_FRAME_CHARS);

  for (let i = msgs.length - 1; i >= 1; i -= 1) {
    const id = `msg:${i}`;
    if (excludedIds.has(id)) {
      continue;
    }
    const rawTurn = formatTurn(msgs[i].role === 'assistant' ? 'ASSISTANT' : 'USER', msgs[i].content);
    const alwaysKept = selectedTailIndices.size < 2;
    const turnMax = i === lastIndex
      ? latestMax
      : alwaysKept
        ? Math.min(Math.floor(budget * 0.5), Math.max(2_000, budget - used - TURN_FRAME_CHARS))
        : Math.floor(budget * 0.5);
    const entry = formatTurn(
      msgs[i].role === 'assistant' ? 'ASSISTANT' : 'USER',
      truncateHead(msgs[i].content, turnMax, messageCutNote)
    );
    const wasMiddleTruncated = entry.length < rawTurn.length;
    if (used + entry.length + 2 > budget && !alwaysKept) {
      omittedMiddleCount += 1;
      continue;
    }
    selectedTailIndices.add(i);
    renderedByIndex.set(i, { formatted: entry, wasMiddleTruncated });
    used += entry.length + 2;
  }

  // Record every message item in chronological order for transparent inspection
  const transcriptBlocks: string[] = [firstFormatted];

  for (let i = 0; i < msgs.length; i += 1) {
    const id = `msg:${i}`;
    const msg = msgs[i];
    const meta = describeMessageLabelAndReason(msg, i, msgs.length, keepSteps);
    const rawLen = msg.content.length;
    const isExcluded = i > 0 && excludedIds.has(id);

    if (isExcluded) {
      items.push({
        id,
        category: meta.category,
        label: meta.label,
        chars: 0,
        originalChars: rawLen,
        status: 'excluded',
        reason: 'Excluded by you in the Context Inspector',
        canExclude: true,
        excluded: true,
        preview: safePreview(msg.content),
      });
      continue;
    }

    if (i > 0 && !selectedTailIndices.has(i)) {
      compactedCharsSaved += rawLen;
      items.push({
        id,
        category: meta.category,
        label: meta.label,
        chars: 0,
        originalChars: rawLen,
        status: 'omitted',
        reason: 'Skipped by the maxPromptChars window (older step outside the limit)',
        compactionDetail: `Saved ${rawLen} chars`,
        canExclude: meta.canExclude,
        excluded: false,
        preview: safePreview(msg.content),
      });
      continue;
    }

    const rendered = renderedByIndex.get(i)!;
    if (i > 0) {
      if (i === 1 && omittedMiddleCount > 0) {
        // Insert omission marker right before the first kept tail message if earlier ones were dropped
      }
      transcriptBlocks.push(rendered.formatted);
    }

    const isCompactedSummary = meta.category === 'compacted';
    let compactionDetail: string | undefined;
    if (isCompactedSummary && inputs.lastCompactionStats) {
      const saved = Math.max(0, inputs.lastCompactionStats.before - inputs.lastCompactionStats.after);
      compactedCharsSaved += saved;
      compactionDetail = `Compacted ${inputs.lastCompactionStats.compactedMessages} messages (${inputs.lastCompactionStats.before} → ${inputs.lastCompactionStats.after} chars)`;
    } else if (rendered.wasMiddleTruncated) {
      const saved = Math.max(0, rawLen - rendered.formatted.length);
      compactedCharsSaved += saved;
      compactionDetail = `Middle of a long message truncated (${rawLen} → ${rendered.formatted.length} chars)`;
    }

    items.push({
      id,
      category: meta.category,
      label: meta.label,
      chars: rendered.formatted.length,
      originalChars: isCompactedSummary && inputs.lastCompactionStats
        ? inputs.lastCompactionStats.before
        : rawLen,
      status: isCompactedSummary || rendered.wasMiddleTruncated ? 'compacted' : 'included',
      reason: meta.reason,
      compactionDetail,
      canExclude: meta.canExclude,
      excluded: false,
      preview: safePreview(msg.content),
    });
  }

  // Rebuild transcript with omission notice in exact position
  const orderedTail: string[] = [];
  for (let i = 1; i < msgs.length; i += 1) {
    if (selectedTailIndices.has(i)) {
      orderedTail.push(renderedByIndex.get(i)!.formatted);
    }
  }
  const omissionNote = omittedMiddleCount > 0
    ? [`[... ${omittedMiddleCount} earlier message(s) omitted to stay within context budget ...]`]
    : [];
  const transcript = [firstFormatted, ...omissionNote, ...orderedTail].join('\n\n');

  const fullPrompt = [systemPrompt, CONVERSATION_HEADER, transcript, RESPONSE_HEADER, CLOSING_INSTRUCTION].join('\n\n');

  return {
    fullPrompt,
    systemPrompt,
    report: {
      totalChars: fullPrompt.length,
      maxPromptChars,
      usageRatio: Math.min(1, fullPrompt.length / maxPromptChars),
      autoCompactThresholdRatio: thresholdRatio,
      autoCompactThresholdChars: thresholdChars,
      compactedCharsSaved,
      excludedCount: items.filter((i) => i.excluded).length,
      items,
      ...setupReport,
    },
    systemTrimmed,
    transcriptCut: omittedMiddleCount > 0 || [...renderedByIndex.values()].some((entry) => entry.wasMiddleTruncated),
  };
}

function messageCutNote(cut: HeadCut): string {
  return `[... message cut at line ${cut.lastLine} of ${cut.totalLines} to fit one Perplexity message; re-run the tool with a narrower range (read_file start_line/end_line) for the rest ...]`;
}

function formatTurn(speaker: string, content: string): string {
  return `--- ${speaker} ---\n${content.trim()}`;
}

export function formatContextReportForCli(report: ContextInspectionReport): string {
  const pct = Math.round(report.usageRatio * 100);
  const lines: string[] = [
    `Context Inspector: ${report.totalChars} / ${report.maxPromptChars} chars (${pct}%), auto-compact threshold: ${report.autoCompactThresholdChars} chars`,
  ];
  if (report.setup) {
    lines.push(`Setup of a new thread: ${report.setup.messages} message(s), ${report.setup.chars} chars, sent once before the task. The numbers above are the task message alone.`);
  }
  if (report.compactedCharsSaved > 0) {
    lines.push(`Saved by compaction/window: ${report.compactedCharsSaved} chars`);
  }
  lines.push('');
  for (const item of report.items) {
    const statusLabel = item.status === 'included'
      ? 'included'
      : item.status === 'compacted'
        ? 'compacted'
        : item.status === 'excluded'
          ? 'excluded'
          : 'skipped';
    const exclTag = item.canExclude ? ` [can exclude: ${item.id}]` : ' [required]';
    lines.push(`- [${statusLabel}] ${item.id} (${item.chars} chars${item.layer === 'setup' ? ', setup' : ''}) — ${item.label}${exclTag}`);
    lines.push(`    why: ${item.reason}`);
    if (item.compactionDetail) {
      lines.push(`    compaction: ${item.compactionDetail}`);
    }
  }
  return lines.join('\n');
}
