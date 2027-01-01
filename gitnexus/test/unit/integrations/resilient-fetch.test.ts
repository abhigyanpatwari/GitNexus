import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  CircuitBreaker,
  CircuitOpenError,
  isTerminalNetworkError,
  parseRetryAfter,
  resilientFetch,
  ResilientFetchExhaustedError,
  RETRY_AFTER_CAP_MS,
} from 'gitnexus-shared';
import { __resetBreakerRegistry__, classifyOutcome } from 'gitnexus-shared/test-helpers';

describe('parseRetryAfter', () => {
  it('parses delta-seconds form', () => {
    expect(parseRetryAfter('30')).toBe(30_000);
    expect(parseRetryAfter('0')).toBe(0);
  });
  it('returns null on negative or non-numeric garbage', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('')).toBeNull();
    expect(parseRetryAfter('   ')).toBeNull();
    expect(parseRetryAfter('not-a-number')).toBeNull();
  });
  it.each(['45.5', '.5', '-45', '+45', '45, 5', '45/5', '45.5 GMT'])(
    'rejects invalid delta-seconds %s instead of parsing a date',
    (value) => {
      expect(parseRetryAfter(value)).toBeNull();
    },
  );
  it.each([
    'Thu, 01/01/2099 00:00:00 GMT',
    'Thu, 01 January 2099 00:00:00 GMT',
    'Thu, 31 Feb 2099 00:00:00 GMT',
    'Thu, 01 Jan 2099 24:00:00 GMT',
    'Foo, 01 Jan 2099 00:00:00 GMT',
    'Thursday, 01-Jan-2099 00:00:00 GMT',
    'Thu Jan 1 00:00:00 2099',
  ])('rejects malformed HTTP dates such as %s', (value) => {
    expect(parseRetryAfter(value)).toBeNull();
  });
  it('keeps padded integers and HTTP dates including the obsolete formats', () => {
    const now = () => Date.UTC(1994, 10, 6, 8, 49, 7);
    expect(parseRetryAfter(' 0030 ', now)).toBe(30_000);
    expect(parseRetryAfter('Sun, 06 Nov 1994 08:49:37 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Sun Nov  6 08:49:37 1994', now)).toBe(30_000);
  });
  it('resolves RFC 850 years against the supplied clock across century changes', () => {
    const now = vi.fn(() => Date.UTC(2049, 11, 31, 23, 59, 59));
    expect(parseRetryAfter('Saturday, 01-Jan-50 00:00:00 GMT', now)).toBe(1_000);
    expect(now).toHaveBeenCalledOnce();
    const nextCentury = () => Date.UTC(2099, 11, 31, 23, 59, 59);
    expect(parseRetryAfter('Friday, 01-Jan-00 00:00:00 GMT', nextCentury)).toBe(1_000);
    expect(parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT', () => Date.UTC(2026, 0))).toBe(0);
  });
  it('rolls RFC 850 dates back only beyond the exact 50-year boundary', () => {
    const target = 'Saturday, 01-Jan-50 12:34:56 GMT';
    const boundary = Date.UTC(2000, 0, 1, 12, 34, 56);
    const delay = Date.UTC(2050, 0, 1, 12, 34, 56) - boundary;
    expect(parseRetryAfter(target, () => boundary + 1)).toBe(delay - 1);
    expect(parseRetryAfter(target, () => boundary)).toBe(delay);
    expect(parseRetryAfter(target, () => boundary - 1)).toBe(0);
  });
  it('validates RFC 850 dates in the selected century', () => {
    const leapDay = 'Tuesday, 29-Feb-00 00:00:00 GMT';
    expect(parseRetryAfter(leapDay, () => Date.UTC(2000, 1, 28))).toBe(86_400_000);
    expect(parseRetryAfter(leapDay, () => Date.UTC(2099, 0))).toBeNull();
    expect(parseRetryAfter('Tuesday, 31-Apr-50 00:00:00 GMT')).toBeNull();
    expect(parseRetryAfter('Saturday, 01-Jan-50 24:00:00 GMT')).toBeNull();
  });
  it('rejects delays that overflow seconds, milliseconds or safe integer precision', () => {
    for (const digits of [310, 306, 14]) {
      expect(parseRetryAfter('9'.repeat(digits))).toBeNull();
    }
    expect(parseRetryAfter('5184000')).toBe(5_184_000_000);
  });
  it('parses HTTP-date form against an injected clock', () => {
    const now = () => Date.parse('Wed, 21 Oct 2025 07:28:00 GMT');
    expect(parseRetryAfter('Wed, 21 Oct 2025 07:28:30 GMT', now)).toBe(30_000);
  });
  it('returns 0 (not negative) on past HTTP-date', () => {
    const now = () => Date.parse('Wed, 21 Oct 2025 08:00:00 GMT');
    expect(parseRetryAfter('Wed, 21 Oct 2025 07:28:00 GMT', now)).toBe(0);
  });
});

