import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackendError,
  connectToServer,
  fetchGraph,
  getBackendUrl,
  GraphTooLargeError,
  normalizeServerUrl,
  setBackendUrl,
  validateBackendUrl,
} from '../../src/services/backend-client';

// ── NDJSON stream helpers for the U3 circuit-breaker tests ──
const ndjsonStream = (lines: string[]): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const l of lines) controller.enqueue(encoder.encode(l));
      controller.close();
    },
  });
};
const ndjsonResponse = (lines: string[]): Response =>
  new Response(ndjsonStream(lines), {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
const nodeLine = (i: number): string =>
  `{"type":"node","data":{"id":"n${i}","label":"Function","properties":{"name":"f${i}"}}}\n`;
const relLine = (i: number): string =>
  `{"type":"relationship","data":{"id":"r${i}","type":"CALLS","sourceId":"n0","targetId":"n${i}"}}\n`;

describe('normalizeServerUrl', () => {
  it('adds http:// to localhost', () => {
    expect(normalizeServerUrl('localhost:4747')).toBe('http://localhost:4747');
  });

  it('adds http:// to 127.0.0.1', () => {
    expect(normalizeServerUrl('127.0.0.1:4747')).toBe('http://127.0.0.1:4747');
  });

  it('adds https:// to non-local hosts', () => {
    expect(normalizeServerUrl('example.com')).toBe('https://example.com');
  });

  it('strips trailing slashes', () => {
    expect(normalizeServerUrl('http://localhost:4747/')).toBe('http://localhost:4747');
    expect(normalizeServerUrl('http://localhost:4747///')).toBe('http://localhost:4747');
  });

  it('strips /api suffix (base URL only)', () => {
    expect(normalizeServerUrl('http://localhost:4747/api')).toBe('http://localhost:4747');
  });

  it('trims whitespace', () => {
    expect(normalizeServerUrl('  localhost:4747  ')).toBe('http://localhost:4747');
  });

  it('preserves existing https://', () => {
    expect(normalizeServerUrl('https://gitnexus.example.com')).toBe('https://gitnexus.example.com');
  });

  it('strips userinfo so credentials never reach ?server= or _backendUrl', () => {
    expect(normalizeServerUrl('https://user:secret@gitnexus.example.com:8443')).toBe(
      'https://gitnexus.example.com:8443',
    );
    expect(normalizeServerUrl('http://token@localhost:4747/api')).toBe('http://localhost:4747');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fetchGraph', () => {
  it('requests streamed graph responses from the backend', async () => {
    setBackendUrl('http://localhost:4747');

    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{"nodes":[],"relationships":[]}', {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchGraph('big-repo');

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/graph?repo=big-repo&stream=true'),
      expect.any(Object),
    );
  });

  it('parses NDJSON graph streams incrementally', async () => {
    setBackendUrl('http://localhost:4747');

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              '{"type":"node","data":{"id":"File:src/app.ts","label":"File","properties":{"name":"app.ts","filePath":"src/app.ts"}}}\n',
              '{"type":"relationship","data":{"id":"File:src/app.ts_CONTAINS_Function:src/app.ts:main","type":"CONTAINS","sourceId":"File:src/app.ts","targetId":"Function:src/app.ts:main"}}\n',
            ].join(''),
          ),
        );
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson',
          },
        }),
      ),
    );

    const progress = vi.fn();
    const result = await fetchGraph('big-repo', { onProgress: progress });

    expect(result.nodes).toHaveLength(1);
    expect(result.relationships).toHaveLength(1);
    expect(result.nodes[0].id).toBe('File:src/app.ts');
    expect(result.relationships[0].type).toBe('CONTAINS');
    expect(progress).toHaveBeenCalled();
  });

  it('parses NDJSON graph lines split across chunks', async () => {
    setBackendUrl('http://localhost:4747');

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            '{"type":"node","data":{"id":"File:src/app.ts","label":"File","properties":{"name":"app.ts"',
          ),
        );
        controller.enqueue(
          encoder.encode(
            ',"filePath":"src/app.ts"}}}\n{"type":"relationship","data":{"id":"File:src/app.ts_CONTAINS_Function:src/app.ts:main","type":"CONTAINS","sourceId":"File:src/app.ts","targetId":"Function:src/app.ts:main"}}\n',
          ),
        );
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson',
          },
        }),
      ),
    );

    const result = await fetchGraph('big-repo');

    expect(result.nodes).toHaveLength(1);
    expect(result.relationships).toHaveLength(1);
    expect(result.nodes[0].properties.filePath).toBe('src/app.ts');
  });

  it('throws backend errors emitted in the NDJSON stream', async () => {
    setBackendUrl('http://localhost:4747');

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"type":"error","error":"stream failed"}\n'));
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson',
          },
        }),
      ),
    );

    await expect(fetchGraph('big-repo')).rejects.toMatchObject({
      message: 'stream failed',
    });
  });
});

