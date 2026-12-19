import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { loadMcpServers } from '../src/core/mcp';
import { buildMcpCatalogConfig, installMcpCatalogEntry } from '../src/core/mcpCatalog';
import { readMcpCredentialSpec } from '../src/core/mcpCredentials';
import { keychainChildEnv, SystemKeychainMcpOAuthStore } from '../src/core/mcpOAuth';
import { setPlatformForTests, setWindowsCompat } from '../src/core/platform';
import { installResolvedSkill, parseSkillSource, readSkillLock, resolveSkillSource, safeRelativePath, skillLockPath } from '../src/core/skillSources';
import { mergeSpawnEnv, windowsSpawnSpec } from '../src/core/winSpawn';

async function onWindows(run: (tmp: string) => void | Promise<void>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'Иван & mcp '));
  try {
    setPlatformForTests('win32');
    setWindowsCompat(true);
    await run(tmp);
  } finally {
    setWindowsCompat(undefined);
    setPlatformForTests(undefined);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('4.5 MCP: Windows overrides, quoted PATH and batch argument boundaries', () => onWindows((tmp) => {
  const bin = path.join(tmp, 'npx.cmd');
  fs.writeFileSync(bin, '@echo off');
  const env = mergeSpawnEnv({ Path: 'old', OTHER: 'yes' }, { pAtH: '"' + tmp + '"', PathExt: '.exe;.cmd' });
  assert.deepEqual(Object.keys(env).sort(), ['OTHER', 'PathExt', 'pAtH']);
  const args = ['-y', 'C:\\Иван (work) & tools\\', '', '100%', 'a^b!'];
  const spec = windowsSpawnSpec('npx', args, env);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
  assert.equal(spec.args[4], '""' + bin + '" -y "C:\\Иван (work) & tools\\\\" "" "100%PCODE_CMD_PERCENT%" "a^b!""');
  assert.equal(spec.env.PCODE_CMD_PERCENT, '%');
  assert.equal(windowsSpawnSpec(path.join(tmp, 'npx'), args, env).args[4], spec.args[4]);
  assert.throws(() => windowsSpawnSpec('npx.cmd', ['a"b'], env), /quotes/);
  assert.throws(() => windowsSpawnSpec('npx.cmd', ['a\r\nb'], env), /line breaks/);
  const native = windowsSpawnSpec('uvx.exe', ['a"b'], env);
  assert.equal(native.windowsVerbatimArguments, false);
  assert.deepEqual(native.args, ['a"b']);
}));

test('4.5 MCP: real Windows batch wrapper forwards arguments verbatim', { skip: process.platform !== 'win32' }, () => onWindows((tmp) => {
  const bin = path.join(tmp, 'forward.cmd');
  const js = path.join(tmp, 'echo.js');
  fs.writeFileSync(bin, '@echo off\r\n"%PCODE_TEST_NODE%" "%PCODE_TEST_JS%" %*\r\n');
  fs.writeFileSync(js, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const args = ['C:\\Иван (work) & tools\\', '', '%PATH%', '100%', 'a^b!'];
  const spec = windowsSpawnSpec(bin, args, { ...process.env, PCODE_TEST_NODE: process.execPath, PCODE_TEST_JS: js });
  const result = spawnSync(spec.command, spec.args, { env: spec.env, windowsVerbatimArguments: spec.windowsVerbatimArguments, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout), args);
}));

test('4.5 MCP: BOM configs, Windows project aliases and opt-in path syntax only in stdio fields', () => onWindows((tmp) => {
  const file = path.join(tmp, '.mcp.json');
  const command = '%Tools%\\server.exe';
  const spec = { command, cwd: '~\\project', args: ['${tools}', '%Tools%'] };
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ mcpServers: { stdio: spec, web: { url: 'https://example.org/%Tools%' } } }) + '\r\n');
  const projects = { [tmp.toUpperCase().replace(/\\/g, '/') + '/']: { mcpServers: { local: { command: 'node' } } } };
  fs.writeFileSync(path.join(tmp, '.claude.json'), '\uFEFF' + JSON.stringify({ projects }));
  assert.deepEqual(readMcpCredentialSpec(file, 'stdio'), spec);
  const options = { home: tmp, env: { TOOLS: 'D:\\apps', UserProfile: 'C:\\Иван' } };
  const servers = loadMcpServers(tmp, options);
  const stdio = servers.find((s) => s.name === 'stdio')!;
  assert.equal(stdio.command, 'D:\\apps\\server.exe');
  assert.equal(stdio.cwd, 'C:\\Иван\\project');
  assert.deepEqual(stdio.args, ['D:\\apps', 'D:\\apps']);
  assert.equal(servers.find((s) => s.name === 'local')?.scope, 'local');
  assert.equal(servers.find((s) => s.name === 'web')?.url, 'https://example.org/%Tools%');
  assert.throws(() => buildMcpCatalogConfig('filesystem', { DIRECTORY: '%Tools%' }, tmp), /literal text/);
  installMcpCatalogEntry('filesystem', 'project', { cwd: tmp, home: tmp });
  assert.deepEqual(readMcpCredentialSpec(file, 'stdio'), spec);
  setWindowsCompat(false);
  const legacy = loadMcpServers(tmp, options).find((s) => s.name === 'stdio')!;
  assert.equal(legacy.command, command);
  assert.equal(legacy.cwd, spec.cwd);
  assert.deepEqual(legacy.args, ['D:\\apps', '%Tools%']);
}));

