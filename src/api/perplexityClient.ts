import * as https from 'https';
import { StringDecoder } from 'string_decoder';
import * as tls from 'tls';
import { getModelById, getModelLabel } from './modelCatalog';
import {
  QueryRequestOptions,
  StreamCallbacks,
  StreamResponseMeta,
} from './types';

const PERPLEXITY_HOST = 'www.perplexity.ai';
const API_VERSION = '2.18';
const USER_AGENT = process.platform === 'darwin'
  ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0'
  : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0';
const MAX_RETRIES = 2;
/** TCP + TLS handshake budget for a new socket; a blackholed route fails fast and is retried. */
const CONNECT_TIMEOUT_MS = 20_000;
/** Time to wait for response headers once the request is sent. */
const RESPONSE_HEADERS_TIMEOUT_MS = 60_000;
/** Idle keep-alive sockets are closed after this, so a NAT/VPN-dropped socket is not reused later. */
const IDLE_SOCKET_TIMEOUT_MS = 30_000;

// Chrome-like TLS cipher suite ordering to avoid Cloudflare JA3 fingerprint detection
const CHROME_CIPHERS = [
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-RSA-AES128-SHA',
  'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256',
  'AES256-GCM-SHA384',
  'AES128-SHA',
  'AES256-SHA',
].join(':');

const chromeAgent = new https.Agent({
  keepAlive: true,
  timeout: IDLE_SOCKET_TIMEOUT_MS,
  ciphers: CHROME_CIPHERS,
  minVersion: 'TLSv1.2' as tls.SecureVersion,
  maxVersion: 'TLSv1.3' as tls.SecureVersion,
});

/**
 * Perplexity web client using the browser session cookies and the web SSE API.
 */
export class PerplexityWebClient {
  constructor(
    private sessionToken: string,
    private csrfToken: string,
    private fullCookies?: string
  ) {}

  updateTokens(sessionToken: string, csrfToken: string, fullCookies?: string): void {
    this.sessionToken = sessionToken;
    this.csrfToken = csrfToken;
    this.fullCookies = fullCookies;
  }

  streamQuery(
    query: string,
    requestedModel: string,
    callbacks: StreamCallbacks,
    options?: QueryRequestOptions
  ): AbortController {
    const abortController = new AbortController();
    const meta = this._buildInitialMeta(requestedModel, options);
    this._doRequest(query, meta, callbacks, options, abortController, 0);
    return abortController;
  }

  async query(
    query: string,
    model: string,
    options?: QueryRequestOptions
  ): Promise<{ text: string }> {
    return new Promise((resolve, reject) => {
      let fullText = '';
      this.streamQuery(query, model, {
        onChunk: (content) => {
          fullText += content;
        },
        onDone: (content) => {
          resolve({ text: fullText || content });
        },
        onError: reject,
      }, options);
    });
  }

