/**
 * Consolidated HTTP client for the GitNexus backend server.
 *
 * Replaces backend.ts, server-connection.ts, and worker HTTP helpers
 * with a single typed module. All graph queries, search, embeddings,
 * and file operations go through this client.
 */

import type { GraphNode, GraphRelationship } from 'gitnexus-shared';
import { CircuitOpenError, ResilientFetchExhaustedError, resilientFetch } from 'gitnexus-shared';
import {
  SAME_ORIGIN_BACKEND_URL,
  AUTH_TOKEN_STORAGE_KEY,
  LARGE_GRAPH_NODE_THRESHOLD,
  LARGE_GRAPH_EDGE_THRESHOLD,
} from '../config/ui-constants';
import { decideSkipGraph } from '../lib/graph-load-decision';

// ── Types ──────────────────────────────────────────────────────────────────

export interface BackendRepo {
  /** Opaque per-server-process handle; matches `repoId` on analyze completion. */
  id?: string;
  name: string;
  path: string;
  repoPath?: string; // git HEAD returns "repoPath"; older versions return "path"
  indexedAt: string;
  lastCommit?: string;
  /**
   * Branch this index was built from. Absent on legacy entries and non-git
   * repos. Since #3199 a branch-pinned analyze registers its own entry, so this
   * is what tells two entries for the same repository apart — the name is
   * derived from the clone directory and is not a contract.
   */
  branch?: string;
  /** Non-primary branch indexes recorded for the same path. */
  branches?: Array<{ branch: string; indexedAt?: string; lastCommit?: string }>;
  /**
   * Absent when the index is at the repo's checked-out HEAD. Otherwise `status`
   * says what the server could establish: `behind` (with the counted
   * `commitsBehind`), `diverged` (HEAD has moved off the indexed commit but the
   * history needed to count the gap is gone, so there is no `commitsBehind`),
   * or `unknown` (the repository could not be measured). Same shape MCP
   * `list_repos` returns; see the server's `core/staleness-status.ts` (#3256).
   */
  staleness?: {
    status: 'behind' | 'diverged' | 'unknown';
    commitsBehind?: number;
    hint?: string;
  };
  stats?: {
    files?: number;
    nodes?: number;
    edges?: number;
    communities?: number;
    processes?: number;
  };
}

/**
 * Canonical repo identity: the registry path. The display `name` is ambiguous
 * across duplicate repo names (#2419); `repoPath` is the normalized field and
 * `path` the legacy list-endpoint field.
 */
export const repoIdentity = (repo: BackendRepo): string => repo.repoPath ?? repo.path ?? repo.name;

export interface EnrichedSearchResult {
  filePath: string;
  score: number;
  rank?: number;
  sources?: string[];
  nodeId?: string;
  name?: string;
  label?: string;
  startLine?: number;
  endLine?: number;
  // Enrichment (server-side)
  connections?: {
    outgoing: Array<{ name: string; type: string; confidence?: number }>;
    incoming: Array<{ name: string; type: string; confidence?: number }>;
  };
  cluster?: string;
  processes?: Array<{ id: string; label: string; step?: number; stepCount?: number }>;
}

/** Search results and any server-reported limitation on search coverage. */
export interface SearchResponse {
  results: EnrichedSearchResult[];
  warning?: string;
  vectorStatus?: 'pending' | 'failed' | 'skipped';
  vectorError?: string;
  vectorSkip?: unknown;
}

export interface SearchOptions {
  limit?: number;
  mode?: 'hybrid' | 'semantic' | 'bm25';
  enrich?: boolean;
  repo?: string;
}

export interface GrepResult {
  filePath: string;
  line: number;
  text: string;
}

/** Full `/api/grep` payload — `timedOut` is true when the 5s budget cut the scan short. */
export interface GrepResponse {
  results: GrepResult[];
  timedOut: boolean;
}

export interface JobProgress {
  phase: string;
  percent: number;
  message: string;
}

export interface JobStatus {
  id: string;
  status: 'queued' | 'cloning' | 'analyzing' | 'loading' | 'complete' | 'failed';
  repoUrl?: string;
  repoPath?: string;
  repoName?: string;
  progress: JobProgress;
  error?: string;
  startedAt: number;
  completedAt?: number;
}

/** Snapshot from GET /api/ops — execution metrics for the ops dashboard. */
export interface OpsLaneMetrics {
  total: number;
  active: number;
  queued: number;
  complete: number;
  failed: number;
  byStatus: Record<JobStatus['status'], number>;
  avgDurationMs: number | null;
  maxDurationMs: number | null;
  activeProgressSum: number;
}

export interface OpsJobView extends JobStatus {
  lane: 'analyze' | 'embed';
  branch?: string;
  retryCount: number;
  durationMs: number;
  partial?: {
    kind: 'embedding-partial';
    pendingNodeCount: number;
    nodesProcessed: number;
  };
}

export interface OpsSnapshot {
  generatedAt: number;
  uptimeMs: number;
  health: 'ok';
  server: {
    version: string;
    launchContext: string;
    nodeVersion: string;
    latestVersion?: string;
    updateAvailable?: boolean;
  };
  analyze: { jobs: OpsJobView[]; metrics: OpsLaneMetrics };
  embed: { jobs: OpsJobView[]; metrics: OpsLaneMetrics };
  totals: {
    jobs: number;
    active: number;
    failed: number;
    complete: number;
  };
}

export class BackendError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code:
      | 'network'
      | 'server'
      | 'client'
      | 'not_found'
      | 'source_unavailable'
      | 'timeout'
      | 'rate_limited'
      // The write-route same-host Origin guard rejected this request (HTTP 403
      // with `{ code: 'origin_not_allowed' }`). Distinct from a generic `client`
      // 403 so the UI can show actionable "open the local UI" guidance.
      | 'origin_blocked'
      // The public edge rejected this request for a missing or wrong deploy
      // access token (HTTP 401 with `{ code: 'unauthorized' }`). Distinct from a
      // generic `client` 4xx so the UI can prompt for the token instead of
      // showing a raw error.
      | 'unauthorized',
    /**
     * Milliseconds until the caller should retry. Populated for rate-limited
     * responses (HTTP 429) from the server's `Retry-After` header. `undefined`
     * for every other code, including `client` errors that aren't 429.
     */
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'BackendError';
  }
}

