/**
 * Method-aware retry budget + timeout-as-TimeoutError verification for
 * backend-client's `fetchWithTimeout`.
 *
 * Closes review findings on PR #1448:
 *   - Non-idempotent POST/DELETE must NOT be retried by default —
 *     a 5xx on `startAnalyze` could otherwise start a duplicate job.
 *   - Timer-fired timeout must surface as `DOMException(name='TimeoutError')`,
 *     not `AbortError`, so resilientFetch routes it through the
 *     terminal-network branch (no retry, no breaker hit).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBreaker } from 'gitnexus-shared';
import { __resetBreakerRegistry__ } from 'gitnexus-shared/test-helpers';
import {
  connectToServer,
  deleteRepo,
  fetchGraph,
  getBackendUrl,
  probeBackendStatus,
  fetchRepos,
  runQuery,
  search,
  setBackendUrl,
  startAnalyze,
} from '../../src/services/backend-client';

const BASE = 'http://localhost:4747';

describe('backend-client retry budget (method-aware)', () => {
  beforeEach(() => {
    __resetBreakerRegistry__();
    setBackendUrl(BASE);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    [0, 3],
    [0, 2],
    [1100, 1],
  ])(
    'preserves a health throttle after %i ms if a %i s wait exhausts the probe',
    async (lag, seconds) => {
      vi.useFakeTimers();
      const response = Promise.withResolvers<Response>();
      const request = vi.fn<typeof fetch>().mockReturnValue(response.promise);
      vi.stubGlobal('fetch', request);
      const settled = vi.fn();
      const result = probeBackendStatus().then(settled);
      await vi.advanceTimersByTimeAsync(lag);
      const throttle = new Response('busy', {
        status: 429,
        headers: { 'Retry-After': String(seconds) },
      });
      response.resolve(throttle);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledWith('unreachable');
      expect(request).toHaveBeenCalledTimes(1);
      expect(throttle.bodyUsed).toBe(false);
      await result;
    },
  );

  it.each(['repo', 'graph'])(
    'restores the working backend after a failed %s request',
    async (stage) => {
      const request = vi.fn<typeof fetch>();
      if (stage === 'graph')
        request.mockResolvedValueOnce(Response.json({ name: 'app', path: '/app' }));
      request
        .mockResolvedValueOnce(
          Response.json(
            { error: 'limited' },
            {
              status: 429,
              headers: { 'Retry-After': '45' },
            },
          ),
        )
        .mockResolvedValueOnce(Response.json([]));
      vi.stubGlobal('fetch', request);
      await expect(connectToServer('http://other.test')).rejects.toMatchObject({ status: 429 });
      await fetchRepos();
      expect(request.mock.calls.at(-1)?.[0]).toBe(BASE + '/api/repos');
    },
  );

  it('does not roll back a newer connection when an older attempt fails late', async () => {
    const first = Promise.withResolvers<Response>();
    const request = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(Response.json({ name: 'app', path: '/app' }))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', request);
    const pending = connectToServer('http://other.test');
    await connectToServer('http://other.test', undefined, undefined, 'app', { skipGraph: true });
    first.resolve(Response.json({ error: 'missing' }, { status: 404 }));
    await expect(pending).rejects.toMatchObject({ status: 404 });
    await fetchRepos();
    expect(request.mock.calls.at(-1)?.[0]).toBe('http://other.test/api/repos');
  });

  it('keeps the working server when overlapping metadata and graph requests both fail', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<Response>();
    const request = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(Response.json({ name: 'app', path: '/app' }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '45' } }))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', request);
    const pending = connectToServer('http://other.test');
    const reconnect = connectToServer(BASE);
    first.resolve(new Response(null, { status: 404 }));
    await expect(pending).rejects.toMatchObject({ status: 404 });
    await expect(reconnect).rejects.toMatchObject({ status: 429, retryAfterMs: 45_000 });
    await fetchRepos();
    expect(request.mock.calls.at(-1)?.[0]).toBe(BASE + '/api/repos');
  });

  it.each([true, false])(
    'keeps both stages on their server when a later connection succeeds=%s',
    async (succeeds) => {
      const first = Promise.withResolvers<Response>();
      const second = Promise.withResolvers<Response>();
      const request = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValueOnce(Response.json({ nodes: [], relationships: [] }))
        .mockResolvedValueOnce(Response.json([]));
      vi.stubGlobal('fetch', request);
      const pending = connectToServer('http://first.test');
      const later = connectToServer('http://second.test', undefined, undefined, 'app', {
        skipGraph: true,
      });
      first.resolve(Response.json({ name: 'app', path: '/app' }));
      await pending;
      expect(request.mock.calls[2][0]).toBe('http://first.test/api/graph?stream=true');
      if (succeeds) {
        second.resolve(Response.json({ name: 'app', path: '/app' }));
        await later;
      } else {
        second.resolve(new Response(null, { status: 404 }));
        await expect(later).rejects.toMatchObject({ status: 404 });
      }
      await fetchRepos();
      expect(request.mock.calls.at(-1)?.[0]).toBe(
        succeeds ? 'http://second.test/api/repos' : 'http://first.test/api/repos',
      );
    },
  );

  it('keeps the newer success when the first graph completes last', async () => {
    const first = Promise.withResolvers<Response>();
    const downloading = Promise.withResolvers<void>();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ name: 'first', path: '/first' }))
      .mockImplementationOnce(() => {
        downloading.resolve();
        return first.promise;
      })
      .mockResolvedValueOnce(Response.json({ name: 'second', path: '/second' }))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', request);
    const pending = connectToServer('http://first.test');
    await downloading.promise;
    await connectToServer('http://second.test', undefined, undefined, 'app', { skipGraph: true });
    first.resolve(Response.json({ nodes: [], relationships: [] }));
    await pending;
    await fetchRepos();
    expect(request.mock.calls.at(-1)?.[0]).toBe('http://second.test/api/repos');
  });

  it.each([
    ['json', true],
    ['ndjson', true],
    ['json', false],
    ['ndjson', false],
  ] as const)(
    'only retries a %s graph if a newer selection has not succeeded (success=%s)',
    async (format, succeeds) => {
      vi.useFakeTimers();
      try {
        const base = 'https://overlap-' + format + '-' + succeeds + '.test';
        const next = Promise.withResolvers<Response>();
        const recovered = () =>
          format === 'json'
            ? Response.json({ nodes: [{ id: 'n' }], relationships: [] })
            : new Response('{"type":"node","data":{"id":"n"}}\n', {
                headers: { 'Content-Type': 'application/x-ndjson' },
              });
        const request = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(Response.json({ name: 'first', stats: { nodes: 1 } }))
          .mockResolvedValueOnce(
            new Response(null, { status: 429, headers: { 'Retry-After': '2' } }),
          )
          .mockReturnValueOnce(next.promise)
          .mockImplementation(async () => recovered());
        vi.stubGlobal('fetch', request);
        const first = connectToServer(base, undefined, undefined, 'first');
        await vi.advanceTimersByTimeAsync(1_999);
        expect(request).toHaveBeenCalledTimes(2);
        const later = connectToServer(base, undefined, undefined, 'second', { skipGraph: true });
        next.resolve(
          succeeds ? Response.json({ name: 'second' }) : new Response(null, { status: 404 }),
        );
        if (succeeds) {
          await expect(later).resolves.toMatchObject({ graphSkipped: true });
          await expect(fetchGraph('second')).rejects.toMatchObject({ retryAfterMs: 1 });
        } else {
          await expect(later).rejects.toMatchObject({ status: 404 });
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(request).toHaveBeenCalledTimes(succeeds ? 3 : 4);
        if (succeeds) {
          await expect(first).resolves.toMatchObject({ superseded: true });
          await expect(fetchGraph('second')).resolves.toMatchObject({ nodes: [{ id: 'n' }] });
        } else {
          await expect(first).resolves.toMatchObject({ superseded: false, nodes: [{ id: 'n' }] });
        }
        expect(request.mock.calls[3][0]).toContain('repo=' + (succeeds ? 'second' : 'first'));
        expect(getBreaker('web-backend:' + base).getConsecutiveFailures()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    'retires a standalone graph retry only on a successful selection (success=%s)',
    async (success) => {
      vi.useFakeTimers();
      try {
        const base = 'https://standalone-' + success + '.test';
        setBackendUrl(base);
        const request = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(null, { status: 429, headers: { 'Retry-After': '2' } }),
          )
          .mockResolvedValueOnce(
            success ? Response.json({ name: 'next' }) : new Response(null, { status: 404 }),
          )
          .mockResolvedValueOnce(Response.json({ nodes: [], relationships: [] }));
        vi.stubGlobal('fetch', request);
        const first = fetchGraph('first').catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(request).toHaveBeenCalledOnce();
        const replacement = connectToServer('https://next.test', undefined, undefined, 'next', {
          skipGraph: true,
        });
        if (success) await replacement;
        else await expect(replacement).rejects.toMatchObject({ status: 404 });
        await vi.advanceTimersByTimeAsync(1);
        expect(request).toHaveBeenCalledTimes(success ? 2 : 3);
        expect(await first).toMatchObject(
          success ? { message: expect.stringMatching(/abort/i) } : { nodes: [] },
        );
        expect(getBreaker('web-backend:' + base).getConsecutiveFailures()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('keeps a caller cancellation on the last metadata attempt breaker-neutral', async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const reason = new Error('cancelled');
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockImplementationOnce(async (_, init) => {
          caller.abort(reason);
          throw init?.signal?.reason;
        });
      vi.stubGlobal('fetch', request);
      const result = connectToServer(BASE, undefined, caller.signal).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await result).toBe(reason);
      expect(request).toHaveBeenCalledTimes(2);
      expect(getBreaker('web-backend:' + BASE).getConsecutiveFailures()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['request', 'backoff', 'timeout', 'success'] as const)(
    'keeps metadata cancellable and releases listeners without AbortSignal.any during %s',
    async (stage) => {
      vi.useFakeTimers();
      try {
        const caller = new AbortController();
        const timer = new AbortController();
        const timeout = vi.fn(() => timer.signal);
        vi.stubGlobal('AbortSignal', { timeout });
        const add = vi.spyOn(caller.signal, 'addEventListener');
        const remove = vi.spyOn(caller.signal, 'removeEventListener');
        const request = vi.fn<typeof fetch>(async (_, init) => {
          if (stage === 'backoff')
            return new Response(null, { status: 429, headers: { 'Retry-After': '20' } });
          if (stage === 'success') return Response.json({ name: 'app' });
          const signal = init?.signal;
          if (!signal) throw new Error('Missing metadata signal');
          return new Promise<Response>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });
        vi.stubGlobal('fetch', request);
        const settled = vi.fn();
        void connectToServer(BASE, undefined, caller.signal, 'app', {
          awaitAnalysis: true,
          skipGraph: true,
        }).then(settled, settled);
        await vi.advanceTimersByTimeAsync(10);
        expect(timeout).toHaveBeenCalledWith(300_000);
        if (stage === 'timeout') timer.abort(new DOMException('expired', 'TimeoutError'));
        else if (stage !== 'success') caller.abort();
        await vi.advanceTimersByTimeAsync(0);
        const expected =
          stage === 'success'
            ? { graphSkipped: true }
            : stage === 'timeout'
              ? { code: 'timeout' }
              : { name: 'AbortError' };
        expect(settled).toHaveBeenCalledWith(expect.objectContaining(expected));
        expect(add).toHaveBeenCalledOnce();
        expect(
          remove.mock.calls.some(
            ([event, listener]) => event === 'abort' && listener === add.mock.calls[0][1],
          ),
        ).toBe(true);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(request).toHaveBeenCalledOnce();
        expect(getBreaker('web-backend:' + BASE).getConsecutiveFailures()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('cancels a candidate graph retry when the active server is explicitly reselected', async () => {
    vi.useFakeTimers();
    try {
      const candidate = 'https://candidate.test';
      const graph = { nodes: [], relationships: [] };
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ name: 'other' }))
        .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
        .mockImplementation(async () => Response.json(graph));
      vi.stubGlobal('fetch', request);
      const pending = connectToServer(candidate).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(request).toHaveBeenCalledTimes(2);
      setBackendUrl(BASE + '/');
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      expect(await pending).toMatchObject({ message: expect.stringMatching(/abort/i) });
      expect(getBackendUrl()).toBe(BASE);
      setBackendUrl(candidate);
      await expect(fetchGraph()).resolves.toEqual(graph);
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, undefined])(
    'keeps metadata-only connections working without AbortSignal.any (skipGraph=%s)',
    async (skipGraph) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ name: 'app', path: '/app', stats: { nodes: 100_000 } }),
        );
      vi.stubGlobal('fetch', request);
      vi.stubGlobal('AbortSignal', { timeout: AbortSignal.timeout.bind(AbortSignal) });
      const signal = skipGraph ? undefined : new AbortController().signal;
      await expect(
        connectToServer(BASE, undefined, signal, 'app', { skipGraph }),
      ).resolves.toMatchObject({
        graphSkipped: true,
        repoInfo: { name: 'app' },
      });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('recovers after overflowing Retry-After values without persisting an invalid deadline', async () => {
    vi.useFakeTimers();
    try {
      const server = 'https://overflow.test';
      setBackendUrl(server);
      const limited = (digits: number) =>
        new Response(null, { status: 429, headers: { 'Retry-After': '9'.repeat(digits) } });
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(limited(310))
        .mockResolvedValueOnce(limited(306))
        .mockResolvedValueOnce(Response.json({ nodes: [], relationships: [] }));
      vi.stubGlobal('fetch', request);
      const pending = fetchGraph().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await pending).toMatchObject({ status: 429, retryAfterMs: undefined });
      setBackendUrl(BASE);
      setBackendUrl(server);
      await expect(fetchGraph()).resolves.toMatchObject({ nodes: [] });
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a late graph 429 and its deadline when the transport ignores cancellation', async () => {
    vi.useFakeTimers();
    try {
      const base = 'https://late-graph.test';
      const graph = Promise.withResolvers<Response>();
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ name: 'first' }))
        .mockReturnValueOnce(graph.promise)
        .mockResolvedValueOnce(Response.json({ name: 'second' }));
      vi.stubGlobal('fetch', request);
      const first = connectToServer(base, undefined, undefined, 'first');
      await vi.advanceTimersByTimeAsync(0);
      await connectToServer(base, undefined, undefined, 'second', { skipGraph: true });
      graph.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '45' } }));
      await expect(first).rejects.toMatchObject({ status: 429, retryAfterMs: 45_000 });
      await vi.advanceTimersByTimeAsync(44_999);
      await expect(fetchGraph('second')).rejects.toMatchObject({ retryAfterMs: 1 });
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['before', 'validating', 'backoff', 'late response', 'before graph'])(
    'cancels metadata during %s without choosing the server or downloading its graph',
    async (stage) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const metadata = Promise.withResolvers<Response>();
      const request = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(metadata.promise)
        .mockResolvedValueOnce(Response.json({ name: 'other', path: '/other' }));
      vi.stubGlobal('fetch', request);
      try {
        if (stage === 'before') controller.abort();
        const progress: string[] = [];
        const pending = connectToServer(
          'http://other.test',
          (phase) => {
            progress.push(phase);
            if (stage === 'validating' || (stage === 'before graph' && phase === 'downloading'))
              controller.abort();
          },
          controller.signal,
          'other',
          { awaitAnalysis: true, skipGraph: stage !== 'before graph' },
        );
        const result = pending.catch((error: unknown) => error);
        if (stage === 'backoff') {
          metadata.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '20' } }));
          await vi.advanceTimersByTimeAsync(0);
          expect(request).toHaveBeenCalledOnce();
        }
        if (stage !== 'before graph') controller.abort();
        metadata.resolve(Response.json({ name: 'other', path: '/other' }));
        const settled = vi.fn();
        void result.then(settled);
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
        await vi.advanceTimersByTimeAsync(20_000);
        expect(request).toHaveBeenCalledTimes(stage === 'before' || stage === 'validating' ? 0 : 1);
        expect(progress.includes('downloading')).toBe(stage === 'before graph');
        expect(getBackendUrl()).toBe(BASE);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['connection', 'explicit selection', 'without AbortSignal.any'])(
    'stops a superseded metadata-only retry (%s)',
    async (selection) => {
      vi.useFakeTimers();
      try {
        if (selection === 'without AbortSignal.any') {
          vi.stubGlobal('AbortSignal', { timeout: AbortSignal.timeout.bind(AbortSignal) });
        }
        const first = 'https://first.test';
        const second = 'https://second.test';
        const request = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(null, { status: 429, headers: { 'Retry-After': '20' } }),
          )
          .mockImplementation(async () => Response.json({ name: 'app', path: '/app' }));
        vi.stubGlobal('fetch', request);
        const pending = connectToServer(first, undefined, undefined, 'app', {
          awaitAnalysis: true,
          skipGraph: true,
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(19_999);
        expect(request).toHaveBeenCalledOnce();
        if (selection === 'explicit selection') setBackendUrl(second);
        else await connectToServer(second, undefined, undefined, 'app', { skipGraph: true });
        await vi.advanceTimersByTimeAsync(1);
        expect(request.mock.calls.filter(([url]) => String(url).startsWith(first))).toHaveLength(1);
        expect(await pending).toMatchObject({ message: expect.stringMatching(/abort/i) });
        expect(getBackendUrl()).toBe(second);
        expect(getBreaker('web-backend:' + first).getConsecutiveFailures()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ['HTTP-date', 375, 625],
    ['HTTP-date', 2_000, 0],
    ['seconds', 375, 625],
    ['seconds', 2_000, 0],
  ] as const)(
    'reports the remaining Retry-After after parsing a 429 body (%s, %ims)',
    async (format, lag, remaining) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        const header = format === 'seconds' ? '1' : new Date(Date.now() + 1_000).toUTCString();
        const response = new Response(null, { status: 429, headers: { 'Retry-After': header } });
        vi.spyOn(response, 'json').mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve({ error: 'Busy' }), lag)),
        );
        const request = vi.fn<typeof fetch>().mockResolvedValue(response);
        vi.stubGlobal('fetch', request);
        const observe = vi.fn();
        const result = runQuery('RETURN 42', 'app', observe).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(observe).toHaveBeenCalledWith(1_000);
        await vi.advanceTimersByTimeAsync(lag);
        expect(await result).toMatchObject({
          code: 'rate_limited',
          status: 429,
          message: 'Busy',
          retryAfterMs: remaining,
        });
        expect(observe).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([429, 503])('releases the unread %i metadata body before retrying', async (status) => {
    vi.useFakeTimers();
    const cleanup = Promise.withResolvers<void>();
    try {
      const timer = new AbortController();
      vi.stubGlobal('AbortSignal', { timeout: () => timer.signal });
      const cancel = vi.fn(() => cleanup.promise);
      const first = new Response(new ReadableStream({ cancel }), {
        status,
        headers: { 'Retry-After': '1' },
      });
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(Response.json({ name: 'app' }));
      vi.stubGlobal('fetch', request);
      const pending = connectToServer(BASE, undefined, undefined, 'app', { skipGraph: true });
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(cancel).toHaveBeenCalledOnce();
      if (status === 429) {
        await vi.advanceTimersByTimeAsync(999);
        expect(request).toHaveBeenCalledOnce();
      }
      await vi.advanceTimersByTimeAsync(status === 429 ? 1 : 250);
      expect(request).toHaveBeenCalledTimes(2);
      await expect(pending).resolves.toMatchObject({ graphSkipped: true });
      timer.abort();
      expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      cleanup.resolve();
      vi.useRealTimers();
    }
  });

  it('allows a live metadata retry at the full Retry-After deadline', async () => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { 'Retry-After': '20' } }),
        )
        .mockResolvedValueOnce(Response.json({ name: 'other', path: '/other' }));
      vi.stubGlobal('fetch', request);
      const pending = connectToServer(
        'http://other.test',
        undefined,
        new AbortController().signal,
        'other',
        { awaitAnalysis: true, skipGraph: true },
      );
      await vi.advanceTimersByTimeAsync(19_999);
      expect(request).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({ graphSkipped: true });
      expect(request).toHaveBeenCalledTimes(2);
      expect(getBackendUrl()).toBe('http://other.test');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the candidate server’s breaker without redirecting the active server', async () => {
    const breaker = getBreaker('web-backend:http://other.test');
    for (let n = 0; n < 3; n++) breaker.recordFailure();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', request);
    await expect(connectToServer('http://other.test')).rejects.toMatchObject({ code: 'network' });
    await fetchRepos();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toBe(BASE + '/api/repos');
  });

  it('GET retries once on transient 503 (idempotent verb)', async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n += 1;
      if (n === 1) return new Response('boom', { status: 503 });
      return new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const repos = await fetchRepos();
    expect(repos).toEqual([]);
    // 1 retry budget on idempotent GET → 2 total fetch calls.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2])(
    'retries a transient repo-list 429 only after its full %is delay',
    async (seconds) => {
      vi.useFakeTimers();
      try {
        const request = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } }),
          )
          .mockResolvedValueOnce(Response.json([]));
        vi.stubGlobal('fetch', request);
        const result = fetchRepos().catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
        expect(request).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(await result).toEqual([]);
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('does not wait if the first response used up the time for a full retry', async () => {
    vi.useFakeTimers();
    try {
      const first = Promise.withResolvers<Response>();
      const request = vi.fn<typeof fetch>().mockReturnValueOnce(first.promise);
      vi.stubGlobal('fetch', request);
      const result = fetchRepos().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(29_000);
      first.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({
        code: 'rate_limited',
        retryAfterMs: 2_000,
      });
      expect(request).toHaveBeenCalledOnce();
      expect(getBreaker(`web-backend:${BASE}`).getConsecutiveFailures()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a graph 429 immediately without retrying at the shared 30s cap', async () => {
    const server = 'http://long.test';
    setBackendUrl(server);
    vi.useFakeTimers();
    try {
      const request = vi.fn<typeof fetch>(async () =>
        Response.json(
          { error: 'Too many requests' },
          {
            status: 429,
            headers: { 'Retry-After': '45' },
          },
        ),
      );
      vi.stubGlobal('fetch', request);
      const result = fetchGraph('repo-a').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({
        status: 429,
        code: 'rate_limited',
        retryAfterMs: 45_000,
      });
      await vi.advanceTimersByTimeAsync(44_999);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0][0]).toContain('stream=true');
      expect(getBreaker(`web-backend:${server}`).getConsecutiveFailures()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares graph backoff across repos without blocking metadata, chat queries or another server', async () => {
    vi.useFakeTimers();
    try {
      const server = 'http://graph.test';
      setBackendUrl(server);
      const graph = { nodes: [], relationships: [] };
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
        .mockResolvedValueOnce(Response.json({ name: 'large', stats: { nodes: 100_000 } }))
        .mockResolvedValueOnce(Response.json({ result: [{ answer: 42 }] }))
        .mockResolvedValueOnce(Response.json(graph));
      vi.stubGlobal('fetch', request);
      const controller = new AbortController();
      const first = expect(fetchGraph('first', { signal: controller.signal })).rejects.toThrow(
        /abort/i,
      );
      await vi.advanceTimersByTimeAsync(500);
      controller.abort();
      await first;
      await expect(connectToServer(server, undefined, undefined, 'large')).resolves.toMatchObject({
        graphSkipped: true,
      });
      await expect(runQuery('RETURN 42 AS answer', 'large')).resolves.toEqual([{ answer: 42 }]);
      expect(request.mock.calls[2][0]).toBe(server + '/api/query');
      setBackendUrl('http://unlimited.test');
      await expect(fetchGraph('other')).resolves.toEqual(graph);
      setBackendUrl(server);
      await expect(fetchGraph('second')).rejects.toMatchObject({
        code: 'rate_limited',
        retryAfterMs: 1_500,
      });
      expect(request).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still retries a transient graph 503', async () => {
    setBackendUrl('http://transient.test');
    const graph = { nodes: [], relationships: [] };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(graph));
    vi.stubGlobal('fetch', request);
    await expect(fetchGraph('repo-a')).resolves.toEqual(graph);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('POST does NOT retry on 503 by default (non-idempotent verb)', async () => {
    const fetchMock = vi.fn(async () => new Response('boom', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(startAnalyze({ path: '/tmp/repo' })).rejects.toBeTruthy();
    // Single attempt — never duplicates a job-start POST.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('switching backend URL after a circuit opens reaches a fresh breaker (U3)', async () => {
    // Pre-open the breaker for host-A by directly recording 3 failures.
    setBackendUrl('http://host-a.test:4747');
    const aKey = 'web-backend:http://host-a.test:4747';
    const breakerA = getBreaker(aKey);
    breakerA.recordFailure();
    breakerA.recordFailure();
    breakerA.recordFailure();
    expect(breakerA.getState()).toBe('open');

    // Switch to host-B and make a request — must succeed against the
    // new origin without tripping the host-A circuit. Under the old
    // single-key behaviour the call would throw CircuitOpenError.
    setBackendUrl('http://host-b.test:4747');
    const fetchMock = vi.fn(
      async () =>
        new Response('[]', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const repos = await fetchRepos();
    expect(repos).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Host-A's breaker is still open in cooldown.
    expect(breakerA.getState()).toBe('open');
    // Host-B has its own (fresh) breaker.
    const bKey = 'web-backend:http://host-b.test:4747';
    expect(getBreaker(bKey).getState()).toBe('closed');
    expect(getBreaker(bKey).getConsecutiveFailures()).toBe(0);
  });

  it('route-level 429s do not open the shared backend circuit breaker (#4612)', async () => {
    // Three throttled POSTs to /api/search (its 60 rpm budget exhausted)
    // on a healthy server: each surfaces as rate_limited, none counts as
    // an origin failure, and an unrelated request still goes through.
    let n = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      n += 1;
      if (n <= 3) {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
        });
      }
      return new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    for (let i = 0; i < 3; i++) {
      await expect(search('needle')).rejects.toMatchObject({
        status: 429,
        code: 'rate_limited',
      });
    }
    // The throttled calls really were the rate-limited search route.
    for (const call of fetchMock.mock.calls.slice(0, 3)) {
      expect(String(call[0])).toContain('/api/search');
    }
    expect(getBreaker(`web-backend:${BASE}`).getConsecutiveFailures()).toBe(0);
    expect(getBreaker(`web-backend:${BASE}`).getState()).toBe('closed');

    await expect(fetchRepos()).resolves.toEqual([]);
  });

  it('maps an origin-blocked 403 to BackendError code "origin_blocked"', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: 'This endpoint is restricted to same-host origins',
            code: 'origin_not_allowed',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(deleteRepo('my-repo')).rejects.toMatchObject({
      status: 403,
      code: 'origin_blocked',
    });
    // 403 is a terminal client error — never retried.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('maps a generic 403 (no recognized code) to BackendError code "client" (back-compat)', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(deleteRepo('my-repo')).rejects.toMatchObject({ status: 403, code: 'client' });
  });

  it('breaker not incremented when timeout fires (TimeoutError, not AbortError)', async () => {
    // Reject directly with a TimeoutError DOMException, mimicking what
    // `fetch` produces when its `AbortSignal.timeout()`-wired signal
    // fires. The real-fetch path goes signal.reason → reject(reason);
    // we shortcut that here so the test doesn't have to wait the
    // 30-second default timeout.
    const fetchMock = vi.fn(async () => {
      throw new DOMException('aborted by timeout', 'TimeoutError');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchRepos()).rejects.toMatchObject({ code: 'timeout' });

    // The breaker must not have been penalized for a local timeout.
    expect(getBreaker(`web-backend:${BASE}`).getConsecutiveFailures()).toBe(0);
    // Timeout is terminal — no retry attempted.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
