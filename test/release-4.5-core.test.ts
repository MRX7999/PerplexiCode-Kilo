import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { isWindows, setPlatformForTests, setWindowsCompat, windowsCompat } from '../src/core/platform';
import {
  fileUriToPath,
  isNamedPipePath,
  lspUriKey,
  msysToWindowsPath,
  renameWithRetrySync,
  resolveIpcPath,
  samePath,
  stripBom,
} from '../src/core/winCore';
import { defaultHookRunner, HOOK_NO_GIT_BASH_HINT, HookEngine, HookRunResult, hookSpawnSpec } from '../src/core/hooks';
import { enforceWorktreeCommandIsolation, windowsRawSegments } from '../src/core/worktree';
import { isCheckCommand, windowsCheckSpelling } from '../src/core/verification';
import { loadMemory } from '../src/core/agents';
import { FileSecretStorage } from '../src/core/nodeStores';
import { isTrusted, windowsBrowserOpenCommand } from '../src/cli/index';

const realWindows = process.platform === 'win32';

/** Runs `fn` as if on Windows with the compatibility layer set to `compat`. */
function asWindows<T>(compat: boolean | undefined, fn: () => T): T {
  setPlatformForTests('win32');
  setWindowsCompat(compat);
  try {
    return fn();
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
  }
}

