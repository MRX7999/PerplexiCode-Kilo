import * as crypto from 'crypto';
import * as https from 'https';
import * as path from 'path';
import { AccountPlan, AccountSession } from './types';

const PERPLEXITY_HOST = 'www.perplexity.ai';
const API_VERSION = '2.18';
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 25_000;
const PROCESSING_TIMEOUT_MS = 20_000;

export interface PerplexityCollection {
  uuid: string;
  slug?: string;
  title: string;
  description?: string;
  instructions?: string;
}

export interface ProjectUploadInput {
  /** Workspace-relative POSIX path or filename (e.g. "src/index.ts"). */
  filename: string;
  content: Buffer;
  contentType?: string;
}

export interface UploadedProjectFile {
  filename: string;
  fileUuid: string;
  s3ObjectUrl: string;
  size: number;
}

export interface ProjectHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: Buffer | string;
  timeoutMs?: number;
}

export interface ProjectHttpResponse {
  status: number;
  body: string;
}

export type ProjectHttpFn = (req: ProjectHttpRequest) => Promise<ProjectHttpResponse>;

const projectAgent = new https.Agent({
  keepAlive: true,
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.3',
});

/**
 * Returns true if the account has an active paid subscription eligible for automatic Project (Space) creation.
 * When plan detection is 'unknown' (not yet refreshed), returns true so we can still attempt and gracefully
 * fall back on HTTP 402/403 if the account is free.
 */
export function isSubscribedPlan(plan: AccountPlan | undefined, override?: 'auto' | 'pro' | 'max'): boolean {
  if (override === 'pro' || override === 'max') {
    return true;
  }
  if (!plan || plan === 'unknown') {
    return true;
  }
  return plan === 'pro' || plan === 'max' || plan === 'enterprise';
}

export function guessContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    '.ts': 'text/plain',
    '.tsx': 'text/plain',
    '.js': 'text/javascript',
    '.jsx': 'text/plain',
    '.mjs': 'text/javascript',
    '.cjs': 'text/javascript',
    '.json': 'application/json',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.py': 'text/x-python',
    '.go': 'text/plain',
    '.rs': 'text/plain',
    '.java': 'text/plain',
    '.kt': 'text/plain',
    '.swift': 'text/plain',
    '.c': 'text/plain',
    '.h': 'text/plain',
    '.cpp': 'text/plain',
    '.hpp': 'text/plain',
    '.cs': 'text/plain',
    '.rb': 'text/plain',
    '.php': 'text/plain',
    '.sh': 'text/plain',
    '.yaml': 'text/yaml',
    '.yml': 'text/yaml',
    '.toml': 'text/plain',
    '.xml': 'application/xml',
    '.html': 'text/html',
    '.css': 'text/css',
    '.scss': 'text/plain',
    '.sql': 'text/plain',
    '.csv': 'text/csv',
    '.pdf': 'application/pdf',
  };
  return map[ext] || 'text/plain';
}

