import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { cutHead, truncateHead } from './messageBudget';

/**
 * 4.5.1: "talk through documents".
 *
 * Large content is not pasted into the Perplexity message. It is written to (or already lives in)
 * a file inside the workspace, and the message carries an outline with line numbers plus the first
 * lines of the text. The agent reads the rest page by page with read_file start_line/end_line,
 * which is auto-approved inside the workspace and paged by characters (see readFileTool).
 */

/** Workspace-relative folder for spilled tool outputs, long messages and out-of-workspace rules. */
export const CONTEXT_DOCS_DIR = '.perplexicode/context';
const MAX_DOCS_KEPT = 60;

function posix(p: string): string {
  return p.split(path.sep).join('/');
}

function slug(text: string): string {
  return (text || 'doc').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'doc';
}

function ensureDocsDir(cwd: string): string {
  const dir = path.join(cwd, CONTEXT_DOCS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) {
    // Spilled outputs may contain command output or file contents: never commit them.
    fs.writeFileSync(ignore, '*\n', 'utf8');
  }
  return dir;
}

function pruneDocs(dir: string): void {
  try {
    const files = fs.readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(MAX_DOCS_KEPT)) {
      fs.rmSync(path.join(dir, stale.name), { force: true });
    }
  } catch {
    // Pruning is best effort.
  }
}

/**
 * Writes `text` to a context document and returns its workspace-relative path, or undefined when
 * the workspace is not writable (the caller then falls back to a plain head cut).
 */
export function writeContextDocument(cwd: string, kind: string, text: string, ext = 'txt'): string | undefined {
  if (!cwd) {
    return undefined;
  }
  try {
    const dir = ensureDocsDir(cwd);
    const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
    const suffix = `-${slug(kind)}-${hash}.${ext}`;
    // 4.6.0: the same text keeps its document. Rules outside the workspace used to be written again on
    // every request, and after 60 requests the copies had pushed out every saved tool output.
    const known = fs.readdirSync(dir).find((name) => name.endsWith(suffix) && fs.readFileSync(path.join(dir, name), 'utf8') === text);
    const file = path.join(dir, known || `${stamp}${suffix}`);
    if (known) {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } else {
      fs.writeFileSync(file, text, 'utf8');
    }
    pruneDocs(dir);
    return posix(path.relative(cwd, file));
  } catch {
    return undefined;
  }
}

export interface OutlineEntry {
  line: number;
  text: string;
}

/** Markdown headings (and XML-ish top-level tags) with 1-based line numbers. */
export function outlineDocument(text: string, maxEntries = 40): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const lines = text.split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length && out.length < maxEntries; i += 1) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const heading = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push({ line: i + 1, text: `${heading[1]} ${heading[2].slice(0, 100)}` });
    }
  }
  return out;
}

function readNote(docPath: string, nextLine: number, totalLines: number, totalChars: number, shownChars: number): string {
  return `[Shown ${shownChars} of ${totalChars} chars (lines 1-${Math.max(0, nextLine - 1)} of ${totalLines}). Full text: ${docPath}. Continue with <read_file><path>${docPath}</path><start_line>${Math.max(1, nextLine)}</start_line></read_file>.]`;
}

/**
 * Caps one tool result. When it is over the limit, the full text goes to a context document and
 * the conversation keeps its head plus a pointer to the next line.
 */
export function documentizeToolResult(params: {
  cwd: string;
  toolName: string;
  result: string;
  maxChars: number;
}): { text: string; documentPath?: string } {
  const { cwd, toolName, result, maxChars } = params;
  if (result.length <= maxChars) {
    return { text: result };
  }
  const docPath = writeContextDocument(cwd, toolName, result);
  if (!docPath) {
    return {
      text: truncateHead(result, maxChars, (cut) => `[Output cut at line ${cut.lastLine} of ${cut.totalLines} (${result.length} chars) to fit the Perplexity message limit. Narrow the request (line range, filter, grep) to see the rest.]`),
    };
  }
  const probe = readNote(docPath, 999_999, 999_999, result.length, maxChars).length;
  const cut = cutHead(result, Math.max(200, maxChars - probe - 4));
  return {
    text: `${cut.text}\n\n${readNote(docPath, cut.lastLine + 1, cut.totalLines, result.length, cut.text.length)}`,
    documentPath: docPath,
  };
}

