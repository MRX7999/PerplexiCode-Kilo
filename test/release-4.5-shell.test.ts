import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { isWindows, setPlatformForTests, setWindowsCompat, windowsCompat } from '../src/core/platform';
import { getModeBySlug } from '../src/agent/modes';
import { buildSystemPrompt, defaultShellLine } from '../src/agent/prompts';
import {
  fullAutoCommandBlock,
  globToRegex,
  insertContent,
  isBroadScanRoot,
  isCommandAutoApproved,
  isInsideWorkspace,
  resolveWorkspacePath,
  searchAndReplaceContent,
  spawnShellCommand,
  toPosixRelative,
} from '../src/agent/tools';
import {
  activeShell,
  activeShellKind,
  codePageToEncoding,
  createConsoleDecoder,
  decodeConsoleOutput,
  detectWindowsShell,
  findGitBash,
  findPwsh,
  findWindowsPowerShell,
  createClixmlFilter,
  decodeClixml,
  joinCmdLines,
  killProcessTree,
  mergeEnv,
  setActiveShellForTests,
  shellSpawnSpec,
  ShellInfo,
} from '../src/agent/winShell';

/** Runs `fn` as if on Windows with the compatibility layer `compat`; always restores the overrides. */
async function onWindows<T>(compat: boolean, fn: () => T | Promise<T>): Promise<T> {
  try {
    setPlatformForTests('win32');
    setWindowsCompat(compat);
    return await fn();
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
    setActiveShellForTests(undefined);
  }
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 777;
  kill(): boolean {
    return true;
  }
}

const GIT = 'C:\\Program Files\\Git';
const FAKE_ENV: NodeJS.ProcessEnv = {
  Path: `C:\\Windows\\System32;${GIT}\\cmd;C:\\Program Files\\PowerShell\\7`,
  ProgramFiles: 'C:\\Program Files',
  SystemRoot: 'C:\\Windows',
  COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
};

function existsIn(files: string[]): (file: string) => boolean {
  const set = new Set(files.map((file) => file.toLowerCase()));
  return (file) => set.has(file.toLowerCase());
}

test('4.5 (shell): platform override and experimental Windows compatibility switch', () => {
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

test('4.5 (shell): shell detection order Git Bash > pwsh 7 > Windows PowerShell > cmd, never WSL bash', () => {
  const all = [
    `${GIT}\\cmd\\git.exe`, `${GIT}\\bin\\bash.exe`,
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\bash.exe',
  ];
  assert.deepEqual(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(all) }), { kind: 'bash', path: `${GIT}\\bin\\bash.exe`, label: 'Git Bash (bash)' });
  assert.equal(findGitBash(FAKE_ENV, existsIn(all)), `${GIT}\\bin\\bash.exe`);
  // Only WSL bash in System32: not Git Bash.
  const noGit = all.filter((file) => !file.startsWith(GIT));
  assert.equal(findGitBash(FAKE_ENV, existsIn(noGit)), undefined);
  assert.equal(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(noGit) }).kind, 'pwsh');
  assert.equal(findPwsh(FAKE_ENV, existsIn(noGit)), 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');
  const only51 = noGit.filter((file) => !file.includes('PowerShell\\7'));
  assert.equal(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(only51) }).kind, 'powershell');
  assert.equal(findWindowsPowerShell(FAKE_ENV, existsIn(only51)), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(detectWindowsShell({ env: FAKE_ENV, exists: () => false }), { kind: 'cmd', path: 'C:\\Windows\\System32\\cmd.exe', label: 'cmd.exe' });
  // Git found via standard location even when not on PATH; usr\bin\bash.exe fallback.
  assert.equal(findGitBash({ ProgramFiles: 'C:\\Program Files' }, existsIn([`${GIT}\\usr\\bin\\bash.exe`])), `${GIT}\\usr\\bin\\bash.exe`);
  // Git in a mingw64\bin PATH entry (portable git) and lowercase "path" variable.
  assert.equal(findGitBash({ path: 'D:\\PortableGit\\mingw64\\bin' }, existsIn(['D:\\PortableGit\\mingw64\\bin\\git.exe', 'D:\\PortableGit\\bin\\bash.exe'])), 'D:\\PortableGit\\bin\\bash.exe');
  // Explicit preference wins when available, is ignored when not.
  assert.equal(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(all), preferred: 'pwsh' }).kind, 'pwsh');
  assert.equal(detectWindowsShell({ env: { ...FAKE_ENV, PCODE_WINDOWS_SHELL: 'cmd' }, exists: existsIn(all) }).kind, 'cmd');
  assert.equal(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(noGit), preferred: 'bash' }).kind, 'pwsh');
  assert.equal(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(all), preferred: 'C:\\Windows\\System32\\bash.exe' }).kind, 'bash');
  assert.equal(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(all), preferred: 'C:\\Windows\\System32\\bash.exe' }).path, `${GIT}\\bin\\bash.exe`);
  // An explicit System32 PowerShell path is honoured (only bash.exe there is WSL).
  const ps51 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  assert.deepEqual(detectWindowsShell({ env: FAKE_ENV, exists: existsIn(all), preferred: ps51 }), { kind: 'powershell', path: ps51, label: 'Windows PowerShell 5.1' });
});

