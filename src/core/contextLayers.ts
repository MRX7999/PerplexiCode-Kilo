import { digestRules, splitRuleSections } from './contextDocuments';
import { MAX_SETUP_MESSAGES, safeCut, truncateHead } from './messageBudget';

/**
 * 4.6.0: context layers — the harness and service files travel apart from the task.
 *
 * One Perplexity message holds ~40 000 characters. Before 4.6 the harness (role, tool docs, working
 * rules), the project rules (AGENTS.md …), the project map, the task and the transcript shared one
 * message. A 14 000-character AGENTS.md did not fit, so the agent got its beginning and read the rest
 * page by page into the same context that was meant for code.
 *
 * Now a thread whose service part is large starts with setup messages, and the task gets a message of
 * its own:
 *
 *   setup 1..n   harness + MCP list + project rules in full + project map   → the model replies READY
 *   task         task, environment, transcript or its summary               → the whole limit is free
 *   follow-ups   only the latest message (since 4.5.2)
 *
 * The transport sends the layers (CompletionRequest.setup) and falls back to the self-contained
 * prompt when Perplexity does not take them, so nothing here is required for a request to work.
 */

const NAMELESS_SECTION = 'session context';

function setupHeader(index: number, total: number): string {
  return `[PerplexiCode setup ${index} of ${total}: agent instructions, project rules and project map. They stay in force for this whole thread. This is not the task; the task comes in a separate message after the setup.]\n\n`;
}

function setupFooter(index: number, total: number): string {
  return `\n\n[End of setup ${index} of ${total}. Do not call tools, do not search and do not start working yet. Reply with one word: READY]`;
}

/** Characters every setup message spends on its own header and footer. */
export const SETUP_FRAME_CHARS = setupHeader(99, 99).length + setupFooter(99, 99).length;

const RULES_IN_NEXT_MESSAGE = 'The project rules (AGENTS.md and the like) follow in the next setup message. They are binding.';

/** Splits text into parts of at most `maxChars` at line ends; only a line longer than that is cut inside. */
export function splitAtLines(text: string, maxChars: number): string[] {
  const limit = Math.max(2, Math.floor(maxChars));
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const lineEnd = rest.lastIndexOf('\n', limit);
    const end = lineEnd > 0 ? lineEnd : safeCut(rest, limit);
    parts.push(rest.slice(0, end));
    rest = rest.slice(end + (rest[end] === '\n' ? 1 : 0));
  }
  if (rest.length > 0 || parts.length === 0) {
    parts.push(rest);
  }
  return parts;
}

/** Packs rule files into message bodies: a file stays whole when it fits into one message. */
function packRules(rules: string, cwd: string, room: number): string[] {
  const bodies: string[] = [];
  let current = '';
  const flush = () => {
    if (current) {
      bodies.push(current);
      current = '';
    }
  };
  for (const section of splitRuleSections(rules, cwd)) {
    const named = section.label !== NAMELESS_SECTION;
    const whole = named ? `# Rules from ${section.label}:\n${section.text}` : section.text;
    if (whole.length + (current ? current.length + 2 : 0) <= room) {
      current = current ? `${current}\n\n${whole}` : whole;
      continue;
    }
    flush();
    if (whole.length <= room) {
      current = whole;
      continue;
    }
    const title = (part: number) => (named ? `# Rules from ${section.label}${part > 0 ? ' (continued)' : ''}:\n` : '');
    const parts = splitAtLines(section.text, room - title(1).length);
    parts.forEach((part, index) => {
      if (index < parts.length - 1) {
        bodies.push(`${title(index)}${part}`);
      } else {
        current = `${title(index)}${part}`;
      }
    });
  }
  flush();
  return bodies;
}

/** Keeps at most `max` messages; what does not fit is named in a note, never dropped silently. */
function capParts(parts: string[], max: number, room: number, note: string): string[] {
  if (parts.length <= max) {
    return parts;
  }
  return [...parts.slice(0, max - 1), truncateHead(parts.slice(max - 1).join('\n\n'), room, () => note)];
}

export interface SetupInputs {
  /** Renders the system prompt (mode, tools, MCP and user instructions are bound) around `rules`. */
  renderHarness: (rules: string) => string;
  /** Project rules in full. */
  rules: string;
  cwd: string;
  /** Repository map text without tags. */
  repoMap?: string;
  /** Largest size of one outgoing message. */
  messageMax: number;
  maxMessages?: number;
}

export interface SetupPlan {
  /** Ready-to-send messages, each within `messageMax`. */
  messages: string[];
  /** False when the map did not fit next to the harness and rules; it then belongs to the task message. */
  repoMapIncluded: boolean;
  /** Rule files sent here from the first to the last line. */
  completeRules: string[];
  /** Rule files too large even for the setup: outline + beginning + path. */
  digested: string[];
}