/**
 * Thrown by the graph stream parser when the streamed node/relationship count
 * crosses the size limit mid-download (#2178). It is the backstop for the case
 * pre-fetch stats can't cover (absent/stale `stats.nodes`/`stats.edges` on a
 * genuinely large repo). `connectToServer` catches it and falls into chat-only
 * mode instead of letting the full graph hang the browser.
 */
export class GraphTooLargeError extends Error {
  constructor(
    message: string,
    public readonly nodeCount: number,
    public readonly relationshipCount: number,
  ) {
    super(message);
    this.name = 'GraphTooLargeError';
  }
}

// ── SSE Utility ────────────────────────────────────────────────────────────

export interface SSEHandlers<T = unknown> {
  onMessage?: (data: T) => void;
  onComplete?: (data: T) => void;
  onError?: (error: string) => void;
  /** Fires on every successful (re)connection, once the stream is readable. */
  onOpen?: () => void;
  /**
   * Fires each time a reconnect is scheduled after a drop. Callers that want
   * "notify once per outage" dedupe on their side, resetting in `onOpen`.
   */
  onReconnecting?: () => void;
}

export interface SSEOptions {
  /** Reconnect attempts after a drop. `Infinity` for an indefinite stream. Default 3. */
  maxRetries?: number;
  /** First backoff delay; doubles per attempt. Default 1000ms. */
  baseDelayMs?: number;
  /** Upper bound on the doubling backoff. Default unbounded. */
  capDelayMs?: number;
  /**
   * Reconnect on a non-OK HTTP response as well as on a network drop. Off by
   * default: a job-progress stream that 4xx's is a real, terminal error the
   * caller has to see. A long-lived liveness stream turns it on, so a 401 from
   * the edge's token gate resolves itself once a token is entered.
   */
  retryOnHttpError?: boolean;
  /**
   * When true (default), a successful HTTP open resets the retry counter so a
   * long-lived stream can reconnect forever after transient drops. Set false
   * for finite budgets (ops → poll fallback): otherwise a 200 that then closes
   * would reset the counter on every reconnect and never reach `onError`.
   */
  resetRetriesOnOpen?: boolean;
  /**
   * Abort the handshake if response headers do not arrive in this window.
   * Fires `onError` so callers (ops → poll) are not stuck on a pending fetch.
   */
  connectTimeoutMs?: number;
}

/**
 * Generic SSE stream consumer using fetch + ReadableStream.
 * Returns an AbortController to cancel the stream.
 * Automatically reconnects on network drops (up to `maxRetries` with backoff).
 *
 * fetch-based rather than `EventSource` because `EventSource` cannot send
 * custom headers, and every `/api/*` request needs the `Authorization` header
 * to clear the public edge's token gate.
 */
export function streamSSE<T = unknown>(
  url: string,
  handlers: SSEHandlers<T>,
  options: SSEOptions = {},
): AbortController {
  const controller = new AbortController();
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const capDelayMs = options.capDelayMs ?? Infinity;
  const resetRetriesOnOpen = options.resetRetriesOnOpen ?? true;

  let lastEventId = '';

  /** Schedule the next attempt. Returns false when the budget is spent. */
  const scheduleRetry = (retryCount: number): boolean => {
    if (controller.signal.aborted || retryCount >= maxRetries) return false;
    handlers.onReconnecting?.();
    setTimeout(() => connect(retryCount + 1), Math.min(baseDelayMs * 2 ** retryCount, capDelayMs));
    return true;
  };

  const connect = (retryCount: number) => {
    if (controller.signal.aborted) return;

    (async () => {
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const headers = withAuthHeader(new Headers());
        if (lastEventId) {
          headers.set('Last-Event-ID', lastEventId);
        }

        if (options.connectTimeoutMs && options.connectTimeoutMs > 0) {
          handshakeTimer = setTimeout(() => {
            if (controller.signal.aborted) return;
            handlers.onError?.('SSE handshake timed out');
            controller.abort();
          }, options.connectTimeoutMs);
        }

        const response = await fetch(url, { signal: controller.signal, headers });
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = undefined;
        }
        if (!response.ok) {
          if (options.retryOnHttpError && scheduleRetry(retryCount)) return;
          handlers.onError?.(`Server returned ${response.status}`);
          return;
        }

        const reader = response.body?.getReader();
        if (!reader) {
          handlers.onError?.('No response body');
          return;
        }

        // Long-lived streams reset; finite budgets (ops poll fallback) must not.
        if (resetRetriesOnOpen) {
          retryCount = 0;
        }
        handlers.onOpen?.();

        const decoder = new TextDecoder();
        let buffer = '';
        // A network chunk can end between an event's type and its data.
        let eventType = 'message';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            if (line === '' || line === '\r') {
              eventType = 'message';
              continue;
            }
            if (line.startsWith('id: ')) {
              lastEventId = line.slice(4).trim();
              continue;
            }
            if (line.startsWith(':')) {
              // SSE comment (heartbeat) — skip
              continue;
            }
            if (line.startsWith('event: ')) {
              eventType = line.slice(7).trim();
            } else if (line.startsWith('data: ')) {
              try {
                const parsed = JSON.parse(line.slice(6)) as T;
                if (eventType === 'complete') {
                  handlers.onComplete?.(parsed);
                  return;
                } else if (eventType === 'failed') {
                  const errData = parsed as any;
                  handlers.onError?.(errData?.error || 'Job failed');
                  return;
                } else {
                  handlers.onMessage?.(parsed);
                }
              } catch {
                // Skip malformed JSON
              }
              eventType = 'message';
            }
          }
        }

        // Stream ended without terminal event — try to reconnect; when the
        // retry budget is spent, surface the same onError path the catch arm
        // already uses so callers (e.g. ops dashboard → poll fallback) can run.
        // scheduleRetry also returns false when aborted — mirror the catch arm
        // and do not invoke onError after the caller cancelled the stream.
        if (!controller.signal.aborted && !scheduleRetry(retryCount)) {
          handlers.onError?.('Stream ended');
        }
      } catch (err: unknown) {
        if (handshakeTimer) clearTimeout(handshakeTimer);
        if (err instanceof DOMException && err.name === 'AbortError') return;
        // Network error — attempt reconnect with backoff. Skip onError when the
        // caller already aborted (scheduleRetry returns false for abort too).
        if (!controller.signal.aborted && !scheduleRetry(retryCount)) {
          handlers.onError?.(err instanceof Error ? err.message : 'Stream error');
        }
      }
    })();
  };

  connect(0);
  return controller;
}