test('4.5 (core): platform override and experimental Windows compatibility switch', () => {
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

test('4.5 (core): BOM, MSYS paths and Windows path comparison', () => {
  assert.equal(stripBom('\uFEFF{"a":1}'), '{"a":1}');
  assert.equal(stripBom('{"a":1}'), '{"a":1}');
  assert.equal(msysToWindowsPath('/c/Users/Иван/wt'), 'C:\\Users\\Иван\\wt');
  assert.equal(msysToWindowsPath('/cygdrive/d/work'), 'D:\\work');
  assert.equal(msysToWindowsPath('/d'), 'D:\\');
  assert.equal(msysToWindowsPath('relative/path'), 'relative/path');
  assert.equal(msysToWindowsPath('C:\\already'), 'C:\\already');
  asWindows(true, () => {
    assert.equal(samePath('C:\\Users\\Me\\Proj', 'c:/users/me/proj/'), true);
    assert.equal(samePath('C:\\Users\\Me\\Proj', 'C:\\Users\\Me\\Other'), false);
  });
});

test('4.5 (core): LSP file URIs from Windows language servers map back to paths and match sent URIs', () => {
  assert.equal(fileUriToPath('file:///c%3A/Users/x/src/a.ts', true), 'C:\\Users\\x\\src\\a.ts');
  assert.equal(fileUriToPath('file:///C:/Users/x/src/a.ts', true), 'C:\\Users\\x\\src\\a.ts');
  assert.equal(fileUriToPath('file:///C:/Users/%D0%98%D0%B2%D0%B0%D0%BD/a.ts', true), 'C:\\Users\\Иван\\a.ts');
  assert.equal(fileUriToPath('file://server/share/dir/a.ts', true), '\\\\server\\share\\dir\\a.ts');
  assert.throws(() => fileUriToPath('untitled:Untitled-1', true));
  // What we send (pathToFileURL on Windows) vs what typescript-language-server publishes (vscode-uri).
  const sent = 'file:///C:/Users/%D0%98%D0%B2%D0%B0%D0%BD/proj/a.ts';
  const published = 'file:///c%3A/Users/%d0%98%d0%b2%d0%b0%d0%bd/proj/a.ts';
  assert.equal(lspUriKey(sent, true), lspUriKey(published, true));
  // POSIX keys are untouched (case-sensitive file systems).
  assert.equal(lspUriKey('file:///home/A.ts', false), 'file:///home/A.ts');
  assert.notEqual(lspUriKey('file:///home/A.ts', false), lspUriKey('file:///home/a.ts', false));
});

test('4.5 (core): pcode serve maps socket paths to named pipes on Windows (compat) and fails clearly otherwise', () => {
  if (!realWindows) {
    assert.equal(resolveIpcPath('/tmp/x/serve.sock'), '/tmp/x/serve.sock');
  }
  asWindows(true, () => {
    const pipe = resolveIpcPath('C:\\Users\\me\\.perplexicode\\serve.sock');
    assert.match(pipe, /^\\\\\.\\pipe\\perplexicode-[0-9a-f]{16}$/);
    assert.equal(isNamedPipePath(pipe), true);
    // Same path in another spelling: same pipe, so `--socket` works on server and client.
    assert.equal(resolveIpcPath('c:/users/me/.perplexicode/serve.sock'), pipe);
    assert.notEqual(resolveIpcPath('C:\\Users\\me\\other.sock'), pipe);
    assert.equal(resolveIpcPath('\\\\.\\pipe\\pcode'), '\\\\.\\pipe\\pcode');
    assert.equal(resolveIpcPath('//./pipe/pcode'), '\\\\.\\pipe\\pcode');
  });
  asWindows(false, () => {
    assert.throws(() => resolveIpcPath('C:\\Users\\me\\serve.sock'), /named pipe/);
    assert.equal(resolveIpcPath('\\\\.\\pipe\\pcode'), '\\\\.\\pipe\\pcode');
  });
});

test('4.5 (core): renames retry transient Windows locks (EPERM/EBUSY) and fail fast elsewhere', () => {
  const locked = (failures: number) => {
    let calls = 0;
    return {
      rename: () => {
        calls += 1;
        if (calls <= failures) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      },
      calls: () => calls,
    };
  };
  asWindows(true, () => {
    const r = locked(2);
    renameWithRetrySync('a', 'b', r.rename);
    assert.equal(r.calls(), 3);
    const never = locked(100);
    assert.throws(() => renameWithRetrySync('a', 'b', never.rename, 3), /EPERM/);
    assert.equal(never.calls(), 3);
  });
  if (!realWindows) {
    const r = locked(1);
    assert.throws(() => renameWithRetrySync('a', 'b', r.rename));
    assert.equal(r.calls(), 1);
  }
});

test('4.5 (core): hook spawn spec — /bin/sh on POSIX, Git Bash with compat on Windows, quoted cmd.exe otherwise', () => {
  const env = { Path: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe' } as NodeJS.ProcessEnv;
  const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  if (!realWindows) {
    const posix = hookSpawnSpec('echo "a b"', env);
    assert.equal(posix.file, '/bin/sh');
    assert.deepEqual(posix.args, ['-c', 'echo "a b"']);
  }
  asWindows(true, () => {
    const spec = hookSpawnSpec('"$CLAUDE_PROJECT_DIR"/.claude/hooks/check.sh', env, () => bash);
    assert.equal(spec.file, bash);
    assert.deepEqual(spec.args, ['-c', '"$CLAUDE_PROJECT_DIR"/.claude/hooks/check.sh']);
    assert.equal(spec.windowsVerbatimArguments, false);
    assert.equal(spec.env.CHERE_INVOKING, '1');
    assert.equal(spec.hint, undefined);
    const noBash = hookSpawnSpec('node "my hook.js"', env, () => undefined);
    assert.equal(noBash.file, 'C:\\Windows\\system32\\cmd.exe');
    assert.deepEqual(noBash.args, ['/d', '/s', '/c', '"node "my hook.js""']);
    assert.equal(noBash.windowsVerbatimArguments, true);
    assert.equal(noBash.hint, HOOK_NO_GIT_BASH_HINT);
  });
  asWindows(false, () => {
    // 4.4 shell (cmd.exe), but with verbatim quoting so embedded quotes survive.
    const spec = hookSpawnSpec('node "my hook.js"', env, () => bash);
    assert.equal(spec.file, 'C:\\Windows\\system32\\cmd.exe');
    assert.deepEqual(spec.args, ['/d', '/s', '/c', '"node "my hook.js""']);
    assert.equal(spec.windowsVerbatimArguments, true);
    assert.equal(spec.hint, undefined);
  });
});

test('4.5 (core): WorktreeCreate hook paths printed by Git Bash become Windows paths (compat only)', async () => {
  const runner = async (stdout: string): Promise<HookRunResult> => ({ command: 'h', exitCode: 0, stdout, stderr: '', timedOut: false, durationMs: 1 });
  const hooks = { WorktreeCreate: [{ hooks: [{ type: 'command', command: 'h' }] }] } as never;
  const input = { session_id: 's', cwd: '/x', permission_mode: 'default', hook_event_name: 'WorktreeCreate' } as never;
  setPlatformForTests('win32');
  try {
    const plain = await new HookEngine(hooks, '/x', {}, () => runner('/c/Users/me/wt\n')).run('WorktreeCreate', input);
    assert.equal(plain.worktreePath, 'C:\\Users\\me\\wt');
    const json = await new HookEngine(hooks, '/x', {}, () => runner('{"worktreePath":"/d/work/wt"}')).run('WorktreeCreate', input);
    assert.equal(json.worktreePath, 'D:\\work\\wt');
    setWindowsCompat(false);
    const off = await new HookEngine(hooks, '/x', {}, () => runner('/c/Users/me/wt')).run('WorktreeCreate', input);
    assert.equal(off.worktreePath, '/c/Users/me/wt');
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
  }
});

test('4.5 (core): default hook runner keeps the stdin JSON / exit 2 contract and decodes UTF-8 across chunks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcode-45-hook-'));
  try {
    const script = path.join(dir, 'hook.cjs');
    fs.writeFileSync(script, [
      "let data = '';",
      "process.stdin.on('data', (c) => (data += c));",
      "process.stdin.on('end', () => {",
      '  const input = JSON.parse(data);',
      "  process.stdout.write(Buffer.from('Привет, ' + input.tool_name, 'utf8'));",
      "  process.stderr.write('blocked: ' + input.tool_name);",
      '  process.exit(2);',
      '});',
    ].join('\n'));
    const command = `node "${script.replace(/\\/g, '/')}"`;
    const res = await defaultHookRunner(command, JSON.stringify({ tool_name: 'Bash' }), { cwd: dir, timeoutMs: 20_000, env: process.env });
    assert.equal(res.exitCode, 2, res.stderr);
    assert.equal(res.stdout, 'Привет, Bash');
    assert.equal(res.stderr, 'blocked: Bash');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (core): on Windows a timed-out hook with a grandchild holding the pipes does not hang', { skip: !realWindows }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcode-45-hookkill-'));
  try {
    const script = path.join(dir, 'slow.cjs');
    fs.writeFileSync(script, "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' }); setTimeout(() => {}, 60000);");
    const started = Date.now();
    const res = await defaultHookRunner(`node "${script.replace(/\\/g, '/')}"`, '{}', { cwd: dir, timeoutMs: 1000, env: process.env });
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, null);
    assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('4.5 (core): cmd-style raw segments', () => {
  assert.deepEqual(windowsRawSegments('echo a & cd ..\\.. && dir | more'), ['echo a', 'cd ..\\..', 'dir', 'more']);
  assert.deepEqual(windowsRawSegments('@cd ..\\x'), ['cd ..\\x']);
  assert.deepEqual(windowsRawSegments('echo "a & b" ^& c^d ..'), ['echo "a & b"', 'cd ..']);
  assert.deepEqual(windowsRawSegments('(cd ..)\r\ndir'), ['cd ..', 'dir']);
});

test('4.5 (core): worktree command confinement understands cmd / PowerShell spellings on Windows', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pcode-45-wt-')));
  const repo = path.join(tmp, 'main');
  const wt = path.join(repo, '.git', 'perplexicode-worktrees', 'wt1');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  try {
    asWindows(true, () => {
      const blocked = [
        'cd ..\\..\\..\\..',
        'CD ..\\..\\..\\..',
        'cd..',
        'cd\\',
        'cd /d ..\\..\\..\\..',
        'Set-Location -Path ..\\..\\..\\..',
        'pushd %USERPROFILE%',
        'cd $env:USERPROFILE',
        'echo hi & cd ..\\..\\..\\..',
        'git.exe -C ..\\..\\..\\.. status',
        'GIT -C ..\\..\\..\\.. status',
        'type ..\\..\\..\\..\\secret.txt',
        'cd ~\\Documents',
        'c^d ..\\..\\..\\..',
      ];
      for (const command of blocked) {
        const res = enforceWorktreeCommandIsolation({ command, worktreeRoot: wt, mainRepoRoot: repo });
        assert.equal(res.ok, false, `expected blocked on Windows: ${command}`);
      }
      const allowed = ['cd src', 'cd /d src', 'git status', 'npm.cmd test', 'dir /s', 'cd src && npm test'];
      for (const command of allowed) {
        const res = enforceWorktreeCommandIsolation({ command, worktreeRoot: wt, mainRepoRoot: repo });
        assert.equal(res.ok, true, `expected allowed on Windows: ${command}: ${res.reason}`);
      }
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4.5 (core): Windows spellings of check commands count as verification (compat only)', () => {
  assert.equal(windowsCheckSpelling('.\\gradlew.bat test'), 'gradlew test');
  asWindows(true, () => {
    for (const command of ['npm.cmd test', 'npx.cmd tsc --noEmit', '.\\gradlew.bat test', 'pytest.exe -q', 'py -3 -m pytest', 'py -m mypy src']) {
      assert.equal(isCheckCommand(command), true, command);
    }
    assert.equal(isCheckCommand('notepad.exe README.md'), false);
  });
  asWindows(false, () => {
    assert.equal(isCheckCommand('npm.cmd test'), false);
    assert.equal(isCheckCommand('npm test'), true);
  });
});

test('4.5 (core): BOM-prefixed files (Notepad) no longer lose credentials, memory imports or trust', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcode-45-bom-'));
  const savedHome = process.env.PERPLEXICODE_HOME;
  try {
    const creds = path.join(dir, 'credentials.json');
    fs.writeFileSync(creds, '\uFEFF{"account-1":"token-value"}\r\n', 'utf8');
    const secrets = new FileSecretStorage(creds);
    assert.equal(await secrets.get('account-1'), 'token-value');
    await secrets.store('account-2', 'other');
    assert.equal(await secrets.get('account-1'), 'token-value', 'existing credentials must survive a write');

    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '\uFEFF@notes.md\r\nRule two\r\n', 'utf8');
    fs.writeFileSync(path.join(project, 'notes.md'), '\uFEFFImported note', 'utf8');
    const memory = loadMemory(project, path.join(dir, 'home'));
    assert.equal(memory.length, 1);
    assert.match(memory[0].text, /^Imported note/);
    assert.doesNotMatch(memory[0].text, /\uFEFF|@notes/);

    process.env.PERPLEXICODE_HOME = path.join(dir, 'pcode-home');
    fs.mkdirSync(process.env.PERPLEXICODE_HOME);
    fs.writeFileSync(path.join(process.env.PERPLEXICODE_HOME, 'trusted.json'), `\uFEFF${JSON.stringify([path.resolve(project)])}`, 'utf8');
    assert.equal(isTrusted(project), true);
  } finally {
    if (savedHome === undefined) delete process.env.PERPLEXICODE_HOME;
    else process.env.PERPLEXICODE_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (core): trusted folders compare case-insensitively on Windows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcode-45-trust-'));
  const savedHome = process.env.PERPLEXICODE_HOME;
  try {
    process.env.PERPLEXICODE_HOME = dir;
    fs.writeFileSync(path.join(dir, 'trusted.json'), JSON.stringify(['C:\\Users\\Me\\Proj']), 'utf8');
    asWindows(true, () => {
      assert.equal(isTrusted('c:\\users\\me\\proj'), true);
      assert.equal(isTrusted('C:\\Users\\Me\\Other'), false);
    });
  } finally {
    if (savedHome === undefined) delete process.env.PERPLEXICODE_HOME;
    else process.env.PERPLEXICODE_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (core): MCP OAuth URL is opened on Windows without cmd.exe cutting it at &', () => {
  const url = 'https://auth.example.com/authorize?client_id=a&state=b&code_challenge=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fcb';
  const opener = windowsBrowserOpenCommand(url);
  assert.ok(opener);
  assert.equal(opener!.command, 'rundll32.exe');
  assert.deepEqual(opener!.args, ['url.dll,FileProtocolHandler', url]);
  assert.equal(windowsBrowserOpenCommand('file:///C:/Windows/System32/calc.exe'), undefined);
  assert.equal(windowsBrowserOpenCommand('not a url'), undefined);
});