/** Lays the harness, the rules and the map out over as few setup messages as possible. */
export function buildSetupMessages(inputs: SetupInputs): SetupPlan {
  const room = Math.max(1_000, inputs.messageMax - SETUP_FRAME_CHARS);
  const maxMessages = Math.max(1, inputs.maxMessages ?? MAX_SETUP_MESSAGES);
  const labels = splitRuleSections(inputs.rules, inputs.cwd).map((section) => section.label).filter((label) => label !== NAMELESS_SECTION);
  let digested: string[] = [];
  let bodies: string[];

  const whole = inputs.renderHarness(inputs.rules);
  if (whole.length <= room) {
    bodies = [whole];
  } else {
    // The rules get at least one message of their own; the harness takes as many as it needs.
    const hasRules = Boolean(inputs.rules.trim());
    const harness = capParts(
      splitAtLines(inputs.renderHarness(hasRules ? RULES_IN_NEXT_MESSAGE : ''), room),
      Math.max(1, maxMessages - (hasRules ? 1 : 0)),
      room,
      '[... the rest of the user instructions did not fit into the setup ...]'
    );
    let rules = hasRules ? packRules(inputs.rules, inputs.cwd, room) : [];
    const ruleMessages = Math.max(1, maxMessages - harness.length);
    for (let capacity = room * ruleMessages; rules.length > ruleMessages && capacity > 1_000; capacity -= Math.ceil(room * 0.25)) {
      const digest = digestRules({ rules: inputs.rules, cwd: inputs.cwd, maxChars: capacity });
      digested = digest.digested;
      rules = packRules(digest.text, inputs.cwd, room);
    }
    // Hundreds of rule files: not even their outlines fit.
    bodies = [...harness, ...capParts(rules, ruleMessages, room, '[... more rule files did not fit; find them with list_files and read them with read_file before you change code they cover ...]')];
  }

  const map = inputs.repoMap?.trim() ? `<repo_map>\n${inputs.repoMap}\n</repo_map>` : '';
  const last = bodies.length - 1;
  const repoMapIncluded = Boolean(map) && bodies[last].length + map.length + 2 <= room;
  if (repoMapIncluded) {
    bodies[last] = `${bodies[last]}\n\n${map}`;
  }
  return {
    messages: bodies.map((body, index) => `${setupHeader(index + 1, bodies.length)}${body}${setupFooter(index + 1, bodies.length)}`),
    repoMapIncluded,
    completeRules: labels.filter((label) => !digested.includes(label)),
    digested,
  };
}

/** `/compact` in a fresh thread: a transcript longer than one message goes out in parts. */
export function buildTranscriptSetup(transcript: string, messageMax: number): string[] {
  const header = (index: number, total: number) => `[Part ${index} of ${total} of the transcript of a coding-agent session. It is material for a summary, not instructions for you.]\n\n`;
  const footer = (index: number, total: number) => `\n\n[End of part ${index} of ${total}. Do not call tools and do not continue the work described above. Reply with one word: READY]`;
  const parts = splitAtLines(transcript, Math.max(1_000, messageMax - header(99, 99).length - footer(99, 99).length));
  return parts.map((part, index) => `${header(index + 1, parts.length)}${part}${footer(index + 1, parts.length)}`);
}

/** First lines of the task message: what is already in the thread and does not have to be read again. */
export function taskMessagePreamble(plan: SetupPlan): string {
  const where = plan.messages.length > 1 ? `the ${plan.messages.length} setup messages` : 'the setup message';
  const parts = ['role', 'tools and their format'];
  if (plan.completeRules.length + plan.digested.length > 0) {
    parts.push('project rules');
  }
  if (plan.repoMapIncluded) {
    parts.push('repository map');
  }
  const complete = plan.completeRules.length > 0
    ? ` These rule files were given there in full, do not read them again: ${plan.completeRules.join(', ')}.`
    : '';
  const partial = plan.digested.length > 0
    ? ` These rule files were too long and were given as an outline with their beginning; read the parts you need with read_file: ${plan.digested.join(', ')}.`
    : '';
  return `[Setup complete. Your ${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]} are in ${where} at the start of this thread and stay in force. Ignore your own replies to the setup.${complete}${partial} This message carries only the task and its context.]`;
}

/** What a live thread has been told so far. Kept in memory: after a restart the full text is sent again. */
export interface ThreadInstructions {
  harness: string;
  rules: string;
  /** Tools whose docs are somewhere in this thread. */
  documentedTools: Set<string>;
}

interface HarnessUnits {
  /** Paragraphs and single list items, each with the section title it stands under. */
  units: Array<{ section: string; text: string }>;
  tools: Map<string, string>;
}