// ── Configuration ──────────────────────────────────────────────────────────

let _backendUrl = 'http://localhost:4747';

/**
 * Validate that a backend URL is a safe http:// or https:// origin before
 * storing it as the fetch target base (CodeQL js/client-side-request-forgery).
 *
 * Throws if the URL uses a non-HTTP scheme (e.g. javascript:, data:, file://).
 * All other well-formed http/https URLs are accepted — the client intentionally
 * supports connecting to remote GitNexus servers, not just localhost.
 */
export function validateBackendUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Do not echo raw input — it may contain credentials.
    throw new Error('Invalid backend URL: must be a well-formed http:// or https:// URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    // Use parsed.protocol only (scheme), not the full URL, to avoid leaking credentials.
    throw new Error(`Backend URL must use http:// or https:// (got ${parsed.protocol})`);
  }
}

export const setBackendUrl = (url: string): void => {
  const trimmed = url.replace(/\/$/, '');
  validateBackendUrl(trimmed);
  _backendUrl = trimmed;
};

export const getBackendUrl = (): string => _backendUrl;

/**
 * Strip `user[:password]@` userinfo from an http(s) URL so credentials never
 * land in `?server=`, history, or `_backendUrl` display/storage paths.
 */
function stripBackendUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = '';
    parsed.password = '';
    // URL() may add a trailing slash for bare origins; keep normalize's contract.
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return url.replace(/^(https?:\/\/)[^/]*@/i, '$1');
  }
}

/**
 * Normalize a user-entered server URL into a base URL suitable for setBackendUrl().
 * Adds protocol if missing, strips trailing slashes / userinfo, and strips a
 * trailing /api suffix (since all API methods append their own /api/... paths).
 */
export function normalizeServerUrl(input: string): string {
  let url = input.trim().replace(/\/+$/, '');

  // A same-origin deployment's base is kept as configured: a prefix such as
  // `/proxy/api` names where the API is mounted, not a pasted endpoint, so the
  // `/api` cleanup below is for hand-entered and absolute URLs only (#3593).
  // That base is resolved from the page origin, so it carries no credentials.
  if (SAME_ORIGIN_BACKEND_URL !== undefined && url === SAME_ORIGIN_BACKEND_URL) return url;

  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    if (url.startsWith('localhost') || url.startsWith('127.0.0.1')) {
      url = `http://${url}`;
    } else {
      url = `https://${url}`;
    }
  }

  // Strip /api suffix if present — _backendUrl stores the base, not the /api path
  url = url.replace(/\/api$/, '');

  return stripBackendUrlCredentials(url);
}

// ── Access token ───────────────────────────────────────────────────────────

/**
 * Deploy access token, sent as `Authorization: Bearer <token>` on every
 * `/api/*` request. `''` when the deploy has no gate, which is a valid state;
 * `null` means "not yet read from storage". See AUTH_TOKEN_STORAGE_KEY for why
 * sessionStorage and why a header rather than a cookie.
 */
let _authToken: string | null = null;

const readStoredAuthToken = (): string => {
  try {
    if (typeof sessionStorage === 'undefined') return '';
    return sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY) ?? '';
  } catch {
    // Storage can throw in private browsing modes — treat as no token.
    return '';
  }
};

/** The current access token, or `''` when the deploy is ungated. */
export const getAuthToken = (): string => {
  if (_authToken === null) {
    _authToken = readStoredAuthToken();
  }
  return _authToken;
};

/**
 * Store the access token for this browser session. A whitespace-only token
 * clears it, which is how the header is disabled for an ungated local backend.
 */
export const setAuthToken = (token: string): void => {
  const trimmed = token.trim();
  _authToken = trimmed;
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (trimmed) {
      sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, trimmed);
    } else {
      sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
  } catch (error) {
    // Persist failure is non-fatal: the in-memory token still authorizes this
    // tab's requests. Log the failure, never the token.
    console.warn('Failed to persist the GitNexus access token to sessionStorage:', error);
  }
};

/**
 * Add `Authorization` to a header set, in place. With no token the header is
 * omitted rather than sent empty: an empty credential is malformed, not absent.
 */
const withAuthHeader = (headers: Headers): Headers => {
  const token = getAuthToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
};

// ── Internal Helpers ───────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;