  async validateSession(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = https.request(
        {
          method: 'GET',
          hostname: PERPLEXITY_HOST,
          path: '/api/auth/session',
          agent: chromeAgent,
          headers: {
            'Accept': 'application/json',
            'Cookie': this._buildCookie(),
            'User-Agent': USER_AGENT,
          },
          timeout: 15_000,
        },
        (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => {
            body += chunk.toString();
          });
          res.on('end', () => {
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 400) {
              resolve(false);
              return;
            }

            resolve(body.trim() !== '{}' && body.trim().length > 0);
          });
        }
      );

      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
  }

  private _doRequest(
    query: string,
    meta: StreamResponseMeta,
    callbacks: StreamCallbacks,
    options: QueryRequestOptions | undefined,
    abortController: AbortController,
    retryCount: number
  ): void {
    const sources = options?.sources ?? ['web'];
    const language = options?.language ?? 'en-US';
    const followUp = options?.followUp;
    const contextUuid = followUp?.contextUuid || meta.contextUuid || this._uuid();
    meta.contextUuid = contextUuid;
    const params: Record<string, unknown> = {
      attachments: options?.attachments ? [...options.attachments] : [],
      frontend_context_uuid: contextUuid,
      frontend_uuid: this._uuid(),
      is_incognito: false,
      language,
      last_backend_uuid: followUp?.lastBackendUuid ?? null,
      mode: meta.mode,
      model_preference: meta.resolvedModel,
      search_mode: meta.searchMode,
      source: 'default',
      sources,
      version: API_VERSION,
    };
    if (options?.collectionUuid) {
      params.target_collection_uuid = options.collectionUuid;
      params.target_thread_access_level = 1;
      if (!followUp) {
        params.query_source = 'collection';
      }
    }
    if (followUp) {
      params.query_source = 'followup';
      if (followUp.readWriteToken) {
        params.read_write_token = followUp.readWriteToken;
      }
    }
    const body = JSON.stringify({ query_str: query, params });

    const cookie = this._buildCookie();

    let gotResponse = false;
    let connectTimer: NodeJS.Timeout | undefined;
    const clearConnectTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };
    const retryOrFail = (error: Error, delayMs: number) => {
      if (retryCount < MAX_RETRIES) {
        setTimeout(() => {
          if (!abortController.signal.aborted) {
            this._doRequest(query, meta, callbacks, options, abortController, retryCount + 1);
          }
        }, delayMs);
        return;
      }
      callbacks.onError(error);
    };

    const req = https.request(
      {
        method: 'POST',
        hostname: PERPLEXITY_HOST,
        path: '/rest/sse/perplexity_ask',
        agent: chromeAgent,
        headers: {
          'Accept': 'text/event-stream',
          'Accept-Language': 'en-US,en;q=0.9',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Cookie': cookie,
          'Origin': 'https://www.perplexity.ai',
          'Referer': 'https://www.perplexity.ai/',
          'User-Agent': USER_AGENT,
          'sec-fetch-dest': 'empty',
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'same-origin',
        },
        timeout: RESPONSE_HEADERS_TIMEOUT_MS,
      },
      (res) => {
        gotResponse = true;
        clearConnectTimer();
        if (res.statusCode && res.statusCode !== 200) {
          let errorBody = '';
          res.on('data', (chunk: Buffer) => {
            errorBody += chunk.toString();
          });
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 500 && retryCount < MAX_RETRIES) {
              const delay = Math.pow(2, retryCount) * 1000;
              setTimeout(() => {
                if (!abortController.signal.aborted) {
                  this._doRequest(query, meta, callbacks, options, abortController, retryCount + 1);
                }
              }, delay);
              return;
            }

            callbacks.onError(this._toRequestError(res.statusCode || 0, errorBody));
          });
          return;
        }

        this.consumeSseStream(res, meta, callbacks, abortController.signal);
        res.setTimeout(120_000, () => {
          res.destroy();
          callbacks.onError(new Error('Response timed out.'));
        });
      }
    );

    req.on('socket', (socket: tls.TLSSocket) => {
      if (!socket.connecting) {
        return;
      }
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        req.destroy(new Error(`could not connect to ${PERPLEXITY_HOST} within ${CONNECT_TIMEOUT_MS / 1000} s`));
      }, CONNECT_TIMEOUT_MS);
      socket.once('secureConnect', clearConnectTimer);
    });

    req.on('error', (error: Error) => {
      clearConnectTimer();
      if (abortController.signal.aborted || gotResponse) {
        return;
      }
      // A pooled keep-alive socket that the network dropped fails on reuse; retry at once on a new one.
      const delay = req.reusedSocket ? 0 : Math.pow(2, retryCount) * 1000;
      retryOrFail(new Error(`Connection failed: ${error.message}`), delay);
    });

    req.on('timeout', () => {
      if (gotResponse) {
        return; // the response stream has its own idle timeout below
      }
      clearConnectTimer();
      const reused = req.reusedSocket;
      req.destroy();
      if (abortController.signal.aborted) {
        return;
      }
      const error = new Error(
        `Connection timed out: no response from ${PERPLEXITY_HOST} within ${RESPONSE_HEADERS_TIMEOUT_MS / 1000} s. Check your network, VPN or proxy.`
      );
      if (reused) {
        retryOrFail(error, 0);
        return;
      }
      callbacks.onError(error);
    });

    abortController.signal.addEventListener('abort', () => {
      req.destroy();
    });

    req.write(body);
    req.end();
  }

  /**
   * Parses a raw SSE response stream into deduplicated chunks, metadata updates, and terminal
   * `onDone` / `onError` callbacks. Exposed so SSE replay tests exercise the exact production parser.
   */
  consumeSseStream(
    res: NodeJS.ReadableStream & { complete?: boolean; destroy?: () => void },
    meta: StreamResponseMeta,
    callbacks: StreamCallbacks,
    abortSignal?: AbortSignal
  ): void {
    let fullContent = '';
    let responseMeta: StreamResponseMeta = { ...meta };
    let buffer = '';
    let settled = false;
    let sawEndOfStream = false;
    let sawFinalStep = false;
    let lastEventSignature = '';
    const decoder = new StringDecoder('utf8');
    const markdownChunks: string[] = [];

    const finishDone = () => {
      if (settled) {
        return;
      }
      settled = true;
      callbacks.onDone(fullContent, responseMeta);
    };

    const finishError = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      callbacks.onError(error);
    };

    const handleEventBlock = (event: string): boolean => {
      if (settled) {
        return true;
      }
      const trimmed = event.trim();
      if (!trimmed) {
        return false;
      }

      if (trimmed.includes('event: end_of_stream') || trimmed === 'data: [DONE]') {
        sawEndOfStream = true;
        finishDone();
        return true;
      }

      // Deduplicate consecutive identical SSE frames (e.g. replayed last chunk on proxy/CDN flush).
      if (trimmed === lastEventSignature) {
        return false;
      }
      lastEventSignature = trimmed;

      const payload = this._extractEventPayload(trimmed);
      if (payload === undefined) {
        return false;
      }

      if (typeof payload === 'string') {
        fullContent += payload;
        callbacks.onChunk(payload);
        return false;
      }

      if (payload?.final || payload?.text_completed || payload?.step_type === 'FINAL') {
        sawFinalStep = true;
      }

      const processed = this._processChunk(payload, fullContent, responseMeta, markdownChunks);
      fullContent = processed.content;
      responseMeta = processed.meta;

      if (processed.metaChanged) {
        callbacks.onMeta?.(processed.metaChanged);
      }
      if (processed.delta) {
        callbacks.onChunk(processed.delta);
      }
      if (processed.citations.length > 0) {
        callbacks.onCitations?.(processed.citations);
      }
      return false;
    };

    res.on('data', (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      if (abortSignal?.aborted) {
        res.destroy?.();
        return;
      }

      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() || '';

      for (const event of events) {
        if (handleEventBlock(event)) {
          return;
        }
      }
    });

    res.on('end', () => {
      if (settled || abortSignal?.aborted) {
        return;
      }

      buffer += decoder.end();
      const remainingEvents = buffer.split(/\r?\n\r?\n/);
      const tail = remainingEvents.pop() || '';
      for (const event of remainingEvents) {
        if (handleEventBlock(event)) {
          return;
        }
      }

      const trimmedTail = tail.trim();
      if (trimmedTail && trimmedTail !== lastEventSignature) {
        if (trimmedTail.includes('event: end_of_stream') || trimmedTail === 'data: [DONE]') {
          sawEndOfStream = true;
          finishDone();
          return;
        }
        const payload = this._extractTrailingPayload(trimmedTail);
        if (payload && typeof payload !== 'string') {
          if (payload?.final || payload?.text_completed || payload?.step_type === 'FINAL') {
            sawFinalStep = true;
          }
          const processed = this._processChunk(payload, fullContent, responseMeta, markdownChunks);
          fullContent = processed.content;
          responseMeta = processed.meta;
          if (processed.metaChanged) {
            callbacks.onMeta?.(processed.metaChanged);
          }
          if (processed.delta) {
            callbacks.onChunk(processed.delta);
          }
          if (processed.citations.length > 0) {
            callbacks.onCitations?.(processed.citations);
          }
        }
      }

      // If the HTTP response ended prematurely before chunked framing completed and without a final marker, surface an error.
      if (res.complete === false && !sawEndOfStream && !sawFinalStep) {
        finishError(new Error('SSE stream disconnected prematurely before completion.'));
        return;
      }

      finishDone();
    });

    res.on('error', (error: Error) => {
      finishError(error);
    });
  }

  private _buildInitialMeta(modelId: string, options?: QueryRequestOptions): StreamResponseMeta {
    const baseModel = getModelById(modelId);
    const resolvedModel = modelId;
    const searchMode = options?.searchMode || baseModel?.searchMode || 'search';
    const mode = options?.requestMode || baseModel?.requestMode || 'COPILOT';

    return {
      requestedModel: modelId,
      resolvedModel,
      displayModel: getModelLabel(resolvedModel),
      searchMode,
      mode,
    };
  }

  private _processChunk(
    data: any,
    currentContent: string,
    currentMeta: StreamResponseMeta,
    markdownChunks: string[] = []
  ): {
    content: string;
    delta: string;
    citations: string[];
    meta: StreamResponseMeta;
    metaChanged?: Partial<StreamResponseMeta>;
  } {
    let content = currentContent;
    let delta = '';
    const citations = collectCitations(data);
    const nextMeta = { ...currentMeta };
    const metaChanged: Partial<StreamResponseMeta> = {};

    const backendUuid = firstString(data?.backend_uuid, data?.backendUuid);
    if (backendUuid && backendUuid !== nextMeta.backendUuid) {
      nextMeta.backendUuid = backendUuid;
      metaChanged.backendUuid = backendUuid;
    }
    const readWriteToken = firstString(data?.read_write_token, data?.readWriteToken);
    if (readWriteToken && readWriteToken !== nextMeta.readWriteToken) {
      nextMeta.readWriteToken = readWriteToken;
      metaChanged.readWriteToken = readWriteToken;
    }
    const contextUuid = firstString(data?.context_uuid, data?.frontend_context_uuid);
    if (contextUuid && contextUuid !== nextMeta.contextUuid) {
      nextMeta.contextUuid = contextUuid;
    }

    const displayModel = firstString(data?.display_model, data?.displayModel);
    const resolvedModel = firstString(data?.model_preference, data?.modelPreference);
    const searchMode = firstString(data?.search_mode, data?.searchMode);
    const mode = firstString(data?.mode);

    if (displayModel) {
      const label = getModelLabel(displayModel);
      if (label !== nextMeta.reportedModel) {
        nextMeta.reportedModel = label;
        metaChanged.reportedModel = label;
      }
      if (label !== nextMeta.displayModel) {
        nextMeta.displayModel = label;
        metaChanged.displayModel = label;
      }
    }
    if (resolvedModel && resolvedModel !== nextMeta.resolvedModel) {
      nextMeta.resolvedModel = resolvedModel;
      metaChanged.resolvedModel = resolvedModel;
    }
    if (searchMode && searchMode !== nextMeta.searchMode) {
      nextMeta.searchMode = searchMode as StreamResponseMeta['searchMode'];
      metaChanged.searchMode = nextMeta.searchMode;
    }
    if (mode && mode.toUpperCase() !== nextMeta.mode) {
      nextMeta.mode = mode.toUpperCase() as StreamResponseMeta['mode'];
      metaChanged.mode = nextMeta.mode;
    }

    const isFinalStep = Boolean(data?.final || data?.text_completed || data?.step_type === 'FINAL');
    if (typeof data?.answer === 'string' && data.answer.length > 0) {
      if (data.answer.startsWith(content)) {
        delta = data.answer.slice(content.length);
        content = data.answer;
      } else if (data.answer.length >= content.length || isFinalStep) {
        delta = mergeNonPrefixDelta(content, data.answer);
        content = data.answer;
      }
    } else if (typeof data?.text === 'string') {
      const parsedText = extractTextFromPayload(data.text);
      if (parsedText.startsWith(content)) {
        delta = parsedText.slice(content.length);
        content = parsedText;
      } else if (parsedText.length >= content.length || isFinalStep) {
        delta = mergeNonPrefixDelta(content, parsedText);
        content = parsedText;
      }
    } else if (typeof data?.choices?.[0]?.delta?.content === 'string') {
      delta = data.choices[0].delta.content;
      content += delta;
    } else if (Array.isArray(data?.blocks)) {
      const blockText = extractMarkdownBlockText(data.blocks, content, markdownChunks);
      if (blockText !== undefined && blockText !== content) {
        if (blockText.startsWith(content)) {
          delta = blockText.slice(content.length);
          content = blockText;
        } else if (blockText.length >= content.length || isFinalStep) {
          delta = mergeNonPrefixDelta(content, blockText);
          content = blockText;
        }
      }
    }

    return {
      content,
      delta,
      citations,
      meta: nextMeta,
      metaChanged: Object.keys(metaChanged).length > 0 ? metaChanged : undefined,
    };
  }

  private _extractEventPayload(event: string): any {
    const dataLines = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.replace(/^data:\s?/, ''));
    if (dataLines.length > 0) {
      const raw = dataLines.join('\n').trim();
      if (!raw || raw === '[DONE]') {
        return undefined;
      }
      try {
        return JSON.parse(raw);
      } catch {
        return event.includes('event: message') ? undefined : raw;
      }
    }

    if (event.includes('event: message')) {
      const match = event.match(/data:\s*(.*)/s);
      if (!match) {
        return undefined;
      }
      try {
        return JSON.parse(match[1].trim());
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  private _extractTrailingPayload(buffer: string): any {
    const trimmed = buffer.trim();
    if (!trimmed || trimmed.includes('end_of_stream')) {
      return undefined;
    }
    return this._extractEventPayload(trimmed);
  }

  private _toRequestError(statusCode: number, body: string): Error & { isAccessDenied?: boolean; isQuota?: boolean; isRateLimit?: boolean; isSession?: boolean; isCloudflare?: boolean } {
    const lowered = body.toLowerCase();
    if (statusCode === 401 || (statusCode === 403 && isAuthenticationFailure(lowered))) {
      const err = new Error('Session expired. Please re-login to your Perplexity account.') as any;
      err.isSession = true;
      return err;
    }
    if (statusCode === 403 && isCloudflareBlock(lowered)) {
      const err = new Error('Cloudflare is blocking this request. The extension needs to bypass Cloudflare protection.') as any;
      err.isCloudflare = true;
      return err;
    }
    if ((statusCode === 403 || statusCode === 429) && lowered.includes('quota')) {
      const err = new Error('Quota exhausted for this account.') as any;
      err.isQuota = true;
      return err;
    }
    if (statusCode === 429) {
      const err = new Error('Rate limited. Please wait before sending more queries.') as any;
      err.isRateLimit = true;
      return err;
    }
    if (statusCode === 400 && isRejectedModelOrMode(lowered)) {
      const err = new Error('The selected model or mode was rejected by Perplexity. Try another model or switch back to the normal variant.') as any;
      err.isAccessDenied = true;
      return err;
    }
    if (statusCode === 403) {
      const snippet = body.substring(0, 300).replace(/\n/g, ' ').trim();
      const err = new Error(`Access denied (403: ${snippet || 'no details'}).`) as any;
      err.isAccessDenied = true;
      return err;
    }
    return new Error(`Perplexity returned error ${statusCode}: ${body.substring(0, 300)}`);
  }

  private _buildCookie(): string {
    if (this.fullCookies) {
      return this.fullCookies;
    }
    return `__Secure-next-auth.session-token=${this.sessionToken}; next-auth.csrf-token=${this.csrfToken}`;
  }

  private _uuid(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
      const random = Math.random() * 16 | 0;
      const value = char === 'x' ? random : (random & 0x3 | 0x8);
      return value.toString(16);
    });
  }
}

