import * as path from 'path';
import { isWindows } from '../core/platform';

/** DOS paths for policy comparison only. Never pass the result to a filesystem API. */
export function windowsPolicyPath(input: string): string {
  const dos = input.replace(/\\/g, '/').replace(/^\/\/\?\/unc\//i, '//').replace(/^\/\/\?\/(?=[a-z]:\/)/i, '');
  return path.win32.normalize(dos).replace(/\\/g, '/').toLowerCase()
    .split('/').map((part, i) => {
      if (part === '.' || part === '..' || (i === 0 && /^[a-z]:$/.test(part))) return part;
      return part.split(':')[0].replace(/[. ]+$/, '');
    }).join('/');
}

/** Short names cannot be reliably expanded for paths that don't exist yet. */
export function windowsShortName(input: string): boolean {
  return /(?:^|[\\/\s"'=<>|;&])(?:claude|perple|mcp|mcploc|settin|hooks|[a-z0-9]{2}[a-f0-9]{4})~\d+(?:\.[^\\/\s"']{1,3})?(?=$|[\\/\s"'<>|;&])/i.test(input);
}

/**
 * Additional deny/ask candidates, never allow candidates. Check both cmd (single
 * quotes are ordinary characters) and PowerShell command boundaries. Keep argument
 * case since, for example, git options are case sensitive even on Windows.
 */
export function windowsDenySegments(command: string): string[] {
  if (!isWindows()) return [];
  const out = new Set<string>();
  const visit = (raw: string, depth: number) => {
    if (depth > 8) return;
    const line = raw.trim().replace(/^@+/, '').trimStart()
      .replace(/^(?:(?:[a-z_]\w*=\S*|env|exec|then|do)\s+)+/i, '');
    const head = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]*))?$/.exec(line);
    if (!head) return;
    const file = (head[1] || head[2] || head[3]).replace(/["']/g, '');
    const base = path.win32.basename(file).toLowerCase();
    const exe = base.replace(/\.(?:exe|cmd|bat|com)$/, '');
    const args = (head[4] || '').trim();
    const plain = args.replace(/["']/g, '').replace(/\s+/g, ' ').trim();
    out.add((base + ' ' + plain).trim());
    out.add((exe + ' ' + plain).trim());
    let body: string | undefined;
    if (exe === 'cmd') body = /(?:^|\s)\/[ck]\s*([\s\S]+)/i.exec(args)?.[1];
    else if (/^(?:powershell|pwsh)$/.test(exe)) body = /(?:^|\s)[-/](?:c|command)\s+([\s\S]+)/i.exec(args)?.[1];
    else if (/^(?:bash|sh|zsh|dash|ksh)$/.test(exe)) body = /(?:^|\s)-[a-z]*c\s+([\s\S]+)/i.exec(args)?.[1];
    else if (exe === 'wsl') body = args.replace(/^(?:(?:-d|--distribution|-u|--user|--cd)\s+\S+\s+)*(?:(?:-e|--exec|--)\s+)?/i, '');
    else if (/^(?:call|iex|invoke-expression)$/.test(exe)) body = args;
    if (body) scan(body.replace(/^(["'])([\s\S]*)\1$/, '$2'), depth + 1);
  };
  const scan = (text: string, depth: number) => {
    let start = 0;
    let quote = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"' || (ch === "'" && singleQuotes)) {
        if (!quote) quote = ch;
        else if (quote === ch) quote = '';
      } else if (!quote && ';&|\n(){}'.includes(ch)) {
        visit(text.slice(start, i), depth);
        start = i + 1;
      }
    }
    visit(text.slice(start), depth);
  };
  const text = command.replace(/[`^]\r?\n/g, '').replace(/[`^]/g, '');
  let singleQuotes = true;
  scan(text, 0);
  if (text.includes("'")) {
    singleQuotes = false;
    scan(text, 0);
  }
  return [...out];
}

export function windowsElevation(command: string): boolean {
  return windowsDenySegments(command).some(segment =>
    /^(?:gsudo|runas)(?:\s|$)/.test(segment)
    || /^(?:start-process|saps|start)\s+.*-verb(?:\s+|:)runas(?:\s|$)/i.test(segment));
}
