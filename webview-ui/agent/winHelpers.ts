/**
 * Pure browser/Node helpers for Windows webview parity (no Node or vscode imports).
 */

/** Detects macOS from `navigator.platform` / `navigator.userAgent`. */
export function isMacPlatform(platform?: string, userAgent?: string): boolean {
  const src = `${platform || ''} ${userAgent || ''}`;
  return /(Mac|iPhone|iPod|iPad)/i.test(src);
}

/** Platform-appropriate shortcut hint for cycling agent modes. */
export function modeCycleShortcutHint(isMac: boolean): string {
  return isMac ? '⌘. next mode · ⌘⇧. previous' : 'Ctrl+. next mode · Ctrl+Shift+. previous';
}

/**
 * Returns true when a KeyboardEvent is part of an active IME composition
 * (handles the Windows Chromium quirk where `keyCode === 229` can fire with `isComposing === false`).
 */
export function isImeComposingEvent(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return Boolean(event.isComposing || event.keyCode === 229);
}

/**
 * Escapes backslashes inside unquoted Windows drive-letter paths (e.g. `C:\Users\_dev\file.ts`
 * or `C:\proj\*test*\a.ts`) outside fenced code blocks and inline code spans so Markdown
 * does not eat `\` before ASCII punctuation characters.
 */
export function preserveWindowsPathsInMarkdown(markdown: string): string {
  if (!/[A-Za-z]:\\/.test(markdown)) {
    return markdown;
  }
  // Split out fenced code blocks (```...```) and inline code spans (`...`) so they stay untouched.
  const segments = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((segment, index) => {
      if (index % 2 === 1) {
        return segment;
      }
      return segment.replace(
        /(^|[\s([{"'])([A-Za-z]:\\[^\s`"'<>)\]}]+)/g,
        (_match, lead: string, winPath: string) => `${lead}${winPath.replace(/\\/g, '\\\\')}`
      );
    })
    .join('');
}

/**
 * Matches inline `<code>...</code>` file path references (POSIX or Windows paths, with optional `:line`)
 * and rewrites them into clickable `.file-link` elements.
 */
export function linkifyInlineFileCodes(html: string, escapeHtml: (value: string) => string): string {
  return html.replace(
    /<code>((?:[A-Za-z]:[\\/])?[\w./@\\-]+\.[a-zA-Z0-9]{1,8})(?::(\d+))?<\/code>/g,
    (_m, file: string, line?: string) =>
      `<code class="file-link" data-file="${escapeHtml(file)}"${line ? ` data-line="${line}"` : ''}>${escapeHtml(file)}${line ? `:${line}` : ''}</code>`
  );
}