function extractTextFromPayload(rawText: string): string {
  try {
    const parsed = JSON.parse(rawText);
    if (Array.isArray(parsed)) {
      for (const step of parsed) {
        if (step?.step_type === 'FINAL' && step?.content?.answer) {
          try {
            const answer = JSON.parse(step.content.answer);
            return answer?.answer || '';
          } catch {
            return step.content.answer;
          }
        }
      }
    }
  } catch {
    return rawText;
  }

  return rawText;
}

/**
 * Newer Perplexity SSE payloads stream the answer as markdown blocks, either as a full
 * `answer` string or as `chunks` patched in at chunk index `chunk_starting_offset`.
 * Note: `chunk_starting_offset` is a 0-based index into the `chunks` array, NOT a character
 * offset into `current`.
 */
export function extractMarkdownBlockText(blocks: any[], current: string, markdownChunks: string[] = []): string | undefined {
  const block = blocks.find((entry) => entry?.markdown_block && (entry?.intended_usage === 'ask_text' || !entry?.intended_usage))
    || blocks.find((entry) => entry?.markdown_block);
  const markdown = block?.markdown_block;
  if (!markdown) {
    return undefined;
  }
  if (Array.isArray(markdown.chunks)) {
    const chunks = markdown.chunks.filter((chunk: unknown): chunk is string => typeof chunk === 'string');
    const joined = chunks.join('');
    if (typeof markdown.chunk_starting_offset === 'number' && Number.isInteger(markdown.chunk_starting_offset) && markdown.chunk_starting_offset >= 0) {
      const offset = markdown.chunk_starting_offset;
      if (offset === 0) {
        markdownChunks.length = 0;
        markdownChunks.push(...chunks);
        const reconstructed = markdownChunks.join('');
        if (typeof markdown.answer === 'string' && markdown.answer.length >= reconstructed.length) {
          return markdown.answer;
        }
        return reconstructed;
      }
      if (offset <= markdownChunks.length) {
        markdownChunks.splice(offset, markdownChunks.length - offset, ...chunks);
        const reconstructed = markdownChunks.join('');
        if (typeof markdown.answer === 'string' && markdown.answer.length >= reconstructed.length) {
          return markdown.answer;
        }
        return reconstructed;
      }
      // Fallback when earlier chunk frames were not recorded in `markdownChunks`:
      // never slice `current` by `chunk_starting_offset` (which is a chunk index, not a char offset).
      if (joined.length === 0) {
        return typeof markdown.answer === 'string' && markdown.answer.length >= current.length ? markdown.answer : current;
      }
      if (current.endsWith(joined)) {
        return current;
      }
      for (let k = Math.min(chunks.length, 16); k >= 1; k -= 1) {
        const prefix = chunks.slice(0, k).join('');
        if (prefix.length > 0 && current.endsWith(prefix)) {
          return current + chunks.slice(k).join('');
        }
      }
      return current + joined;
    }
    if (markdownChunks.length === 0 && chunks.length > 0) {
      markdownChunks.push(...chunks);
    }
    if (typeof markdown.answer === 'string' && markdown.answer.length >= joined.length && markdown.answer.length >= current.length) {
      return markdown.answer;
    }
    if (joined.length === 0 || current.endsWith(joined)) {
      return current;
    }
    if (joined.startsWith(current)) {
      return joined;
    }
    return current.length === 0 ? joined : current + joined;
  }
  if (typeof markdown.answer === 'string' && markdown.answer.length >= current.length) {
    return markdown.answer;
  }
  return undefined;
}