describe('fetchGraph download timeouts (#705)', () => {
  beforeEach(() => {
    setBackendUrl('http://localhost:4747');
    vi.useFakeTimers();
    // Fake timers don't drive AbortSignal.timeout, so route it through the
    // faked setTimeout: any fixed request limit then runs on the test clock.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('signal timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const nodeRows = (count: number) => Array.from({ length: count }, (_, i) => nodeLine(i));

  /** An abort errors the body with the signal's reason, just as fetch does. */
  const streamingFetch = (
    chunks: string[],
    everyMs: number,
    { stall = false, contentType = 'application/x-ndjson' } = {},
  ) =>
    vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          let sent = 0;
          const timer = setInterval(() => {
            if (sent < chunks.length) {
              controller.enqueue(encoder.encode(chunks[sent]));
              sent++;
              return;
            }
            clearInterval(timer);
            if (!stall) controller.close();
          }, everyMs);
          signal?.addEventListener('abort', () => {
            clearInterval(timer);
            controller.error(signal.reason);
          });
        },
      });
      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { 'Content-Type': contentType },
        }),
      );
    });

  /** Settle without an unhandled rejection while the fake clock advances. */
  const settle = <T>(promise: Promise<T>) => {
    const state: { done: boolean; value?: T; error?: unknown } = { done: false };
    promise.then(
      (value) => Object.assign(state, { done: true, value }),
      (error: unknown) => Object.assign(state, { done: true, error }),
    );
    return state;
  };

  it('finishes a download that keeps streaming rows past 120 s', async () => {
    vi.stubGlobal('fetch', streamingFetch(nodeRows(30), 10_000));

    const result = settle(fetchGraph('big-repo'));
    await vi.advanceTimersByTimeAsync(310_000);

    expect(result.error).toBeUndefined();
    expect(result.value?.nodes).toHaveLength(30);
  });

  it('finishes a slow JSON download without a progress subscriber', async () => {
    const chunks = ['{"nodes":', '[],', '"relationships":', '[]}'];
    vi.stubGlobal('fetch', streamingFetch(chunks, 50_000, { contentType: 'application/json' }));

    const result = settle(fetchGraph('big-repo'));
    await vi.advanceTimersByTimeAsync(250_000);

    expect(result.error).toBeUndefined();
    expect(result.value).toEqual({ nodes: [], relationships: [] });
  });

  it('fails with a timeout BackendError when the stream stops sending data', async () => {
    vi.stubGlobal('fetch', streamingFetch(nodeRows(3), 1_000, { stall: true }));

    const result = settle(fetchGraph('big-repo'));
    // The last row arrives at 3 s; the idle limit runs from there.
    await vi.advanceTimersByTimeAsync(3_000 + 119_000);
    expect(result.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_001);

    expect(result.error).toBeInstanceOf(BackendError);
    expect(result.error).toMatchObject({ code: 'timeout' });
  });

  it('leaves caller cancellation as an AbortError', async () => {
    vi.stubGlobal('fetch', streamingFetch(nodeRows(10), 1_000));
    const controller = new AbortController();

    const result = settle(fetchGraph('big-repo', { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(2_500);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(result.error).not.toBeInstanceOf(BackendError);
    expect(result.error).toMatchObject({ name: 'AbortError' });
  });
});

describe('connectToServer skipGraph (chat-only mode)', () => {
  const repoInfo = (nodes: number | undefined) => ({
    name: 'big-repo',
    path: '/repos/big-repo',
    repoPath: '/repos/big-repo',
    indexedAt: '2026-06-13T00:00:00Z',
    ...(nodes !== undefined ? { stats: { nodes, edges: nodes * 2 } } : {}),
  });

  // Routes /api/repo to the repo info and /api/graph to the supplied handler;
  // any other path returns an empty 200 so the breaker stays closed.
  const makeFetchMock = (nodes: number | undefined) => {
    const graphHandler = vi.fn(
      () =>
        new Response('{"nodes":[],"relationships":[]}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/api/repo')) {
        return Promise.resolve(
          new Response(JSON.stringify(repoInfo(nodes)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/api/graph')) {
        return Promise.resolve(graphHandler());
      }
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    });
    return { fetchMock, graphHandler };
  };

  const graphRequests = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.filter(([u]: unknown[]) => String(u).includes('/api/graph'));

  it('skips the graph download when skipGraph is true (even for a tiny repo)', async () => {
    const { fetchMock } = makeFetchMock(5);
    vi.stubGlobal('fetch', fetchMock);

    const result = await connectToServer(
      'http://localhost:4747',
      undefined,
      undefined,
      'big-repo',
      {
        skipGraph: true,
      },
    );

    expect(result.graphSkipped).toBe(true);
    expect(result.nodes).toEqual([]);
    expect(result.relationships).toEqual([]);
    expect(result.repoInfo.name).toBe('big-repo');
    expect(graphRequests(fetchMock)).toHaveLength(0);
  });

  it('downloads the graph when skipGraph is false (even for a huge repo)', async () => {
    const { fetchMock } = makeFetchMock(300_000);
    vi.stubGlobal('fetch', fetchMock);

    const result = await connectToServer(
      'http://localhost:4747',
      undefined,
      undefined,
      'big-repo',
      {
        skipGraph: false,
      },
    );

    expect(result.graphSkipped).toBe(false);
    expect(graphRequests(fetchMock).length).toBeGreaterThan(0);
  });

  it('auto-detects a large project and skips the graph (no explicit flag)', async () => {
    const { fetchMock } = makeFetchMock(300_000);
    vi.stubGlobal('fetch', fetchMock);

    const result = await connectToServer('http://localhost:4747', undefined, undefined, 'big-repo');

    expect(result.graphSkipped).toBe(true);
    expect(graphRequests(fetchMock)).toHaveLength(0);
  });

  it('downloads the graph for a small project (no explicit flag)', async () => {
    const { fetchMock } = makeFetchMock(500);
    vi.stubGlobal('fetch', fetchMock);

    const result = await connectToServer('http://localhost:4747', undefined, undefined, 'big-repo');

    expect(result.graphSkipped).toBe(false);
    expect(graphRequests(fetchMock).length).toBeGreaterThan(0);
  });

  it('fails open to a full download when node stats are missing', async () => {
    const { fetchMock } = makeFetchMock(undefined);
    vi.stubGlobal('fetch', fetchMock);

    const result = await connectToServer('http://localhost:4747', undefined, undefined, 'big-repo');

    expect(result.graphSkipped).toBe(false);
    expect(graphRequests(fetchMock).length).toBeGreaterThan(0);
  });

  it('auto-detects an edge-heavy repo (nodes under, edges over the threshold)', async () => {
    // 10K nodes (< 25K node threshold) but 80K edges (> 50K edge threshold).
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/api/repo')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              name: 'edgy-repo',
              path: '/repos/edgy-repo',
              repoPath: '/repos/edgy-repo',
              indexedAt: '2026-06-13T00:00:00Z',
              stats: { nodes: 10_000, edges: 80_000 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await connectToServer(
      'http://localhost:4747',
      undefined,
      undefined,
      'edgy-repo',
    );

    expect(result.graphSkipped).toBe(true);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/api/graph'))).toHaveLength(0);
  });
});

describe('DEFAULT_BACKEND_URL resolution', () => {
  afterEach(() => {
    delete window.__GITNEXUS_CONFIG__;
    vi.resetModules();
  });

  it('falls back to localhost:4747 when no config is injected', async () => {
    delete window.__GITNEXUS_CONFIG__;
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe('http://localhost:4747');
  });

  it('uses window.__GITNEXUS_CONFIG__.backendUrl when set', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: 'http://10.0.0.1:4747' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe('http://10.0.0.1:4747');
  });

  it('falls back to localhost:4747 when config object has no backendUrl', async () => {
    window.__GITNEXUS_CONFIG__ = {};
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe('http://localhost:4747');
  });

  it('falls back to localhost:4747 when backendUrl is an empty string', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: '' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe('http://localhost:4747');
  });

  it('resolves a root-relative backendUrl against the origin that served the page', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: '/' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe(window.location.origin);
  });

  it('keeps a same-origin prefix under the page origin', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: '/gitnexus' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe(`${window.location.origin}/gitnexus`);
  });

  it('does not resolve a protocol-relative backendUrl as a path', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: '//evil.example' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe('//evil.example');
  });

  it('does not resolve a backslash-prefixed backendUrl, which the URL parser reads as a host', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: '/\\evil.example' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    expect(DEFAULT_BACKEND_URL).toBe('/\\evil.example');
  });

  it('keeps a configured prefix ending in /api through health, discovery and repository selection', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: '/proxy/api' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    const client = await import('../../src/services/backend-client');
    const base = `${window.location.origin}/proxy/api`;
    expect(DEFAULT_BACKEND_URL).toBe(base);

    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/api/repo?')) {
        return Promise.resolve(
          json({ name: 'big-repo', path: '/repos/big-repo', indexedAt: '2026-06-13T00:00:00Z' }),
        );
      }
      return Promise.resolve(json([]));
    });
    vi.stubGlobal('fetch', fetchMock);

    client.setBackendUrl(DEFAULT_BACKEND_URL);
    expect(await client.probeBackendStatus()).toBe('ok');
    expect(await client.fetchRepos()).toEqual([]);
    const result = await client.connectToServer(
      DEFAULT_BACKEND_URL,
      undefined,
      undefined,
      'big-repo',
      {
        skipGraph: true,
      },
    );
    expect(result.repoInfo.name).toBe('big-repo');

    const requested = fetchMock.mock.calls.map(([u]) => String(u));
    expect(requested).toEqual([
      `${base}/api/health`,
      `${base}/api/repos`,
      `${base}/api/repo?repo=big-repo`,
    ]);
    // A hand-entered endpoint URL still loses its /api suffix.
    expect(client.normalizeServerUrl('http://localhost:4747/api')).toBe('http://localhost:4747');
  });

  it('still cleans an absolute configured URL: a trailing /api and credentials', async () => {
    window.__GITNEXUS_CONFIG__ = { backendUrl: 'http://user:secret@10.0.0.1:4747/api' };
    const { DEFAULT_BACKEND_URL } = await import('../../src/config/ui-constants');
    const client = await import('../../src/services/backend-client');
    expect(client.normalizeServerUrl(DEFAULT_BACKEND_URL)).toBe('http://10.0.0.1:4747');
  });
});