export function buildMultipartBody(
  fields: Record<string, string>,
  file: { filename: string; content: Buffer; contentType: string },
  boundary = `----PerplexiCodeBoundary${crypto.randomBytes(12).toString('hex')}`
): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    const safeName = name.replace(/["\r\n]/g, '');
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${value}\r\n`,
      'utf8'
    ));
  }
  const safeFilename = path.posix.basename(file.filename.replace(/\\/g, '/')).replace(/["\r\n]/g, '_') || 'file.txt';
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFilename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
    'utf8'
  ));
  chunks.push(file.content);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export function defaultProjectHttp(req: ProjectHttpRequest): Promise<ProjectHttpResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(req.url);
    const bodyBuf = req.body === undefined
      ? undefined
      : Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(req.body, 'utf8');
    const headers: Record<string, string> = { ...req.headers };
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.length);
    }
    const request = https.request(
      {
        method: req.method,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        agent: projectAgent,
        headers,
        timeout: req.timeoutMs || DEFAULT_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      }
    );
    request.on('error', reject);
    request.on('timeout', () => {
      request.destroy(new Error(`Request to ${url.hostname} timed out.`));
    });
    if (bodyBuf) {
      request.write(bodyBuf);
    }
    request.end();
  });
}

function buildCookieHeader(account: Pick<AccountSession, 'sessionToken' | 'csrfToken' | 'fullCookies'>): string {
  if (account.fullCookies) {
    return account.fullCookies;
  }
  const parts: string[] = [];
  if (account.sessionToken) {
    parts.push(`__Secure-next-auth.session-token=${account.sessionToken}`);
  }
  if (account.csrfToken) {
    parts.push(`next-auth.csrf-token=${account.csrfToken}`);
  }
  return parts.join('; ');
}

function sanitizeUploadFilename(relPath: string): string {
  // Flatten nested paths into readable unique filenames (e.g. "src__agent__task.ts") so S3 / Perplexity
  // distinguishes files with the same basename in different folders.
  const posix = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const flat = posix.replace(/\//g, '__').replace(/[^a-zA-Z0-9._-]/g, '_');
  return flat.length > 180 ? flat.slice(-180) : (flat || 'code.txt');
}

/**
 * Client for Perplexity Spaces (Collections) and S3 presigned file uploads.
 * Powers the experimental Project Mode that creates a workspace Space automatically
 * on subscribed accounts and uploads code files as direct attachments.
 */
export class PerplexityProjectClient {
  private readonly cookie: string;
  private readonly httpFn: ProjectHttpFn;

  constructor(
    account: Pick<AccountSession, 'sessionToken' | 'csrfToken' | 'fullCookies'>,
    httpFn: ProjectHttpFn = defaultProjectHttp
  ) {
    this.cookie = buildCookieHeader(account);
    this.httpFn = httpFn;
  }

  private perplexityHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      'Cookie': this.cookie,
      'Origin': `https://${PERPLEXITY_HOST}`,
      'Referer': `https://${PERPLEXITY_HOST}/`,
      'User-Agent': USER_AGENT,
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      ...extra,
    };
  }

  async listUserCollections(limit = 50, offset = 0): Promise<PerplexityCollection[]> {
    const res = await this.httpFn({
      method: 'GET',
      url: `https://${PERPLEXITY_HOST}/rest/collections/list_user_collections?limit=${limit}&offset=${offset}&version=${API_VERSION}&source=default`,
      headers: this.perplexityHeaders(),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Failed to list Perplexity Projects (HTTP ${res.status}): ${res.body.slice(0, 180)}`);
    }
    const parsed = JSON.parse(res.body) as unknown;
    const rawList: Array<Record<string, unknown>> = Array.isArray(parsed)
      ? parsed as Array<Record<string, unknown>>
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).collections))
        ? ((parsed as Record<string, unknown>).collections as Array<Record<string, unknown>>)
        : [];
    return rawList
      .map((entry): PerplexityCollection | undefined => {
        const uuid = String(entry.uuid || entry.id || '').trim();
        const title = String(entry.title || entry.name || '').trim();
        if (!uuid || !title) {
          return undefined;
        }
        return {
          uuid,
          slug: typeof entry.slug === 'string' ? entry.slug : undefined,
          title,
          description: typeof entry.description === 'string' ? entry.description : undefined,
          instructions: typeof entry.instructions === 'string' ? entry.instructions : undefined,
        };
      })
      .filter((item): item is PerplexityCollection => Boolean(item));
  }

  async createCollection(params: {
    title: string;
    description?: string;
    instructions?: string;
    emoji?: string;
  }): Promise<PerplexityCollection> {
    const payload = JSON.stringify({
      title: params.title,
      description: params.description || 'Workspace project created automatically by PerplexiCode.',
      emoji: params.emoji || '1f4c1',
      appearance: null,
      instructions: params.instructions || '',
      access: 1,
    });
    const res = await this.httpFn({
      method: 'POST',
      url: `https://${PERPLEXITY_HOST}/rest/collections/create_collection?version=${API_VERSION}&source=default`,
      headers: this.perplexityHeaders({ 'Content-Type': 'application/json' }),
      body: payload,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Failed to create Perplexity Project (HTTP ${res.status}): ${res.body.slice(0, 180)}`);
    }
    const data = JSON.parse(res.body) as Record<string, unknown>;
    const uuid = String(data.uuid || data.id || '').trim();
    if (!uuid) {
      throw new Error('Perplexity create_collection response did not include a project UUID.');
    }
    return {
      uuid,
      slug: typeof data.slug === 'string' ? data.slug : undefined,
      title: String(data.title || params.title),
      description: typeof data.description === 'string' ? data.description : params.description,
      instructions: typeof data.instructions === 'string' ? data.instructions : params.instructions,
    };
  }

  /**
   * Finds an existing Space for the workspace (by cached UUID or deterministic title) or creates one automatically.
   */
  async ensureWorkspaceCollection(options: {
    workspaceName: string;
    workspaceHash: string;
    existingUuid?: string;
    instructions?: string;
  }): Promise<{ collection: PerplexityCollection; created: boolean }> {
    const tag = `[pk:${options.workspaceHash.slice(0, 6)}]`;
    const targetTitle = `PerplexiCode: ${options.workspaceName}`.slice(0, 80);
    const collections = await this.listUserCollections(50, 0);

    if (options.existingUuid) {
      const byUuid = collections.find((entry) => entry.uuid === options.existingUuid);
      if (byUuid) {
        return { collection: byUuid, created: false };
      }
    }

    const byTagOrTitle = collections.find((entry) =>
      (entry.description && entry.description.includes(tag))
      || entry.title.trim().toLowerCase() === targetTitle.toLowerCase()
    );
    if (byTagOrTitle) {
      return { collection: byTagOrTitle, created: false };
    }

    const created = await this.createCollection({
      title: targetTitle,
      description: `Auto-synced code workspace for ${options.workspaceName} ${tag}`,
      instructions: options.instructions || 'You are a coding assistant working inside this repository. Uploaded files are direct source files from the workspace.',
    });
    return { collection: created, created: true };
  }

  /**
   * Uploads one or more workspace files using Perplexity's 3-step presigned S3 upload flow:
   * 1. POST /rest/uploads/batch_create_upload_urls
   * 2. POST <s3_bucket_url> (multipart/form-data, fields first, file last)
   * 3. POST /rest/sse/attachment_processing/subscribe (wait for processing completion)
   */
  async uploadFiles(files: ProjectUploadInput[]): Promise<UploadedProjectFile[]> {
    if (files.length === 0) {
      return [];
    }

    const manifest: Record<string, {
      filename: string;
      content_type: string;
      source: string;
      file_size: number;
      force_image: boolean;
      skip_parsing: boolean;
      persistent_upload: boolean;
    }> = {};
    const byClientId = new Map<string, { input: ProjectUploadInput; uploadName: string; contentType: string }>();

    for (const file of files) {
      const clientId = crypto.randomUUID();
      const uploadName = sanitizeUploadFilename(file.filename);
      const contentType = file.contentType || guessContentType(file.filename);
      byClientId.set(clientId, { input: file, uploadName, contentType });
      manifest[clientId] = {
        filename: uploadName,
        content_type: contentType,
        source: 'default',
        file_size: file.content.length,
        force_image: false,
        skip_parsing: false,
        persistent_upload: true,
      };
    }

    // Step 1: request presigned S3 upload URLs
    const batchRes = await this.httpFn({
      method: 'POST',
      url: `https://${PERPLEXITY_HOST}/rest/uploads/batch_create_upload_urls?version=${API_VERSION}&source=default`,
      headers: this.perplexityHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ files: manifest }),
    });
    if (batchRes.status < 200 || batchRes.status >= 300) {
      throw new Error(`Perplexity batch_create_upload_urls failed (HTTP ${batchRes.status}): ${batchRes.body.slice(0, 180)}`);
    }

    const batchJson = JSON.parse(batchRes.body) as {
      results?: Record<string, {
        s3_bucket_url?: string;
        s3_object_url?: string;
        file_uuid?: string;
        fields?: Record<string, string>;
        error?: string | null;
      }>;
    };
    const resultsMap = batchJson.results || {};
    const uploaded: UploadedProjectFile[] = [];
    const fileUuids: string[] = [];

    // Step 2: upload each file to its presigned S3 POST endpoint
    for (const [clientId, entry] of byClientId.entries()) {
      const presigned = resultsMap[clientId];
      if (!presigned || presigned.error || !presigned.s3_bucket_url || !presigned.s3_object_url) {
        throw new Error(`Upload URL creation failed for ${entry.input.filename}: ${presigned?.error || 'missing S3 metadata'}`);
      }
      const multipart = buildMultipartBody(presigned.fields || {}, {
        filename: entry.uploadName,
        content: entry.input.content,
        contentType: entry.contentType,
      });
      const s3Res = await this.httpFn({
        method: 'POST',
        url: presigned.s3_bucket_url,
        headers: {
          'Content-Type': multipart.contentType,
          'User-Agent': USER_AGENT,
        },
        body: multipart.body,
      });
      if (s3Res.status < 200 || s3Res.status >= 300) {
        throw new Error(`S3 upload failed for ${entry.input.filename} (HTTP ${s3Res.status}): ${s3Res.body.slice(0, 160)}`);
      }
      const fileUuid = String(presigned.file_uuid || clientId);
      fileUuids.push(fileUuid);
      uploaded.push({
        filename: entry.input.filename,
        fileUuid,
        s3ObjectUrl: presigned.s3_object_url,
        size: entry.input.content.length,
      });
    }

    // Step 3: notify / wait for attachment processing (best-effort so slow SSE never blocks the upload)
    if (fileUuids.length > 0) {
      try {
        await this.httpFn({
          method: 'POST',
          url: `https://${PERPLEXITY_HOST}/rest/sse/attachment_processing/subscribe`,
          headers: this.perplexityHeaders({
            'Accept': 'text/event-stream',
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({ file_uuids: fileUuids }),
          timeoutMs: PROCESSING_TIMEOUT_MS,
        });
      } catch {
        // S3 upload already succeeded; Perplexity still parses attachments asynchronously when attached.
      }
    }

    return uploaded;
  }
}