/** Idempotent HTTP methods. Other verbs (POST, PATCH, PUT, DELETE) get
 *  a single-attempt retry budget by default to avoid duplicate side
 *  effects on retry — a POST that 5xx'd may have already executed
 *  server-side. Callers that have idempotency keys or otherwise know
 *  their mutation is safe to retry can opt in via `forceRetry`. */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const fetchWithTimeout = async (
  url: string,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  /**
   * Force a retry budget on non-idempotent methods. Default false.
   * Pass true only when the endpoint is known-idempotent (e.g. DELETE
   * of a known-deleted resource — second call is a 404 / no-op) AND
   * the duplicate-side-effect window is acceptable.
   */
  forceRetry = false,
): Promise<Response> => {
  // Merge the external caller signal (if any) with an
  // `AbortSignal.timeout()` so a timer-fired abort produces a
  // `DOMException` with `name === 'TimeoutError'`. Both shapes are
  // breaker-safe: `resilientFetch` classifies TimeoutError AND a manual
  // `AbortController.abort()`'s AbortError as terminal-network (no
  // retry, breaker-neutral via recordNeutral), so caller-driven
  // cancellation never penalizes the breaker.
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const externalSignal = init.signal;
  const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;

  // Single chokepoint for the deploy access token — every REST call routes
  // through here. `Headers` rather than an object spread because callers pass
  // their own `headers` (e.g. `Content-Type: application/json`) and a spread
  // would drop one side or the other depending on ordering.
  const headers = withAuthHeader(new Headers(init.headers));

  const method = (init.method ?? 'GET').toUpperCase();
  const isIdempotent = IDEMPOTENT_METHODS.has(method);
  const maxAttempts = isIdempotent || forceRetry ? 2 : 1;

  // Key the breaker by the current backend origin so switching backend
  // URLs (e.g. recovering from a flapping local server by pointing at
  // a different host) gives the new origin a fresh breaker state. A
  // single shared `'web-backend'` key would otherwise leave a user
  // locked out for the full cooldown after one bad host trips the
  // circuit. The malformed-URL fallback is defensive — `setBackendUrl`
  // normalizes input, so this branch shouldn't fire in practice.
  let breakerKey: string;
  try {
    breakerKey = `web-backend:${new URL(_backendUrl).origin}`;
  } catch {
    breakerKey = 'web-backend:invalid';
  }

  try {
    // Bounded retries + 5xx/429 handling are delegated to resilientFetch.
    // Method-aware budget: idempotent verbs retry once on transient
    // backend failures; mutations (POST/PATCH/PUT/DELETE) default to
    // single-attempt to avoid duplicate side effects.
    const response = await resilientFetch(
      url,
      { ...init, headers, signal },
      {
        breakerKey,
        // Route-level 429s (#4612) throttle one endpoint, not the origin:
        // they must not open this shared per-origin breaker and block
        // unrelated backend requests on a healthy server.
        rateLimitBreakerNeutral: true,
        retry: { maxAttempts, baseDelayMs: 250, capDelayMs: 1500 },
      },
    );
    return response;
  } catch (error: unknown) {
    if (error instanceof CircuitOpenError) {
      throw new BackendError(
        `GitNexus backend at ${_backendUrl} is unhealthy; retry in ${Math.ceil(error.retryAfterMs / 1000)}s`,
        0,
        'network',
      );
    }
    if (error instanceof ResilientFetchExhaustedError) {
      // Fall through to caller — surface the raw response so assertOk
      // can craft the BackendError with the right code.
      return error.response;
    }
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new BackendError(`Request to ${url} timed out after ${timeoutMs}ms`, 0, 'timeout');
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      // External caller-driven cancellation — `timeoutSignal` would
      // have surfaced as TimeoutError above, so this branch covers
      // only the externally-aborted case.
      throw new BackendError('Request aborted', 0, 'network');
    }
    if (error instanceof TypeError) {
      throw new BackendError(
        `Network error reaching GitNexus backend at ${_backendUrl}: ${error.message}`,
        0,
        'network',
      );
    }
    throw error;
  }
};

const assertOk = async (response: Response): Promise<void> => {
  if (response.ok) return;

  let message = response.statusText;
  let bodyCode: string | undefined;
  try {
    const body = await response.json();
    if (body && typeof body.error === 'string') {
      message = body.error;
    } else if (body && typeof body.message === 'string') {
      message = body.message;
    }
    if (body && typeof body.code === 'string') {
      bodyCode = body.code;
    }
  } catch {
    // Response body was not JSON
  }

  let code: ConstructorParameters<typeof BackendError>[2] = 'server';
  if (bodyCode === 'source-unavailable') {
    code = 'source_unavailable';
  } else if (response.status === 404) {
    code = 'not_found';
  } else if (response.status === 429) {
    code = 'rate_limited';
  } else if (bodyCode === 'unauthorized') {
    // Public-edge token gate: HTTP 401 with this discriminator.
    code = 'unauthorized';
  } else if (bodyCode === 'origin_not_allowed') {
    // Write-route Origin guard: HTTP 403 with this discriminator.
    code = 'origin_blocked';
  } else if (response.status >= 400 && response.status < 500) {
    code = 'client';
  }

  // Retry-After is the standard HTTP signal for when the client may try again.
  // express-rate-limit emits it on 429 with seconds (integer) or HTTP-date.
  // We accept both shapes; an unparseable header yields undefined retryAfterMs.
  let retryAfterMs: number | undefined;
  if (response.status === 429) {
    const header = response.headers.get('retry-after');
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) {
        retryAfterMs = seconds * 1000;
      } else {
        const dateMs = Date.parse(header);
        if (Number.isFinite(dateMs)) {
          retryAfterMs = Math.max(0, dateMs - Date.now());
        }
      }
    }
  }

  throw new BackendError(message, response.status, code, retryAfterMs);
};

const repoParam = (repo?: string): string => (repo ? `repo=${encodeURIComponent(repo)}` : '');

// ── API Methods ────────────────────────────────────────────────────────────

/** Server info from /api/info. */
export interface ServerInfo {
  version: string;
  launchContext: 'npx' | 'global' | 'local';
  nodeVersion: string;
  latestVersion?: string;
  updateAvailable?: boolean;
}

/** Fetch server info (version, launch context, and optional update state). */
export const fetchServerInfo = async (): Promise<ServerInfo> => {
  const response = await fetchWithTimeout(`${_backendUrl}/api/info`);
  await assertOk(response);
  return response.json() as Promise<ServerInfo>;
};

const HEARTBEAT_MAX_BACKOFF_MS = 15_000;

/**
 * Connect an SSE heartbeat to the backend. Retries indefinitely with capped
 * exponential backoff so transient hiccups don't reset the UI.
 *
 * - `onConnect` fires on every successful (re)connection.
 * - `onReconnecting` fires on the first retry after a drop — use it to show
 *   a "reconnecting" banner while keeping the current view intact.
 *
 * Runs on `streamSSE` rather than `EventSource`: `EventSource` cannot send
 * custom headers, so it can't clear the edge's token gate, and the heartbeat
 * would 401 forever on a gated deploy. `streamSSE` reconnects on a non-OK
 * response here (`retryOnHttpError`), so a 401 recovers on its own once the
 * user enters a token instead of needing a page reload.
 *
 * Returns a cleanup function that aborts the stream and its pending retry.
 */
export const connectHeartbeat = (
  onConnect: () => void,
  onReconnecting: () => void,
): (() => void) => {
  /** Whether we've already fired onReconnecting for the current drop. */
  let notifiedReconnecting = false;

  const controller = streamSSE(
    `${_backendUrl}/api/heartbeat`,
    {
      onOpen: () => {
        notifiedReconnecting = false;
        onConnect();
      },
      onReconnecting: () => {
        if (notifiedReconnecting) return;
        notifiedReconnecting = true;
        onReconnecting();
      },
    },
    {
      maxRetries: Infinity,
      capDelayMs: HEARTBEAT_MAX_BACKOFF_MS,
      retryOnHttpError: true,
    },
  );

  return () => controller.abort();
};