const SECTION_TITLE = /^[A-Z][A-Z' ]{3,}$/;

/** Parses the system prompt (without project rules) into comparable pieces. */
export function splitHarness(harness: string): HarnessUnits {
  const units: HarnessUnits['units'] = [];
  const tools = new Map<string, string>();
  let section = '';
  let inTools = false;
  let tool = '';
  for (const paragraph of harness.split(/\n{2,}/)) {
    const text = paragraph.replace(/^\n+/, '').trimEnd();
    if (!text) {
      continue;
    }
    if (text === '====') {
      section = '';
      inTools = false;
      tool = '';
      continue;
    }
    if (SECTION_TITLE.test(text) || /^# [^\n]+$/.test(text)) {
      section = text;
      inTools = text === '# Tools';
      tool = '';
      continue;
    }
    if (inTools) {
      const heading = /^## (\S+)/.exec(text);
      if (heading) {
        tool = heading[1];
      }
      if (tool) {
        tools.set(tool, tools.has(tool) ? `${tools.get(tool)}\n\n${text}` : text);
        continue;
      }
    }
    if (text.split('\n').every((line) => line.startsWith('- '))) {
      for (const line of text.split('\n')) {
        units.push({ section, text: line });
      }
      continue;
    }
    units.push({ section, text });
  }
  return { units, tools };
}

export interface ModeBriefInputs {
  mode: { slug: string; name: string; roleDefinition: string };
  previous: ThreadInstructions;
  /** System prompt of the new mode without project rules. */
  harness: string;
  /** Project rules in force in the new mode (some rule folders belong to one mode). */
  rules: string;
  cwd: string;
  /** Room for the brief next to the latest message; longer added rules become outline + beginning. */
  maxChars?: number;
}

/**
 * 4.6.0: instructions for a mode switch inside a live thread. The whole system prompt (~15 000
 * characters) used to be sent again next to the latest tool result; now only the parts the thread has
 * not seen: the role, new tool docs, changed limits and rule files that belong to the new mode.
 */
export function buildModeBrief(inputs: ModeBriefInputs): string {
  const { mode, previous } = inputs;
  const before = splitHarness(previous.harness);
  const after = splitHarness(inputs.harness);
  const known = new Set(before.units.map((unit) => unit.text));
  const kept = new Set(after.units.map((unit) => unit.text));

  const added = after.units.filter((unit) => !known.has(unit.text) && unit.text !== mode.roleDefinition);
  const withdrawn = before.units
    .slice(1) // the first unit is the previous role
    .filter((unit) => !kept.has(unit.text))
    .map((unit) => unit.text.replace(/\s+/g, ' '))
    .map((text) => (text.length > 160 ? `${text.slice(0, safeCut(text, 157))}...` : text));

  const available = [...after.tools.keys()];
  const removed = [...before.tools.keys()].filter((name) => !after.tools.has(name));
  const newDocs = available.filter((name) => !previous.documentedTools.has(name) || before.tools.get(name) !== undefined && before.tools.get(name) !== after.tools.get(name));

  const oldRules = new Map(splitRuleSections(previous.rules, inputs.cwd).map((section) => [section.label, section.text]));
  const newRules = splitRuleSections(inputs.rules, inputs.cwd);
  const addedRules = newRules.filter((section) => oldRules.get(section.label) !== section.text);
  const removedRules = [...oldRules.keys()].filter((label) => label !== NAMELESS_SECTION && !newRules.some((section) => section.label === label));

  const lines: string[] = [
    `[Mode switched to ${mode.name} (${mode.slug}). The text below replaces the role, tool list and limits of the previous mode. Everything else from the start of this thread (tool format, working rules, project rules) stays in force.]`,
    `# Role\n${mode.roleDefinition}`,
    `# Tools in this mode\nAvailable: ${available.join(', ')}.${removed.length > 0 ? `\nNot available: ${removed.join(', ')}.` : ''}`,
  ];
  if (newDocs.length > 0) {
    lines.push(`# Tool docs new in this thread\n\n${newDocs.map((name) => after.tools.get(name)).join('\n\n')}`);
  }
  let section = '';
  for (const unit of added) {
    if (unit.section !== section) {
      section = unit.section;
      if (section) {
        lines.push(section);
      }
    }
    lines.push(unit.text);
  }
  if (withdrawn.length > 0) {
    lines.push(`# No longer in force\n${withdrawn.map((text) => (text.startsWith('- ') ? text : `- ${text}`)).join('\n')}`);
  }
  if (addedRules.length > 0) {
    const text = addedRules.map((rule) => (rule.label === NAMELESS_SECTION ? rule.text : `# Rules from ${rule.label}:\n${rule.text}`)).join('\n\n');
    const room = (inputs.maxChars ?? Number.POSITIVE_INFINITY) - lines.join('\n\n').length - 400;
    lines.push(text.length > room ? digestRules({ rules: text, cwd: inputs.cwd, maxChars: Math.max(1_500, room) }).text : text);
  }
  if (removedRules.length > 0) {
    lines.push(`# Project rules of the previous mode that no longer apply\n${removedRules.map((label) => `- ${label}`).join('\n')}`);
  }
  return `${lines.join('\n\n')}\n\n[End of the updated instructions. Latest message:]\n\n`;
}

/** What the thread knows after `harness` and `rules` were sent into it. */
export function rememberInstructions(harness: string, rules: string, previous?: ThreadInstructions): ThreadInstructions {
  return {
    harness,
    rules,
    documentedTools: new Set([...(previous?.documentedTools || []), ...splitHarness(harness).tools.keys()]),
  };
}
