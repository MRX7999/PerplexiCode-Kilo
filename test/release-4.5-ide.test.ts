import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { isWindows, setPlatformForTests, setWindowsCompat, windowsCompat } from '../src/core/platform';
import { ChromeCookieReader } from '../src/api/cookieReader';
import {
  detectBrowserExecutable,
  getBrowserExecutableCandidates,
  getWindowsLocalAppData,
} from '../src/api/winBrowser';
import {
  isTrueAbsolutePath,
  normalizeFsPathKey,
  ripgrepCandidates,
  sameFsPath,
  splitCommandLine,
} from '../src/agent/winIdeHelpers';
import {
  isImeComposingEvent,
  isMacPlatform,
  linkifyInlineFileCodes,
  modeCycleShortcutHint,
  preserveWindowsPathsInMarkdown,
} from '../webview-ui/agent/winHelpers';

test('4.5 (ide): platform override and experimental Windows compatibility switch', () => {
  try {
    setPlatformForTests('win32');
    assert.equal(isWindows(), true);
    assert.equal(windowsCompat(), true);
    setWindowsCompat(false);
    assert.equal(windowsCompat(), false);
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
  }
});

test('4.5 (ide): ChromeCookieReader detects running browsers via CSV tasklist without shell', () => {
  try {
    setPlatformForTests('win32');
    setWindowsCompat(true);

    const calls: Array<{ file: string; args: readonly string[]; opts: any }> = [];
    const reader = new ChromeCookieReader({
      execFileSync: ((file: string, args: readonly string[], opts: any) => {
        calls.push({ file, args, opts });
        return '"explorer.exe","1234","Console","1","50,000 K"\r\n"comet.exe","5678","Console","1","90,000 K"\r\n';
      }) as any,
    });

    assert.equal(reader.isBrowserRunning(), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'tasklist.exe');
    assert.deepEqual(calls[0].args, ['/FO', 'CSV', '/NH']);
    assert.equal(calls[0].opts.windowsHide, true);

    // With windowsCompat OFF, only classic chrome/msedge are matched
    setWindowsCompat(false);
    assert.equal(reader.isBrowserRunning(), false);
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
  }
});

test('4.5 (ide): ChromeCookieReader DPAPI uses execFileSync powershell.exe, strips PSModulePath, and rejects empty output', () => {
  try {
    setPlatformForTests('win32');
    const calls: Array<{ file: string; args: readonly string[]; opts: any }> = [];
    const fakeKey = crypto.randomBytes(32);

    const reader = new ChromeCookieReader({
      env: {
        SystemRoot: 'C:\\Windows',
        PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
        psmodulepath: 'C:\\Users\\Dev\\Documents\\PowerShell\\Modules',
        PSMODULEPATH: 'C:\\Other\\PS7\\Modules',
        USERPROFILE: 'C:\\Users\\Dev',
      },
      execFileSync: ((file: string, args: readonly string[], opts: any) => {
        calls.push({ file, args, opts });
        return `${fakeKey.toString('base64')}\r\n`;
      }) as any,
    });

    const out = reader._decryptDPAPI(Buffer.from('dpapi-ciphertext'));
    assert.ok(out);
    assert.equal(out.equals(fakeKey), true);
    assert.equal(calls[0].file, 'powershell.exe');
    assert.equal(calls[0].args[0], '-NoProfile');
    assert.equal(calls[0].args[1], '-NonInteractive');
    assert.equal(calls[0].args[2], '-Command');
    const script = String(calls[0].args[3]);
    assert.ok(script.indexOf('Add-Type -AssemblyName System.Security') >= 0);
    assert.ok(
      script.indexOf('Add-Type -AssemblyName System.Security') <
      script.indexOf('[System.Security.Cryptography.ProtectedData]::Unprotect')
    );
    assert.equal(calls[0].opts.windowsHide, true);
    assert.ok(calls[0].opts.env && typeof calls[0].opts.env === 'object');
    const envKeys = Object.keys(calls[0].opts.env);
    assert.equal(
      envKeys.some((k) => k.toLowerCase() === 'psmodulepath'),
      false,
      'PSModulePath must be stripped in every casing for Windows PowerShell 5.1'
    );
    assert.equal(calls[0].opts.env.SystemRoot, 'C:\\Windows');
    assert.equal(calls[0].opts.env.USERPROFILE, 'C:\\Users\\Dev');

    // Empty output must return null, not a truthy 0-byte Buffer
    const emptyReader = new ChromeCookieReader({
      execFileSync: (() => '   \r\n') as any,
    });
    assert.equal(emptyReader._decryptDPAPI(Buffer.from('dpapi-ciphertext')), null);
  } finally {
    setPlatformForTests(undefined);
  }
});