/** Delete a repo's index and unregister it. */
export const deleteRepo = async (repoName: string): Promise<void> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/repo?repo=${encodeURIComponent(repoName)}`,
    {
      method: 'DELETE',
    },
  );
  await assertOk(response);
};

/**
 * Outcome of a backend probe. A single value rather than a pair of booleans,
 * so "reachable and gated at the same time" cannot be represented:
 * - `ok` — answered 200, reachable and authorized.
 * - `unauthorized` — the public edge rejected the probe for a missing or wrong
 *   access token (401). The deploy is up; the fix is to enter a token, not to
 *   start a server.
 * - `unreachable` — no usable answer: a transport failure, a timeout, or any
 *   other status.
 */
export type BackendProbeStatus = 'ok' | 'unauthorized' | 'unreachable';

/**
 * Probe the backend, distinguishing "not there" from "there but gated".
 * Never throws — a probe failure is a state, not an error.
 */
export const probeBackendStatus = async (): Promise<BackendProbeStatus> => {
  try {
    // `/api/health` rather than `/api/repos`: this is a liveness question on a
    // 2s budget, and `/api/repos` now spawns a `git rev-list` per registered
    // repo to answer freshness. Probing it made the cost of "is the server up?"
    // scale with the number of indexed repos, and a failed probe re-polls,
    // stacking more children on the way (#3232 review). `/api/health` is a
    // constant, and still sits behind the same `/api/*` edge gate, so the 401
    // branch below keeps distinguishing "gated" from "not there".
    const response = await fetchWithTimeout(`${_backendUrl}/api/health`, {}, PROBE_TIMEOUT_MS);
    if (response.status === 200) return 'ok';
    return response.status === 401 ? 'unauthorized' : 'unreachable';
  } catch {
    return 'unreachable';
  }
};

/**
 * Outcome of a query-readiness probe:
 * - `ready` — the trivial query ran; the repo is queryable.
 * - `unavailable` — the repo cannot be queried (missing repo, broken
 *   database, transport failure).
 * - `rate-limited` — indeterminate: the per-IP limiter (#4612) rejected
 *   the probe before repository resolution, so it proves neither that
 *   the repo is queryable nor that it is unavailable. Callers must
 *   re-probe after `retryAfterMs` (when the server sent one) instead of
 *   treating this as a verified success or a failure.
 */
export type QueryProbeResult =
  | { status: 'ready' }
  | { status: 'unavailable' }
  | { status: 'rate-limited'; retryAfterMs?: number };

/**
 * Check that the backend can run a query against `repo`. `/api/health` only
 * answers liveness; this goes through `/api/query`, the same path user queries
 * take, so a missing repo or a graph database that cannot be opened reports as
 * unavailable. Never throws.
 */