test('4.5 MCP: Windows PowerShell 5.1 does not inherit pwsh 7 module paths', () => {
  const env = { PSModulePath: 'pwsh7', psmodulePATH: 'duplicate', Path: 'keep' };
  assert.deepEqual(keychainChildEnv('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.EXE', env), { Path: 'keep' });
  assert.deepEqual(keychainChildEnv('powershell.exe', env), { Path: 'keep' });
  assert.equal(keychainChildEnv('pwsh.exe', env), env);
  assert.equal(env.PSModulePath, 'pwsh7');
});

test('4.5 MCP: DPAPI helper uses ASCII pipes, handles BOM and refuses failed writes without fallback', () => onWindows(async (home) => {
  const url = 'https://example.org';
  const tokens = { serverUrl: url, tokenUrl: url, clientId: 'клиент', updatedAt: 1, accessToken: 'Тест' };
  let encoded = '';
  const store = new SystemKeychainMcpOAuthStore({ home, allowFileFallback: false, runner: async (exe, args, input) => {
    assert.match(exe, /powershell\.exe$/i);
    assert.ok(!args.join(' ').includes(tokens.accessToken));
    assert.equal(args[2], '-EncodedCommand');
    const script = Buffer.from(args[3], 'base64').toString('utf16le');
    assert.ok(!script.includes(tokens.accessToken));
    assert.match(script, /ReadLine\(\)/);
    assert.match(input!, /\n$/);
    const save = script.includes('-AsPlainText');
    if (save) {
      encoded = input!.trim();
      assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')), tokens);
    } else {
      assert.equal(input, '1234abcd\n');
    }
    return { code: 0, stdout: '\uFEFF' + (save ? '1234abcd' : encoded) + '\r\n', stderr: '' };
  } });
  await store.save('mcp', url, tokens);
  assert.equal((await store.get('mcp', url))?.clientId, tokens.clientId);
  const blocked = new SystemKeychainMcpOAuthStore({ home, allowFileFallback: false, runner: async () => ({
    code: 1, stdout: '', stderr: 'PCODE_DPAPI: encrypt System.ArgumentException -1234\n' + tokens.accessToken,
  }) });
  await assert.rejects(blocked.save('mcp', url, tokens), (err: Error) => {
    assert.match(err.message, /fallback is disabled.*PowerShell exit 1: PCODE_DPAPI: encrypt System.ArgumentException -1234/);
    assert.ok(!err.message.includes(tokens.accessToken));
    return true;
  });
  assert.equal(fs.existsSync(path.join(home, '.perplexicode', 'mcp-oauth.json')), false);
}));

test('4.5 MCP: Windows PowerShell DPAPI stores Unicode without a plaintext fallback', { skip: process.platform !== 'win32' }, () => onWindows(async (home) => {
  const store = new SystemKeychainMcpOAuthStore({ home, allowFileFallback: false });
  const url = 'https://example.org';
  const tokens = { serverUrl: url, tokenUrl: url, clientId: 'клиент', updatedAt: 1, accessToken: 'Тест' };
  await store.save('mcp', url, tokens);
  assert.equal((await store.get('mcp', url))?.accessToken, tokens.accessToken);
  assert.equal(await store.remove('mcp', url), true);
}));

test('4.5 skills: Windows drive, UNC and file URLs, device names, lock BOM and reinstall', () => onWindows(async (tmp) => {
  setWindowsCompat(false);
  assert.equal(parseSkillSource('C:\\Иван\\docs\\SKILL.md').localPath, 'C:\\Иван\\docs');
  assert.equal(parseSkillSource('file:///C:/My%20Skills/docs').localPath, 'C:\\My Skills\\docs');
  assert.equal(parseSkillSource('\\\\server\\share\\docs').localPath, '\\\\server\\share\\docs');
  for (const entry of ['..\\x', 'D:\\x', '\\\\server\\x', 'CON.txt', 'assets\\NuL', 'doc:stream', 'x.\\test', 'a ', 'LPT1']) {
    assert.equal(safeRelativePath(entry), undefined, entry);
  }
  assert.equal(safeRelativePath('assets\\тест.txt'), 'assets/тест.txt');
  const paths = { home: tmp };
  const doc = '\uFEFF---\r\nname: sample\r\ndescription: Test\r\n---\r\n';
  fs.writeFileSync(path.join(tmp, 'SKILL.md'), doc);
  const skill = await resolveSkillSource({ kind: 'local', spec: tmp, localPath: tmp });
  const options = { scope: 'user' as const, paths };
  assert.throws(() => installResolvedSkill(skill, { ...options, as: 'con' }), /Invalid skill name/);
  const installed = installResolvedSkill(skill, options);
  const lock = skillLockPath('user', paths);
  fs.writeFileSync(lock, '\uFEFF' + fs.readFileSync(lock, 'utf8'));
  assert.equal(readSkillLock('user', paths).skills.sample.sha256, skill.sha256);
  assert.equal(installResolvedSkill(skill, { ...options, overwrite: true }).replaced, true);
  assert.equal(fs.readFileSync(installed.file, 'utf8'), doc);
}));
