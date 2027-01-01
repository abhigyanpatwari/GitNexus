/**
 * `resilientFetch` — fetch wrapped in retry + circuit breaker, with
 * GitHub-flavoured retry classification baked in (Retry-After parsing,
 * 401/403/404/422 treated as terminal client errors).
 *
 * Designed for the `gitnexus publish` GitHub `repository_dispatch`
 * call, but the classification rules apply to any GitHub REST endpoint.
 * Runtime-agnostic — no Node-only imports.
 */

import {
  CircuitBreaker,
  CircuitOpenError,
  getBreaker,
  type CircuitBreakerOptions,
} from './circuit-breaker.js';
import { computeBackoffMs, type RetryOptions } from './retry.js';

export { CircuitOpenError };

export interface ResilientFetchOptions {
  /** Optional fetch implementation override. Defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * Logical key for the breaker. Defaults to `<host><pathname>` of the
   * request URL — call sites targeting the same endpoint share breaker
   * state regardless of query-string differences.
   */
  breakerKey?: string;
  /** Per-call breaker override. Used for tests and one-off configuration. */
  breaker?: CircuitBreaker;
  /** Tuning knobs for the breaker registered under `breakerKey`. */
  breakerOptions?: CircuitBreakerOptions;
  /** Tuning knobs for the retry helper. */
  retry?: Partial<Pick<RetryOptions, 'maxAttempts' | 'baseDelayMs' | 'capDelayMs'>> & {
    /** Upper bound on a single Retry-After wait. Defaults to RETRY_AFTER_CAP_MS. */
    retryAfterCapMs?: number;
    sleep?: RetryOptions['sleep'];
    random?: RetryOptions['random'];
  };
  /**
   * Absolute expiry of the caller's request signal, on the same millisecond
   * clock as now(). A signal exposes cancellation but cannot reveal its
   * deadline. Timed route callers supply it so the original 429 survives
   * when the advertised wait would run out the request clock.
   */
  requestDeadlineMs?: number;
  /** Clock override propagated into Retry-After HTTP-date math and breaker. */
  now?: () => number;
  /**
   * Per-route throttling on a healthy server must not open an origin-wide
   * breaker. With a caller signal, an explicit Retry-After can outlast
   * exponential backoff, bounded by the signal and retryAfterCapMs from
   * request start. Without cancellation, capDelayMs still limits the wait.
   * Surface the 429 immediately if the full delay won't fit.
   */
  rateLimitBreakerNeutral?: boolean;
}

/** Cap on any single Retry-After wait — protects CLI from a buggy registry. */
export const RETRY_AFTER_CAP_MS = 30_000;
// Leave a scheduling and round-trip allowance for the next attempt.
// If it cannot fit, keep the 429 and let the caller honor the full wait.
const RETRY_REQUEST_RESERVE_MS = 250;

const DEFAULT_RETRY = {
  maxAttempts: 3,
  baseDelayMs: 500,
  capDelayMs: 5_000,
};

// Require a complete HTTP-date before handing it to the permissive JS parser.
// The first capture in each supported format is the day of the month.
const IMF_FIXDATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) ((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d) GMT$/;
const ASCTIME_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} ([ \d]\d) \d{2}:\d{2}:\d{2} \d{4}$/;

// RFC 9110 §5.6.7 uses a rolling 50-year cutoff, unlike JS two-digit years.
function parseRfc850Date(match: RegExpExecArray, now: number): Date {
  const [, day, month, shortYear, time] = match;
  const limit = new Date(now);
  limit.setUTCFullYear(limit.getUTCFullYear() + 50);
  const year = Math.floor(limit.getUTCFullYear() / 100) * 100 + Number(shortYear);
  const inYear = (fullYear: number) => new Date(`${day} ${month} ${fullYear} ${time} GMT`);
  const candidate = inYear(year);
  return candidate > limit ? inYear(year - 100) : candidate;
}

/**
 * Parse a `Retry-After` header value into milliseconds.
 * Accepts either a delta-seconds integer (`"30"`) or an HTTP-date.
 * Returns null on parse failure or unrepresentable millisecond durations.
 */
