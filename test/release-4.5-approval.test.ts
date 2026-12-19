import assert from 'node:assert/strict';
import { test } from 'node:test';

import { setPlatformForTests, setWindowsCompat } from '../src/core/platform';
import { analyzeShellCommand, commandTouchesProtectedConfig, isProtectedAgentConfigPath } from '../src/agent/shellParser';
import { windowsElevation } from '../src/agent/winCommandPolicy';
import { isCommandAutoApproved } from '../src/agent/tools';
import { commandTouchesSecret, evaluatePermission, pathMatches, PermissionConfig } from '../src/core/permissions';

const cwd = 'C:/Пользователь/My Repo';
const policy: PermissionConfig = {
  allow: ['Bash(git status:*)', 'Bash(npm test:*)'],
  deny: ['Bash(git push:*)'], ask: ['Bash(git clean:*)'], mode: 'default', protectSecrets: true,
};
const check = (command: string, config = policy) =>
  evaluatePermission(config, { name: 'execute_command', params: { command } }, cwd);

function windows(run: () => void) {
  try {
    setPlatformForTests('win32');
    setWindowsCompat(true);
    run();
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
  }
}

test('4.5: Windows deny and ask aliases apply independently of compat', () => windows(() => {
  for (const enabled of [true, false]) {
    setWindowsCompat(enabled);
    for (const command of [
      'GIT.EXE push origin', 'set X=y && git.cmd push', 'npm test & git.bat push', 'git status | git push',
      String.raw`& "C:\Program Files\Git\cmd\git.exe" push`, String.raw`C:\bin\git.exe push`,
      'cmd.exe /d /s /c "git push"', 'PowerShell -NoProfile -Command "git status; git push"',
      'pwsh -c "GIT.EXE push"', 'bash.exe -lc "git push"', 'wsl.exe -d Ubuntu --exec git push',
      'cmd /c g^it push', 'pwsh -c "g`it push"', "iex 'git push'", 'env X=y GIT.EXE push',
    ]) assert.equal(check(command).decision, 'deny', command);
    assert.equal(check('pwsh -c "git clean -fd"').humanRule, 'permissions.ask: Bash(git clean:*)');
    assert.equal(check('git status && git.exe push').decision, 'deny');
  }
}));

test('4.5: compat normalizes bare dev executables and CRLF, not arbitrary paths', () => windows(() => {
  for (const command of ['GIT.EXE status && NPM.CMD test', 'git.exe status\r\nnpm.cmd test']) {
    assert.equal(check(command).decision, 'allow');
    assert.equal(isCommandAutoApproved(command, [], []), true);
  }
  assert.deepEqual(check('git status\r\nnpm test'), check('git status\nnpm test'));
  assert.equal(check('git status\r\ngit push').decision, 'deny');
  for (const command of [String.raw`C:\other\git.exe status`, 'GIT.EXE status && unknown.exe', 'git status\r\nunknown.exe',
    'GIT.EXE STATUS', 'git.cmd status', 'git.bat status', 'npm.exe test', 'npm.bat test']) {
    assert.notEqual(check(command).decision, 'allow', command);
    assert.equal(isCommandAutoApproved(command, [], []), false, command);
  }
  for (const program of ['git', 'node', 'python', 'python3', 'pytest', 'go', 'cargo', 'npm', 'npx', 'tsc']) {
    const suffix = ['npm', 'npx', 'tsc'].includes(program) ? '.cmd' : '.exe';
    const config = { ...policy, allow: [`Bash(${program} --version)`] };
    const baseline = check(`${program} --version`, config);
    assert.equal(baseline.decision, 'allow');
    assert.deepEqual(check(`${program.toUpperCase()}${suffix} --version`, config), baseline);
    assert.notEqual(check(`${program}${suffix} --other`, config).decision, 'allow');
  }
  setWindowsCompat(false);
  assert.notEqual(check('GIT.EXE status').decision, 'allow');
  assert.notEqual(check('git status\r\nnpm test').decision, 'allow');
  setPlatformForTests('linux');
  assert.notEqual(check('git.exe push').decision, 'deny');
  assert.equal(pathMatches('src/**', '/repo/SRC/file', '/repo'), false);
}));

