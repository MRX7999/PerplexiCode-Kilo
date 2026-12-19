import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { applyDiff, parseDiffBlocks } from '../src/agent/diffEngine';
import { extractStreamingQuickEditCode, QuickEditStreamAssembler } from '../src/agent/inlineQuickEdit';
import {
  collectWorkspaceCodeFiles,
  hashWorkspaceRoot,
  isSecretUploadPath,
  loadProjectSyncState,
  resolveWorkspaceUploadRelative,
  saveProjectSyncState,
} from '../src/agent/projectSync';
import { buildRepoMap, extractSymbolsAndImports } from '../src/agent/repoMap';
import { AgentTask, type CompletionProvider } from '../src/agent/task';
import { TaskStore } from '../src/agent/taskStore';
import { parseAssistantMessage, stripWrappingFence } from '../src/agent/toolParser';
import type { AgentHost } from '../src/agent/tools';
import type { AgentSettings, ApiMessage } from '../src/agent/types';
import { structuredAutoCompact } from '../src/core/compaction';
import { assembleAndInspectPrompt } from '../src/core/contextInspector';
import { scrubSecretsFromText } from '../src/core/diagnostics';
import { listSessions, SessionJournal } from '../src/core/journal';
import { isWindows, setPlatformForTests, setWindowsCompat, windowsCompat } from '../src/core/platform';
import {
  atomicWriteFile,
  atomicWriteFileSync,
  normalizePathForPlatformCompare,
  sameWorkspacePath,
  sanitizeWindowsFileName,
} from '../src/core/winFs';

function withWindows<T>(fn: () => T): T {
  setPlatformForTests('win32');
  try {
    return fn();
  } finally {
    setPlatformForTests(undefined);
  }
}