export function parseRetryAfter(value: string | null, now: () => number = Date.now): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;

  if (/^[0-9]+$/.test(trimmed)) {
    const delay = Number(trimmed) * 1000;
    return Number.isSafeInteger(delay) ? delay : null;
  }

  const obsolete = RFC850_DATE.exec(trimmed);
  const date = obsolete ?? IMF_FIXDATE.exec(trimmed) ?? ASCTIME_DATE.exec(trimmed);
  if (!date) return null;
  const current = now();
  // asctime omits the implicit GMT zone. Reject invalid dates and rollovers
  // such as February 31 or 24:00:00 instead of persisting a bogus deadline.
  const httpDate = trimmed.endsWith('GMT') ? trimmed : trimmed + ' GMT';
  const target = obsolete ? parseRfc850Date(obsolete, current) : new Date(httpDate);
  if (target.getUTCDate() !== Number(date[1])) return null;
  const delta = target.getTime() - current;
  return delta >= 0 ? delta : 0;
}

/** Internal: outcome classification used by the resilientFetch loop. */
type Outcome =
  | { kind: 'success'; resp: Response }
  | { kind: 'terminal-client'; resp: Response } // 4xx including route limits beyond the retry budget
  | { kind: 'retryable-status'; resp: Response; afterMs: number | undefined } // 5xx, 429
  | { kind: 'terminal-network'; err: unknown } // TimeoutError or AbortError: no retry, breaker neutral
  | { kind: 'retryable-network'; err: unknown }; // DNS, ECONNRESET, etc.

/**
 * The network errors `resilientFetch` treats as terminal — never retried, and
 * routed through the breaker's neutral path.
 *
 * Both timer-fired aborts (`AbortSignal.timeout()` → `TimeoutError`) and
 * caller-driven aborts (`AbortController.abort()` → `AbortError`) qualify:
 * retrying against an already-aborted signal would fail again immediately, and
 * neither outcome reflects backend health.
 *
 * Exported because callers that hook into the retry loop (a `fetchImpl` that
 * inspects or re-wraps its own throws) have to agree with {@link
 * classifyOutcome} about which errors are terminal. Sharing this predicate is
 * what makes that agreement structural instead of a hand-copied condition that
 * can drift.
 */
export function isTerminalNetworkError(err: unknown): err is DOMException {
  return err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/** Exported for unit tests. */
export function classifyOutcome(
  result: { kind: 'error'; err: unknown } | { kind: 'response'; resp: Response },
  now: () => number,
  retryAfterCapMs = RETRY_AFTER_CAP_MS,
  rateLimitBreakerNeutral = false,
  routeProbe = false,
): Outcome {
  if (result.kind === 'error') {
    if (isTerminalNetworkError(result.err)) {
      return { kind: 'terminal-network', err: result.err };
    }
    return { kind: 'retryable-network', err: result.err };
  }
  const resp = result.resp;
  if (resp.status >= 200 && resp.status < 400) return { kind: 'success', resp };
  if (resp.status === 429) {
    // `resp.headers` is always present on a real `Response`, but tests
    // sometimes stub `fetch` with a plain `{ ok, status }` object. Be
    // defensive — a missing `Retry-After` falls through to exponential
    // backoff, which is the correct behaviour anyway.
    const retryAfterHeader =
      typeof resp.headers?.get === 'function' ? resp.headers.get('Retry-After') : null;
    const parsed = parseRetryAfter(retryAfterHeader, now);
    // Settle a half-open probe neutrally before any backoff. Another endpoint
    // can establish origin health while the caller honors this route's wait.
    if (routeProbe || (rateLimitBreakerNeutral && parsed !== null && parsed > retryAfterCapMs)) {
      return { kind: 'terminal-client', resp };
    }
    return {
      kind: 'retryable-status',
      resp,
      afterMs: parsed !== null ? Math.min(parsed, retryAfterCapMs) : undefined,
    };
  }
  if (resp.status >= 500) return { kind: 'retryable-status', resp, afterMs: undefined };
  return { kind: 'terminal-client', resp };
}

const defaultSleep = (ms: number, signal?: AbortSignal | null): Promise<void> =>
  new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal?.aborted) finish();
    else signal?.addEventListener('abort', finish, { once: true });
  });

