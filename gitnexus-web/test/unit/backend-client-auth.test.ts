/**
 * Deploy access token plumbing in backend-client.
 *
 * The public edge (`docker-server.mjs`) gates every `/api/*` request behind
 * `Authorization: Bearer <token>` and answers 401 with `{ code: 'unauthorized' }`
 * otherwise. These tests pin the three things that make the browser half work:
 * the header reaches every request path, an absent token sends no header at all,
 * and the token never lands anywhere but sessionStorage.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetBreakerRegistry__ } from 'gitnexus-shared/test-helpers';
import {
  BackendError,
  fetchRepos,
  getAuthToken,
  probeBackendStatus,
  probeQueryService,
  runQuery,
  setAuthToken,
  setBackendUrl,
  streamSSE,
} from '../../src/services/backend-client';
import { AUTH_TOKEN_STORAGE_KEY } from '../../src/config/ui-constants';

const BASE = 'http://localhost:4747';
const TOKEN = 'deploy-token-abc123';

/** Headers of the nth fetch call, normalized to a `Headers` instance. */
const headersOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0): Headers =>
  new Headers((fetchMock.mock.calls[call]?.[1] as RequestInit | undefined)?.headers);

const jsonOk = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

describe('backend-client access token', () => {
  beforeEach(() => {
    __resetBreakerRegistry__();
    setBackendUrl(BASE);
    setAuthToken('');
  });

  afterEach(() => {
    setAuthToken('');
    vi.unstubAllGlobals();
  });

  it('sends Authorization: Bearer <token> when a token is set', async () => {
    const fetchMock = vi.fn(async () => jsonOk([]));
    vi.stubGlobal('fetch', fetchMock);
    setAuthToken(TOKEN);

    await fetchRepos();

    expect(headersOf(fetchMock).get('Authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('sends no Authorization header at all when no token is set', async () => {
    const fetchMock = vi.fn(async () => jsonOk([]));
    vi.stubGlobal('fetch', fetchMock);

    await fetchRepos();

    // Absent, not empty — an empty credential is malformed, not missing.
    expect(headersOf(fetchMock).has('Authorization')).toBe(false);
  });

  it('trims the token and treats a whitespace-only token as absent', async () => {
    const fetchMock = vi.fn(async () => jsonOk([]));
    vi.stubGlobal('fetch', fetchMock);

    setAuthToken(`  ${TOKEN}  `);
    await fetchRepos();
    expect(headersOf(fetchMock).get('Authorization')).toBe(`Bearer ${TOKEN}`);

    setAuthToken('   ');
    await fetchRepos();
    expect(headersOf(fetchMock, 1).has('Authorization')).toBe(false);
  });

  it("preserves a caller's own headers alongside Authorization", async () => {
    const fetchMock = vi.fn(async () => jsonOk({ result: [] }));
    vi.stubGlobal('fetch', fetchMock);
    setAuthToken(TOKEN);

    // runQuery passes `Content-Type: application/json` of its own — the
    // `Headers` merge has to keep both, which an object spread would not.
    await runQuery('MATCH (n) RETURN n');

    const headers = headersOf(fetchMock);
    expect(headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('surfaces a 401 with code "unauthorized" as BackendError.code === "unauthorized"', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'unauthorized', code: 'unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' },
          }),
      ),
    );

    const error = await fetchRepos().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).code).toBe('unauthorized');
    expect((error as BackendError).status).toBe(401);
  });

  it('keeps a 401 without the discriminator as a generic client error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 401 })),
    );

    const error = await fetchRepos().catch((e: unknown) => e);
    expect((error as BackendError).code).toBe('client');
  });

  it('stores the token in sessionStorage and never in localStorage', () => {
    setAuthToken(TOKEN);

    expect(sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBe(TOKEN);
    expect(localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBeNull();
    expect(getAuthToken()).toBe(TOKEN);

    setAuthToken('');
    expect(sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBeNull();
    expect(getAuthToken()).toBe('');
  });

  describe('probeQueryService', () => {
    it('runs a trivial query against the repo and reports success', async () => {
      const fetchMock = vi.fn(async () => jsonOk({ result: [] }));
      vi.stubGlobal('fetch', fetchMock);

      await expect(probeQueryService('repo-a')).resolves.toEqual({ status: 'ready' });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`${BASE}/api/query`);
      expect(JSON.parse(String(init.body))).toEqual({ cypher: 'RETURN 1', repo: 'repo-a' });
    });

    it('reports a live server that cannot query the repo as unavailable', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"error":"Repository not found"}', { status: 404 })),
      );

      await expect(probeQueryService('missing')).resolves.toEqual({ status: 'unavailable' });
    });

    it('reports a rate-limited probe as indeterminate with its Retry-After', async () => {
      // /api/query is rate-limited per IP (#4612) and the probe shares that
      // budget with user queries. A 429 is rejected before repo resolution,
      // so it proves neither ready nor unavailable — callers re-probe after
      // the limit instead of trusting it as a verified success.
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response('{"error":"Too many requests, please try again later."}', {
              status: 429,
              headers: { 'Retry-After': '42' },
            }),
        ),
      );

      await expect(probeQueryService('repo-a')).resolves.toEqual({
        status: 'rate-limited',
        retryAfterMs: 42_000,
      });
    });

    it('reports a transport failure as unavailable without throwing', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('fetch failed');
        }),
      );

      await expect(probeQueryService('repo-a')).resolves.toEqual({ status: 'unavailable' });
    });
  });

  describe('probeBackendStatus', () => {
    it('reports a 401 as unauthorized rather than plain unreachability', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('', { status: 401 })),
      );

      await expect(probeBackendStatus()).resolves.toBe('unauthorized');
    });

    it('reports a genuinely absent backend as unreachable, not gated', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('fetch failed');
        }),
      );

      await expect(probeBackendStatus()).resolves.toBe('unreachable');
    });

    it('reports a 200 as ok', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonOk([])),
      );

      await expect(probeBackendStatus()).resolves.toBe('ok');
    });
  });

  describe('streamSSE', () => {
    /** A response body that emits `chunks` then closes the stream. */
    const sseResponse = (chunks: string[]) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            const encoder = new TextEncoder();
            for (const chunk of chunks) c.enqueue(encoder.encode(chunk));
            c.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );

    it('sends the token, and keeps it alongside Last-Event-ID on reconnect', async () => {
      // First connection ends after one identified event, so the retry carries
      // `Last-Event-ID`. Both headers must be present on that second attempt.
      const fetchMock = vi.fn(async () => sseResponse(['id: 42\ndata: {"percent":10}\n\n']));
      vi.stubGlobal('fetch', fetchMock);
      setAuthToken(TOKEN);

      const controller = streamSSE(`${BASE}/api/analyze/j1/progress`, {}, { baseDelayMs: 0 });
      await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
      controller.abort();

      expect(headersOf(fetchMock).get('Authorization')).toBe(`Bearer ${TOKEN}`);
      expect(headersOf(fetchMock).has('Last-Event-ID')).toBe(false);

      const retryHeaders = headersOf(fetchMock, 1);
      expect(retryHeaders.get('Authorization')).toBe(`Bearer ${TOKEN}`);
      expect(retryHeaders.get('Last-Event-ID')).toBe('42');
    });

    it('handles a complete event when its type and data arrive in different chunks', async () => {
      const result = { repoId: 'r1' };
      const fetchMock = vi.fn(async () =>
        sseResponse([
          'data: {"percent":90}\n\nid: 43\nevent: com',
          'plete\n',
          'data: {"repo',
          'Id":"r1"}\n\n',
        ]),
      );
      vi.stubGlobal('fetch', fetchMock);
      const onComplete = vi.fn();
      const onMessage = vi.fn();
      const onError = vi.fn();

      streamSSE(
        `${BASE}/api/analyze/j1/progress`,
        { onComplete, onMessage, onError },
        { maxRetries: 0 },
      );

      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledExactlyOnceWith(result));
      expect(onMessage).toHaveBeenCalledExactlyOnceWith({ percent: 90 });
      expect(onError).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('reports the job error rather than a disconnect for a split failed event', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sseResponse(['event: failed\r\n', 'data: {"error":"Index failed"}\r\n\r\n']),
        ),
      );
      const onError = vi.fn();
      const onMessage = vi.fn();

      streamSSE(`${BASE}/api/analyze/j1/progress`, { onError, onMessage }, { maxRetries: 0 });

      await vi.waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith('Index failed'));
      expect(onMessage).not.toHaveBeenCalled();
    });

    it('does not carry an empty event type into the next event', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => sseResponse(['event: complete\n', '\ndata: {"percent":50}\n\n'])),
      );
      const onComplete = vi.fn();
      const onMessage = vi.fn();
      const onError = vi.fn();

      streamSSE(
        `${BASE}/api/analyze/j1/progress`,
        { onComplete, onMessage, onError },
        { maxRetries: 0 },
      );

      await vi.waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith('Stream ended'));
      expect(onMessage).toHaveBeenCalledExactlyOnceWith({ percent: 50 });
      expect(onComplete).not.toHaveBeenCalled();
    });

    it('sends no Authorization header when no token is set', async () => {
      const fetchMock = vi.fn(async () => sseResponse(['data: {"percent":10}\n\n']));
      vi.stubGlobal('fetch', fetchMock);

      const controller = streamSSE(`${BASE}/api/analyze/j1/progress`, {}, { maxRetries: 0 });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      controller.abort();

      expect(headersOf(fetchMock).has('Authorization')).toBe(false);
    });

    it('reports a non-OK response as an error and does not retry by default', async () => {
      const fetchMock = vi.fn(async () => new Response('nope', { status: 401 }));
      vi.stubGlobal('fetch', fetchMock);
      const onError = vi.fn();

      streamSSE(`${BASE}/api/analyze/j1/progress`, { onError }, { baseDelayMs: 0 });
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('Server returned 401'));
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('retries a non-OK response when retryOnHttpError is set', async () => {
      const fetchMock = vi.fn(async () => new Response('nope', { status: 401 }));
      vi.stubGlobal('fetch', fetchMock);
      const onError = vi.fn();

      const controller = streamSSE(
        `${BASE}/api/heartbeat`,
        { onError },
        { baseDelayMs: 0, maxRetries: 2, retryOnHttpError: true },
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      controller.abort();

      // Budget spent → the caller finally hears about it.
      expect(onError).toHaveBeenCalledWith('Server returned 401');
    });

    it('fires onError when the handshake exceeds connectTimeoutMs', async () => {
      vi.useFakeTimers();
      const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal('fetch', fetchMock);
      const onError = vi.fn();

      streamSSE(`${BASE}/api/ops/stream`, { onError }, { maxRetries: 0, connectTimeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(50);
      expect(onError).toHaveBeenCalledWith('SSE handshake timed out');
      vi.useRealTimers();
    });

    it('exhausts a finite budget across successful-then-closed streams when resetRetriesOnOpen is false', async () => {
      // Ops dashboard needs this: otherwise every short 200 resets the counter
      // and onError (poll fallback) never fires.
      const fetchMock = vi.fn(async () => sseResponse(['data: {"ok":true}\n\n']));
      vi.stubGlobal('fetch', fetchMock);
      const onError = vi.fn();

      streamSSE(
        `${BASE}/api/ops/stream`,
        { onError },
        { baseDelayMs: 0, maxRetries: 2, resetRetriesOnOpen: false },
      );
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('Stream ended'));
      // Initial + 2 retries = 3 opens before the budget is spent.
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });
});