async function withWindowsAsync<T>(fn: () => Promise<T>): Promise<T> {
  setPlatformForTests('win32');
  try {
    return await fn();
  } finally {
    setPlatformForTests(undefined);
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('4.5 (files): platform override and experimental Windows compatibility switch', () => {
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

test('4.5 (files): winFs atomicWriteFile retries transient Windows locks and falls back to copyFile', async () => {
  const dir = makeTempDir('pcode-winfs-async-');
  try {
    await withWindowsAsync(async () => {
      const target = path.join(dir, 'state.json');
      fs.writeFileSync(target, '{"v":1}', 'utf8');

      let renameCalls = 0;
      let copyCalls = 0;
      const eperm = Object.assign(new Error('EPERM: locked by antivirus'), { code: 'EPERM' });

      await atomicWriteFile(target, '{"v":2}', {
        retryDelaysMs: [0, 0],
        ops: {
          rename: async () => {
            renameCalls += 1;
            throw eperm;
          },
          copyFile: async (src, dst) => {
            copyCalls += 1;
            await fs.promises.copyFile(src, dst);
          },
        },
      });

      assert.equal(renameCalls, 3);
      assert.equal(copyCalls, 1);
      assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2}');
      const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      assert.deepEqual(leftovers, []);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (files): winFs atomicWriteFileSync retries transient Windows locks and falls back to copyFileSync', () => {
  const dir = makeTempDir('pcode-winfs-sync-');
  try {
    withWindows(() => {
      const target = path.join(dir, 'snapshot.json');
      fs.writeFileSync(target, '{"v":1}', 'utf8');

      let renameCalls = 0;
      let copyCalls = 0;
      const ebusy = Object.assign(new Error('EBUSY: file in use'), { code: 'EBUSY' });

      atomicWriteFileSync(target, '{"v":3}', {
        retryDelaysMs: [0, 0],
        ops: {
          renameSync: () => {
            renameCalls += 1;
            throw ebusy;
          },
          copyFileSync: (src, dst) => {
            copyCalls += 1;
            fs.copyFileSync(src, dst);
          },
        },
      });

      assert.equal(renameCalls, 3);
      assert.equal(copyCalls, 1);
      assert.equal(fs.readFileSync(target, 'utf8'), '{"v":3}');
      const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      assert.deepEqual(leftovers, []);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (files): winFs sanitizeWindowsFileName and sameWorkspacePath', () => {
  assert.equal(sanitizeWindowsFileName('CON'), '_CON');
  assert.equal(sanitizeWindowsFileName('nul'), '_nul');
  assert.equal(sanitizeWindowsFileName('COM1.txt'), '_COM1.txt');
  assert.equal(sanitizeWindowsFileName('LPT9'), '_LPT9');
  assert.equal(sanitizeWindowsFileName('a:b*c?d. '), 'a_b_c_d');
  assert.equal(sanitizeWindowsFileName('   ', 'task'), 'task');
  assert.equal(sanitizeWindowsFileName('normal-id_123'), 'normal-id_123');

  withWindows(() => {
    assert.equal(sameWorkspacePath('C:\\Users\\Dev\\Repo\\', 'c:/users/dev/repo'), true);
    assert.equal(normalizePathForPlatformCompare('C:\\Users\\Dev\\Repo\\'), 'c:\\users\\dev\\repo');
    assert.equal(sameWorkspacePath('C:\\Users\\Dev\\RepoA', 'C:\\Users\\Dev\\RepoB'), false);
  });

  setPlatformForTests('linux');
  try {
    assert.equal(sameWorkspacePath('/home/Dev/Repo', '/home/dev/repo'), false);
  } finally {
    setPlatformForTests(undefined);
  }
});

test('4.5 (files): diffEngine preserves UTF-8 BOM and CRLF without leaking BOM to replaced lines', () => {
  const original = '\uFEFFconst a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n';
  const diff = [
    '<<<<<<< SEARCH',
    'const a = 1;',
    'const b = 2;',
    '=======',
    'const a = 10;',
    'const b = 20;',
    '>>>>>>> REPLACE',
  ].join('\n');

  const applied = applyDiff(original, diff);
  assert.equal(applied.success, true);
  assert.equal(applied.content, '\uFEFFconst a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n');
  assert.equal(applied.content.indexOf('\uFEFF', 1), -1);

  // Indented fuzzy match on BOM + CRLF file
  const indentedOriginal = '\uFEFFfunction f() {\r\n    const x = 1;\r\n    return x;\r\n}\r\n';
  const indentedDiff = [
    '<<<<<<< SEARCH',
    'const x = 1;',
    'return x;',
    '=======',
    'const x = 2;',
    'return x + 1;',
    '>>>>>>> REPLACE',
  ].join('\r\n');
  const indentedApplied = applyDiff(indentedOriginal, indentedDiff);
  assert.equal(indentedApplied.success, true);
  assert.equal(indentedApplied.content, '\uFEFFfunction f() {\r\n    const x = 2;\r\n    return x + 1;\r\n}\r\n');

  // parseDiffBlocks with BOM + CRLF
  const blocks = parseDiffBlocks('\uFEFF' + indentedDiff);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].search, 'const x = 1;\nreturn x;');
  assert.equal(blocks[0].replace, 'const x = 2;\nreturn x + 1;');
});

test('4.5 (files): toolParser handles CRLF fenced content, commands, and prose cleanup', () => {
  assert.equal(stripWrappingFence('```ts\r\nconst x = 1;\r\n```'), 'const x = 1;');
  assert.equal(stripWrappingFence('```\r\nline1\r\nline2\r\n```\r\n'), 'line1\r\nline2');

  const writeMsg = [
    'First paragraph.',
    '',
    '',
    '',
    'Second paragraph.',
    '<write_to_file>',
    '<path>src\\app.ts</path>',
    '<content>',
    '```ts',
    'export const ok = true;',
    '```',
    '</content>',
    '</write_to_file>',
  ].join('\r\n');

  const parsedWrite = parseAssistantMessage(writeMsg);
  assert.equal(parsedWrite.tool?.name, 'write_to_file');
  assert.equal(parsedWrite.tool?.params.content, 'export const ok = true;');
  assert.equal(parsedWrite.tool?.params.content.includes('\r'), false);
  assert.equal(parsedWrite.text.includes('\r\n\r\n\r\n'), false);

  const cmdMsg = '<execute_command>\r\n<command>echo one\r\necho two</command>\r\n</execute_command>';
  const parsedCmd = parseAssistantMessage(cmdMsg);
  assert.equal(parsedCmd.tool?.name, 'execute_command');
  assert.equal(parsedCmd.tool?.params.command, 'echo one\necho two');
});

test('4.5 (files): inlineQuickEdit preserves CRLF and strips CR before closing fence', () => {
  const streamed = extractStreamingQuickEditCode('```ts\r\nconst answer = 42;\r\n```');
  assert.equal(streamed, 'const answer = 42;');
  assert.equal(streamed.includes('\r'), false);

  const fullDoc = 'line1\r\nconst oldVal = 1;\r\nline3\r\n';
  const startOffset = fullDoc.indexOf('const oldVal = 1;');
  const endOffset = startOffset + 'const oldVal = 1;'.length;
  const assembler = new QuickEditStreamAssembler(fullDoc, startOffset, endOffset);
  const updated = assembler.update('```ts\nconst newVal = 2;\nconst extra = 3;\n```');
  assert.equal(updated.previewFullDocument, 'line1\r\nconst newVal = 2;\r\nconst extra = 3;\r\nline3\r\n');
  assert.equal(/(?<!\r)\n/.test(updated.previewFullDocument), false);
});

test('4.5 (files): repoMap strips UTF-8 BOM on line-1 symbols and handles Windows case/backslash paths', async () => {
  const pySymbols = extractSymbolsAndImports('app.py', '\uFEFFdef greet(name):\r\n    return name\r\n');
  assert.ok(pySymbols.symbols.some((s) => s.name === 'greet'));

  const goSymbols = extractSymbolsAndImports('main.go', '\uFEFFfunc Handle(w int) {}\r\n');
  assert.ok(goSymbols.symbols.some((s) => s.name === 'Handle'));

  const dir = makeTempDir('pcode-repomap-win-');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'NODE_MODULES', 'pkg'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'App.ts'),
      "import { helper } from './Helper';\r\nexport function runApp() { return helper(); }\r\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'Helper.ts'),
      'export function helper() { return 1; }\r\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'NODE_MODULES', 'pkg', 'index.ts'),
      'export const ignored = true;\r\n',
      'utf8',
    );

    await withWindowsAsync(async () => {
      const result = await buildRepoMap({
        cwd: dir,
        activeFile: 'SRC\\app.ts',
        openFiles: ['src\\helper.ts'],
        changedFiles: ['SRC\\App.ts'],
        maxChars: 4000,
      });
      assert.equal(result.totalFilesScanned, 2);
      assert.ok(result.text.includes('src/App.ts'));
      assert.ok(result.text.includes('src/Helper.ts'));
      assert.equal(result.text.includes('NODE_MODULES'), false);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (files): projectSync secret filter, Windows workspace hash, and atomic state write', async () => {
  assert.equal(isSecretUploadPath('.aws\\credentials'), true);
  assert.equal(isSecretUploadPath('config\\_netrc'), true);
  assert.equal(isSecretUploadPath('keys\\deploy.ppk'), true);
  assert.equal(isSecretUploadPath('sub\\.env.local'), true);
  assert.equal(isSecretUploadPath('src\\index.ts'), false);

  withWindows(() => {
    const h1 = hashWorkspaceRoot('C:\\Users\\Dev\\MyRepo\\');
    const h2 = hashWorkspaceRoot('c:/users/dev/myrepo');
    assert.equal(h1, h2);
  });

  const dir = makeTempDir('pcode-projsync-');
  try {
    await withWindowsAsync(async () => {
      await saveProjectSyncState(dir, {
        accountId: 'acc-1',
        workspaceRoot: dir,
        projectUuid: 'col-1',
        projectTitle: 'MyRepo',
        createdAt: 1,
        lastSyncedAt: 1,
        files: {
          'src/app.ts': {
            relPath: 'src/app.ts',
            sha256: 'deadbeef',
            size: 10,
            fileUuid: 'file-uuid-1',
            s3ObjectUrl: 'https://example.invalid/s3/app.ts',
            uploadedAt: 1,
          },
        },
      });
      const loaded = await loadProjectSyncState(dir);
      assert.equal(loaded?.projectUuid, 'col-1');
      assert.deepEqual(
        fs.readdirSync(path.join(dir, '.perplexicode')).filter((f) => f.endsWith('.tmp')),
        [],
      );

      // Ensure cross-drive / UNC / outside-workspace priorityPaths are rejected
      // (production path: task.ts getEditorContext -> controller.ts prepareProjectForWorkspace -> syncWorkspaceToProject -> collectWorkspaceCodeFiles -> resolveWorkspaceUploadRelative).
      assert.equal(resolveWorkspaceUploadRelative('C:\\repo', 'D:\\private\\notes.ts'), undefined);
      assert.equal(resolveWorkspaceUploadRelative('C:\\repo', '\\\\server\\share\\notes.ts'), undefined);
      assert.equal(resolveWorkspaceUploadRelative('C:\\repo', 'C:\\repo-other\\a.ts'), undefined);
      assert.deepEqual(resolveWorkspaceUploadRelative('C:\\repo', 'C:\\repo\\src\\index.ts'), {
        abs: 'C:\\repo\\src\\index.ts',
        rel: 'src/index.ts',
      });

      const outside = makeTempDir('pcode-projsync-outside-');
      try {
        const insideFile = path.join(dir, 'src', 'index.ts');
        const outsideFile = path.join(outside, 'notes.ts');
        fs.mkdirSync(path.dirname(insideFile), { recursive: true });
        fs.writeFileSync(insideFile, 'export const inside = 1;\n', 'utf8');
        fs.writeFileSync(outsideFile, 'export const secret = 2;\n', 'utf8');
        const picked = await collectWorkspaceCodeFiles(dir, {
          priorityPaths: ['D:\\private\\notes.ts', '\\\\server\\share\\notes.ts', outsideFile, insideFile],
          maxFiles: 10,
        });
        assert.deepEqual(picked, ['src/index.ts']);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (files): TaskStore and SessionJournal handle reserved Windows names and case-insensitive workspace filtering', async () => {
  const dir = makeTempDir('pcode-store-journal-');
  try {
    const storeDir = path.join(dir, 'tasks');
    const journalDir = path.join(dir, 'sessions');
    const memMap = new Map<string, unknown>();
    const memento = {
      keys: () => [...memMap.keys()],
      get: <T>(k: string, def?: T) => (memMap.has(k) ? (memMap.get(k) as T) : (def as T)),
      update: async (k: string, v: unknown) => {
        memMap.set(k, v);
      },
    };

    await withWindowsAsync(async () => {
      const store = new TaskStore(storeDir, memento);
      const task = {
        version: 1 as const,
        id: 'CON',
        createdAt: 1,
        updatedAt: 2,
        mode: 'code',
        title: 'Reserved name task',
        status: 'completed' as const,
        workspace: 'C:\\Users\\Dev\\Project',
        apiMessages: [{ role: 'user' as const, content: 'hi', ts: 1 }],
        uiMessages: [{ id: 'm1', ts: 1, type: 'user' as const, text: 'hi' }],
        todos: [],
        checkpoints: [],
        requestCount: 1,
        totalTokensIn: 0,
        totalTokensOut: 0,
      };
      store.save(task);
      await store.flush();
      const loaded = await store.load('CON');
      assert.equal(loaded?.title, 'Reserved name task');
      assert.ok(fs.existsSync(path.join(storeDir, 'tasks', '_CON.json')));

      const journal = new SessionJournal('CON', journalDir);
      journal.snapshot(task);
      assert.ok(fs.existsSync(path.join(journalDir, '_CON.json')));

      const listed = listSessions({ dir: journalDir, workspace: 'c:/users/dev/project/' });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, 'CON');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.5 (files): compaction preserves Windows drive-letter paths and CRLF compacted blocks', () => {
  const messages: ApiMessage[] = [
    { role: 'user', content: 'Initial request', ts: 1 },
    {
      role: 'user',
      ts: 2,
      content: [
        '<compacted_context messages="6">',
        '## Modified files',
        '- C:\\Users\\dev\\repo\\src\\app.ts: modified (+4 -1)',
        '- C:\\Users\\dev\\repo\\src\\util.ts: created (+20 -0)',
        '## Verified hypotheses',
        '- Build passes on Windows',
        '## Constraints',
        '- Keep CRLF intact',
        '</compacted_context>',
      ].join('\r\n'),
    },
    {
      role: 'assistant',
      ts: 3,
      content: '<write_to_file><path>src\\new.ts</path><content>export const n = 1;</content></write_to_file>',
    },
    {
      role: 'user',
      ts: 4,
      content: 'The changes were applied successfully: src/new.ts (+1 -0)',
    },
    { role: 'assistant', content: 'Step 2 done', ts: 5 },
    { role: 'user', content: 'Step 3 prompt', ts: 6 },
    { role: 'assistant', content: 'Step 3 done', ts: 7 },
    { role: 'user', content: 'Step 4 prompt', ts: 8 },
    { role: 'assistant', content: 'Step 4 done', ts: 9 },
  ];

  const result = structuredAutoCompact({ messages, keepSteps: 2 });
  assert.ok(result.compactedMessages > 0);
  const summary = result.messages.find((m) => m.content.includes('<compacted_context'))?.content ?? '';
  assert.ok(summary.includes('C:\\Users\\dev\\repo\\src\\app.ts: modified (+4 -1)'));
  assert.ok(summary.includes('C:\\Users\\dev\\repo\\src\\util.ts: created (+20 -0)'));
  assert.ok(summary.includes('src/new.ts: modified (+1 -0)'));
  // Ensure `src\new.ts` and `src/new.ts` did not duplicate
  const newTsMatches = summary.match(/src[/\\]new\.ts/g) ?? [];
  assert.equal(newTsMatches.length, 1);
  assert.ok(summary.includes('Build passes on Windows'));
  assert.ok(summary.includes('Keep CRLF intact'));
});

test('4.5 (files): diagnostics redacts Windows home path across backslash, slash, and JSON-escaped variants', () => {
  const input = JSON.stringify({
    raw: 'C:\\Users\\Alice\\repo\\file.ts',
    lower: 'c:\\users\\alice\\repo\\file.ts',
    slash: 'C:/Users/Alice/repo/file.ts',
  });
  const scrubbed = scrubSecretsFromText(input, 'C:\\Users\\Alice');
  assert.equal(scrubbed.toLowerCase().includes('alice'), false);
  assert.ok(scrubbed.includes('~'));
});

test('4.5 (files): contextInspector preserves PowerShell $& / $$ / $env sequences during rules compaction', () => {
  const repeated = 'Use PowerShell: $env:PATH = "$&;$$;$env:USERPROFILE"; Write-Output $$.\n'.repeat(120);
  const rulesBlock = `<project_rules>\n${repeated}</project_rules>`;
  const result = assembleAndInspectPrompt({
    baseSystemPrompt: `You are an assistant.\n\n${rulesBlock}`,
    systemIncludesRulesAndMcp: true,
    rulesBlock,
    messages: [{ role: 'user', content: 'Help me', ts: 1 }],
    maxPromptChars: 12000,
    excludedIds: new Set(),
  });
  assert.ok(result.systemPrompt.includes('$env:PATH = "$&;$$;$env:USERPROFILE"'));
  assert.ok(result.systemPrompt.includes('Write-Output $$.'));
  assert.equal(result.systemPrompt.includes('Write-Output $.'), false);
  assert.equal(result.systemPrompt.includes('<project_rules>\n<project_rules>'), false);
});

test('4.5 (files): write_to_file preserves existing UTF-8 BOM and CRLF line endings', async () => {
  const dir = makeTempDir('pcode-task-write-');
  try {
    const filePath = path.join(dir, 'sample.ts');
    fs.writeFileSync(filePath, '\uFEFFconst a = 1;\r\nconst b = 2;\r\n', 'utf8');

    const host: AgentHost = {
      cwd: dir,
      readFile: async (absPath) => fs.promises.readFile(absPath, 'utf8'),
      writeFile: async (absPath, content) => {
        await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
        await fs.promises.writeFile(absPath, content, 'utf8');
      },
      deleteFile: async (absPath) => {
        await fs.promises.rm(absPath, { force: true });
      },
      runCommand: async () => ({ output: '', exitCode: 0, timedOut: false, aborted: false }),
    };

    const settings: AgentSettings = {
      autoApprove: {
        enabled: true,
        read: true,
        readOutsideWorkspace: false,
        write: true,
        execute: false,
        modeSwitch: true,
        subtasks: true,
        todo: true,
        retry: true,
        mcp: false,
        web: false,
      },
      allowedCommands: [],
      deniedCommands: [],
      maxRequests: 4,
      maxReadLines: 500,
      commandTimeoutSec: 30,
      terminalOutputLines: 200,
      webSearch: 'never',
      contextStrategy: 'full',
      maxPromptChars: 40000,
      language: 'en',
      customInstructions: '',
      modeInstructions: {},
      diffEnabled: true,
      includeFileListOnStart: false,
    };

    let turn = 0;
    const provider: CompletionProvider = {
      complete: async (request) => {
        turn += 1;
        const text = turn === 1
          ? '<write_to_file><path>sample.ts</path><content>\nconst a = 10;\nconst b = 20;\n</content></write_to_file>'
          : '<attempt_completion><result>Updated sample.ts</result></attempt_completion>';
        return {
          text,
          meta: {
            requestedModel: request.baseModelId,
            resolvedModel: request.baseModelId,
            displayModel: request.baseModelId,
            searchMode: 'auto',
            mode: 'copilot',
          } as any,
          accountAlias: 'Test',
          modelLabel: 'test-model',
          citations: [],
          usedFollowUp: false,
          promptChars: request.fullPrompt.length,
        };
      },
    };

    const task = new AgentTask({
      mode: 'code',
      host,
      provider,
      getSettings: () => settings,
      getSelection: () => ({ baseModelId: 'turbo', thinking: false, webSearch: false }),
      getModelLabel: () => 'test-model',
      callbacks: {
        onMessage: () => undefined,
        onState: (owner) => {
          const status = owner.status;
          if (status.state === 'waiting' && status.askId) {
            const askId = status.askId;
            setTimeout(() => owner.respond(askId, { response: 'yes' }), 0);
          }
        },
      },
    });

    await task.start('Update sample.ts');

    const finalContent = fs.readFileSync(filePath, 'utf8');
    assert.equal(finalContent, '\uFEFFconst a = 10;\r\nconst b = 20;\r\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