function defaultBreakerKey(input: string | URL): string {
  try {
    const url = typeof input === 'string' ? new URL(input) : input;
    return `${url.host}${url.pathname}`;
  } catch {
    return String(input);
  }
}

/** Final error thrown when retries are exhausted on a 5xx / 429. */
export class ResilientFetchExhaustedError extends Error {
  override readonly name = 'ResilientFetchExhaustedError';
  constructor(public readonly response: Response) {
    super(`Request failed after retries (HTTP ${response.status})`);
  }
}

/** Return a terminal response, throw, or leave the retry budget to the caller. */
function settleAttempt(
  outcome: Outcome,
  breaker: CircuitBreaker,
  exhausted: boolean,
  neutralThrottle = false,
): Response | undefined {
  switch (outcome.kind) {
    case 'success':
      breaker.recordSuccess();
      return outcome.resp;

    case 'terminal-client':
      // 4xx: do not count as breaker failure (the server is healthy
      // and rejecting our request — auth, scope, or routing). But
      // also do NOT call recordSuccess: a 401 sandwiched between
      // 5xx responses would otherwise erase the running outage
      // signal. The breaker's neutral path leaves state untouched.
      breaker.recordNeutral();
      return outcome.resp;

    case 'terminal-network':
      // Either `AbortSignal.timeout()` fired locally OR an external
      // caller cancelled the request via AbortController. The server
      // never had a chance to answer; this reflects the user's
      // network or an explicit cancel, not registry health. Don't
      // punish the breaker AND don't reset its outage signal.
      breaker.recordNeutral();
      throw outcome.err;

    case 'retryable-status':
      if (!exhausted) {
        // Discard only an intermediate response. Cleanup must not delay the retry.
        void outcome.resp.body?.cancel().catch(() => {});
        return undefined;
      }
      if (neutralThrottle && outcome.resp.status === 429) breaker.recordNeutral();
      else breaker.recordFailure();
      throw new ResilientFetchExhaustedError(outcome.resp);

    case 'retryable-network':
      if (!exhausted) return undefined;
      breaker.recordFailure();
      throw outcome.err;

    default: {
      // Exhaustiveness guard. If a sixth `Outcome` kind is added in
      // future, TypeScript will refuse to assign it to `never` and
      // this line forces the maintainer to add an explicit arm
      // rather than silently fall through to retry/no-retry behaviour.
      const _exhaustive: never = outcome;
      throw new Error(`resilientFetch: unhandled outcome ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/**
 * Wrap `fetch` with bounded retries and a per-process circuit breaker.
 *
 * Semantics:
 * - 5xx and, by default, 429 responses retry with capped backoff.
 * - Network throws are retried unless they are `TimeoutError` DOMExceptions.
 * - Timeouts and 4xx (other than 429) are returned/thrown without retry
 *   AND without incrementing the breaker — they reflect caller config
 *   or local network state, not registry health.
 * - All attempts share the caller's signal. For breaker-neutral route
 *   limits it also cancels the built-in retry wait.
 * - When the breaker is open, throws `CircuitOpenError` synchronously
 *   without invoking `fetch`.
 * - When retries are exhausted on a 5xx / 429, throws
 *   `ResilientFetchExhaustedError` carrying the last response.
 *
 * Cumulative wall-clock budget:
 *   maxAttempts × (per-attempt-timeout + capDelayMs)
 *   With defaults (3, 500ms base, 5000ms cap) and a typical 15s per-attempt
 *   timeout from the caller's signal, worst case is ~3 × (15s + 5s) = 60s.
 *   Callers that want a tighter total bound should reduce `maxAttempts` or
 *   wrap `resilientFetch` in their own outer `AbortSignal.timeout()`.
 *   For cancellable, breaker-neutral 429s, the explicit server delay
 *   uses the remaining retryAfterCapMs budget described above.
 */
export async function resilientFetch(
  input: string | URL,
  init: RequestInit | undefined,
  opts: ResilientFetchOptions = {},
): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? (() => Date.now());
  const breaker =
    opts.breaker ?? getBreaker(opts.breakerKey ?? defaultBreakerKey(input), opts.breakerOptions);

  const retryConfig = {
    maxAttempts: opts.retry?.maxAttempts ?? DEFAULT_RETRY.maxAttempts,
    baseDelayMs: opts.retry?.baseDelayMs ?? DEFAULT_RETRY.baseDelayMs,
    capDelayMs: opts.retry?.capDelayMs ?? DEFAULT_RETRY.capDelayMs,
    retryAfterCapMs: opts.retry?.retryAfterCapMs ?? RETRY_AFTER_CAP_MS,
  };
  const signal = opts.rateLimitBreakerNeutral ? init?.signal : undefined;
  const retryAfterDeadline = signal
    ? Math.min(
        opts.requestDeadlineMs ?? Number.POSITIVE_INFINITY,
        now() + retryConfig.retryAfterCapMs,
      )
    : undefined;
  const sleep = opts.retry?.sleep ?? ((ms: number) => defaultSleep(ms, signal));
  const random = opts.retry?.random ?? Math.random;

  // Reserve time for the request itself. A wait that reaches the deadline
  // can only produce a timeout, so return the original throttle instead.
  const retryAfterBudget = () =>
    retryAfterDeadline === undefined
      ? Math.min(retryConfig.retryAfterCapMs, retryConfig.capDelayMs)
      : Math.min(
          retryConfig.retryAfterCapMs,
          retryAfterDeadline - now() - RETRY_REQUEST_RESERVE_MS,
        );

  // Fail fast on an open breaker, before invoking fetch.
  breaker.check();
  // Sample this request's permit before fetch yields. A later state change
  // could otherwise make us mistake another request for our own probe.
  const routeProbe = opts.rateLimitBreakerNeutral && breaker.isProbeInFlight();

  for (let attempt = 0; attempt < retryConfig.maxAttempts; attempt++) {
    if (signal?.aborted) {
      breaker.recordNeutral();
      throw signal.reason;
    }
    let result: { kind: 'error'; err: unknown } | { kind: 'response'; resp: Response };
    try {
      // CodeQL js/server-side-request-forgery — flagged because `input`
      // is caller-supplied. Suppressed: every concrete caller passes
      // either a hardcoded URL constant (UNDERSTAND_QUICKLY_DISPATCH_URL,
      // OpenRouter base URL) or a value derived from configuration
      // (env vars, saved settings, the local backend URL). User-input
      // request fields (e.g. PR title, repo name) never flow into
      // `input`. Validating URL shape here would push false-positive
      // rejection onto every caller — wrong layer for the check.
      // lgtm[js/server-side-request-forgery]
      // codeql[js/server-side-request-forgery]
      const resp = await fetchImpl(input, init);
      result = { kind: 'response', resp };
    } catch (err) {
      result = { kind: 'error', err };
    }

    const outcome = classifyOutcome(
      result,
      now,
      retryAfterBudget(),
      opts.rateLimitBreakerNeutral,
      routeProbe,
    );

    const complete = settleAttempt(
      outcome,
      breaker,
      attempt + 1 >= retryConfig.maxAttempts,
      opts.rateLimitBreakerNeutral,
    );
    if (complete) return complete;

    const afterMs = outcome.kind === 'retryable-status' ? outcome.afterMs : undefined;
    const cap =
      signal && afterMs !== undefined ? retryConfig.retryAfterCapMs : retryConfig.capDelayMs;
    await sleep(computeBackoffMs(attempt, retryConfig.baseDelayMs, cap, afterMs, random));
  }

  // Unreachable: every iteration of the loop either returns (success
  // / terminal-client) or throws (terminal-network / retry exhaustion).
  // The throw is here purely so TypeScript's control-flow analysis sees
  // the function never falls off the end without producing `Promise<Response>`.
  /* c8 ignore next 2 */
  throw new Error('resilientFetch: retry loop terminated unexpectedly');
}