describe('LARGE_GRAPH_NODE_THRESHOLD resolution', () => {
  afterEach(() => {
    delete window.__GITNEXUS_CONFIG__;
    vi.resetModules();
  });

  it('defaults to 25000 when no config is injected', async () => {
    delete window.__GITNEXUS_CONFIG__;
    const { LARGE_GRAPH_NODE_THRESHOLD } = await import('../../src/config/ui-constants');
    expect(LARGE_GRAPH_NODE_THRESHOLD).toBe(25_000);
  });

  it('uses a valid positive override', async () => {
    window.__GITNEXUS_CONFIG__ = { largeGraphNodeThreshold: 100_000 };
    const { LARGE_GRAPH_NODE_THRESHOLD } = await import('../../src/config/ui-constants');
    expect(LARGE_GRAPH_NODE_THRESHOLD).toBe(100_000);
  });

  it('ignores NaN, zero, and negative overrides (falls back to default)', async () => {
    for (const bad of [NaN, 0, -10]) {
      window.__GITNEXUS_CONFIG__ = { largeGraphNodeThreshold: bad };
      vi.resetModules();
      const { LARGE_GRAPH_NODE_THRESHOLD } = await import('../../src/config/ui-constants');
      expect(LARGE_GRAPH_NODE_THRESHOLD, `override=${bad}`).toBe(25_000);
    }
  });
});