test('4.5: Windows dynamic syntax and elevation stay interactive', () => windows(() => {
  for (const command of ['echo %PATH%', 'echo $env:TEMP', 'echo ^&', 'echo `;', 'iex $code',
    'Invoke-Expression "run"', 'Start-Process foo', 'cmd /c echo hi', '& { Get-ChildItem }']) {
    assert.equal(analyzeShellCommand(command).valid, false, command);
    assert.equal(check(command, { ...policy, mode: 'bypassPermissions' }).decision, 'ask');
  }
  for (const command of ['RUNAS.EXE /user:Admin app', 'gsudo npm test', 'pwsh -c "Start-Process app -Verb RunAs"']) {
    assert.equal(windowsElevation(command), true, command);
    assert.equal(isCommandAutoApproved(command, ['*'], []), false);
  }
  assert.equal(windowsElevation('echo "runas example"'), false);
}));

test('4.5: canonical segments preserve path separators for worktree checks', () => windows(() => {
  for (const enabled of [false, true]) {
    setWindowsCompat(enabled);
    for (const command of [
      String.raw`cd /d "C:\Мой проект\src"`, String.raw`cd ..\other`,
      String.raw`git -C C:\repo status`, String.raw`pushd "\\server\shared folder\repo"`,
      String.raw`git -C C:\Users\RUNNER~1\AppData\Local\Temp\pcode-37-git-axIUvu status`,
    ]) {
      const parsed = analyzeShellCommand(command);
      assert.equal(parsed.valid, true, command);
      assert.deepEqual(parsed.segments, [command]);
    }
  }
}));

test('4.5: drive, absolute, UNC, extended and relative Windows permission paths', () => windows(() => {
  const file = String.raw`c:\пользователь\MY REPO\Src\Index.TS`;
  for (const rule of [String.raw`src\**`, 'SRC/*.ts', '//C:/Пользователь/My Repo/src/**', cwd + '/src/**']) {
    assert.equal(pathMatches(rule, file, cwd), true, rule);
  }
  assert.equal(pathMatches('src/**', '\\\\?\\' + file, cwd), true);
  assert.equal(pathMatches('src/**', file.replace('c:', 'D:'), cwd), false);
  assert.equal(pathMatches('C:/Index.ts', file, cwd), false);
  assert.equal(pathMatches('src/**', String.raw`\\host\share\Src\a`, '//HOST/Share'), true);
  assert.equal(pathMatches('**', String.raw`\\host\other\Src\a`, '//HOST/Share'), false);
  assert.equal(pathMatches(String.raw`\\host\share\src\**`, '//HOST/share/SRC/a', cwd), true);
}));

test('4.5: Windows protected paths and secrets keep mandatory policy with compat off', () => windows(() => {
  setWindowsCompat(false);
  for (const file of ['.MCP.JSON.', '.claude.JSON ', '.CLAUDE\\x', '.Perplexicode\\HOOKS\\a', 'HOOKS\\a', 'CLAUDE~1\\prefs', '.MCP.JSON:stream']) {
    assert.ok(isProtectedAgentConfigPath(cwd + '/' + file, cwd), file);
    assert.ok(commandTouchesProtectedConfig(`echo test > "${cwd}\\${file}"`), file);
  }
  for (const file of ['.ENV.', 'cert.PEM', '.AWS\\Credentials', '.SSH\\config']) {
    assert.ok(commandTouchesSecret(`type "C:\\Dev\\${file}"`), file);
  }
  assert.equal(commandTouchesSecret('type .ENV.EXAMPLE'), undefined);
  assert.equal(commandTouchesProtectedConfig('git diff HEAD~1'), undefined);
}));