test('4.5 (shell): activeShell is cmd.exe with compat OFF (4.4) and $SHELL on macOS/Linux', async () => {
  await onWindows(false, () => {
    assert.equal(activeShellKind(), 'cmd');
    assert.equal(defaultShellLine(), 'cmd.exe');
  });
  if (process.platform !== 'win32') {
    assert.equal(activeShellKind(), 'bash');
    assert.equal(activeShell().path, process.env.SHELL || '/bin/zsh');
    assert.equal(defaultShellLine(), process.env.SHELL || '/bin/zsh');
  }
});

test('4.5 (shell): spawn specs per shell (cmd multi-line, UTF-8 preamble, PowerShell -EncodedCommand, CRLF)', async () => {
  await onWindows(true, () => {
    const cmd: ShellInfo = { kind: 'cmd', path: 'cmd.exe', label: 'cmd.exe' };
    // cmd /c runs only the first line of its command line: lines are joined, ^ continues a line.
    assert.equal(joinCmdLines('echo a\r\necho b ^\n  c\n\n'), 'echo a&echo b   c');
    assert.equal(joinCmdLines('  set X=foo  '), '  set X=foo  ');
    assert.equal(joinCmdLines('set X=foo\necho %X%'), 'set X=foo&echo %X%');
    assert.equal(joinCmdLines('echo ^^\necho next'), 'echo ^^&echo next');
    assert.equal(joinCmdLines('echo ^^^\nnext'), 'echo ^^next');
    assert.deepEqual(shellSpawnSpec(cmd, 'echo "a b" && dir', false), { file: 'cmd.exe', args: ['/d', '/s', '/c', '"echo "a b" && dir"'], windowsVerbatimArguments: true });
    // UTF-8: outer cmd switches the code page, inner cmd gets the untouched command via !PCODE_CMD_LINE!.
    assert.deepEqual(shellSpawnSpec(cmd, 'echo 1\necho "a & b" ^& 100%', true), {
      file: 'cmd.exe',
      args: ['/d', '/v:on', '/s', '/c', '"chcp 65001>nul 2>nul & "cmd.exe" /d /s /c !PCODE_CMD_LINE!"'],
      windowsVerbatimArguments: true,
      env: { PCODE_CMD_LINE: '"echo 1&echo "a & b" ^& 100%"' },
    });

    for (const kind of ['pwsh', 'powershell'] as const) {
      const spec = shellSpawnSpec({ kind, path: `${kind}.exe`, label: kind }, "Write-Output \"it's\" 'ok'\r\nexit 3", true);
      assert.equal(spec.windowsVerbatimArguments, false);
      assert.deepEqual(spec.args.slice(0, 8), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand']);
      const script = Buffer.from(spec.args[8], 'base64').toString('utf16le');
      assert.match(script, /\[Console\]::OutputEncoding=\$pcodeUtf8/);
      assert.match(script, /\$ProgressPreference='SilentlyContinue'/);
      assert.ok(script.includes("Write-Output \"it's\" 'ok'\nexit 3\n"));
      assert.ok(!script.includes('\r'));
      assert.match(script, /exit \$LASTEXITCODE/);
      const plain = Buffer.from(shellSpawnSpec({ kind, path: `${kind}.exe`, label: kind }, 'dir', false).args[8], 'base64').toString('utf16le');
      assert.ok(!plain.includes('OutputEncoding'));
    }

    const bash = shellSpawnSpec({ kind: 'bash', path: `${GIT}\\bin\\bash.exe`, label: 'Git Bash' }, 'ls -la &&\r\necho done', true);
    assert.deepEqual(bash, { file: `${GIT}\\bin\\bash.exe`, args: ['-c', 'eval "$PCODE_BASH_COMMAND"'], windowsVerbatimArguments: false, env: { PCODE_BASH_COMMAND: 'chcp.com 65001 >/dev/null 2>&1; ls -la &&\necho done' } });
  });
});

test('4.5 (shell): Windows env merge is case-insensitive (PATH replaces Path, no duplicates)', async () => {
  await onWindows(true, () => {
    const merged = mergeEnv({ Path: 'C:\\a', Foo: '1' }, { PATH: 'C:\\b' }, { foo: undefined });
    assert.deepEqual(merged, { PATH: 'C:\\b' });
  });
  if (process.platform !== 'win32') {
    assert.deepEqual(mergeEnv({ Path: 'a' }, { PATH: 'b' }), { Path: 'a', PATH: 'b' });
  }
});

test('4.5 (shell): Windows PowerShell 5.1 does not inherit PowerShell 7 PSModulePath; pwsh 7 does', async () => {
  for (const compat of [true, false]) {
    await onWindows(compat, async () => {
      const envFor = async (shell: ShellInfo) => {
        let seen: NodeJS.ProcessEnv | undefined;
        await spawnShellCommand('Get-FileHash x', 'C:\\proj', {
          signal: new AbortController().signal,
          timeoutMs: 0,
          shell,
          env: { psmodulepath: 'C:\\Program Files\\PowerShell\\7\\Modules' },
          spawn: (_file, _args, options) => {
            seen = options.env as NodeJS.ProcessEnv;
            const child = new FakeChild();
            setImmediate(() => child.emit('close', 0));
            return child as never;
          },
        });
        return Object.keys(seen || {}).filter((key) => key.toLowerCase() === 'psmodulepath');
      };
      assert.deepEqual(await envFor({ kind: 'powershell', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', label: 'Windows PowerShell 5.1' }), []);
      assert.deepEqual(await envFor({ kind: 'pwsh', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', label: 'pwsh' }), ['psmodulepath']);
    });
  }
});

const SAMPLE_CLIXML = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj><S S="Error">Read-Host : Windows PowerShell is in NonInteractive mode. Read &amp; Prompt &lt;x&gt;_x000D__x000A_</S><S S="Error">At line:2 char:1_x000D__x000A_</S><S S="Warning">careful_x000D__x000A_</S></Objs>';
const SAMPLE_TEXT = 'Read-Host : Windows PowerShell is in NonInteractive mode. Read & Prompt <x>\nAt line:2 char:1\nWARNING: careful\n';

test('4.5 (shell): PowerShell CLIXML stderr is decoded to readable text (whole, split and mixed)', async () => {
  assert.equal(decodeClixml(SAMPLE_CLIXML), SAMPLE_TEXT);
  const whole = createClixmlFilter();
  assert.equal(whole.write(`plain before\n${SAMPLE_CLIXML}\nplain after\n`) + whole.end(), `plain before\n${SAMPLE_TEXT}plain after\n`);
  for (const size of [1, 3, 7, 50]) {
    const filter = createClixmlFilter();
    let out = '';
    const input = `x${SAMPLE_CLIXML}`;
    for (let i = 0; i < input.length; i += size) out += filter.write(input.slice(i, i + size));
    out += filter.end();
    assert.equal(out, `x${SAMPLE_TEXT}`, `chunk size ${size}`);
  }
  const plain = createClixmlFilter();
  assert.equal(plain.write('a < b #1') + plain.write(' ok\n') + plain.end(), 'a < b #1 ok\n');

  await onWindows(true, async () => {
    for (const kind of ['pwsh', 'powershell', 'bash'] as const) {
      const result = await spawnShellCommand('Read-Host', 'C:\\proj', {
        signal: new AbortController().signal,
        timeoutMs: 0,
        shell: { kind, path: `${kind}.exe`, label: kind },
        spawn: () => {
          const child = new FakeChild();
          setImmediate(() => {
            const bytes = Buffer.from(SAMPLE_CLIXML, 'utf8');
            child.stderr.write(bytes.subarray(0, 40));
            child.stderr.write(bytes.subarray(40));
            child.emit('close', 1);
          });
          return child as never;
        },
      });
      if (kind === 'bash') {
        assert.match(result.output, /CLIXML/);
      } else {
        assert.equal(result.output, SAMPLE_TEXT);
      }
    }
  });
});

test('4.5 (shell): killProcessTree uses taskkill /T /F on Windows', async () => {
  await onWindows(true, () => {
    const calls: string[][] = [];
    let killed = 0;
    killProcessTree({ pid: 4242, kill: () => { killed += 1; return true; } }, (file, args) => calls.push([file, ...args]));
    assert.deepEqual(calls, [['taskkill', '/PID', '4242', '/T', '/F']]);
    assert.equal(killed, 0);
  });
});

test('4.5 (shell): console decoding keeps split UTF-8 characters and decodes OEM cp866 Cyrillic', async () => {
  const utf8 = Buffer.from('Привет, мир ✓', 'utf8');
  const decoder = createConsoleDecoder();
  let text = '';
  for (let i = 0; i < utf8.length; i += 1) {
    text += decoder.write(utf8.subarray(i, i + 1));
  }
  text += decoder.end();
  assert.equal(text, 'Привет, мир ✓');

  const cp866 = Buffer.from([0x8f, 0xe0, 0xa8, 0xa2, 0xa5, 0xe2, 0x0d, 0x0a]); // "Привет\r\n" in cp866
  assert.equal(codePageToEncoding(866), 'ibm866');
  const oem = createConsoleDecoder({ oemFallback: true, encoding: 'ibm866' });
  assert.equal(oem.write(cp866) + oem.end(), 'Привет\r\n');
  // TextDecoder has no ibm437/ibm850: built-in tables (cp437 0x82 = é, 0x9C = £).
  assert.equal(decodeConsoleOutput(Buffer.from([0x82, 0x9c]), 'ibm437').length, 2);
  await onWindows(true, () => {
    assert.equal(decodeConsoleOutput(Buffer.from([0x43, 0x61, 0x66, 0x82, 0x20, 0x9c]), 'ibm437'), 'Café £');
    assert.equal(decodeConsoleOutput(Buffer.from([0x82, 0x9d, 0xe1]), 'ibm850'), 'éØß');
    assert.equal(decodeConsoleOutput(cp866, 'ibm866'), 'Привет\r\n');
    assert.equal(decodeConsoleOutput(utf8, 'ibm866'), 'Привет, мир ✓');
  });
});

test('4.5 (shell): spawnShellCommand on Windows passes shell, args, env and stdio; compat OFF keeps 4.4', async () => {
  const shell: ShellInfo = { kind: 'bash', path: `${GIT}\\bin\\bash.exe`, label: 'Git Bash (bash)' };
  await onWindows(true, async () => {
    let seen: { file: string; args: string[]; options: Record<string, unknown> } | undefined;
    const result = await spawnShellCommand('echo привет', 'C:\\proj', {
      signal: new AbortController().signal,
      timeoutMs: 0,
      shell,
      env: { PATH: 'C:\\bin' },
      spawn: (file, args, options) => {
        seen = { file, args, options: options as Record<string, unknown> };
        const child = new FakeChild();
        setImmediate(() => {
          const bytes = Buffer.from('привет\r\n', 'utf8');
          child.stdout.write(bytes.subarray(0, 3));
          child.stdout.write(bytes.subarray(3, bytes.length - 1)); // ends with \r
          child.stdout.write(bytes.subarray(bytes.length - 1)); // \n alone
          child.emit('exit', 0);
          child.emit('close', 0);
        });
        return child as never;
      },
    });
    assert.equal(result.output, 'привет\n');
    assert.equal(result.exitCode, 0);
    assert.equal(seen?.file, shell.path);
    assert.deepEqual(seen?.args, ['-c', 'eval "$PCODE_BASH_COMMAND"']);
    assert.equal((seen?.options.env as NodeJS.ProcessEnv).PCODE_BASH_COMMAND, 'chcp.com 65001 >/dev/null 2>&1; echo привет');
    assert.deepEqual(seen?.options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(seen?.options.windowsHide, true);
    assert.equal(seen?.options.detached, false);
    const env = seen?.options.env as NodeJS.ProcessEnv;
    assert.equal(Object.keys(env).filter((key) => key.toLowerCase() === 'path').length, 1);
    assert.equal(env.PATH, 'C:\\bin');
    assert.equal(env.CHERE_INVOKING, '1');
    assert.equal(env.PYTHONIOENCODING, 'utf-8');
  });

  await onWindows(false, async () => {
    let seen: { file: string; args: string[]; options: Record<string, unknown> } | undefined;
    await spawnShellCommand('echo hi', 'C:\\proj', {
      signal: new AbortController().signal,
      timeoutMs: 0,
      spawn: (file, args, options) => {
        seen = { file, args, options: options as Record<string, unknown> };
        const child = new FakeChild();
        setImmediate(() => child.emit('close', 0));
        return child as never;
      },
    });
    assert.deepEqual(seen?.args, ['/d', '/s', '/c', '"echo hi"']);
    assert.equal(seen?.options.windowsVerbatimArguments, true);
    assert.equal(seen?.options.stdio, undefined);
  });
});

test('4.5 (shell): timeout kills the tree and returns even if a background process keeps the pipes open', async () => {
  await onWindows(true, async () => {
    let killed = 0;
    const leftover = new FakeChild();
    const started = Date.now();
    const result = await spawnShellCommand('start server', 'C:\\proj', {
      signal: new AbortController().signal,
      timeoutMs: 50,
      shell: { kind: 'cmd', path: 'cmd.exe', label: 'cmd.exe' },
      killTree: () => { killed += 1; },
      spawn: () => leftover as never, // never emits close
    });
    assert.equal(killed, 1);
    assert.equal(result.timedOut, true);
    assert.equal(leftover.stdout.destroyed, true);
    assert.equal(leftover.stderr.destroyed, true);
    assert.ok(Date.now() - started < 10_000);
  });
});

test('4.5 (shell): Windows path helpers (drive casing, UNC, ~, file URIs, Git Bash /c/ paths, other drives)', async () => {
  await onWindows(true, () => {
    assert.equal(resolveWorkspacePath('C:\\Proj', 'src/a.ts'), 'C:\\Proj\\src\\a.ts');
    assert.equal(resolveWorkspacePath('C:\\Proj', '"src\\Мой файл.ts"'), 'C:\\Proj\\src\\Мой файл.ts');
    assert.equal(resolveWorkspacePath('C:\\Proj', '~\\notes\\a.md', 'C:\\Users\\Иван'), 'C:\\Users\\Иван\\notes\\a.md');
    assert.equal(resolveWorkspacePath('C:\\Proj', '~/notes/a.md', 'C:\\Users\\Иван'), 'C:\\Users\\Иван\\notes\\a.md');
    assert.equal(resolveWorkspacePath('C:\\Proj', 'file:///D:/x/y%20z.ts'), 'D:\\x\\y z.ts');
    assert.equal(resolveWorkspacePath('C:\\Proj', '/d/work/a.ts'), 'D:\\work\\a.ts');
    assert.equal(toPosixRelative('c:\\proj', 'C:\\Proj\\src\\a.ts'), 'src/a.ts');
    assert.equal(toPosixRelative('C:\\Proj', 'C:\\Proj'), '.');
    assert.equal(isInsideWorkspace('c:\\Proj', 'C:\\PROJ\\src\\a.ts'), true);
    assert.equal(isInsideWorkspace('C:\\Proj', 'D:\\Proj\\a.ts'), false);
    assert.equal(isInsideWorkspace('C:\\Proj', 'C:\\Project2\\a.ts'), false);
    assert.equal(isInsideWorkspace('\\\\server\\share\\proj', '\\\\server\\share\\proj\\a.ts'), true);
    assert.equal(isInsideWorkspace('\\\\server\\share\\proj', '\\\\other\\share\\proj\\a.ts'), false);
    assert.equal(isBroadScanRoot('C:\\', 'C:\\Users\\x'), true);
    assert.equal(isBroadScanRoot('c:\\users\\X\\', 'C:\\Users\\x'), true);
    assert.equal(isBroadScanRoot('C:\\Users\\x\\proj', 'C:\\Users\\x'), false);
    assert.ok(globToRegex('src\\**\\*.ts').test('src/a/b.ts'));
  });
  await onWindows(false, () => {
    // Without the compat layer /d/work stays a path on the current drive (4.4).
    assert.equal(resolveWorkspacePath('C:\\Proj', '/d/work/a.ts'), 'C:\\d\\work\\a.ts');
  });
});

test('4.5 (shell): UTF-8 BOM stays at the start for insert_content and search_and_replace', () => {
  const bom = '\uFEFFline1\r\nline2\r\n';
  assert.equal(insertContent(bom, 1, 'line0'), '\uFEFFline0\r\nline1\r\nline2\r\n');
  const replaced = searchAndReplaceContent(bom, { search: '^line1', replace: 'first', useRegex: true });
  assert.equal(replaced.content, '\uFEFFfirst\r\nline2\r\n');
  assert.equal(replaced.replacements, 1);
});

test('4.5 (shell): Windows approval wiring (cmd /c wrappers, case-insensitive exe, RunAs elevation)', async () => {
  await onWindows(true, () => {
    assert.ok(fullAutoCommandBlock('cmd /c GIT.EXE push', ['*'], ['git push']));
    assert.ok(fullAutoCommandBlock('Start-Process powershell -Verb RunAs', ['*'], []));
    assert.equal(isCommandAutoApproved('Start-Process powershell -Verb RunAs', ['*'], []), false);
    assert.equal(fullAutoCommandBlock('git status', ['*'], ['git push']), undefined);
  });
});

test('4.5 (shell): system prompt states the active Windows shell and its syntax rules (compat only)', async () => {
  const settings = { diffEnabled: true, language: 'auto', modeInstructions: {}, customInstructions: '' } as never;
  const build = () => buildSystemPrompt({ mode: getModeBySlug('code')!, cwd: 'C:\\proj', settings, rules: '', webSearch: false });
  const cases: Array<[ShellInfo, RegExp]> = [
    [{ kind: 'bash', path: `${GIT}\\bin\\bash.exe`, label: 'Git Bash (bash)' }, /Git Bash \(bash from Git for Windows, not WSL\)/],
    [{ kind: 'pwsh', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', label: 'PowerShell 7 (pwsh)' }, /\$env:NAME/],
    [{ kind: 'powershell', path: 'powershell.exe', label: 'Windows PowerShell 5.1' }, /&& and \|\| do NOT exist in 5\.1/],
    [{ kind: 'cmd', path: 'C:\\Windows\\System32\\cmd.exe', label: 'cmd.exe' }, /set NAME=value and %NAME%/],
  ];
  for (const [shell, rule] of cases) {
    await onWindows(true, () => {
      setActiveShellForTests(shell);
      const prompt = build();
      assert.ok(prompt.includes(`Default Shell: ${shell.label} (${shell.path.split('\\').join('/')})`), prompt.slice(-1500));
      assert.match(prompt, /WINDOWS SHELL RULES/);
      assert.match(prompt, rule);
    });
  }
  await onWindows(false, () => {
    const prompt = build();
    assert.ok(prompt.includes('Default Shell: cmd.exe\n'));
    assert.ok(!prompt.includes('WINDOWS SHELL RULES'));
  });
  if (process.platform !== 'win32') {
    assert.ok(!build().includes('WINDOWS SHELL RULES'));
  }
});

// Real Windows only (GitHub Actions windows-latest has Git Bash, pwsh 7, Windows PowerShell and cmd):
// quoting, Cyrillic output, exit codes and multi-line commands through every shell that is installed.
// Every shell and check runs even when one fails; diagnostics (raw bytes, code page) are printed for all.
test('4.5 (shell): real Windows shells run quoting, Cyrillic, exit codes and multi-line commands', { skip: process.platform !== 'win32' }, async () => {
  const shells: ShellInfo[] = [];
  const bash = findGitBash();
  if (bash) shells.push({ kind: 'bash', path: bash, label: 'Git Bash' });
  const pwsh = findPwsh();
  if (pwsh) shells.push({ kind: 'pwsh', path: pwsh, label: 'pwsh' });
  const ps = findWindowsPowerShell();
  if (ps) shells.push({ kind: 'powershell', path: ps, label: 'powershell' });
  shells.push({ kind: 'cmd', path: process.env.COMSPEC || 'cmd.exe', label: 'cmd.exe' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcode shell Тест-'));
  type Check = { name: string; command: string; verify: (r: { exitCode: number | null; output: string; timedOut: boolean }) => boolean };
  const ps1 = (): Check[] => [
    { name: 'echo', command: `Write-Output "Привет мир" 'single'`, verify: (r) => r.exitCode === 0 && /Привет мир/.test(r.output) && /single/.test(r.output) },
    { name: 'exit', command: 'Write-Output before; exit 3', verify: (r) => r.exitCode === 3 && /before/.test(r.output) },
    { name: 'multi', command: 'Write-Output one\nWrite-Output two', verify: (r) => /one[\s\S]*two/.test(r.output) },
    { name: 'env', command: `$env:PCODE_T = 'ok'; Write-Output "v=$env:PCODE_T"`, verify: (r) => /v=ok/.test(r.output) },
    { name: 'module', command: 'Set-Content -Path h.txt -Value x; Write-Output (Get-FileHash -Path h.txt).Hash.Length', verify: (r) => /\b64\b/.test(r.output) },
    { name: 'no-stdin', command: 'Read-Host "name"', verify: (r) => r.exitCode !== 0 && !r.timedOut && /NonInteractive/i.test(r.output) && !/CLIXML|_x000D_|<Objs/.test(r.output) },
    { name: 'write-error', command: 'Write-Error boom; exit 1', verify: (r) => r.exitCode === 1 && /boom/.test(r.output) && !/CLIXML|_x000D_|<Objs/.test(r.output) },
    { name: 'progress', command: 'Set-Content -Path z.txt -Value x; Compress-Archive -Path z.txt -DestinationPath z.zip -Force; Write-Output zipped', verify: (r) => r.exitCode === 0 && /zipped/.test(r.output) && !/CLIXML|<Objs/.test(r.output) },
    { name: 'native-cyrillic', command: `node -e "console.log('Привет')"`, verify: (r) => /Привет/.test(r.output) },
  ];
  const checks: Record<ShellInfo['kind'], Check[]> = {
    bash: [
      { name: 'echo', command: `echo "Привет мир" 'single'`, verify: (r) => r.exitCode === 0 && /Привет мир/.test(r.output) && /single/.test(r.output) },
      { name: 'exit', command: 'echo before; exit 3', verify: (r) => r.exitCode === 3 && /before/.test(r.output) },
      { name: 'multi', command: 'echo one\necho two', verify: (r) => /one[\s\S]*two/.test(r.output) },
      { name: 'env', command: 'export PCODE_T=ok && echo "v=$PCODE_T"', verify: (r) => /v=ok/.test(r.output) },
      { name: 'native-cyrillic', command: `node -e "console.log('Привет')"`, verify: (r) => /Привет/.test(r.output) },
      // msys2 argv re-parsing must not touch the command: quotes, backslashes, globs, braces, heredoc.
      { name: 'msys-argv', command: `printf '%s|' '{"a":"C:\\x"}' "*" '{a,b}' "~"; echo`, verify: (r) => r.output.includes('{"a":"C:\\x"}|*|{a,b}|~|') },
      // Byte-for-byte what the same line prints under real bash on Linux (expected values computed there).
      { name: "linux-parity-printf-json-backslashes", command: "printf '%s\\n' '{\"p\":\"C:\\\\Users\\\\x\"}'", verify: (r) => r.exitCode === 0 && r.output === "{\"p\":\"C:\\\\Users\\\\x\"}\n" },
      { name: "linux-parity-escaped-dquotes", command: "echo \"a \\\"b\\\" c\"", verify: (r) => r.exitCode === 0 && r.output === "a \"b\" c\n" },
      { name: "linux-parity-squote-concat", command: "echo 'it'\"'\"'s'", verify: (r) => r.exitCode === 0 && r.output === "it's\n" },
      { name: "linux-parity-glob-brace", command: "echo '*.md' {a,b}", verify: (r) => r.exitCode === 0 && r.output === "*.md a b\n" },
      { name: "linux-parity-node-argv", command: "node -e \"console.log(JSON.stringify(process.argv.slice(1)))\" 'a b' \"c\\\\d\"", verify: (r) => r.exitCode === 0 && r.output === "[\"a b\",\"c\\\\d\"]\n" },
      { name: 'heredoc', command: "cat <<'EOF'\nline \\ $HOME\nEOF", verify: (r) => r.output.includes('line \\ $HOME') },
    ],
    pwsh: ps1(),
    powershell: ps1(),
    cmd: [
      { name: 'echo', command: 'echo Привет мир single', verify: (r) => r.exitCode === 0 && /Привет мир/.test(r.output) && /single/.test(r.output) },
      { name: 'exit', command: 'echo before & exit /b 3', verify: (r) => r.exitCode === 3 && /before/.test(r.output) },
      { name: 'multi', command: 'echo one\necho two', verify: (r) => /one[\s\S]*two/.test(r.output) },
      { name: 'env', command: 'set PCODE_T=ok&& call echo v=%PCODE_T%', verify: (r) => /v=ok/.test(r.output) },
      { name: 'quotes-amp', command: 'echo "a & b" && echo 100%% ^& done', verify: (r) => r.exitCode === 0 && /"a & b"/.test(r.output) && /& done/.test(r.output) },
      { name: 'codepage', command: 'chcp', verify: (r) => /65001/.test(r.output) },
      { name: 'native-cyrillic', command: `node -e "console.log('Привет')"`, verify: (r) => /Привет/.test(r.output) },
    ],
  };
  const failures: string[] = [];
  try {
    for (const shell of shells) {
      await onWindows(true, async () => {
        for (const check of checks[shell.kind]) {
          let raw = Buffer.alloc(0);
          const result = await spawnShellCommand(check.command, dir, {
            signal: new AbortController().signal,
            timeoutMs: 60_000,
            shell,
            spawn: (file, args, options) => {
              const child = cp.spawn(file, args, options);
              child.stdout?.on('data', (chunk: Buffer) => { raw = Buffer.concat([raw, chunk]); });
              child.stderr?.on('data', (chunk: Buffer) => { raw = Buffer.concat([raw, chunk]); });
              return child;
            },
          });
          const ok = check.verify(result);
          const line = `[win-shell] ${ok ? 'ok  ' : 'FAIL'} ${shell.kind}/${check.name} exit=${result.exitCode} timedOut=${result.timedOut} output=${JSON.stringify(result.output.slice(0, 300))} hex=${raw.subarray(0, 80).toString('hex')}`;
          console.log(line);
          if (!ok) failures.push(line);
        }
      });
    }
    // Code page diagnostics: console code page of a plain (4.4-style) cmd and the OEM/ANSI defaults.
    const plain = cp.spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', 'chcp'], { windowsHide: true, encoding: 'latin1' });
    console.log(`[win-shell] plain cmd chcp: ${JSON.stringify(plain.stdout)} ${JSON.stringify(plain.stderr)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(failures, []);
});