export const probeQueryService = async (repo?: string): Promise<QueryProbeResult> => {
  try {
    const response = await fetchWithTimeout(`${_backendUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cypher: 'RETURN 1', repo }),
    });
    if (response.ok) return { status: 'ready' };
    if (response.status === 429) {
      const header = response.headers.get('retry-after');
      const seconds = header === null ? Number.NaN : Number(header);
      const retryAfterMs =
        Number.isFinite(seconds) && seconds >= 0
          ? seconds * 1000
          : header !== null && Number.isFinite(Date.parse(header))
            ? Math.max(0, Date.parse(header) - Date.now())
            : undefined;
      return { status: 'rate-limited', retryAfterMs };
    }
    return { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
};

/** Fetch list of indexed repositories. */
export const fetchRepos = async (): Promise<BackendRepo[]> => {
  const response = await fetchWithTimeout(`${_backendUrl}/api/repos`);
  await assertOk(response);
  const repos = (await response.json()) as BackendRepo[];
  return repos.map((r) => ({ ...r, repoPath: r.repoPath ?? r.path }));
};

/** Fetch repo metadata.
 * Pass `awaitAnalysis: true` when connecting to a repo that may still be cloning/analyzing —
 * this enables the backend's hold-queue and uses a 5-minute timeout to match.
 * Normal calls (e.g. repo switching between already-indexed repos) use the default 10s timeout.
 *
 * Must stay in sync with HOLD_QUEUE_TIMEOUT_SECS in gitnexus/src/server/api.ts.
 */
const HOLD_QUEUE_TIMEOUT_MS = 300_000; // 5 minutes — matches backend HOLD_QUEUE_TIMEOUT_SECS

export const fetchRepoInfo = async (
  repo?: string,
  opts?: { awaitAnalysis?: boolean },
): Promise<BackendRepo> => {
  const url = `${_backendUrl}/api/repo${repo ? `?${repoParam(repo)}` : ''}`;
  const timeout = opts?.awaitAnalysis ? HOLD_QUEUE_TIMEOUT_MS : undefined;
  const response = await fetchWithTimeout(url, {}, timeout);
  await assertOk(response);
  const data = await response.json();
  return { ...data, repoPath: data.repoPath ?? data.path };
};

/** A graph download that receives no data for this long fails as stalled. Every
 * chunk restarts the clock, so a large graph that keeps streaming finishes. */
const GRAPH_IDLE_TIMEOUT_MS = 120_000;
/** Ceiling for the whole graph download. The idle limit is what catches a
 * stalled server; this only stops one that trickles bytes indefinitely. */
const GRAPH_DOWNLOAD_MAX_MS = 30 * 60_000;

/**
 * The error a failed graph download reports. fetchWithTimeout maps a timeout
 * before the response arrives; one during the body read arrives as a raw
 * DOMException. Both are reported the same way; any other error is unchanged.
 */
const graphDownloadError = (error: unknown, url: string, stalled: boolean): unknown => {
  const timedOut =
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof BackendError && error.code === 'timeout');
  if (!timedOut) return error;
  if (stalled) {
    return new BackendError(
      `Graph download from ${url} stalled: no data for ${GRAPH_IDLE_TIMEOUT_MS}ms`,
      0,
      'timeout',
    );
  }
  if (error instanceof BackendError) return error;
  return new BackendError(
    `Request to ${url} timed out after ${GRAPH_DOWNLOAD_MAX_MS}ms`,
    0,
    'timeout',
  );
};

/** Fetch the graph (nodes + relationships). Content stripped by default.
 * `maxNodes`/`maxEdges` arm a streaming circuit breaker (#2178): if the streamed
 * count crosses either limit, the download aborts with a GraphTooLargeError
 * instead of materializing a graph that would hang the browser. Off by default. */
export const fetchGraph = async (
  repo?: string,
  opts?: {
    includeContent?: boolean;
    signal?: AbortSignal;
    onProgress?: (downloaded: number, total: number | null) => void;
    maxNodes?: number;
    maxEdges?: number;
  },
): Promise<{ nodes: GraphNode[]; relationships: GraphRelationship[] }> => {
  const params = [repoParam(repo), opts?.includeContent ? 'includeContent=true' : '', 'stream=true']
    .filter(Boolean)
    .join('&');
  const url = `${_backendUrl}/api/graph${params ? `?${params}` : ''}`;

  // fetchWithTimeout's timeout also covers the response body, so a fixed limit
  // cut large downloads off while rows were still arriving (#705). An idle timer
  // replaces it: it aborts with a TimeoutError, which resilientFetch treats as
  // terminal, and every chunk restarts it.
  const idle = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const restartIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => idle.abort(new DOMException('Graph download stalled', 'TimeoutError')),
      GRAPH_IDLE_TIMEOUT_MS,
    );
  };
  const signal = opts?.signal ? AbortSignal.any([idle.signal, opts.signal]) : idle.signal;
  const onProgress = (downloaded: number, total: number | null) => {
    restartIdleTimer();
    opts?.onProgress?.(downloaded, total);
  };

  restartIdleTimer();
  try {
    const response = await fetchWithTimeout(url, { signal }, GRAPH_DOWNLOAD_MAX_MS);
    restartIdleTimer();
    await assertOk(response);

    const contentType = response.headers.get('Content-Type') || '';
    if (contentType.includes('application/x-ndjson')) {
      return await parseNdjsonGraphResponse(response, onProgress, opts?.maxNodes, opts?.maxEdges);
    }

    if (!response.body) {
      return (await response.json()) as { nodes: GraphNode[]; relationships: GraphRelationship[] };
    }

    // Every chunk restarts the idle timer, including downloads without a progress callback.
    const contentLength = response.headers.get('Content-Length');
    const total = contentLength ? parseInt(contentLength, 10) : null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let downloaded = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      downloaded += value.length;
      onProgress(downloaded, total);
    }

    const combined = new Uint8Array(downloaded);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    return JSON.parse(new TextDecoder().decode(combined));
  } catch (error: unknown) {
    throw graphDownloadError(error, url, idle.signal.aborted);
  } finally {
    clearTimeout(idleTimer);
  }
};

const parseNdjsonGraphResponse = async (
  response: Response,
  onProgress?: (downloaded: number, total: number | null) => void,
  maxNodes?: number,
  maxEdges?: number,
): Promise<{ nodes: GraphNode[]; relationships: GraphRelationship[] }> => {
  if (!response.body) {
    throw new BackendError('No response body', response.status, 'server');
  }

  const contentLength = response.headers.get('Content-Length');
  const total = contentLength ? parseInt(contentLength, 10) : null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const nodes: GraphNode[] = [];
  const relationships: GraphRelationship[] = [];
  let buffer = '';
  let downloaded = 0;

  // Streaming circuit breaker (#2178): enforce the size limits mid-download as a
  // backstop when pre-fetch stats were missing. Same `> threshold` comparison as
  // decideSkipGraph. Throwing immediately after the offending push means a later
  // error record in the same chunk is never reached — the breaker wins.
  const overLimit = (): boolean =>
    (typeof maxNodes === 'number' && nodes.length > maxNodes) ||
    (typeof maxEdges === 'number' && relationships.length > maxEdges);

  const parseLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    const record = JSON.parse(trimmed) as
      | { type: 'node'; data: GraphNode }
      | { type: 'relationship'; data: GraphRelationship }
      | { type: 'error'; error: string };

    if (record.type === 'node') {
      nodes.push(record.data);
      return;
    }
    if (record.type === 'relationship') {
      relationships.push(record.data);
      return;
    }
    if (record.type === 'error') {
      throw new BackendError(record.error, response.status || 500, 'server');
    }
  };

  const tripBreaker = async () => {
    // Free the socket promptly; never let a cancel rejection mask the breaker.
    try {
      await reader.cancel();
    } catch {
      // ignore — we're aborting anyway
    }
    throw new GraphTooLargeError(
      `Graph exceeds the size limit (nodes=${nodes.length}, relationships=${relationships.length})`,
      nodes.length,
      relationships.length,
    );
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    downloaded += value.length;
    onProgress?.(downloaded, total);
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      parseLine(line);
      if (overLimit()) await tripBreaker();
    }
  }

  buffer += decoder.decode();
  parseLine(buffer);
  if (overLimit()) await tripBreaker();

  return { nodes, relationships };
};

/** Execute a Cypher query. Returns rows. */
export const runQuery = async (
  cypher: string,
  repo?: string,
): Promise<Record<string, unknown>[]> => {
  const response = await fetchWithTimeout(`${_backendUrl}/api/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cypher, repo }),
  });
  await assertOk(response);
  const body = await response.json();
  return (body.result ?? body) as Record<string, unknown>[];
};