describe('validateBackendUrl', () => {
  it('allows http:// URLs', () => {
    expect(() => validateBackendUrl('http://localhost:4747')).not.toThrow();
    expect(() => validateBackendUrl('http://127.0.0.1:4747')).not.toThrow();
  });

  it('allows https:// URLs', () => {
    expect(() => validateBackendUrl('https://gitnexus.example.com')).not.toThrow();
    expect(() => validateBackendUrl('https://my-server.internal:4747')).not.toThrow();
  });

  it('rejects non-http schemes', () => {
    expect(() => validateBackendUrl('javascript:alert(1)')).toThrow('must use http:// or https://');
    expect(() => validateBackendUrl('file:///etc/passwd')).toThrow('must use http:// or https://');
    expect(() => validateBackendUrl('data:text/plain,evil')).toThrow(
      'must use http:// or https://',
    );
  });

  it('rejects malformed URLs', () => {
    expect(() => validateBackendUrl('not-a-url')).toThrow('Invalid backend URL');
  });

  it('does not include the raw URL in error messages (credential hygiene)', () => {
    const urlWithCreds = 'javascript:alert("sk-secret")';
    let msg = '';
    try {
      validateBackendUrl(urlWithCreds);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toContain('sk-secret');
    expect(msg).not.toContain(urlWithCreds);
  });
});

describe('setBackendUrl', () => {
  it('accepts valid http URLs', () => {
    expect(() => setBackendUrl('http://localhost:4747')).not.toThrow();
  });

  it('accepts valid https URLs', () => {
    expect(() => setBackendUrl('https://my-server.example.com')).not.toThrow();
  });

  it('rejects non-http/https schemes', () => {
    expect(() => setBackendUrl('javascript:alert(1)')).toThrow('must use http:// or https://');
    expect(() => setBackendUrl('file:///etc/passwd')).toThrow('must use http:// or https://');
  });

  it('does not mutate _backendUrl when validation fails', () => {
    setBackendUrl('http://localhost:4747');
    expect(() => setBackendUrl('javascript:alert(1)')).toThrow();
    expect(getBackendUrl()).toBe('http://localhost:4747');
  });
});

describe('fetchGraph streaming size breaker (#2178)', () => {
  it('throws GraphTooLargeError when node count exceeds maxNodes', async () => {
    setBackendUrl('http://localhost:4747');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(ndjsonResponse([nodeLine(0), nodeLine(1), nodeLine(2)])),
    );
    await expect(fetchGraph('repo', { maxNodes: 2 })).rejects.toBeInstanceOf(GraphTooLargeError);
  });

  it('completes when node count is at or below maxNodes (== not >)', async () => {
    setBackendUrl('http://localhost:4747');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ndjsonResponse([nodeLine(0), nodeLine(1)])));
    const result = await fetchGraph('repo', { maxNodes: 2 });
    expect(result.nodes).toHaveLength(2);
  });

  it('trips on the edge counter for a node-light stream', async () => {
    setBackendUrl('http://localhost:4747');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(ndjsonResponse([nodeLine(0), relLine(1), relLine(2), relLine(3)])),
    );
    await expect(fetchGraph('repo', { maxNodes: 1000, maxEdges: 2 })).rejects.toBeInstanceOf(
      GraphTooLargeError,
    );
  });

  it('never trips when no limits are passed (default behavior unchanged)', async () => {
    setBackendUrl('http://localhost:4747');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(ndjsonResponse([nodeLine(0), nodeLine(1), nodeLine(2), relLine(3)])),
    );
    const result = await fetchGraph('repo');
    expect(result.nodes).toHaveLength(3);
    expect(result.relationships).toHaveLength(1);
  });

  it('breaker wins over a later error record in the same stream', async () => {
    setBackendUrl('http://localhost:4747');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          ndjsonResponse([
            nodeLine(0),
            nodeLine(1),
            nodeLine(2),
            '{"type":"error","error":"late boom"}\n',
          ]),
        ),
    );
    await expect(fetchGraph('repo', { maxNodes: 2 })).rejects.toBeInstanceOf(GraphTooLargeError);
  });
});