test('4.5 (ide): ChromeCookieReader decrypts v10 cookies and flags v20 App-Bound Encryption', () => {
  const reader = new ChromeCookieReader();
  const masterKey = crypto.randomBytes(32);
  const wrongKey = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);

  // Build valid v10 cookie
  const cipher10 = crypto.createCipheriv('aes-256-gcm', masterKey, nonce);
  const ct10 = Buffer.concat([cipher10.update('session-abc-123', 'utf8'), cipher10.final()]);
  const tag10 = cipher10.getAuthTag();
  const blob10 = Buffer.concat([Buffer.from('v10', 'ascii'), nonce, ct10, tag10]);

  const dec10 = reader._decryptCookieValueDetailed(blob10, masterKey);
  assert.deepEqual(dec10, { value: 'session-abc-123', appBound: false });

  // Build v20 cookie encrypted with an app-bound key (cannot be decrypted with classic DPAPI masterKey)
  const cipher20 = crypto.createCipheriv('aes-256-gcm', wrongKey, nonce);
  const ct20 = Buffer.concat([cipher20.update('secret-token', 'utf8'), cipher20.final()]);
  const tag20 = cipher20.getAuthTag();
  const blob20 = Buffer.concat([Buffer.from('v20', 'ascii'), nonce, ct20, tag20]);

  const dec20 = reader._decryptCookieValueDetailed(blob20, masterKey);
  assert.deepEqual(dec20, { value: null, appBound: true });
});