/**
 * Computes only the newly appended tail when `next` replaces `previous` with minor mid-stream
 * normalization (e.g. Perplexity auto-linking a URL earlier in the text), avoiding a full-message
 * duplicate delta.
 */
function mergeNonPrefixDelta(previous: string, next: string): string {
  if (!previous) {
    return next;
  }
  if (next.startsWith(previous)) {
    return next.slice(previous.length);
  }
  for (const anchorLen of [64, 32, 16, 8]) {
    if (previous.length >= anchorLen) {
      const anchor = previous.slice(-anchorLen);
      const idx = next.lastIndexOf(anchor);
      if (idx !== -1 && idx + anchor.length <= next.length) {
        return next.slice(idx + anchor.length);
      }
    }
  }
  return '';
}

function collectCitations(data: any): string[] {
  if (Array.isArray(data?.web_results)) {
    return data.web_results.map((result: any) => result?.url).filter(Boolean);
  }
  if (Array.isArray(data?.citations)) {
    return data.citations.map((citation: any) => typeof citation === 'string' ? citation : citation?.url).filter(Boolean);
  }
  return [];
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0);
}

function isAuthenticationFailure(loweredBody: string): boolean {
  return [
    'session expired',
    'unauthorized',
    'not authenticated',
    'authentication',
    'csrf',
    'login',
    'sign in',
    'forbidden: csrf',
  ].some((needle) => loweredBody.includes(needle));
}

function isCloudflareBlock(loweredBody: string): boolean {
  return [
    'cloudflare',
    'cf-browser-verification',
    'challenge-platform',
    'just a moment',
    'ray id',
  ].some((needle) => loweredBody.includes(needle));
}

function isRejectedModelOrMode(loweredBody: string): boolean {
  return [
    'model_preference',
    'search_mode',
    'invalid model',
    'unsupported model',
    'unsupported mode',
    'not available for this account',
    'access denied',
  ].some((needle) => loweredBody.includes(needle));
}