/** Search with optional enrichment, retaining diagnostics even when there are no matches. */
export const searchWithMetadata = async (
  query: string,
  opts?: SearchOptions,
): Promise<SearchResponse> => {
  const response = await fetchWithTimeout(`${_backendUrl}/api/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query,
      limit: opts?.limit,
      mode: opts?.mode,
      enrich: opts?.enrich,
      repo: opts?.repo,
    }),
  });
  await assertOk(response);
  const body = await response.json();
  const result: SearchResponse = { results: body.results ?? [] };
  if (typeof body.warning === 'string' && body.warning.trim()) {
    result.warning = body.warning;
  }
  if (
    body.vectorStatus === 'pending' ||
    body.vectorStatus === 'failed' ||
    body.vectorStatus === 'skipped'
  ) {
    result.vectorStatus = body.vectorStatus;
  }
  if (typeof body.vectorError === 'string' && body.vectorError.trim()) {
    result.vectorError = body.vectorError;
  }
  if (body.vectorSkip !== undefined) result.vectorSkip = body.vectorSkip;
  return result;
};

/** Array-only search for graph consumers that do not render search diagnostics. */
export const search = async (
  query: string,
  opts?: SearchOptions,
): Promise<EnrichedSearchResult[]> => (await searchWithMetadata(query, opts)).results;

/** Options for {@link grep} beyond pattern/repo/limit. */
export interface GrepOptions {
  /** Only search files whose path contains this substring (case-insensitive). */
  fileFilter?: string | null;
  /** Case-sensitive matching (default: insensitive). */
  caseSensitive?: boolean;
}

/** Grep across file contents in the indexed repo. Regex semantics server-side. */
export const grep = async (
  pattern: string,
  repo?: string,
  limit?: number,
  opts?: GrepOptions,
): Promise<GrepResponse> => {
  const params = [
    `pattern=${encodeURIComponent(pattern)}`,
    repoParam(repo),
    limit ? `limit=${limit}` : '',
    opts?.fileFilter ? `fileFilter=${encodeURIComponent(opts.fileFilter)}` : '',
    opts?.caseSensitive ? 'caseSensitive=1' : '',
  ]
    .filter(Boolean)
    .join('&');
  const response = await fetchWithTimeout(`${_backendUrl}/api/grep?${params}`);
  await assertOk(response);
  const body = (await response.json()) as Partial<GrepResponse>;
  return {
    results: body.results ?? [],
    timedOut: body.timedOut === true,
  };
};

/** Result from reading a file, optionally with line range. */
export interface ReadFileResult {
  content: string;
  startLine?: number;
  endLine?: number;
  totalLines: number;
}

/** Read a file's content. Supports optional line range (0-indexed). */
export const readFile = async (
  filePath: string,
  options?: { startLine?: number; endLine?: number; repo?: string },
): Promise<ReadFileResult> => {
  const params = [
    `path=${encodeURIComponent(filePath)}`,
    repoParam(options?.repo),
    options?.startLine !== undefined ? `startLine=${options.startLine}` : '',
    options?.endLine !== undefined ? `endLine=${options.endLine}` : '',
  ]
    .filter(Boolean)
    .join('&');
  const response = await fetchWithTimeout(`${_backendUrl}/api/file?${params}`);
  await assertOk(response);
  return response.json() as Promise<ReadFileResult>;
};

/** Fetch all processes for a repo. */
export const fetchProcesses = async (repo?: string): Promise<unknown> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/processes${repo ? `?${repoParam(repo)}` : ''}`,
  );
  await assertOk(response);
  return response.json();
};

/** Fetch detail for a single process. */
export const fetchProcessDetail = async (repo: string, name: string): Promise<unknown> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/process?${repoParam(repo)}&name=${encodeURIComponent(name)}`,
  );
  await assertOk(response);
  return response.json();
};

/** Fetch all clusters for a repo. */
export const fetchClusters = async (repo?: string): Promise<unknown> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/clusters${repo ? `?${repoParam(repo)}` : ''}`,
  );
  await assertOk(response);
  return response.json();
};

/** Fetch detail for a single cluster. */
export const fetchClusterDetail = async (repo: string, name: string): Promise<unknown> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/cluster?${repoParam(repo)}&name=${encodeURIComponent(name)}`,
  );
  await assertOk(response);
  return response.json();
};

// ── Upload API ─────────────────────────────────────────────────────────────

/**
 * Upload a folder (selected via `<input webkitdirectory>`) and start analysis.
 * Sends the file blobs plus a JSON `manifest` of their relative paths — the
 * multipart filename can't carry the path (browsers strip separators), so the
 * manifest is the source of truth. Routed through fetchWithTimeout (the shared,
 * origin-validated request path) rather than a raw XHR; returns the analysis
 * jobId, which the caller drives through the normal SSE flow.
 */
export const uploadFolder = async (
  files: File[],
  manifest: string[],
  signal?: AbortSignal,
): Promise<{ jobId: string; status: string }> => {
  const form = new FormData();
  // Manifest MUST precede the file parts (the server enforces this).
  form.append('manifest', JSON.stringify(manifest));
  for (const f of files) form.append('files', f);

  const response = await fetchWithTimeout(
    `${_backendUrl}/api/analyze/upload`,
    { method: 'POST', body: form, signal },
    5 * 60_000, // up to 5 min for large repos
  );
  await assertOk(response);
  return response.json() as Promise<{ jobId: string; status: string }>;
};

// ── Analyze API ────────────────────────────────────────────────────────────

/** Start a server-side analysis job. */
export const startAnalyze = async (request: {
  url?: string;
  path?: string;
  force?: boolean;
  embeddings?: boolean;
  token?: string;
  /**
   * Index-branch selector. Omitted: a `url` with no existing clone takes the
   * remote's default branch, an existing clone updates whichever branch it
   * already has checked out, and a `path` request is not cloned at all and
   * indexes that working tree as it stands.
   */
  branch?: string;
}): Promise<{ jobId: string; status: string }> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/analyze`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
    30_000,
  );
  await assertOk(response);
  return response.json() as Promise<{ jobId: string; status: string }>;
};

/** Poll analysis job status. */
export const getAnalyzeStatus = async (jobId: string): Promise<JobStatus> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/analyze/${encodeURIComponent(jobId)}`,
  );
  await assertOk(response);
  return response.json() as Promise<JobStatus>;
};

/** Fetch the ops / execution metrics snapshot. */
export const fetchOpsSnapshot = async (): Promise<OpsSnapshot> => {
  const response = await fetchWithTimeout(`${_backendUrl}/api/ops`, {}, 5_000);
  await assertOk(response);
  return response.json() as Promise<OpsSnapshot>;
};

/**
 * Stream ops snapshots via SSE (≈1 Hz). Falls back callers should use
 * `fetchOpsSnapshot` polling when the stream cannot be established.
 */
export const streamOpsSnapshot = (
  onSnapshot: (snapshot: OpsSnapshot) => void,
  onError: (error: string) => void,
): AbortController => {
  return streamSSE<OpsSnapshot>(
    `${_backendUrl}/api/ops/stream`,
    {
      onMessage: onSnapshot,
      onError,
    },
    // Finite retries so onError can fire and the dashboard falls back to poll.
    // Do not reset the budget on a successful open — short-lived 200s must count.
    {
      maxRetries: 3,
      baseDelayMs: 1_000,
      capDelayMs: 5_000,
      retryOnHttpError: true,
      resetRetriesOnOpen: false,
      connectTimeoutMs: 5_000,
    },
  );
};

/** Cancel a running analysis job. */
export const cancelAnalyze = async (jobId: string): Promise<void> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/analyze/${encodeURIComponent(jobId)}`,
    { method: 'DELETE' },
  );
  await assertOk(response);
};