test('4.5 (ide): browser & cookie paths handle Cyrillic/spaces, empty LOCALAPPDATA, and Comet', () => {
  try {
    setPlatformForTests('win32');
    setWindowsCompat(true);

    const cyrillicLocal = 'C:\\Users\\Иван Иванов\\AppData\\Local';
    const expectedComet = 'C:\\Users\\Иван Иванов\\AppData\\Local\\Perplexity\\Comet\\User Data';

    const reader = new ChromeCookieReader({
      env: { LOCALAPPDATA: cyrillicLocal },
      existsSync: (p) => p === expectedComet,
    });
    const paths = reader._getBrowserPaths();
    assert.deepEqual(paths, [{ name: 'Comet', userDataDir: expectedComet }]);

    // When windowsCompat is OFF, Comet is not added and empty LOCALAPPDATA does not produce relative paths
    setWindowsCompat(false);
    assert.equal(getWindowsLocalAppData({ LOCALAPPDATA: '', USERPROFILE: 'C:\\Users\\Alice' }), '');
    const candidatesOff = getBrowserExecutableCandidates({
      env: { LOCALAPPDATA: '', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    });
    assert.equal(candidatesOff.every((c) => /^[A-Z]:\\/.test(c)), true);
    assert.equal(candidatesOff.some((c) => c.toLowerCase().includes('comet.exe')), false);

    // When windowsCompat is ON, USERPROFILE fallback resolves LOCALAPPDATA and includes Comet
    setWindowsCompat(true);
    const detected = detectBrowserExecutable({
      env: { LOCALAPPDATA: '', USERPROFILE: 'C:\\Users\\Иван Иванов' },
      existsSync: (p) => p === 'C:\\Users\\Иван Иванов\\AppData\\Local\\Perplexity\\Comet\\Application\\comet.exe',
    });
    assert.equal(detected, 'C:\\Users\\Иван Иванов\\AppData\\Local\\Perplexity\\Comet\\Application\\comet.exe');
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
  }
});

test('4.5 (ide): winIdeHelpers handles drive-letter casing, ripgrep candidates, absolute paths, and splitCommandLine', () => {
  try {
    setPlatformForTests('win32');

    assert.equal(sameFsPath('c:\\Users\\Dev\\app.ts', 'C:\\Users\\Dev\\app.ts'), true);
    assert.equal(normalizeFsPathKey('C:\\Users\\Dev\\..\\Dev\\app.ts'), 'c:\\users\\dev\\app.ts');

    const rg = ripgrepCandidates('C:\\Program Files\\Antigravity IDE\\resources\\app');
    assert.equal(rg.every((p) => p.endsWith('\\rg.exe')), true);
    assert.equal(rg.some((p) => p.includes('app.asar.unpacked')), true);

    assert.equal(isTrueAbsolutePath('C:\\Users\\Dev\\file.ts'), true);
    assert.equal(isTrueAbsolutePath('\\\\server\\share\\file.ts'), true);
    assert.equal(isTrueAbsolutePath('/src/index.ts'), false);

    // Windows paths must keep backslashes in both unquoted and double-quoted tokens
    assert.deepEqual(
      splitCommandLine('"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\Alice\\server.js --name "a \\"b\\""'),
      ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\Alice\\server.js', '--name', 'a "b"']
    );

    // On Linux, POSIX backslash escaping is preserved
    setPlatformForTests('linux');
    assert.equal(sameFsPath('/tmp/File.ts', '/tmp/file.ts'), false);
    assert.deepEqual(
      splitCommandLine('node /tmp/my\\ file.js "a\\"b"'),
      ['node', '/tmp/my file.js', 'a"b']
    );
  } finally {
    setPlatformForTests(undefined);
  }
});

test('4.5 (ide): webview winHelpers handles shortcuts, IME keyCode 229, Windows markdown paths, and file links', () => {
  assert.equal(isMacPlatform('MacIntel', ''), true);
  assert.equal(isMacPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), false);
  assert.equal(modeCycleShortcutHint(true), '⌘. next mode · ⌘⇧. previous');
  assert.equal(modeCycleShortcutHint(false), 'Ctrl+. next mode · Ctrl+Shift+. previous');

  assert.equal(isImeComposingEvent({ isComposing: true, keyCode: 13 }), true);
  assert.equal(isImeComposingEvent({ isComposing: false, keyCode: 229 }), true);
  assert.equal(isImeComposingEvent({ isComposing: false, keyCode: 13 }), false);

  const mdIn = 'See C:\\Users\\_dev\\*test*\\app.ts and `C:\\Users\\_keep\\a.ts` and\n```\nC:\\raw\\path\n```';
  const mdOut = preserveWindowsPathsInMarkdown(mdIn);
  assert.ok(mdOut.includes('C:\\\\Users\\\\_dev\\\\*test*\\\\app.ts'));
  assert.ok(mdOut.includes('`C:\\Users\\_keep\\a.ts`'));
  assert.ok(mdOut.includes('```\nC:\\raw\\path\n```'));

  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const linked = linkifyInlineFileCodes(
    'Open <code>src\\agent\\controller.ts:42</code> or <code>C:\\Users\\dev\\app.ts:10</code>',
    esc
  );
  assert.ok(linked.includes('data-file="src\\agent\\controller.ts" data-line="42"'));
  assert.ok(linked.includes('data-file="C:\\Users\\dev\\app.ts" data-line="10"'));
});

test('4.5 (ide): scripts/install.ps1 includes PowerShell 5.1 safety guards', () => {
  const ps1 = fs.readFileSync(path.join(process.cwd(), 'scripts', 'install.ps1'), 'utf8');
  assert.ok(ps1.includes("-ProgressPreference = 'SilentlyContinue'") || ps1.includes("$ProgressPreference = 'SilentlyContinue'"));
  assert.ok(ps1.includes('-bor [Net.SecurityProtocolType]::Tls12'));
  assert.ok(ps1.includes('Test-Path -LiteralPath'));
  assert.ok(ps1.includes('Get-FileHash -LiteralPath'));
  assert.ok(ps1.includes('0xFEFF'));
  assert.ok(ps1.includes("$ErrorActionPreference = 'Continue'"));
});