describe('isTerminalNetworkError', () => {
  // Exported so call sites hooking into the retry loop (the embedding client's
  // `fetchImpl`, which re-wraps its own `.json()` rejections) test the same
  // predicate the loop tests instead of hand-copying the condition.
  it('accepts both abort DOMExceptions', () => {
    expect(isTerminalNetworkError(new DOMException('timed out', 'TimeoutError'))).toBe(true);
    expect(isTerminalNetworkError(new DOMException('cancelled', 'AbortError'))).toBe(true);
  });
  it('rejects a non-DOMException wearing an abort name', () => {
    // The narrow `instanceof` test is load-bearing: a name-only check would
    // call these terminal while `classifyOutcome` still retries them.
    expect(isTerminalNetworkError(Object.assign(new Error('nope'), { name: 'AbortError' }))).toBe(
      false,
    );
    expect(isTerminalNetworkError(new TypeError('fetch failed'))).toBe(false);
    expect(isTerminalNetworkError(new DOMException('boom', 'DataError'))).toBe(false);
    expect(isTerminalNetworkError('AbortError')).toBe(false);
    expect(isTerminalNetworkError(undefined)).toBe(false);
  });
  it('agrees with classifyOutcome on every error it is asked about', () => {
    const now = () => 1_700_000_000_000;
    const errors: unknown[] = [
      new DOMException('timed out', 'TimeoutError'),
      new DOMException('cancelled', 'AbortError'),
      new DOMException('boom', 'DataError'),
      Object.assign(new Error('nope'), { name: 'AbortError' }),
      new TypeError('fetch failed'),
    ];
    expect(
      errors.map((err) => classifyOutcome({ kind: 'error', err }, now).kind === 'terminal-network'),
    ).toEqual(errors.map((err) => isTerminalNetworkError(err)));
  });
});

describe('classifyOutcome', () => {
  const now = () => 1_700_000_000_000;

  it('classifies 2xx as success', () => {
    const resp = new Response(null, { status: 204 });
    const out = classifyOutcome({ kind: 'response', resp }, now);
    expect(out.kind).toBe('success');
  });
  it('classifies 5xx as retryable-status without afterMs', () => {
    const resp = new Response(null, { status: 503 });
    const out = classifyOutcome({ kind: 'response', resp }, now);
    expect(out.kind).toBe('retryable-status');
    if (out.kind === 'retryable-status') expect(out.afterMs).toBeUndefined();
  });
  it('classifies 429 with Retry-After (capped) as retryable-status', () => {
    const resp = new Response(null, { status: 429, headers: { 'Retry-After': '99999' } });
    const out = classifyOutcome({ kind: 'response', resp }, now);
    expect(out.kind).toBe('retryable-status');
    if (out.kind === 'retryable-status') expect(out.afterMs).toBe(RETRY_AFTER_CAP_MS);
  });
  it('classifies 429 from a header-less fetch mock without throwing', () => {
    // Tests sometimes stub `fetch` with a plain `{ ok, status }` object
    // (e.g. http-embedder.test.ts). Real `Response` always carries
    // `Headers`, but the helper must not crash when the stub does not.
    // Falls through to exponential-backoff retry like a 429 with no
    // Retry-After header.
    const resp = { ok: false, status: 429 } as unknown as Response;
    const out = classifyOutcome({ kind: 'response', resp }, now);
    expect(out.kind).toBe('retryable-status');
    if (out.kind === 'retryable-status') expect(out.afterMs).toBeUndefined();
  });
  it('classifies 401/403/404/422 as terminal-client', () => {
    for (const status of [401, 403, 404, 422, 400]) {
      const resp = new Response(null, { status });
      const out = classifyOutcome({ kind: 'response', resp }, now);
      expect(out.kind).toBe('terminal-client');
    }
  });
  it('classifies TimeoutError as terminal-network', () => {
    const err = new DOMException('aborted', 'TimeoutError');
    const out = classifyOutcome({ kind: 'error', err }, now);
    expect(out.kind).toBe('terminal-network');
  });
  it('classifies generic network throw as retryable-network', () => {
    const err = new TypeError('fetch failed');
    const out = classifyOutcome({ kind: 'error', err }, now);
    expect(out.kind).toBe('retryable-network');
  });
});

