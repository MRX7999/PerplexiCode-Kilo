import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  isSubscribedPlan,
  PerplexityProjectClient,
  ProjectHttpFn,
  ProjectUploadInput,
} from '../api/projectClient';
import { AccountSession } from '../api/types';
import { isWindows } from '../core/platform';
import { atomicWriteFile, normalizePathForPlatformCompare } from '../core/winFs';
import { isBinaryPath, isInsideWorkspace, toPosixRelative } from './tools';

const IGNORED_UPLOAD_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode-test',
  'coverage',
  '.perplexicode',
  '.kilocode',
]);

const IGNORED_UPLOAD_DIRS_LOWER = new Set([...IGNORED_UPLOAD_DIRS].map((d) => d.toLowerCase()));

function isIgnoredUploadDir(name: string): boolean {
  return isWindows() ? IGNORED_UPLOAD_DIRS_LOWER.has(name.toLowerCase()) : IGNORED_UPLOAD_DIRS.has(name);
}

const CODE_PRIORITY_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php',
  '.json', '.yaml', '.yml', '.toml', '.md', '.sql', '.sh',
  '.html', '.css', '.scss', '.vue', '.svelte', '.gradle',
]);

const MAX_UPLOAD_FILE_BYTES = 1_500_000; // 1.5 MB per file
const MAX_PERPLEXITY_ATTACHMENTS = 30;

const SECRET_FILE_REGEXES: RegExp[] = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)[^/]+\.env($|\.)/i,
  /\.(pem|key|ppk|p12|pfx|jks|keystore|kdbx)$/i,
  /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /(^|\/)(?:\.(?:npmrc|pypirc|netrc|git-credentials|aws)|_netrc)$/i,
  /(^|\/)\.aws\//i,
  /(^|\/)(secrets?|credentials?)\.(json|ya?ml|toml|env|txt)$/i,
];

const SECRET_TEMPLATE_ALLOWLIST = /(^|\/)\.env\.(example|sample|template|dist|schema)$/i;

export interface SyncedProjectFileRecord {
  relPath: string;
  sha256: string;
  fileUuid: string;
  s3ObjectUrl: string;
  size: number;
  uploadedAt: number;
}

export interface ProjectSyncState {
  accountId: string;
  workspaceRoot: string;
  projectUuid: string;
  projectSlug?: string;
  projectTitle: string;
  createdAt: number;
  lastSyncedAt: number;
  files: Record<string, SyncedProjectFileRecord>;
}

export interface ProjectSyncStatusSummary {
  enabled: boolean;
  projectUuid?: string;
  projectSlug?: string;
  projectTitle?: string;
  projectUrl?: string;
  accountId?: string;
  syncedFileCount: number;
  syncedFiles: string[];
  lastSyncedAt?: number;
  lastError?: string;
}

export interface ProjectSyncResult {
  collectionUuid: string;
  projectTitle: string;
  projectUrl?: string;
  createdProject: boolean;
  uploadedNow: string[];
  reusedCached: string[];
  attachments: string[];
  attachedPaths: string[];
  skippedReason?: string;
}

export function isSecretUploadPath(relPosix: string): boolean {
  const normalized = relPosix.trim().replace(/\\/g, '/');
  if (SECRET_TEMPLATE_ALLOWLIST.test(normalized)) {
    return false;
  }
  return SECRET_FILE_REGEXES.some((pattern) => pattern.test(normalized));
}

