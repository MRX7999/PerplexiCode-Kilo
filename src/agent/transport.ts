import { ChromeCookieReader } from '../api/cookieReader';
import { CapabilityFetcher, markModelUnavailable } from '../api/capabilityFetcher';
import {
  getBaseModelId,
  getComputeModeOption,
  getModelById,
  getModelLabel,
  isThinkingModelId,
  resolveComputeRoute,
} from '../api/modelCatalog';
import { PerplexityWebClient } from '../api/perplexityClient';
import { computeBackoffWithJitterMs, RotationEngine } from '../api/rotationEngine';
import {
  AccountSelectionRequirements,
  AccountSession,
  ComputeMode,
  FollowUpThread,
  PerplexityRequestMode,
  PerplexitySearchMode,
  QueryRequestOptions,
  QuerySource,
  QuotaBucket,
  StreamCallbacks,
  StreamResponseMeta,
} from '../api/types';
import { AccountManager } from '../storage/accountManager';
import { parseAssistantMessage } from './toolParser';

export interface ThreadState extends FollowUpThread {
  accountId: string;
  modelId: string;
  searchMode?: PerplexitySearchMode;
  collectionUuid?: string;
  /** 4.5.2: characters sent into and received from this thread so far. */
  contextChars?: number;
  /** 4.5.2: requests sent into this thread so far. */
  messages?: number;
  /** 4.6.0: mode whose instructions the thread holds; another current mode means it needs an update. */
  mode?: string;
}

export interface RouteSummary {
  requested: string;
  actual: string;
  actualModelReported: boolean;
  fallbackUsed: boolean;
  reason: string;
  /** Formatted string: "<requested mode> → <actual>, <reason>" */
  line: string;
}

export interface RetryNotice {
  reason: string;
  rule: string;
}

/**
 * 4.6.0: context layers of a new thread. The harness, project rules and project map travel in setup
 * messages of their own, so the task does not share one message limit with them.
 */
export interface ThreadSetup {
  /** Sent in order at the start of the thread, each within one message; the replies are ignored. */
  messages: string[];
  /** The task and its context, sent right after the setup into the same thread. */
  workPrompt: string;
}

export interface CompletionRequest {
  /** Self-contained prompt (system prompt + full transcript). Always valid on its own. */
  fullPrompt: string;
  /**
   * 4.6.0: layers for a new thread. Used in Search mode when the request does not continue an
   * existing thread; `fullPrompt` stays the fallback when Perplexity does not take the setup.
   */
  setup?: ThreadSetup;
  /** Short prompt that only makes sense as a follow-up in an existing Perplexity thread. */
  followUpPrompt?: string;
  thread?: ThreadState;
  baseModelId: string;
  thinking: boolean;
  webSearch: boolean;
  computeMode?: ComputeMode;
  /** F04: Stop the task instead of downgrading compute mode / model on fallback. */
  stopOnFallback?: boolean;
  /** Experimental Project Mode: Perplexity Space UUID to route this thread into. */
  collectionUuid?: string;
  /** Account ID that owns `collectionUuid` (prevents sending one account's Space UUID to a failover account). */
  projectAccountId?: string;
  /** Presigned S3 object URLs uploaded directly as Project file attachments. */
  attachments?: string[];
  signal: AbortSignal;
  onText?: (fullText: string, delta: string) => void;
  onInfo?: (message: string) => void;
  onRetry?: (notice: RetryNotice) => void;
  onAccount?: (alias: string, modelLabel: string) => void;
}

export interface CompletionResult {
  text: string;
  meta: StreamResponseMeta;
  accountAlias: string;
  modelLabel: string;
  citations: string[];
  thread?: ThreadState;
  usedFollowUp: boolean;
  promptChars: number;
  /** 4.6.0: characters (sent and received) and messages the setup of a new thread took. */
  setupChars?: number;
  setupMessages?: number;
  route?: RouteSummary;
}

export interface StreamingClient {
  streamQuery(query: string, model: string, callbacks: StreamCallbacks, options?: QueryRequestOptions): AbortController;
}

export type ClientFactory = (account: AccountSession) => StreamingClient;

/** 4.6.0: thread that has received the setup messages and waits for the task. */
interface OpenedThread extends FollowUpThread {
  accountId: string;
  chars: number;
  messages: number;
}