/** Stream analysis progress via SSE. */
export const streamAnalyzeProgress = (
  jobId: string,
  onProgress: (progress: JobProgress) => void,
  onComplete: (data: { repoName?: string; repoPath?: string; repoId?: string }) => void,
  onError: (error: string) => void,
): AbortController => {
  return streamSSE<JobProgress>(
    `${_backendUrl}/api/analyze/${encodeURIComponent(jobId)}/progress`,
    {
      onMessage: onProgress,
      onComplete: onComplete as (data: unknown) => void,
      onError,
    },
  );
};

// ── Embed API ──────────────────────────────────────────────────────────────

/** Start server-side embedding generation. */
export const startEmbeddings = async (repo: string): Promise<{ jobId: string; status: string }> => {
  const response = await fetchWithTimeout(
    `${_backendUrl}/api/embed`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo }),
    },
    30_000,
  );
  await assertOk(response);
  return response.json() as Promise<{ jobId: string; status: string }>;
};

/** Poll embedding job status. */
export const getEmbedStatus = async (jobId: string): Promise<JobStatus> => {
  const response = await fetchWithTimeout(`${_backendUrl}/api/embed/${encodeURIComponent(jobId)}`);
  await assertOk(response);
  return response.json() as Promise<JobStatus>;
};

/** Cancel a running embedding job. */
export const cancelEmbeddings = async (jobId: string): Promise<void> => {
  const response = await fetchWithTimeout(`${_backendUrl}/api/embed/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
  await assertOk(response);
};

/** Stream embedding progress via SSE. */
export const streamEmbeddingProgress = (
  jobId: string,
  onProgress: (progress: JobProgress) => void,
  onComplete: (data: { repoName?: string; repoPath?: string }) => void,
  onError: (error: string) => void,
): AbortController => {
  return streamSSE<JobProgress>(`${_backendUrl}/api/embed/${encodeURIComponent(jobId)}/progress`, {
    onMessage: onProgress,
    onComplete: onComplete as (data: unknown) => void,
    onError,
  });
};

// ── Convenience: connect to server ─────────────────────────────────────────

export interface ConnectResult {
  nodes: GraphNode[];
  relationships: GraphRelationship[];
  repoInfo: BackendRepo;
  /**
   * True when the graph download was skipped (chat-only mode) — either because
   * the caller asked for it or because the project exceeded the auto-detect
   * node threshold. When true, `nodes`/`relationships` are empty and graph
   * visualization is unavailable, but AI chat and all backend-API features
   * work normally. See issue #2178.
   */
  graphSkipped: boolean;
}

/**
 * Connect to a server: validate, fetch repo info, download graph.
 * Content is NOT included (use readFile/grep for file access).
 * Pass `awaitAnalysis: true` when the repo may still be cloning/analyzing —
 * this enables the backend hold-queue and a 5-minute fetch timeout.
 * Pass `skipGraph: true`/`false` to force chat-only / full-graph mode; omit it
 * to auto-detect from the project's node count (LARGE_GRAPH_NODE_THRESHOLD).
 */
export async function connectToServer(
  url: string,
  onProgress?: (phase: string, downloaded: number, total: number | null) => void,
  signal?: AbortSignal,
  repoName?: string,
  opts?: { awaitAnalysis?: boolean; skipGraph?: boolean },
): Promise<ConnectResult> {
  const baseUrl = normalizeServerUrl(url);
  setBackendUrl(baseUrl);

  onProgress?.('validating', 0, null);
  const repoInfo = await fetchRepoInfo(repoName, { awaitAnalysis: opts?.awaitAnalysis });

  // Decide whether to skip the (potentially huge) graph download. The AI chat
  // talks to the backend HTTP API directly and does not need the in-memory
  // graph, so for large projects — or when the caller explicitly asked for
  // chat-only mode — we connect instantly without materializing the graph.
  // repoInfo is already fetched above, so the node-count check costs no extra
  // round-trip. See issue #2178.
  const skipGraph = decideSkipGraph({
    explicit: opts?.skipGraph,
    nodeCount: repoInfo.stats?.nodes,
    threshold: LARGE_GRAPH_NODE_THRESHOLD,
    edgeCount: repoInfo.stats?.edges,
    edgeThreshold: LARGE_GRAPH_EDGE_THRESHOLD,
  });

  if (skipGraph) {
    return { nodes: [], relationships: [], repoInfo, graphSkipped: true };
  }

  // Arm the streaming circuit breaker for auto-detect downloads as a backstop
  // for the no-stats fail-open case (#2178). An explicit "load anyway"
  // (skipGraph === false) opts out — the user has accepted the cost.
  const enforceLimits = opts?.skipGraph !== false;

  onProgress?.('downloading', 0, null);
  try {
    const { nodes, relationships } = await fetchGraph(repoName, {
      signal,
      onProgress: (downloaded, total) => onProgress?.('downloading', downloaded, total),
      maxNodes: enforceLimits ? LARGE_GRAPH_NODE_THRESHOLD : undefined,
      maxEdges: enforceLimits ? LARGE_GRAPH_EDGE_THRESHOLD : undefined,
    });
    return { nodes, relationships, repoInfo, graphSkipped: false };
  } catch (err) {
    // The breaker tripped mid-stream → fall into chat-only, the same result the
    // pre-fetch skip path produces. Re-throw every other error (genuine
    // BackendErrors must still surface to the caller's catch).
    if (err instanceof GraphTooLargeError) {
      return { nodes: [], relationships: [], repoInfo, graphSkipped: true };
    }
    throw err;
  }
}