/** Long user messages (pasted logs, specs) become a document plus their beginning. */
export function documentizeUserText(cwd: string, text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const docPath = writeContextDocument(cwd, 'user-message', text, 'md');
  if (!docPath) {
    return truncateHead(text, maxChars, (cut) => `[Message cut at line ${cut.lastLine} of ${cut.totalLines} (${text.length} chars) by the Perplexity message limit.]`);
  }
  const outline = outlineDocument(text, 20).map((e) => `  L${e.line} ${e.text}`).join('\n');
  const header = `[The user's message is ${text.length} chars, larger than one Perplexity message. It was saved to ${docPath}. Read it with read_file in pages before acting.${outline ? `\nOutline:\n${outline}` : ''}]`;
  const cut = cutHead(text, Math.max(500, maxChars - header.length - 200));
  return `${header}\n\n${cut.text}\n\n[... continues at line ${cut.lastLine + 1} of ${docPath} ...]`;
}

export interface RuleSection {
  /** Label as rendered in the prompt, e.g. "AGENTS.md" or ".kilocode/rules/01-style.md". */
  label: string;
  /** Full text of the section body. */
  text: string;
  /** Absolute path of the source file when known. */
  absPath?: string;
}

const RULES_HEADER = /^# Rules from (.+?):\n/;

/** Splits the joined output of loadWorkspaceRules (+ session context) into sections. */
export function splitRuleSections(rules: string, cwd: string): RuleSection[] {
  if (!rules.trim()) {
    return [];
  }
  const parts = rules.split(/\n\n(?=# Rules from .+?:\n)/);
  return parts.map((part) => {
    const match = RULES_HEADER.exec(part);
    if (!match) {
      return { label: 'session context', text: part };
    }
    const label = match[1];
    const abs = path.isAbsolute(label) ? label : path.join(cwd, label);
    return { label, text: part.slice(match[0].length), absPath: fs.existsSync(abs) ? abs : undefined };
  });
}

function isInside(cwd: string, abs: string): boolean {
  const rel = path.relative(cwd, abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Fits project rules (AGENTS.md, CLAUDE.md, .kilocode/rules …) into `maxChars`.
 *
 * Small sections stay verbatim. A section that does not fit keeps its beginning (where the most
 * important rules usually are), an outline with line numbers, and the path to read the rest from.
 * Before 4.5.1 the joined block was cut in the middle, so the model saw the first and last part of
 * a 17 000-character AGENTS.md and silently lost everything between.
 */
export function digestRules(params: { rules: string; cwd: string; maxChars: number }): { text: string; digested: string[] } {
  const { rules, cwd } = params;
  const maxChars = Math.max(1_000, params.maxChars);
  if (rules.length <= maxChars) {
    return { text: rules, digested: [] };
  }
  const sections = splitRuleSections(rules, cwd);
  const intro = 'Some project rules below are longer than one Perplexity message allows. Their beginning and an outline are shown; read the rest with read_file (start_line/end_line) before work that the outline says is covered there. These rules are binding even when not shown in full.';
  let budget = maxChars - intro.length - 4;
  const digested: string[] = [];
  const out: string[] = [];
  // Small sections first keep their full text; big ones share what is left.
  const order = sections.map((s, i) => ({ s, i })).sort((a, b) => a.s.text.length - b.s.text.length);
  const rendered = new Array<string>(sections.length);
  let remaining = sections.length;
  for (const { s, i } of order) {
    const share = Math.floor(budget / Math.max(1, remaining));
    const full = `# Rules from ${s.label}:\n${s.text}`;
    remaining -= 1;
    if (full.length <= share) {
      rendered[i] = full;
      budget -= full.length + 2;
      continue;
    }
    // Point at the original file when it is inside the workspace, else spill a copy.
    let docPath: string | undefined;
    let docText = s.text;
    if (s.absPath && isInside(cwd, s.absPath)) {
      docPath = posix(path.relative(cwd, s.absPath));
      try {
        docText = fs.readFileSync(s.absPath, 'utf8').replace(/\r\n/g, '\n');
      } catch {
        docText = s.text;
      }
    } else {
      docPath = writeContextDocument(cwd, `rules-${path.basename(s.label)}`, s.text, 'md');
    }
    const lines = docText.split('\n');
    const outline = outlineDocument(docText, 30).map((e) => `  L${e.line} ${e.text}`).join('\n');
    const head = `# Rules from ${s.label} (${docText.length} chars, ${lines.length} lines — beginning and outline shown${docPath ? `; full text: read_file path="${docPath}"` : ''}):`;
    const outlineBlock = outline ? `Outline:\n${outline}\n` : '';
    const room = Math.max(300, share - head.length - outlineBlock.length - 120);
    const cut = cutHead(docText, room);
    const tail = cut.truncated
      ? `[... continues at line ${cut.lastLine + 1} of ${lines.length}${docPath ? ` in ${docPath}` : ''} ...]`
      : '';
    const block = [head, outlineBlock.trimEnd(), cut.text, tail].filter(Boolean).join('\n');
    rendered[i] = block;
    digested.push(s.label);
    budget -= block.length + 2;
  }
  out.push(intro, ...rendered);
  return { text: out.join('\n\n'), digested };
}