describe('resilientFetch', () => {
  const URL_STR = 'https://example.test/api/dispatch';

  beforeEach(() => __resetBreakerRegistry__());

  function jsonResp(status: number, headers?: Record<string, string>): Response {
    return new Response(null, { status, headers });
  }

  function makeBreaker(opts: Partial<ConstructorParameters<typeof CircuitBreaker>[0]> = {}) {
    let t = 1_700_000_000_000;
    const breaker = new CircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 30_000,
      key: 'test',
      now: () => t,
      ...opts,
    });
    return { breaker, advance: (ms: number) => (t += ms) };
  }

  it('204 returns immediately, no retries, breaker stays closed', async () => {
    const fetchImpl = vi.fn(async () => jsonResp(204));
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    const resp = await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep },
    });
    expect(resp.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(breaker.getState()).toBe('closed');
    expect(breaker.getConsecutiveFailures()).toBe(0);
  });

  it('one 503 then 204 → retried once, returns 204, breaker stays closed', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n += 1;
      return n === 1 ? jsonResp(503) : jsonResp(204);
    });
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    const resp = await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep, random: () => 0.5, baseDelayMs: 100, capDelayMs: 1000 },
    });
    expect(resp.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(breaker.getConsecutiveFailures()).toBe(0);
  });

  it('returns a route 429 once without erasing or incrementing existing failures', async () => {
    const { breaker } = makeBreaker();
    breaker.recordFailure();
    const limited = jsonResp(429, { 'Retry-After': '45' });
    const fetchImpl = vi.fn(async () => limited);
    const sleep = vi.fn(async () => {});
    const response = await resilientFetch(URL_STR, undefined, {
      fetchImpl,
      breaker,
      rateLimitBreakerNeutral: true,
      retry: { sleep },
    });
    expect(response).toBe(limited);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(breaker.getConsecutiveFailures()).toBe(1);
  });

  it('never shortens a route cooldown to the exponential backoff cap', async () => {
    const { breaker } = makeBreaker();
    const limited = jsonResp(429, { 'Retry-After': '2' });
    const fetchImpl = vi.fn(async () => limited);
    const sleep = vi.fn(async () => {});
    await expect(
      resilientFetch(URL_STR, undefined, {
        fetchImpl,
        breaker,
        rateLimitBreakerNeutral: true,
        retry: { sleep, capDelayMs: 1500 },
      }),
    ).resolves.toBe(limited);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
    expect(breaker.getConsecutiveFailures()).toBe(0);
  });

  it.each([2000, 2002])(
    'keeps the original 429 when the retry cannot finish by %i ms',
    async (requestDeadlineMs) => {
      const { breaker } = makeBreaker();
      const signal = new AbortController().signal;
      const limited = new Response('try later', { status: 429, headers: { 'Retry-After': '1' } });
      const sleep = vi.fn(async () => {});
      let now = 750;
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
        now = 1000;
        return limited;
      });
      await expect(
        resilientFetch(
          URL_STR,
          { signal },
          {
            fetchImpl,
            now: () => now,
            breaker,
            rateLimitBreakerNeutral: true,
            requestDeadlineMs,
            retry: { sleep, maxAttempts: 2 },
          },
        ),
      ).resolves.toBe(limited);
      expect(limited.bodyUsed).toBe(false);
      await expect(limited.text()).resolves.toBe('try later');
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(sleep).not.toHaveBeenCalled();
      expect(breaker.getConsecutiveFailures()).toBe(0);
    },
  );

  it('honors the full server delay on a cancellable route retry', async () => {
    const { breaker } = makeBreaker();
    const signal = new AbortController().signal;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResp(429, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(jsonResp(204));
    const sleep = vi.fn(async () => {});
    const response = await resilientFetch(
      URL_STR,
      { signal },
      {
        fetchImpl,
        breaker,
        rateLimitBreakerNeutral: true,
        retry: { sleep, capDelayMs: 1500 },
      },
    );
    expect(response.status).toBe(204);
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('stops waiting and preserves breaker history when a throttle wait times out', async () => {
    vi.useFakeTimers();
    try {
      const { breaker } = makeBreaker();
      breaker.recordFailure();
      const controller = new AbortController();
      const fetchImpl = vi.fn(async () => jsonResp(429, { 'Retry-After': '2' }));
      const result = resilientFetch(
        URL_STR,
        { signal: controller.signal },
        {
          fetchImpl,
          breaker,
          rateLimitBreakerNeutral: true,
        },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);
      const timeout = new DOMException('timeout', 'TimeoutError');
      controller.abort(timeout);
      await vi.advanceTimersByTimeAsync(0);
      expect(await Promise.race([result, Promise.resolve('still waiting')])).toBe(timeout);
      expect(vi.getTimerCount()).toBe(0);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(breaker.getConsecutiveFailures()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a short retry breaker-neutral when the route is still throttled', async () => {
    const { breaker } = makeBreaker();
    breaker.recordFailure();
    const fetchImpl = vi.fn(async () => jsonResp(429, { 'Retry-After': '1' }));
    const sleep = vi.fn(async () => {});
    await expect(
      resilientFetch(URL_STR, undefined, {
        fetchImpl,
        breaker,
        rateLimitBreakerNeutral: true,
        retry: { sleep, maxAttempts: 2 },
      }),
    ).rejects.toBeInstanceOf(ResilientFetchExhaustedError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1000);
    expect(breaker.getConsecutiveFailures()).toBe(1);
  });

  it('429 with Retry-After honored (capped at RETRY_AFTER_CAP_MS)', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n += 1;
      return n === 1 ? jsonResp(429, { 'Retry-After': '1' }) : jsonResp(204);
    });
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep },
    });
    expect(sleep).toHaveBeenCalledWith(1000); // 1s
  });

  it('429 with absurd Retry-After is capped to RETRY_AFTER_CAP_MS', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n += 1;
      return n === 1 ? jsonResp(429, { 'Retry-After': '99999' }) : jsonResp(204);
    });
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep, capDelayMs: 999_999 }, // ensure cap comes from RETRY_AFTER_CAP_MS, not retry config
    });
    expect(sleep).toHaveBeenCalledWith(RETRY_AFTER_CAP_MS);
  });

  it('429 without Retry-After falls back to exponential-backoff delay', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n += 1;
      return n === 1 ? jsonResp(429) : jsonResp(204);
    });
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep, baseDelayMs: 100, capDelayMs: 1000, random: () => 0.5 },
    });
    // attempt 0: full-jitter upper = min(1000, 100*1) = 100; floor(0.5*100) = 50
    expect(sleep).toHaveBeenCalledWith(50);
  });

  it('lets a caller set a stricter Retry-After cap', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n += 1;
      return n === 1 ? jsonResp(429, { 'Retry-After': '60' }) : jsonResp(204);
    });
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep, capDelayMs: 2500, retryAfterCapMs: 2500 },
    });
    expect(sleep).toHaveBeenCalledWith(2500);
  });

  it('401 returned as Response, no retry, breaker not incremented', async () => {
    const fetchImpl = vi.fn(async () => jsonResp(401));
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    const resp = await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep },
    });
    expect(resp.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(breaker.getConsecutiveFailures()).toBe(0);
  });

  it('422 returned as Response, no retry', async () => {
    const fetchImpl = vi.fn(async () => jsonResp(422));
    const { breaker } = makeBreaker();
    const resp = await resilientFetch(URL_STR, undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      breaker,
      retry: { sleep: async () => {} },
    });
    expect(resp.status).toBe(422);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('TimeoutError rethrown immediately, no retry, breaker not incremented', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('aborted', 'TimeoutError');
    });
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    await expect(
      resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep },
      }),
    ).rejects.toThrow(DOMException);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(breaker.getConsecutiveFailures()).toBe(0);
  });

  it('three consecutive 503 throws ResilientFetchExhaustedError; breaker increments by 1', async () => {
    const fetchImpl = vi.fn(async () => jsonResp(503));
    const sleep = vi.fn(async () => {});
    const { breaker } = makeBreaker();
    await expect(
      resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep, maxAttempts: 3 },
      }),
    ).rejects.toBeInstanceOf(ResilientFetchExhaustedError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(breaker.getConsecutiveFailures()).toBe(1);
  });

  it('after three exhausted 503 batches, breaker opens and fails fast', async () => {
    const fetchImpl = vi.fn(async () => jsonResp(503));
    const { breaker } = makeBreaker({ failureThreshold: 3, cooldownMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      await expect(
        resilientFetch(URL_STR, undefined, {
          fetchImpl: fetchImpl as unknown as typeof fetch,
          breaker,
          retry: { sleep: async () => {}, maxAttempts: 3 },
        }),
      ).rejects.toBeInstanceOf(ResilientFetchExhaustedError);
    }
    expect(breaker.getState()).toBe('open');
    // 4th call: breaker open, no fetch invoked.
    const fetchCallsBefore = fetchImpl.mock.calls.length;
    await expect(
      resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 3 },
      }),
    ).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fetchImpl.mock.calls.length).toBe(fetchCallsBefore);
  });

  it('retryable-network error retries, breaker counts only on exhaustion', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const { breaker } = makeBreaker();
    await expect(
      resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 3 },
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(breaker.getConsecutiveFailures()).toBe(1);
  });

  describe('U2: terminal outcomes route through recordNeutral', () => {
    it('401 does not erase prior partial-failure progress on the breaker', async () => {
      const { breaker } = makeBreaker();
      // Pre-seed the breaker with 2 failures (still closed; threshold 3).
      breaker.recordFailure();
      breaker.recordFailure();
      expect(breaker.getConsecutiveFailures()).toBe(2);

      const fetchImpl = vi.fn(async () => jsonResp(401));
      await resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {} },
      });

      // Counter MUST stay at 2 — under the old behaviour recordSuccess
      // would have reset to 0 and the next 5xx batch would have started
      // from scratch instead of tipping over the threshold.
      expect(breaker.getConsecutiveFailures()).toBe(2);
      expect(breaker.getState()).toBe('closed');
    });

    it('TimeoutError does not erase prior partial-failure progress', async () => {
      const { breaker } = makeBreaker();
      breaker.recordFailure();
      breaker.recordFailure();

      const fetchImpl = vi.fn(async () => {
        throw new DOMException('aborted by timeout', 'TimeoutError');
      });
      await expect(
        resilientFetch(URL_STR, undefined, {
          fetchImpl: fetchImpl as unknown as typeof fetch,
          breaker,
          retry: { sleep: async () => {} },
        }),
      ).rejects.toBeInstanceOf(DOMException);

      expect(breaker.getConsecutiveFailures()).toBe(2);
    });

    it('external AbortError is terminal: no retry, breaker untouched', async () => {
      const { breaker } = makeBreaker();
      breaker.recordFailure();

      const fetchImpl = vi.fn(async () => {
        throw new DOMException('aborted by caller', 'AbortError');
      });
      const sleep = vi.fn(async () => {});

      await expect(
        resilientFetch(URL_STR, undefined, {
          fetchImpl: fetchImpl as unknown as typeof fetch,
          breaker,
          retry: { sleep, maxAttempts: 3 },
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      // Counter unchanged — neither incremented (no failure) nor reset
      // (no synthetic success).
      expect(breaker.getConsecutiveFailures()).toBe(1);
    });

    it('interleaved 5xx + 401 + 5xx + 401 + 5xx opens breaker on third real failure', async () => {
      const { breaker } = makeBreaker({ failureThreshold: 3 });
      const sequence = [503, 401, 503, 401, 503];
      let i = 0;
      const fetchImpl = vi.fn(async () => jsonResp(sequence[i++]));

      // Each call uses maxAttempts:1 so each surfaces a single response
      // (5xx → ResilientFetchExhaustedError; 4xx → returned Response).
      const driveOne = () =>
        resilientFetch(URL_STR, undefined, {
          fetchImpl: fetchImpl as unknown as typeof fetch,
          breaker,
          retry: { sleep: async () => {}, maxAttempts: 1 },
        });

      await expect(driveOne()).rejects.toBeInstanceOf(ResilientFetchExhaustedError); // 5xx fail #1
      await driveOne(); // 401 neutral
      await expect(driveOne()).rejects.toBeInstanceOf(ResilientFetchExhaustedError); // 5xx fail #2
      await driveOne(); // 401 neutral
      await expect(driveOne()).rejects.toBeInstanceOf(ResilientFetchExhaustedError); // 5xx fail #3 → opens

      expect(breaker.getState()).toBe('open');
      expect(fetchImpl).toHaveBeenCalledTimes(5);
    });
  });

  describe('half-open single-probe gating (U2)', () => {
    /** Test helper: a fetch mock whose Response is controlled by the test. */
    function deferredFetch(): {
      promise: Promise<Response>;
      resolve: (resp: Response) => void;
      reject: (err: unknown) => void;
    } {
      let resolve!: (resp: Response) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<Response>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    /** Builds a clock-injected breaker pre-opened with cooldown elapsed. */
    function preOpenedBreaker(opts: { cooldownMs: number; halfOpenRetryAfterMs?: number }): {
      breaker: CircuitBreaker;
      advance: (ms: number) => void;
    } {
      let t = 1_700_000_000_000;
      const breaker = new CircuitBreaker({
        failureThreshold: 1,
        cooldownMs: opts.cooldownMs,
        halfOpenRetryAfterMs: opts.halfOpenRetryAfterMs ?? 1_000,
        key: 'test',
        now: () => t,
      });
      breaker.recordFailure();
      t += opts.cooldownMs + 1; // cooldown elapsed
      return { breaker, advance: (ms) => (t += ms) };
    }

    it('releases a half-open origin probe without waiting on a throttled route', async () => {
      const { breaker } = preOpenedBreaker({ cooldownMs: 10 });
      const limited = new Response('graph busy', { status: 429, headers: { 'Retry-After': '20' } });
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(limited)
        .mockResolvedValueOnce(jsonResp(204));
      const sleep = vi.fn(async () => {});
      const response = await resilientFetch(
        URL_STR,
        { signal: new AbortController().signal },
        { breaker, fetchImpl, rateLimitBreakerNeutral: true, retry: { sleep } },
      );
      expect(response).toBe(limited);
      expect(sleep).not.toHaveBeenCalled();
      expect(breaker.getState()).toBe('half-open');
      expect(breaker.isProbeInFlight()).toBe(false);
      expect(breaker.getConsecutiveFailures()).toBe(1);
      const next = await resilientFetch(URL_STR + '/health', undefined, { breaker, fetchImpl });
      expect(next.status).toBe(204);
      expect(breaker.getState()).toBe('closed');
    });

    it('happy: 3 concurrent calls — exactly 1 hits fetch, others throw CircuitOpenError', async () => {
      const { breaker } = preOpenedBreaker({ cooldownMs: 10 });
      const deferred = deferredFetch();
      const fetchImpl = vi.fn(() => deferred.promise);

      // Synchronous portion of each `resilientFetch` runs eagerly up to
      // the first await, so by the time r2/r3 are constructed the probe
      // permit is already consumed by r1 and they reject synchronously.
      const r1 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });
      const r2 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });
      const r3 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });

      // Resolve the probe with 200; r1 should now settle.
      deferred.resolve(new Response(null, { status: 200 }));

      const results = await Promise.allSettled([r1, r2, r3]);

      expect(results[0].status).toBe('fulfilled');
      if (results[0].status === 'fulfilled') {
        expect(results[0].value.status).toBe(200);
      }
      expect(results[1].status).toBe('rejected');
      if (results[1].status === 'rejected') {
        expect(results[1].reason).toBeInstanceOf(CircuitOpenError);
      }
      expect(results[2].status).toBe('rejected');
      if (results[2].status === 'rejected') {
        expect(results[2].reason).toBeInstanceOf(CircuitOpenError);
      }

      // Only ONE underlying fetch was invoked.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // Breaker closed after the probe's success.
      expect(breaker.getState()).toBe('closed');
    });

    it('error: probe gets 503 — exhausted error; subsequent caller sees fresh full cooldown', async () => {
      const { breaker } = preOpenedBreaker({ cooldownMs: 10_000, halfOpenRetryAfterMs: 1_000 });
      const deferred = deferredFetch();
      const fetchImpl = vi.fn(() => deferred.promise);

      const r1 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });
      const r2 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });
      const r3 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });

      // Probe fails with 503 → exhausted (maxAttempts: 1) → recordFailure → reopen.
      deferred.resolve(new Response(null, { status: 503 }));

      const results = await Promise.allSettled([r1, r2, r3]);

      expect(results[0].status).toBe('rejected');
      if (results[0].status === 'rejected') {
        expect(results[0].reason).toBeInstanceOf(ResilientFetchExhaustedError);
      }
      expect(results[1].status).toBe('rejected');
      if (results[1].status === 'rejected') {
        expect(results[1].reason).toBeInstanceOf(CircuitOpenError);
        // Blocked-while-half-open used the halfOpenRetryAfterMs default.
        expect((results[1].reason as CircuitOpenError).retryAfterMs).toBe(1_000);
      }

      // Breaker has re-opened with a fresh openedAt.
      expect(breaker.getState()).toBe('open');

      // r4: should see the fresh full cooldown, NOT the probe-in-flight 1000ms.
      let r4Caught: CircuitOpenError | null = null;
      try {
        await resilientFetch(URL_STR, undefined, {
          fetchImpl: fetchImpl as unknown as typeof fetch,
          breaker,
          retry: { sleep: async () => {}, maxAttempts: 1 },
        });
      } catch (err) {
        r4Caught = err as CircuitOpenError;
      }
      expect(r4Caught).toBeInstanceOf(CircuitOpenError);
      expect(r4Caught?.retryAfterMs).toBe(10_000);
    });

    it('cancellation: probe AbortError releases permit; next caller becomes new probe', async () => {
      const { breaker } = preOpenedBreaker({ cooldownMs: 10_000 });
      const deferred1 = deferredFetch();
      const deferred2 = deferredFetch();
      let callIdx = 0;
      const fetchImpl = vi.fn(() => (callIdx++ === 0 ? deferred1.promise : deferred2.promise));

      // r1 admitted as the probe; r2 blocked while r1 still in flight.
      const r1 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });
      const r2 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });
      await expect(r2).rejects.toBeInstanceOf(CircuitOpenError);

      // Cancel the probe — `AbortError` routes through terminal-network →
      // `recordNeutral` → permit released, state stays half-open.
      deferred1.reject(new DOMException('aborted by caller', 'AbortError'));
      await expect(r1).rejects.toMatchObject({ name: 'AbortError' });

      expect(breaker.isProbeInFlight()).toBe(false);
      expect(breaker.getState()).toBe('half-open');

      // r3: now succeeds and becomes the new probe.
      const r3 = resilientFetch(URL_STR, undefined, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        breaker,
        retry: { sleep: async () => {}, maxAttempts: 1 },
      });
      deferred2.resolve(new Response(null, { status: 200 }));
      const r3Resp = await r3;
      expect(r3Resp.status).toBe(200);
      expect(breaker.getState()).toBe('closed');
      // Two fetches total: the cancelled probe + the recovery probe.
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });
});