export function hashWorkspaceRoot(workspaceRoot: string): string {
  const normalized = (isWindows() || /^[a-zA-Z]:[\\/]/.test(workspaceRoot))
    ? normalizePathForPlatformCompare(workspaceRoot)
    : path.resolve(workspaceRoot);
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function projectUrlFor(collectionUuid: string, slug?: string): string {
  if (slug) {
    return `https://www.perplexity.ai/spaces/${slug}`;
  }
  return `https://www.perplexity.ai/spaces/${collectionUuid}`;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function stateFilePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.perplexicode', 'project-sync.json');
}

export async function loadProjectSyncState(workspaceRoot: string): Promise<ProjectSyncState | undefined> {
  try {
    const raw = await fs.promises.readFile(stateFilePath(workspaceRoot), 'utf8');
    const parsed = JSON.parse(raw) as ProjectSyncState;
    if (!parsed || typeof parsed.projectUuid !== 'string' || typeof parsed.accountId !== 'string') {
      return undefined;
    }
    return {
      ...parsed,
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
    };
  } catch {
    return undefined;
  }
}

export async function saveProjectSyncState(workspaceRoot: string, state: ProjectSyncState): Promise<void> {
  const target = stateFilePath(workspaceRoot);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await atomicWriteFile(target, JSON.stringify(state, null, 2));
}

export async function clearProjectSyncState(workspaceRoot: string): Promise<void> {
  await fs.promises.rm(stateFilePath(workspaceRoot), { force: true }).catch(() => undefined);
}

/**
 * Selects workspace code files suitable for uploading directly to a Perplexity Project (Space).
 * Priority order: explicit paths -> open tabs -> manifest/entry files -> source files.
 */
/**
 * Resolves a candidate file path (from editor priorityPaths or workspace walk) against `workspaceRoot`
 * and rejects any path outside the workspace — including Windows cross-drive (`C:\repo` vs `D:\...`)
 * and UNC (`\\server\share\...`) paths where `path.relative` does not start with `..`.
 */
export function resolveWorkspaceUploadRelative(
  workspaceRoot: string,
  candidate: string,
): { abs: string; rel: string } | undefined {
  const winMode = /^[a-zA-Z]:[\\/]/.test(workspaceRoot) || workspaceRoot.startsWith('\\\\');
  const p = winMode ? path.win32 : path;
  const root = p.resolve(workspaceRoot);
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\');
  if (isWinAbs && !winMode) {
    return undefined;
  }
  const abs = (p.isAbsolute(candidate) || isWinAbs)
    ? p.resolve(candidate)
    : p.resolve(root, winMode ? candidate.replace(/\//g, '\\') : candidate.replace(/\\/g, '/'));
  if (!winMode && !isInsideWorkspace(root, abs)) {
    return undefined;
  }
  const rawRel = p.relative(root, abs);
  const rel = rawRel.replace(/\\/g, '/');
  if (
    !rel
    || rel === '.'
    || rel === '..'
    || rel.startsWith('../')
    || p.isAbsolute(rawRel)
    || /^[a-zA-Z]:/.test(rel)
    || rel.startsWith('//')
  ) {
    return undefined;
  }
  return { abs, rel };
}

export async function collectWorkspaceCodeFiles(
  workspaceRoot: string,
  options: {
    priorityPaths?: string[];
    maxFiles?: number;
  } = {}
): Promise<string[]> {
  const limit = Math.max(1, Math.min(options.maxFiles ?? 15, MAX_PERPLEXITY_ATTACHMENTS));
  const root = path.resolve(workspaceRoot);
  const picked: string[] = [];
  const seen = new Set<string>();
  const seenKey = (rel: string) => (isWindows() ? rel.toLowerCase() : rel);

  const tryAdd = async (candidate: string): Promise<void> => {
    if (picked.length >= limit) {
      return;
    }
    const resolved = resolveWorkspaceUploadRelative(root, candidate);
    if (!resolved || seen.has(seenKey(resolved.rel))) {
      return;
    }
    const { abs, rel } = resolved;
    const segments = rel.split('/');
    if (segments.some((seg) => isIgnoredUploadDir(seg))) {
      return;
    }
    if (isBinaryPath(abs) || isSecretUploadPath(rel)) {
      return;
    }
    try {
      const stat = await fs.promises.stat(abs);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_UPLOAD_FILE_BYTES) {
        return;
      }
      seen.add(seenKey(rel));
      picked.push(rel);
    } catch {
      // File may have been deleted or unreadable.
    }
  };

  // 1. Explicitly requested / open / edited paths first
  for (const p of options.priorityPaths || []) {
    await tryAdd(p);
    if (picked.length >= limit) {
      return picked;
    }
  }

  // 2. Key root project manifests / docs
  const manifestCandidates = [
    'package.json',
    'tsconfig.json',
    'Cargo.toml',
    'pyproject.toml',
    'go.mod',
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
  ];
  for (const name of manifestCandidates) {
    await tryAdd(name);
    if (picked.length >= limit) {
      return picked;
    }
  }

  // 3. Breadth-first walk of source files (shallowest files first, code extensions prioritized)
  const queue: string[] = [root];
  let scannedDirs = 0;
  const discovered: Array<{ rel: string; priority: number }> = [];

  while (queue.length > 0 && scannedDirs < 200 && discovered.length < limit * 8) {
    const dir = queue.shift()!;
    scannedDirs += 1;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.github') {
        continue;
      }
      if (entry.isDirectory()) {
        if (!isIgnoredUploadDir(entry.name)) {
          queue.push(path.join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      const rel = toPosixRelative(root, abs);
      if (seen.has(seenKey(rel)) || isBinaryPath(abs) || isSecretUploadPath(rel)) {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (!CODE_PRIORITY_EXTENSIONS.has(ext)) {
        continue;
      }
      const isSourceDir = /^(src|lib|app|pkg|cmd|internal)\//.test(rel);
      const isLockfile = /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock)$/i.test(rel);
      if (isLockfile) {
        continue;
      }
      discovered.push({ rel, priority: isSourceDir ? 0 : 1 });
    }
  }

  discovered.sort((a, b) => a.priority - b.priority || a.rel.split('/').length - b.rel.split('/').length || a.rel.localeCompare(b.rel));
  for (const item of discovered) {
    await tryAdd(item.rel);
    if (picked.length >= limit) {
      break;
    }
  }

  return picked;
}

/**
 * Ensures the workspace has a Perplexity Project (Space) on the subscribed user's account
 * and incrementally uploads new/modified code files via S3 presigned uploads.
 */
export async function syncWorkspaceToProject(options: {
  workspaceRoot: string;
  account: AccountSession;
  subscriptionOverride?: 'auto' | 'pro' | 'max';
  priorityPaths?: string[];
  autoUpload?: boolean;
  maxFiles?: number;
  httpFn?: ProjectHttpFn;
  forceResync?: boolean;
}): Promise<ProjectSyncResult> {
  const { workspaceRoot, account } = options;
  if (!isSubscribedPlan(account.capabilities?.plan, options.subscriptionOverride)) {
    return {
      collectionUuid: '',
      projectTitle: '',
      createdProject: false,
      uploadedNow: [],
      reusedCached: [],
      attachments: [],
      attachedPaths: [],
      skippedReason: `Perplexity Project mode requires a Pro or Max subscription (account "${account.alias}" is on ${account.capabilities?.plan || 'free'}).`,
    };
  }

  const root = path.resolve(workspaceRoot);
  const workspaceName = path.basename(root) || 'workspace';
  const workspaceHash = hashWorkspaceRoot(root);
  const existingState = options.forceResync ? undefined : await loadProjectSyncState(root);
  const sameAccountState = existingState && existingState.accountId === account.id ? existingState : undefined;

  const client = new PerplexityProjectClient(account, options.httpFn);
  const ensured = await client.ensureWorkspaceCollection({
    workspaceName,
    workspaceHash,
    existingUuid: sameAccountState?.projectUuid,
  });

  const cachedFiles: Record<string, SyncedProjectFileRecord> = sameAccountState?.projectUuid === ensured.collection.uuid
    ? { ...sameAccountState.files }
    : {};

  const uploadedNow: string[] = [];
  const reusedCached: string[] = [];
  const toUpload: Array<{ relPath: string; sha256: string; input: ProjectUploadInput }> = [];

  if (options.autoUpload !== false) {
    const selectedPaths = await collectWorkspaceCodeFiles(root, {
      priorityPaths: options.priorityPaths,
      maxFiles: options.maxFiles,
    });

    for (const relPath of selectedPaths) {
      const abs = path.resolve(root, relPath);
      let content: Buffer;
      try {
        content = await fs.promises.readFile(abs);
      } catch {
        continue;
      }
      if (content.length === 0 || content.length > MAX_UPLOAD_FILE_BYTES) {
        continue;
      }
      const sha256 = sha256Buffer(content);
      let cached = cachedFiles[relPath];
      if (!cached && isWindows()) {
        const lowerRel = relPath.toLowerCase();
        const matchKey = Object.keys(cachedFiles).find((k) => k.toLowerCase() === lowerRel);
        if (matchKey) {
          cached = cachedFiles[matchKey];
          cachedFiles[relPath] = cached;
        }
      }
      if (!options.forceResync && cached && cached.sha256 === sha256 && cached.s3ObjectUrl) {
        reusedCached.push(relPath);
        continue;
      }
      toUpload.push({
        relPath,
        sha256,
        input: { filename: relPath, content },
      });
    }

    if (toUpload.length > 0) {
      const uploaded = await client.uploadFiles(toUpload.map((entry) => entry.input));
      const now = Date.now();
      for (let i = 0; i < uploaded.length; i += 1) {
        const entry = toUpload[i];
        const result = uploaded[i];
        cachedFiles[entry.relPath] = {
          relPath: entry.relPath,
          sha256: entry.sha256,
          fileUuid: result.fileUuid,
          s3ObjectUrl: result.s3ObjectUrl,
          size: result.size,
          uploadedAt: now,
        };
        uploadedNow.push(entry.relPath);
      }
    }
  }

  const nextState: ProjectSyncState = {
    accountId: account.id,
    workspaceRoot: root,
    projectUuid: ensured.collection.uuid,
    projectSlug: ensured.collection.slug,
    projectTitle: ensured.collection.title,
    createdAt: sameAccountState?.createdAt || Date.now(),
    lastSyncedAt: Date.now(),
    files: cachedFiles,
  };
  await saveProjectSyncState(root, nextState);

  const attachedPaths = [...reusedCached, ...uploadedNow];
  const attachments = attachedPaths
    .map((relPath) => cachedFiles[relPath]?.s3ObjectUrl)
    .filter((url): url is string => Boolean(url))
    .slice(0, MAX_PERPLEXITY_ATTACHMENTS);

  return {
    collectionUuid: ensured.collection.uuid,
    projectTitle: ensured.collection.title,
    projectUrl: projectUrlFor(ensured.collection.uuid, ensured.collection.slug),
    createdProject: ensured.created,
    uploadedNow,
    reusedCached,
    attachments,
    attachedPaths,
  };
}

export function formatProjectFilesNote(projectTitle: string, attachedPaths: string[]): string {
  if (attachedPaths.length === 0) {
    return '';
  }
  return [
    `<project_files project="${projectTitle}">`,
    'The following workspace code files are uploaded and attached directly to this Perplexity Project request:',
    ...attachedPaths.map((p) => `- ${p}`),
    '</project_files>',
  ].join('\n');
}