describe('connectToServer streaming breaker (no-stats fail-open backstop, #2178)', () => {
  afterEach(() => {
    delete window.__GITNEXUS_CONFIG__;
    vi.resetModules();
  });

  // Re-import with a tiny threshold so a 3-record stream exercises the breaker.
  const setupTinyThreshold = async () => {
    window.__GITNEXUS_CONFIG__ = { largeGraphNodeThreshold: 2, largeGraphEdgeThreshold: 2 };
    vi.resetModules();
    const mod = await import('../../src/services/backend-client');
    mod.setBackendUrl('http://localhost:4747');
    return mod;
  };

  const repoNoStats = () =>
    new Response(
      JSON.stringify({ name: 'r', path: '/r', repoPath: '/r', indexedAt: '2026-06-13T00:00:00Z' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  it('falls into chat-only when an auto-detect stream exceeds the threshold (absent stats)', async () => {
    const { connectToServer: connect } = await setupTinyThreshold();
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/api/repo')) return Promise.resolve(repoNoStats());
      if (url.includes('/api/graph'))
        return Promise.resolve(ndjsonResponse([nodeLine(0), nodeLine(1), nodeLine(2)]));
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await connect('http://localhost:4747', undefined, undefined, 'r');
    expect(result.graphSkipped).toBe(true);
    expect(result.nodes).toEqual([]);
    expect(result.relationships).toEqual([]);
  });

  it('does NOT enforce the breaker for an explicit load-anyway (skipGraph:false)', async () => {
    const { connectToServer: connect } = await setupTinyThreshold();
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/api/repo')) return Promise.resolve(repoNoStats());
      if (url.includes('/api/graph'))
        return Promise.resolve(ndjsonResponse([nodeLine(0), nodeLine(1), nodeLine(2)]));
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await connect('http://localhost:4747', undefined, undefined, 'r', {
      skipGraph: false,
    });
    expect(result.graphSkipped).toBe(false);
    expect(result.nodes).toHaveLength(3);
  });
});