interface Attempt {
  account: AccountSession;
  modelId: string;
  fallbackSearchModelId: string;
  searchMode: PerplexitySearchMode;
  requestMode: PerplexityRequestMode;
  quotaBucket: QuotaBucket;
  sources: QuerySource[];
  useFollowUp: boolean;
  retryCount?: number;
  fallbackReason?: string;
  /** 4.6.0: the setup already went through; retries of the task message reuse this thread. */
  opened?: OpenedThread;
  /** 4.6.0: Perplexity did not take the setup; send the self-contained prompt instead. */
  skipSetup?: boolean;
  /** The session was refreshed for this request; a second refusal is final. */
  refreshed?: boolean;
}

interface ErrorKind {
  isExpired: boolean;
  isRateLimit: boolean;
  isQuota: boolean;
  isAccessDenied: boolean;
  isEmpty: boolean;
  isTruncated: boolean;
  isNetwork: boolean;
}

function classifyError(error: Error): ErrorKind {
  const lowered = error.message.toLowerCase();
  const flags = error as Error & { isAccessDenied?: boolean; isQuota?: boolean; isRateLimit?: boolean; isSession?: boolean; isCloudflare?: boolean };
  return {
    isExpired: Boolean(flags.isSession) || ['session expired', 're-login', 'sign in again', 'authentication'].some((n) => lowered.includes(n)),
    isRateLimit: Boolean(flags.isRateLimit) || lowered.includes('rate limited') || lowered.includes('429'),
    isQuota: Boolean(flags.isQuota) || lowered.includes('quota'),
    isAccessDenied: Boolean(flags.isAccessDenied)
      || ['rejected by perplexity', 'not available for the current account', 'access denied', 'forbidden', '400'].some((n) => lowered.includes(n)),
    isEmpty: lowered.includes('empty answer'),
    isTruncated: lowered.includes('incomplete tool call') || lowered.includes('was cut off') || lowered.includes('disconnected prematurely'),
    isNetwork: isNetworkErrorMessage(lowered),
  };
}

export class TransportError extends Error {
  constructor(
    message: string,
    readonly kind: 'no_account' | 'aborted' | 'failed' | 'fallback_blocked',
    readonly rule?: string
  ) {
    super(message);
  }
}

export function buildRouteSummary(params: {
  requestedModeLabel: string;
  requestedModelLabel: string;
  actualModeLabel: string;
  reportedModel?: string;
  fallbackReason?: string;
}): RouteSummary {
  const requested = `${params.requestedModeLabel} (${params.requestedModelLabel})`;
  const actualModelReported = Boolean(params.reportedModel && params.reportedModel.trim());
  const actualModelText = actualModelReported ? params.reportedModel!.trim() : 'not reported';
  const actual = `${params.actualModeLabel} (${actualModelText})`;
  const fallbackUsed = Boolean(params.fallbackReason);
  let reason = params.fallbackReason || 'as requested';
  if (!params.fallbackReason && actualModelReported && params.reportedModel!.trim() !== params.requestedModelLabel) {
    reason = 'model chosen by server';
  }
  return {
    requested,
    actual,
    actualModelReported,
    fallbackUsed,
    reason,
    line: `${requested} → ${actual}, ${reason}`,
  };
}

function searchModeDisplayLabel(searchMode: PerplexitySearchMode, requestMode: PerplexityRequestMode): string {
  switch (searchMode) {
    case 'asi':
      return 'Computer (ASI)';
    case 'browser_agent':
      return 'Computer (Browser Agent)';
    case 'research':
      return 'Deep Research';
    case 'agentic_research':
      return 'Agentic Research';
    case 'studio':
      return 'Labs';
    case 'study':
      return 'Study';
    case 'document_review':
      return 'Document Review';
    case 'search':
    default:
      return requestMode === 'CONCISE' ? 'Search (Concise)' : 'Search';
  }
}

/**
 * Sends one agent turn to Perplexity with account rotation and the same recovery chain the
 * original chat used (session refresh, failover account, thinking -> normal, COPILOT ->
 * CONCISE, finally Best).
 */
export type SleepFn = (ms: number, signal: AbortSignal) => Promise<void>;

const NETWORK_ERROR_MARKERS = [
  'connection timed out', 'connection failed', 'could not connect', 'response timed out', 'socket hang up',
  'econnreset', 'econnrefused', 'etimedout', 'enotfound', 'eai_again', 'enetunreach', 'ehostunreach',
];

/** True for transport-level failures (DNS, TCP, TLS, timeouts) that are not caused by the account. */
export function isNetworkErrorMessage(message: string): boolean {
  const lowered = message.toLowerCase();
  return NETWORK_ERROR_MARKERS.some((marker) => lowered.includes(marker));
}

function defaultSleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new TransportError('Request cancelled.', 'aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TransportError('Request cancelled.', 'aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class PerplexityTransport {
  /** 4.6.0: tells the agent that this provider can open a thread with setup messages. */
  readonly supportsSetup = true;
  private emptySourcesRejected = false;
  /** 4.6.0: the last reply named no thread, so setup messages would be sent for nothing. */
  private threadIdMissing = false;

  constructor(
    private readonly accountManager: AccountManager,
    private readonly rotationEngine: RotationEngine,
    private readonly capabilityFetcher: CapabilityFetcher,
    private readonly clientFactory: ClientFactory = (account) =>
      new PerplexityWebClient(account.sessionToken, account.csrfToken, account.fullCookies),
    private readonly sleepFn: SleepFn = defaultSleepWithAbort,
    private readonly rng: () => number = Math.random
  ) {}

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const accounts = this.accountManager.getAccounts();
    if (accounts.length === 0) {
      throw new TransportError('No Perplexity account is connected. Add one in Settings → Accounts.', 'no_account');
    }

    const route = resolveComputeRoute(request.baseModelId, request.thinking, request.computeMode);
    const model = getModelById(route.modelId) || getModelById(request.baseModelId) || getModelById('turbo');
    if (!model) {
      throw new TransportError('The selected model is not available.', 'failed');
    }
    const requestedComputeLabel = getComputeModeOption(request.computeMode).label;
    const requestedModelLabel = getModelLabel(route.modelId);

    const requirement: AccountSelectionRequirements = {
      modelId: route.modelId,
      featureMode: route.searchMode,
      quotaBucket: route.quotaBucket,
      requiredPlan: route.requiredPlan,
    };

    const threadAccount = request.thread
      ? accounts.find((entry) => entry.id === request.thread?.accountId && entry.status !== 'disabled' && entry.status !== 'expired') || null
      : null;
    let account = threadAccount && this.rotationEngine.canSendRequest(threadAccount.id)
      ? threadAccount
      : null;
    if (!account) {
      account = this.rotationEngine.selectAccount(accounts, requirement);
    }
    if (!account) {
      const rpmWaitMs = this.rotationEngine.getMsUntilPoolSlot(accounts, requirement);
      if (rpmWaitMs > 0) {
        const rpmCap = this.rotationEngine.getMaxRequestsPerMinute();
        request.onRetry?.({
          reason: `Per-account limit of ${rpmCap} req/min reached, waiting ${Math.ceil(rpmWaitMs / 1000)} s`,
          rule: 'rateLimit.rpm',
        });
        await this.sleepFn(rpmWaitMs, request.signal);
        account = (threadAccount && this.rotationEngine.canSendRequest(threadAccount.id) ? threadAccount : null)
          || this.rotationEngine.selectAccount(accounts, requirement);
      }
    }

    // If a non-search compute mode (e.g. Computer/ASI on a Pro account) has no eligible account,
    // fall back to standard Search with the fallback search model before falling all the way to Best.
    if (!account && route.searchMode !== 'search') {
      if (request.stopOnFallback) {
        throw new TransportError(
          `Stopped instead of falling back: mode ${requestedComputeLabel} (${requestedModelLabel}) is not available on connected accounts.`,
          'fallback_blocked',
          'stopOnFallback'
        );
      }
      const searchReq = this._requirementFor(route.fallbackSearchModelId);
      account = this.rotationEngine.selectAccount(accounts, searchReq);
      if (account) {
        request.onInfo?.(`${requestedComputeLabel} is not available on your current accounts. Using Search mode (${getModelLabel(route.fallbackSearchModelId)}) instead.`);
        return this._run(request, {
          account,
          modelId: route.fallbackSearchModelId,
          fallbackSearchModelId: route.fallbackSearchModelId,
          searchMode: 'search',
          requestMode: route.fallbackSearchModelId === 'turbo' ? 'CONCISE' : 'COPILOT',
          quotaBucket: searchReq.quotaBucket,
          sources: this._sources(request.webSearch),
          useFollowUp: false,
          fallbackReason: `no account for ${requestedComputeLabel}, falling back to Search`,
        }, new Set(), requestedComputeLabel, requestedModelLabel);
      }
    }

    if (!account) {
      if (request.stopOnFallback && route.modelId !== 'turbo') {
        throw new TransportError(
          `Stopped instead of falling back: model ${requestedModelLabel} is not available on connected accounts.`,
          'fallback_blocked',
          'stopOnFallback'
        );
      }
      account = this.rotationEngine.selectAccount(accounts, this._requirementFor('turbo'));
      if (account) {
        request.onInfo?.(`${model.label} is not available on your accounts right now. Using Best instead.`);
        return this._run(request, {
          account,
          modelId: 'turbo',
          fallbackSearchModelId: 'turbo',
          searchMode: 'search',
          requestMode: 'CONCISE',
          quotaBucket: 'free_queries',
          sources: this._sources(request.webSearch),
          useFollowUp: false,
          fallbackReason: `model ${requestedModelLabel} is not available on accounts, falling back to Best`,
        }, new Set(), requestedComputeLabel, requestedModelLabel);
      }
      throw new TransportError(
        'No active Perplexity account can serve this request. Check Settings → Accounts (session may be expired or rate limited).',
        'no_account'
      );
    }

    // 4.5.2: a Perplexity thread lets every follow-up pick its own model (as the model picker in the
    // web UI does), so multi-model routing no longer opens a new thread on each role switch. The
    // thread still belongs to one account and one compute mode. A broken follow-up falls back to the
    // full prompt below.
    const canFollowUp = Boolean(
      request.followUpPrompt
      && request.thread
      && request.thread.accountId === account.id
      && (request.thread.searchMode || 'search') === route.searchMode
    );

    return this._run(request, {
      account,
      modelId: route.modelId,
      fallbackSearchModelId: route.fallbackSearchModelId,
      searchMode: route.searchMode,
      requestMode: route.requestMode,
      quotaBucket: route.quotaBucket,
      sources: this._sources(request.webSearch),
      useFollowUp: canFollowUp,
    }, new Set(), requestedComputeLabel, requestedModelLabel);
  }

  private _sources(webSearch: boolean): QuerySource[] {
    if (webSearch || this.emptySourcesRejected) {
      return ['web'];
    }
    return [];
  }

  private _requirementFor(modelId: string, searchMode?: PerplexitySearchMode, quotaBucket?: QuotaBucket): AccountSelectionRequirements {
    const model = getModelById(modelId) || getModelById(getBaseModelId(modelId));
    return {
      modelId,
      featureMode: searchMode || model?.searchMode || 'search',
      quotaBucket: quotaBucket || model?.quotaBucket || (modelId === 'turbo' ? 'free_queries' : 'pro_search'),
      requiredPlan: model?.requiredPlan || 'pro',
    };
  }

  private async _run(
    request: CompletionRequest,
    attempt: Attempt,
    tried: Set<string>,
    requestedComputeLabel: string,
    requestedModelLabel: string
  ): Promise<CompletionResult> {
    // 4.6.0: a new Search thread starts with the setup messages, then takes the task message.
    const setup = !attempt.useFollowUp && !attempt.skipSetup && attempt.searchMode === 'search' && request.setup?.messages.length && !this.threadIdMissing
      ? request.setup
      : undefined;
    let opened = setup && attempt.opened?.accountId === attempt.account.id ? attempt.opened : undefined;
    const stage = !setup ? 'single' : opened ? 'task' : `setup:${this._sources(false).join(',')}`;
    const key = `${attempt.account.id}|${attempt.modelId}|${attempt.searchMode}|${attempt.requestMode}|${attempt.sources.join(',')}|${attempt.useFollowUp}|${attempt.retryCount || 0}|${attempt.refreshed ? 'refreshed' : ''}|${stage}`;
    if (tried.has(key)) {
      throw new TransportError('Perplexity rejected every fallback for this request.', 'failed');
    }
    tried.add(key);

    if (request.signal.aborted) {
      throw new TransportError('Request cancelled.', 'aborted');
    }

    const prompt = attempt.useFollowUp && request.followUpPrompt
      ? request.followUpPrompt
      : setup ? setup.workPrompt : request.fullPrompt;
    const modelLabel = getModelLabel(attempt.modelId);
    request.onAccount?.(attempt.account.alias, modelLabel);

    if (setup && !opened) {
      try {
        opened = await this._openThread(request, attempt, setup.messages);
      } catch (rawError) {
        return this._afterSetupFailure(request, attempt, rawError, tried, requestedComputeLabel, requestedModelLabel);
      }
      attempt = { ...attempt, opened };
    }

    await this._takeSlot(request, attempt);
    try {
      const continued: FollowUpThread | undefined = attempt.useFollowUp ? request.thread : opened;
      const result = await this._stream(request, attempt, prompt, { followUp: continued, sources: attempt.sources });
      this.threadIdMissing = !result.meta.backendUuid;
      this.rotationEngine.markUsed(attempt.account);
      this.capabilityFetcher.noteUsage(attempt.account, attempt.quotaBucket);
      await this.accountManager.saveMetas();
      const thread: ThreadState | undefined = result.meta.backendUuid
        ? {
          accountId: attempt.account.id,
          modelId: attempt.modelId,
          searchMode: attempt.searchMode,
          collectionUuid: request.collectionUuid && (!request.projectAccountId || request.projectAccountId === attempt.account.id)
            ? request.collectionUuid
            : request.thread?.collectionUuid,
          lastBackendUuid: result.meta.backendUuid,
          readWriteToken: result.meta.readWriteToken || continued?.readWriteToken,
          contextUuid: result.meta.contextUuid,
        }
        : undefined;
      const actualModeLabel = attempt.fallbackReason
        ? searchModeDisplayLabel(result.meta.searchMode || attempt.searchMode, result.meta.mode || attempt.requestMode)
        : requestedComputeLabel;
      const routeSummary = buildRouteSummary({
        requestedModeLabel: requestedComputeLabel,
        requestedModelLabel,
        actualModeLabel,
        reportedModel: result.meta.reportedModel,
        fallbackReason: attempt.fallbackReason,
      });
      return {
        text: result.text,
        meta: result.meta,
        accountAlias: attempt.account.alias,
        modelLabel: result.meta.reportedModel || result.meta.displayModel || modelLabel,
        citations: result.citations,
        thread,
        usedFollowUp: attempt.useFollowUp,
        promptChars: prompt.length,
        ...(opened ? { setupChars: opened.chars, setupMessages: opened.messages } : {}),
        route: routeSummary,
      };
    } catch (rawError) {
      return this._recover(request, attempt, rawError, tried, requestedComputeLabel, requestedModelLabel);
    }
  }

  /** Runs the fallback chain after a failed message, or rethrows when nothing is left to try. */
  private async _recover(
    request: CompletionRequest,
    attempt: Attempt,
    rawError: unknown,
    tried: Set<string>,
    requestedComputeLabel: string,
    requestedModelLabel: string
  ): Promise<CompletionResult> {
    if (rawError instanceof TransportError && rawError.kind === 'fallback_blocked') {
      await this.accountManager.saveMetas();
      throw rawError;
    }
    if (request.signal.aborted) {
      throw new TransportError('Request cancelled.', 'aborted');
    }
    const error = rawError instanceof Error ? rawError : new Error(String(rawError));
    const next = await this._nextAttempt(request, attempt, error, requestedComputeLabel, requestedModelLabel);
    if (!next) {
      await this.accountManager.saveMetas();
      throw new TransportError(error.message, 'failed');
    }
    request.onText?.('', '');
    return this._run(request, next, tried, requestedComputeLabel, requestedModelLabel);
  }

  /** Waits for a free slot under the per-account request limit and takes it. */
  private async _takeSlot(request: CompletionRequest, attempt: Attempt): Promise<void> {
    const slotWaitMs = this.rotationEngine.getMsUntilAccountSlot(attempt.account.id);
    if (slotWaitMs > 0) {
      const rpmCap = this.rotationEngine.getMaxRequestsPerMinute();
      request.onRetry?.({
        reason: `Limit of ${rpmCap} req/min for ${attempt.account.alias}, pausing ${Math.ceil(slotWaitMs / 1000)} s`,
        rule: 'rateLimit.rpm',
      });
      await this.sleepFn(slotWaitMs, request.signal);
    }
    this.rotationEngine.recordRequest(attempt.account.id);
  }

  /**
   * 4.6.0: opens a thread with the setup messages (harness, project rules, project map). The replies
   * are not shown and may even be empty; all that matters is that the thread now holds the text.
   */
  private async _openThread(request: CompletionRequest, attempt: Attempt, messages: string[]): Promise<OpenedThread> {
    const total = messages.reduce((sum, message) => sum + message.length, 0);
    request.onInfo?.(`Starting the thread with ${messages.length} setup message${messages.length === 1 ? '' : 's'} (${total} chars): agent instructions and project files. The task follows in a message of its own.`);
    let thread: FollowUpThread | undefined;
    let chars = 0;
    for (const message of messages) {
      if (request.signal.aborted) {
        throw new TransportError('Request cancelled.', 'aborted');
      }
      await this._takeSlot(request, attempt);
      const reply = await this._stream(request, attempt, message, { followUp: thread, sources: this._sources(false), setup: true });
      this.rotationEngine.markUsed(attempt.account);
      this.capabilityFetcher.noteUsage(attempt.account, attempt.quotaBucket);
      if (!reply.meta.backendUuid) {
        throw new Error('Perplexity did not return a thread for the setup message.');
      }
      thread = {
        lastBackendUuid: reply.meta.backendUuid,
        readWriteToken: reply.meta.readWriteToken || thread?.readWriteToken,
        contextUuid: reply.meta.contextUuid || thread?.contextUuid,
      };
      chars += message.length + reply.text.length;
    }
    return { ...thread!, accountId: attempt.account.id, chars, messages: messages.length };
  }

  /**
   * 4.6.0: a setup message failed. Account and connection problems take the usual fallback chain;
   * anything else means Perplexity did not take the layers, and the task goes out in one
   * self-contained message as before 4.6.
   */
  private async _afterSetupFailure(
    request: CompletionRequest,
    attempt: Attempt,
    rawError: unknown,
    tried: Set<string>,
    requestedComputeLabel: string,
    requestedModelLabel: string
  ): Promise<CompletionResult> {
    const error = rawError instanceof Error ? rawError : new Error(String(rawError));
    const kind = classifyError(error);
    // "Response timed out" is about this answer; the other network errors mean Perplexity is unreachable
    // (already retried inside PerplexityWebClient), so one more message would only double the wait.
    const unreachable = kind.isNetwork && !error.message.toLowerCase().includes('response timed out');
    if (request.signal.aborted || kind.isExpired || kind.isRateLimit || kind.isQuota || unreachable) {
      return this._recover(request, attempt, error, tried, requestedComputeLabel, requestedModelLabel);
    }
    if (kind.isAccessDenied && !this.emptySourcesRejected) {
      // The setup never needs the web, but some accounts reject searches without sources.
      this.emptySourcesRejected = true;
      request.onRetry?.({
        reason: 'Retrying with the web source enabled after a refusal without sources',
        rule: 'transport.sources_web',
      });
      const sources: QuerySource[] = attempt.sources.length === 0 ? ['web'] : attempt.sources;
      return this._run(request, { ...attempt, sources }, tried, requestedComputeLabel, requestedModelLabel);
    }
    request.onInfo?.('Perplexity did not take the setup messages. Sending the task with its context in one message (contextLayers: off switches the setup off).');
    request.onRetry?.({ reason: `Setup messages failed (${error.message}), sending one self-contained message`, rule: 'transport.setup_skipped' });
    return this._run(request, { ...attempt, skipSetup: true }, tried, requestedComputeLabel, requestedModelLabel);
  }

  private _stream(
    request: CompletionRequest,
    attempt: Attempt,
    prompt: string,
    target: { followUp?: FollowUpThread; sources: QuerySource[]; setup?: boolean }
  ): Promise<{ text: string; meta: StreamResponseMeta; citations: string[] }> {
    return new Promise((resolve, reject) => {
      const client = this.clientFactory(attempt.account);
      let text = '';
      let settled = false;
      const citations = new Set<string>();
      const sameProjectAccount = !request.projectAccountId || request.projectAccountId === attempt.account.id;
      const options: QueryRequestOptions = {
        sources: target.sources,
        searchMode: attempt.searchMode,
        requestMode: attempt.requestMode,
        followUp: target.followUp,
        collectionUuid: sameProjectAccount ? (request.collectionUuid || request.thread?.collectionUuid) : undefined,
        attachments: !target.setup && sameProjectAccount && request.attachments && request.attachments.length > 0 ? request.attachments : undefined,
      };

      const controller = client.streamQuery(prompt, attempt.modelId, {
        onChunk: (delta) => {
          if (settled) {
            return;
          }
          text += delta;
          if (!target.setup) {
            request.onText?.(text, delta);
          }
        },
        onCitations: (list) => list.forEach((url) => citations.add(url)),
        onDone: (fullContent, meta) => {
          if (settled) {
            return;
          }
          settled = true;
          request.signal.removeEventListener('abort', onAbort);
          const finalText = fullContent && fullContent.trim().length > 0
            ? (text.startsWith(fullContent) ? text : fullContent)
            : text;
          if (target.setup) {
            resolve({ text: finalText, meta, citations: [] });
            return;
          }
          if (!finalText.trim()) {
            reject(new Error('Perplexity returned an empty answer.'));
            return;
          }
          const parsed = parseAssistantMessage(finalText);
          if (parsed.tool?.partial) {
            reject(new Error(`Perplexity returned an incomplete tool call (<${parsed.tool.name}> was cut off).`));
            return;
          }
          resolve({ text: finalText, meta, citations: [...citations] });
        },
        onError: (error) => {
          if (settled) {
            return;
          }
          settled = true;
          request.signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      }, options);

      const onAbort = () => {
        if (!settled) {
          settled = true;
          controller.abort();
          reject(new TransportError('Request cancelled.', 'aborted'));
        }
      };
      request.signal.addEventListener('abort', onAbort);
    });
  }

  private async _nextAttempt(
    request: CompletionRequest,
    attempt: Attempt,
    error: Error,
    requestedComputeLabel: string,
    requestedModelLabel: string
  ): Promise<Attempt | undefined> {
    const { isExpired, isRateLimit, isQuota, isAccessDenied, isEmpty, isTruncated, isNetwork } = classifyError(error);

    // 1. A broken follow-up thread: resend the self-contained prompt as a new thread.
    if (attempt.useFollowUp) {
      const reason = 'Follow-up thread broke, resending the full context';
      request.onInfo?.('Perplexity thread could not be continued. Resending the full task context.');
      request.onRetry?.({ reason, rule: 'transport.thread_reset' });
      return { ...attempt, useFollowUp: false };
    }

    // 2. Retry transient empty or truncated-tool-call answers up to 2 times.
    if ((isEmpty || isTruncated) && (attempt.retryCount || 0) < 2) {
      const nextSources = attempt.sources.length === 0 && isEmpty ? (['web'] as QuerySource[]) : attempt.sources;
      if (attempt.sources.length === 0 && isEmpty) {
        this.emptySourcesRejected = true;
      }
      const nextRetry = (attempt.retryCount || 0) + 1;
      const delayMs = computeBackoffWithJitterMs(nextRetry - 1, { rng: this.rng });
      request.onRetry?.({
        reason: isTruncated
          ? `Stream cut off inside a tool call (attempt ${nextRetry}/2, pausing ${delayMs} ms)`
          : `Empty response from server (attempt ${nextRetry}/2, pausing ${delayMs} ms)`,
        rule: isTruncated ? 'transport.truncated_tool_call' : 'transport.empty_answer',
      });
      await this.sleepFn(delayMs, request.signal);
      return {
        ...attempt,
        sources: nextSources,
        retryCount: nextRetry,
      };
    }

    // 4.6.0: the task message continues the thread opened by the setup. When Perplexity takes the setup
    // but not the continuation, the layers are the problem: send one self-contained message.
    if (attempt.opened && !attempt.skipSetup && !isExpired && !isRateLimit && !isQuota && !isNetwork) {
      request.onInfo?.('The thread could not be continued after the setup. Sending the task with its context in one message.');
      request.onRetry?.({ reason: `Task message failed after the setup (${error.message}), sending one self-contained message`, rule: 'transport.setup_skipped' });
      return { ...attempt, opened: undefined, skipSetup: true };
    }

    // 3. Some accounts reject searches without sources; retry with web search enabled.
    if (attempt.sources.length === 0 && isAccessDenied) {
      this.emptySourcesRejected = true;
      request.onRetry?.({
        reason: 'Retrying with the web source enabled after a refusal without sources',
        rule: 'transport.sources_web',
      });
      return { ...attempt, sources: ['web'] };
    }

    if (isExpired) {
      this.rotationEngine.markExpired(attempt.account);
      if (!attempt.refreshed && await this._tryAutoRefresh(attempt.account)) {
        request.onInfo?.(`Session refreshed for ${attempt.account.alias}. Retrying.`);
        request.onRetry?.({
          reason: `Session for ${attempt.account.alias} refreshed, retrying request`,
          rule: 'transport.session_refresh',
        });
        // Before 4.6.0 the same attempt was returned, the duplicate check in _run took it for a loop
        // and the request failed although the session had just been refreshed.
        return { ...attempt, refreshed: true };
      }
    } else if (isRateLimit) {
      this.rotationEngine.markFailed(attempt.account, true);
    } else if (isQuota) {
      this.capabilityFetcher.noteQuotaFailure(attempt.account, attempt.quotaBucket);
    } else if (isAccessDenied) {
      markModelUnavailable(attempt.account, attempt.modelId);
    } else if (!isEmpty && !isNetwork) {
      // A network failure says nothing about the account; counting it would disable the only account
      // after three timeouts and turn the real error into "No active Perplexity account".
      this.rotationEngine.markFailed(attempt.account, false);
    }

    if (isExpired || isRateLimit || isQuota || isAccessDenied) {
      const failover = this.rotationEngine.getFailoverAccount(
        this.accountManager.getAccounts(),
        attempt.account.id,
        this._requirementFor(attempt.modelId, attempt.searchMode, attempt.quotaBucket)
      );
      if (failover) {
        request.onInfo?.(`${attempt.account.alias} could not serve the request. Switching to ${failover.alias}.`);
        request.onRetry?.({
          reason: `Switching from ${attempt.account.alias} to backup account ${failover.alias}`,
          rule: 'transport.account_failover',
        });
        return {
          ...attempt,
          account: failover,
          useFollowUp: false,
          fallbackReason: attempt.fallbackReason || `switched to account ${failover.alias}`,
        };
      }
    }

    const blockIfStopOnFallback = (reason: string) => {
      if (request.stopOnFallback) {
        throw new TransportError(
          `Stopped instead of falling back (${requestedComputeLabel} / ${requestedModelLabel}): ${reason} (${error.message})`,
          'fallback_blocked',
          'stopOnFallback'
        );
      }
    };

    // Compute mode fallback chain: asi -> browser_agent -> search
    if ((isAccessDenied || isQuota) && attempt.searchMode === 'asi') {
      const reason = 'ASI route rejected, falling back to browser_agent';
      blockIfStopOnFallback(reason);
      request.onInfo?.('Computer (ASI) route was rejected. Trying alternate Computer route.');
      request.onRetry?.({ reason, rule: 'transport.fallback_compute' });
      return {
        ...attempt,
        modelId: 'comet_browser_agent',
        searchMode: 'browser_agent',
        requestMode: 'ASI',
        fallbackReason: reason,
      };
    }

    if ((isAccessDenied || isQuota) && attempt.searchMode !== 'search') {
      const fallbackModel = attempt.fallbackSearchModelId || 'turbo';
      const reason = `mode ${attempt.searchMode} is not available (${isQuota ? 'quota' : 'access'}), falling back to Search`;
      blockIfStopOnFallback(reason);
      const fallbackReq = this._requirementFor(fallbackModel, 'search');
      const fallbackAccount = this.rotationEngine.selectAccount(this.accountManager.getAccounts(), fallbackReq) || attempt.account;
      request.onInfo?.(`${attempt.searchMode} mode is unavailable for this request. Falling back to Search (${getModelLabel(fallbackModel)}).`);
      request.onRetry?.({ reason, rule: 'transport.fallback_search' });
      return {
        ...attempt,
        account: fallbackAccount,
        modelId: fallbackModel,
        searchMode: 'search',
        requestMode: fallbackModel === 'turbo' ? 'CONCISE' : 'COPILOT',
        quotaBucket: fallbackReq.quotaBucket,
        fallbackReason: reason,
      };
    }

    if (isAccessDenied && isThinkingModelId(attempt.modelId)) {
      const baseId = getBaseModelId(attempt.modelId);
      if (baseId !== attempt.modelId && getModelById(baseId)) {
        const reason = `thinking variant rejected, falling back to ${getModelLabel(baseId)}`;
        blockIfStopOnFallback(reason);
        request.onInfo?.(`Thinking variant was rejected. Retrying ${getModelLabel(baseId)} without thinking.`);
        request.onRetry?.({ reason, rule: 'transport.fallback_non_thinking' });
        return { ...attempt, modelId: baseId, fallbackReason: reason };
      }
    }

    if (isAccessDenied && attempt.requestMode === 'COPILOT') {
      const reason = 'COPILOT mode rejected, falling back to CONCISE';
      blockIfStopOnFallback(reason);
      request.onRetry?.({ reason, rule: 'transport.fallback_concise' });
      return { ...attempt, requestMode: 'CONCISE', fallbackReason: reason };
    }

    if ((isAccessDenied || isRateLimit || isQuota || isEmpty) && attempt.modelId !== 'turbo') {
      const reason = `model ${getModelLabel(attempt.modelId)} is not available (${isRateLimit ? 'rate limit' : isQuota ? 'quota' : 'refused'}), falling back to Best`;
      blockIfStopOnFallback(reason);
      const turboAccount = this.rotationEngine.selectAccount(this.accountManager.getAccounts(), this._requirementFor('turbo'));
      if (turboAccount) {
        request.onInfo?.(`${getModelLabel(attempt.modelId)} is not available. Falling back to Best.`);
        request.onRetry?.({ reason, rule: 'transport.fallback_best' });
        return { ...attempt, account: turboAccount, modelId: 'turbo', requestMode: 'CONCISE', fallbackReason: reason };
      }
    }

    // Network errors and 5xx are already retried inside PerplexityWebClient.
    return undefined;
  }

  private async _tryAutoRefresh(account: AccountSession): Promise<boolean> {
    try {
      const reader = new ChromeCookieReader();
      if (reader.isBrowserRunning()) {
        return false;
      }
      const cookies = await reader.getPerplexityCookies();
      if (!cookies) {
        return false;
      }
      return this.accountManager.updateTokens(account.id, cookies.sessionToken, cookies.csrfToken);
    } catch {
      return false;
    }
  }
}
