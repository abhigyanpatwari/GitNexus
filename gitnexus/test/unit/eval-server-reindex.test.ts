import { PassThrough } from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  createReindexInFlightTracker,
  EVAL_SERVER_TOOLS,
  handleReindexRequest,
  rejectUnauthorizedRequest,
  reindexErrorStatus,
  reindexRepository,
} from '../../src/cli/eval-server.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import type http from 'node:http';
import { RegistryAmbiguousTargetError } from '../../src/storage/repo-manager.js';

function backendMock() {
  return {
    listReindexTargets: vi
      .fn()
      .mockResolvedValue([{ name: 'GitNexus', path: path.resolve('GitNexus') }]),
    callTool: vi.fn(),
  } as unknown as LocalBackend & {
    listReindexTargets: ReturnType<typeof vi.fn>;
    callTool: ReturnType<typeof vi.fn>;
  };
}

function requestMock(headers: Record<string, string> = {}) {
  const stream = new PassThrough() as PassThrough & {
    headers: Record<string, string>;
  };
  stream.headers = headers;
  return { stream, req: stream as unknown as http.IncomingMessage };
}

function responseMock() {
  return {
    setHeader: vi.fn(),
    writeHead: vi.fn(),
    end: vi.fn(),
  };
}

function requestDeps(overrides: Partial<Parameters<typeof handleReindexRequest>[2]> = {}) {
  return {
    backend: backendMock(),
    authToken: 'secret',
    refreshEnabled: true,
    tracker: createReindexInFlightTracker(),
    ...overrides,
  };
}

function responseStatus(response: ReturnType<typeof responseMock>): number | undefined {
  return response.writeHead.mock.calls[0]?.[0];
}

function duplicateRepoListings() {
  return [
    { name: 'app', path: path.resolve('work', 'a', 'app') },
    { name: 'app', path: path.resolve('work', 'b', 'app') },
    { name: 'unique', path: path.resolve('work', 'unique') },
  ];
}

describe('eval-server POST /reindex', () => {
  it('preserves UTF-16 checkout order and ignores a candidate from a superseded registration snapshot', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gxn-reindex-'));
    vi.stubEnv('GITNEXUS_HOME', dir);
    try {
      const paths = ['😀', 'apple-z', '文', 'aa', '\ue001', 'apple', 'Alpha', 'Бета'].map((name) =>
        path.join(dir, name),
      );
      const rows = await Promise.all(
        paths.map(async (repoPath) => {
          const storagePath = path.join(repoPath, '.gitnexus');
          await fs.mkdir(storagePath, { recursive: true });
          const row = {
            name: 'app',
            path: repoPath,
            storagePath,
            indexedAt: '2026-01-01T00:00:00Z',
            lastCommit: '1234556',
          };
          await fs.writeFile(
            path.join(storagePath, 'gitnexus.json'),
            JSON.stringify({ ...row, repoPath }),
          );
          await fs.writeFile(path.join(storagePath, 'lbug'), '');
          return row;
        }),
      );
      const registry = path.join(dir, 'registry.json');
      await fs.writeFile(registry, JSON.stringify(rows));
      const backend = new LocalBackend();
      const old = await backend.listReindexTargets();
      expect(old.map(({ path }) => path)).toEqual([...paths].sort());
      expect(
        (await backend.selectToolRepository(paths[0], undefined, { reindexTargets: old })).repoPath,
      ).toBe(paths[0]);
      await fs.writeFile(registry, JSON.stringify(rows.slice(1)));
      const fresh = await backend.listReindexTargets();
      expect(fresh).toEqual(old.filter((r) => r.path !== paths[0]));
      await expect(
        backend.selectToolRepository(paths[0], undefined, { reindexTargets: old }),
      ).rejects.toThrow(/not found/i);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('shares discovery among calls queued before a read and rereads after settlement', async () => {
    const backend = backendMock();
    let publish!: (targets: ReturnType<typeof duplicateRepoListings>) => void;
    backend.listReindexTargets.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          publish = resolve;
        }),
    );
    backend.callTool.mockResolvedValue({ status: 'refreshed' });
    const repos = duplicateRepoListings();
    const calls = [repos[2].name, repos[2].path, repos[0].name].map((repo) =>
      reindexRepository(backend, JSON.stringify({ repo }), true),
    );
    await Promise.resolve();
    expect(backend.listReindexTargets).toHaveBeenCalledTimes(1);
    publish(repos);
    expect((await Promise.all(calls)).map(({ statusCode }) => statusCode)).toEqual([200, 200, 409]);
    expect(backend.callTool).toHaveBeenCalledTimes(2);
    backend.listReindexTargets.mockResolvedValueOnce([]);
    expect(
      (await reindexRepository(backend, JSON.stringify({ repo: repos[2].name }), true)).statusCode,
    ).toBe(404);
    expect(backend.listReindexTargets).toHaveBeenCalledTimes(2);
  });

  it('batches late callers behind a fresh registration read after a checkout is removed', async () => {
    const backend = backendMock();
    const rows = duplicateRepoListings();
    let release!: (targets: typeof rows) => void;
    backend.listReindexTargets.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    backend.callTool.mockResolvedValue({ status: 'refreshed' });
    const lookup = () => reindexRepository(backend, JSON.stringify({ repo: rows[2].path }), true);
    const original = lookup();
    await Promise.resolve();
    backend.listReindexTargets.mockResolvedValueOnce(rows.slice(0, 2));
    const later = [lookup(), lookup()];
    release(rows);
    expect((await original).statusCode).toBe(200);
    expect((await Promise.all(later)).map((r) => r.statusCode)).toEqual([404, 404]);
    expect(backend.listReindexTargets).toHaveBeenCalledTimes(2);
    expect(backend.callTool).toHaveBeenCalledTimes(1);
  });

  it('reads a fresh registry after an in-flight discovery failure', async () => {
    const backend = backendMock();
    backend.listReindexTargets.mockRejectedValueOnce(new Error('registry unavailable'));
    await expect(reindexRepository(backend, '{"repo":"GitNexus"}', true)).rejects.toThrow(
      'registry unavailable',
    );
    backend.callTool.mockResolvedValue({ status: 'refreshed' });
    expect((await reindexRepository(backend, '{"repo":"GitNexus"}', true)).statusCode).toBe(200);
  });

  it('returns only the documented success fields mapped from refresh_index', async () => {
    const backend = backendMock();
    backend.callTool.mockResolvedValue({
      status: 'refreshed',
      repo: 'GitNexus',
      durationMs: 123,
      indexedAt: '2026-11-27T00:00:00.000Z',
      lastCommit: 'abc123',
      staleness: { status: 'current' },
      stats: { files: 4 },
      extra: 'not forwarded',
    });

    const result = await reindexRepository(backend, '{"repo":"GitNexus"}', true);

    expect(result).toEqual({
      statusCode: 200,
      payload: {
        status: 'refreshed',
        repo: 'GitNexus',
        duration_ms: 123,
        indexedAt: '2026-11-27T00:00:00.000Z',
        lastCommit: 'abc123',
        staleness: { status: 'current' },
        stats: { files: 4 },
      },
    });
    expect(backend.callTool).toHaveBeenCalledWith(
      'refresh_index',
      {
        repo: path.resolve('GitNexus'),
      },
      { reindexTargets: expect.any(Array) },
    );
  });

  it('is opt-in and names the required environment variable when disabled', async () => {
    const backend = backendMock();
    const result = await reindexRepository(backend, '{"repo":"GitNexus"}', false);
    expect(result.statusCode).toBe(403);
    expect(result.payload.error).toContain('GITNEXUS_MCP_ENABLE_REFRESH=1');
    expect(backend.listReindexTargets).not.toHaveBeenCalled();
  });

  it.each(['', '{', 'null', '[]'])('rejects invalid JSON input %j', async (body) => {
    const result = await reindexRepository(backendMock(), body, true);
    expect(result.statusCode).toBe(400);
  });

  it.each(['{}', '{"repo":null}', '{"repo":1}', '{"repo":"  "}'])(
    'rejects missing or non-string repo in %s',
    async (body) => {
      const result = await reindexRepository(backendMock(), body, true);
      expect(result.statusCode).toBe(400);
    },
  );

  it('returns 404 for a repository name not served by this backend', async () => {
    const backend = backendMock();
    const result = await reindexRepository(backend, '{"repo":"other"}', true);
    expect(result.statusCode).toBe(404);
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('returns 409 with both checkout candidates for an ambiguous registered name', async () => {
    const backend = backendMock();
    const repos = duplicateRepoListings();
    backend.listReindexTargets.mockResolvedValue(repos);

    const result = await reindexRepository(backend, '{"repo":"app"}', true);

    expect(result).toEqual({
      statusCode: 409,
      payload: {
        error:
          'Multiple registered repositories are named "app". Pass the exact checkout path of one of them as "repo".',
        candidates: [
          { name: 'app', path: repos[0].path },
          { name: 'app', path: repos[1].path },
        ],
      },
    });
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('returns 409 for an ambiguous name through the HTTP handler', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const backend = backendMock();
    const repos = duplicateRepoListings();
    backend.listReindexTargets.mockResolvedValue(repos);
    const deps = requestDeps({ backend });

    const pending = handleReindexRequest(req, response, deps);
    stream.end('{"repo":"app"}');
    await pending;

    expect(responseStatus(response)).toBe(409);
    expect(JSON.parse(response.end.mock.calls[0]?.[0])).toMatchObject({
      candidates: [
        { name: 'app', path: repos[0].path },
        { name: 'app', path: repos[1].path },
      ],
    });
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('accepts an exact listed checkout path through the HTTP handler', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const backend = backendMock();
    const repos = duplicateRepoListings();
    backend.listReindexTargets.mockResolvedValue(repos);
    backend.callTool.mockResolvedValue({ status: 'refreshed', repo: 'app' });
    const deps = requestDeps({ backend });

    const pending = handleReindexRequest(req, response, deps);
    stream.end(JSON.stringify({ repo: repos[0].path }));
    await pending;

    expect(responseStatus(response)).toBe(200);
    expect(backend.callTool).toHaveBeenCalledWith(
      'refresh_index',
      { repo: repos[0].path },
      { reindexTargets: expect.any(Array) },
    );
  });

  it.each([0, 1])('accepts listed checkout path %i and forwards the listed path', async (index) => {
    const backend = backendMock();
    const repos = duplicateRepoListings();
    backend.listReindexTargets.mockResolvedValue(repos);
    backend.callTool.mockResolvedValue({ status: 'refreshed', repo: 'app' });

    const result = await reindexRepository(
      backend,
      JSON.stringify({ repo: repos[index].path }),
      true,
    );

    expect(result.statusCode).toBe(200);
    expect(backend.callTool).toHaveBeenCalledWith(
      'refresh_index',
      { repo: repos[index].path },
      { reindexTargets: expect.any(Array) },
    );
  });

  it.each(['unique', 'UnIqUe'])('resolves the unique registered name %s', async (repo) => {
    const backend = backendMock();
    backend.listReindexTargets.mockResolvedValue(duplicateRepoListings());
    backend.callTool.mockResolvedValue({ status: 'refreshed', repo: 'unique' });

    const result = await reindexRepository(backend, JSON.stringify({ repo }), true);

    expect(result.statusCode).toBe(200);
    expect(backend.callTool).toHaveBeenCalledWith(
      'refresh_index',
      {
        repo: path.resolve('work', 'unique'),
      },
      { reindexTargets: expect.any(Array) },
    );
  });

  it('prefers exact case and reports a conflict for a third spelling of the same name', async () => {
    const backend = backendMock();
    const repos = [
      { name: 'Api', path: path.resolve('work', 'a', 'Api') },
      { name: 'api', path: path.resolve('work', 'b', 'api') },
    ];
    backend.listReindexTargets.mockResolvedValue(repos);
    backend.callTool.mockResolvedValue({ status: 'refreshed' });

    for (const repo of repos) {
      const result = await reindexRepository(backend, JSON.stringify({ repo: repo.name }), true);
      expect(result.statusCode).toBe(200);
      expect(backend.callTool).toHaveBeenLastCalledWith(
        'refresh_index',
        { repo: repo.path },
        { reindexTargets: expect.any(Array) },
      );
    }
    const ambiguous = await reindexRepository(backend, '{"repo":"API"}', true);
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.payload.candidates).toEqual(repos);
    expect(backend.callTool).toHaveBeenCalledTimes(2);
  });

  it('rejects unknown names and unlisted absolute paths', async () => {
    const backend = backendMock();
    backend.listReindexTargets.mockResolvedValue(duplicateRepoListings());

    for (const repo of ['missing', path.resolve('outside', 'app')]) {
      const result = await reindexRepository(backend, JSON.stringify({ repo }), true);
      expect(result.statusCode).toBe(404);
    }
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('normalizes a trailing separator and Windows path casing for listed checkouts', async () => {
    const backend = backendMock();
    const repos = duplicateRepoListings();
    backend.listReindexTargets.mockResolvedValue(repos);
    backend.callTool.mockResolvedValue({ status: 'refreshed', repo: 'app' });
    const variants = [`${repos[0].path}${path.sep}`];
    if (process.platform === 'win32') variants.push(repos[1].path.toUpperCase());

    for (const variant of variants) {
      const result = await reindexRepository(backend, JSON.stringify({ repo: variant }), true);
      expect(result.statusCode).toBe(200);
    }
    expect(backend.callTool).toHaveBeenNthCalledWith(
      1,
      'refresh_index',
      { repo: repos[0].path },
      { reindexTargets: expect.any(Array) },
    );
    if (process.platform === 'win32') {
      expect(backend.callTool).toHaveBeenNthCalledWith(
        2,
        'refresh_index',
        { repo: repos[1].path },
        { reindexTargets: expect.any(Array) },
      );
    }
  });

  it.each([
    ['force', false],
    ['dry_run', true],
  ])('rejects %s before refreshing the index', async (key, value) => {
    const backend = backendMock();
    const result = await reindexRepository(
      backend,
      JSON.stringify({ repo: 'GitNexus', [key]: value }),
      true,
    );
    expect(result.statusCode).toBe(400);
    expect(result.payload.error).toContain(key);
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('maps already-running to 409 and backend failures to 500', async () => {
    const backend = backendMock();
    backend.callTool.mockResolvedValueOnce({ error: 'A refresh of GitNexus is already running.' });
    expect((await reindexRepository(backend, '{"repo":"GitNexus"}', true)).statusCode).toBe(409);

    backend.callTool.mockResolvedValueOnce({ error: 'worker failed' });
    expect((await reindexRepository(backend, '{"repo":"GitNexus"}', true)).statusCode).toBe(500);
  });

  it('maps unknown repo errors and keeps refresh_index out of the HTTP tool allowlist', () => {
    expect(reindexErrorStatus('Unknown repository')).toBe(404);
    expect(reindexErrorStatus('Multiple registered repos match "app"')).toBe(409);
    expect(EVAL_SERVER_TOOLS.has('refresh_index')).toBe(false);
  });

  it('maps a refresh size-limit refusal to 422', () => {
    expect(
      reindexErrorStatus(
        "GitNexus has more than 5000 files in its working tree, over this server's refresh limit of 5000 (GITNEXUS_MCP_REFRESH_MAX_FILES). Run gitnexus analyze in the repository instead.",
      ),
    ).toBe(422);
  });

  it('requires the configured bearer token before dispatch', () => {
    const response = {
      setHeader: vi.fn(),
      writeHead: vi.fn(),
      end: vi.fn(),
    };
    expect(rejectUnauthorizedRequest(undefined, 'secret', response)).toBe(true);
    expect(response.writeHead).toHaveBeenCalledWith(401);
    expect(response.end).toHaveBeenCalledWith(JSON.stringify({ error: 'Unauthorized' }));
    expect(rejectUnauthorizedRequest('Bearer secret', 'secret', response)).toBe(false);
  });

  it.each(['https://evil.example', 'null', 'http://127.0.0.1:3000'])(
    'rejects Origin %s before reading the body',
    async (origin) => {
      const { stream, req } = requestMock({ origin });
      const response = responseMock();
      const onAccepted = vi.fn();
      const onSettled = vi.fn();
      const deps = requestDeps({ onAccepted, onSettled });

      await handleReindexRequest(req, response, deps);

      expect(responseStatus(response)).toBe(403);
      expect(response.end.mock.calls[0]?.[0]).toContain('Browser requests are not allowed');
      expect(deps.backend.listReindexTargets).not.toHaveBeenCalled();
      expect(deps.backend.callTool).not.toHaveBeenCalled();
      expect(onAccepted).not.toHaveBeenCalled();
      expect(onSettled).not.toHaveBeenCalled();
      expect(deps.tracker.active).toBe(0);
      expect(stream.listenerCount('data')).toBe(0);
      expect(stream.readableFlowing).toBeNull();
    },
  );

  it('rejects loopback no-auth mode before reading the body', async () => {
    const { stream, req } = requestMock();
    const response = responseMock();
    const onAccepted = vi.fn();
    const onSettled = vi.fn();
    const deps = requestDeps({ authToken: undefined, onAccepted, onSettled });

    await handleReindexRequest(req, response, deps);

    expect(responseStatus(response)).toBe(403);
    expect(response.end.mock.calls[0]?.[0]).toContain('GITNEXUS_AUTH_TOKEN');
    expect(deps.backend.listReindexTargets).not.toHaveBeenCalled();
    expect(deps.backend.callTool).not.toHaveBeenCalled();
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
    expect(deps.tracker.active).toBe(0);
    expect(stream.listenerCount('data')).toBe(0);
    expect(stream.readableFlowing).toBeNull();
  });

  it.each([undefined, 'Bearer wrong'])(
    'returns 401 for missing or incorrect auth header %s',
    async (authorization) => {
      const { req } = requestMock(authorization ? { authorization } : {});
      const response = responseMock();
      const onAccepted = vi.fn();
      const onSettled = vi.fn();
      const deps = requestDeps({ onAccepted, onSettled });

      await handleReindexRequest(req, response, deps);

      expect(responseStatus(response)).toBe(401);
      expect(response.setHeader).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer');
      expect(deps.backend.callTool).not.toHaveBeenCalled();
      expect(onAccepted).not.toHaveBeenCalled();
      expect(onSettled).not.toHaveBeenCalled();
      expect(deps.tracker.active).toBe(0);
    },
  );

  it('accepts the intended authenticated client without Origin', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const tracker = createReindexInFlightTracker();
    const onAccepted = vi.fn(() => {
      expect(stream.listenerCount('data')).toBe(0);
      expect(tracker.active).toBe(1);
    });
    const onSettled = vi.fn(() => expect(tracker.active).toBe(0));
    const deps = requestDeps({ tracker, onAccepted, onSettled });
    vi.mocked(deps.backend.callTool).mockResolvedValue({
      status: 'refreshed',
      repo: 'GitNexus',
      durationMs: 123,
      indexedAt: 'now',
      lastCommit: 'abc123',
      staleness: { status: 'current' },
      stats: { files: 4 },
    });

    const pending = handleReindexRequest(req, response, deps);
    stream.end('{"repo":"GitNexus"}');
    await pending;

    expect(responseStatus(response)).toBe(200);
    expect(deps.backend.callTool).toHaveBeenCalledWith(
      'refresh_index',
      {
        repo: path.resolve('GitNexus'),
      },
      { reindexTargets: expect.any(Array) },
    );
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('resolves the refresh opt-in function per request', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const deps = requestDeps({ refreshEnabled: vi.fn(() => true) });
    vi.mocked(deps.backend.callTool).mockResolvedValue({
      status: 'refreshed',
      repo: 'GitNexus',
      durationMs: 123,
      indexedAt: 'now',
      lastCommit: 'abc123',
      staleness: { status: 'current' },
      stats: { files: 4 },
    });

    const pending = handleReindexRequest(req, response, deps);
    stream.end('{"repo":"GitNexus"}');
    await pending;

    expect(responseStatus(response)).toBe(200);
    expect(deps.backend.callTool).toHaveBeenCalledWith(
      'refresh_index',
      {
        repo: path.resolve('GitNexus'),
      },
      { reindexTargets: expect.any(Array) },
    );
  });

  it('maps a thrown RegistryAmbiguousTargetError to 409 with candidates', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const backend = backendMock();
    const candidates = [
      {
        name: 'app',
        path: path.resolve('work', 'a', 'app'),
        storagePath: '',
        indexedAt: '',
        lastCommit: '',
      },
      {
        name: 'app',
        path: path.resolve('work', 'b', 'app'),
        storagePath: '',
        indexedAt: '',
        lastCommit: '',
      },
    ];
    backend.listReindexTargets.mockResolvedValue([{ name: 'app', path: candidates[0].path }]);
    backend.callTool.mockRejectedValueOnce(new RegistryAmbiguousTargetError('app', candidates));
    const deps = requestDeps({ backend });

    const pending = handleReindexRequest(req, response, deps);
    stream.end('{"repo":"app"}');
    await pending;

    expect(responseStatus(response)).toBe(409);
    expect(JSON.parse(response.end.mock.calls[0]?.[0])).toMatchObject({
      error: expect.stringContaining('Multiple registered repos match'),
      candidates: candidates.map(({ name, path }) => ({ name, path })),
    });
  });

  it('returns a JSON error when resolving the opt-in function throws before reading the body', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const onAccepted = vi.fn();
    const onSettled = vi.fn();
    const deps = requestDeps({
      onAccepted,
      onSettled,
      refreshEnabled: () => {
        throw new Error('bad GITNEXUS_MCP_ENABLE_REFRESH value');
      },
    });

    await handleReindexRequest(req, response, deps);

    expect(responseStatus(response)).toBe(500);
    expect(response.end.mock.calls[0]?.[0]).toContain('bad GITNEXUS_MCP_ENABLE_REFRESH value');
    expect(stream.listenerCount('data')).toBe(0);
    expect(stream.readableFlowing).toBeNull();
    expect(deps.backend.listReindexTargets).not.toHaveBeenCalled();
    expect(deps.backend.callTool).not.toHaveBeenCalled();
    expect(deps.tracker.active).toBe(0);
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('checks the opt-in gate before attaching a body reader', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const onAccepted = vi.fn();
    const onSettled = vi.fn();
    const deps = requestDeps({ refreshEnabled: false, onAccepted, onSettled });

    await handleReindexRequest(req, response, deps);

    expect(responseStatus(response)).toBe(403);
    expect(response.end.mock.calls[0]?.[0]).toContain('GITNEXUS_MCP_ENABLE_REFRESH=1');
    expect(deps.backend.listReindexTargets).not.toHaveBeenCalled();
    expect(stream.listenerCount('data')).toBe(0);
    expect(stream.readableFlowing).toBeNull();
    expect(deps.tracker.active).toBe(0);
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('times out an incomplete body without destroying the stream and settles tracked work', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const tracker = createReindexInFlightTracker();
    const onAccepted = vi.fn(() => {
      expect(stream.listenerCount('data')).toBe(0);
      expect(tracker.active).toBe(1);
    });
    const onSettled = vi.fn(() => expect(tracker.active).toBe(0));
    const deps = requestDeps({ tracker, bodyTimeoutMs: 15, onAccepted, onSettled });

    const pending = handleReindexRequest(req, response, deps);
    expect(deps.tracker.active).toBe(1);
    await pending;

    expect(responseStatus(response)).toBe(408);
    expect(response.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(stream.destroyed).toBe(false);
    expect(deps.tracker.active).toBe(0);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('rejects an oversized body without destroying the stream and settles tracked work', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const tracker = createReindexInFlightTracker();
    const onAccepted = vi.fn(() => expect(tracker.active).toBe(1));
    const onSettled = vi.fn(() => expect(tracker.active).toBe(0));
    const deps = requestDeps({ tracker, maxBodyBytes: 4, onAccepted, onSettled });

    const pending = handleReindexRequest(req, response, deps);
    stream.write('12345');
    await pending;

    expect(responseStatus(response)).toBe(413);
    expect(response.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(stream.destroyed).toBe(false);
    expect(deps.tracker.active).toBe(0);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('keeps work tracked while listReindexTargets is pending', async () => {
    const { stream, req } = requestMock({ authorization: 'Bearer secret' });
    const response = responseMock();
    const backend = backendMock();
    let resolveRepos!: (repos: { name: string; path: string }[]) => void;
    backend.listReindexTargets.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRepos = resolve;
      }),
    );
    backend.callTool.mockResolvedValue({ status: 'refreshed', repo: 'GitNexus' });
    const tracker = createReindexInFlightTracker();
    const onAccepted = vi.fn(() => {
      expect(tracker.active).toBe(1);
      expect(stream.listenerCount('data')).toBe(0);
    });
    const onSettled = vi.fn(() => expect(tracker.active).toBe(0));
    const deps = requestDeps({ backend, tracker, onAccepted, onSettled });

    const pending = handleReindexRequest(req, response, deps);
    stream.end('{"repo":"GitNexus"}');
    await vi.waitFor(() => expect(backend.listReindexTargets).toHaveBeenCalledTimes(1));
    expect(tracker.active).toBe(1);
    resolveRepos([{ name: 'GitNexus', path: path.resolve('GitNexus') }]);
    await pending;

    expect(responseStatus(response)).toBe(200);
    expect(tracker.active).toBe(0);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('settles tracked work after invalid JSON and a thrown backend error', async () => {
    const invalidRequest = requestMock({ authorization: 'Bearer secret' });
    const invalidResponse = responseMock();
    const invalidTracker = createReindexInFlightTracker();
    const invalidSettled = vi.fn(() => expect(invalidTracker.active).toBe(0));
    const invalidDeps = requestDeps({ tracker: invalidTracker, onSettled: invalidSettled });

    const invalidPending = handleReindexRequest(invalidRequest.req, invalidResponse, invalidDeps);
    invalidRequest.stream.end('{invalid');
    await invalidPending;
    expect(responseStatus(invalidResponse)).toBe(400);
    expect(invalidTracker.active).toBe(0);
    expect(invalidSettled).toHaveBeenCalledTimes(1);

    const thrownRequest = requestMock({ authorization: 'Bearer secret' });
    const thrownResponse = responseMock();
    const thrownBackend = backendMock();
    thrownBackend.callTool.mockRejectedValueOnce(new Error('refresh failed'));
    const thrownTracker = createReindexInFlightTracker();
    const thrownSettled = vi.fn(() => expect(thrownTracker.active).toBe(0));
    const thrownDeps = requestDeps({
      backend: thrownBackend,
      tracker: thrownTracker,
      onSettled: thrownSettled,
    });

    const thrownPending = handleReindexRequest(thrownRequest.req, thrownResponse, thrownDeps);
    thrownRequest.stream.end('{"repo":"GitNexus"}');
    await thrownPending;
    expect(responseStatus(thrownResponse)).toBe(500);
    expect(thrownTracker.active).toBe(0);
    expect(thrownSettled).toHaveBeenCalledTimes(1);
  });

  it('tracks only the refresh call and decrements after success, result errors, and throws', async () => {
    const backend = backendMock();
    const tracker = createReindexInFlightTracker();
    let resolveRefresh!: (value: unknown) => void;
    backend.callTool.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );

    const success = reindexRepository(backend, '{"repo":"GitNexus"}', true, tracker);
    await vi.waitFor(() => expect(tracker.active).toBe(1));
    resolveRefresh({ status: 'refreshed', repo: 'GitNexus' });
    await success;
    expect(tracker.active).toBe(0);

    backend.callTool.mockResolvedValueOnce({ error: 'worker failed' });
    await reindexRepository(backend, '{"repo":"GitNexus"}', true, tracker);
    expect(tracker.active).toBe(0);

    backend.callTool.mockRejectedValueOnce(new Error('worker threw'));
    await expect(reindexRepository(backend, '{"repo":"GitNexus"}', true, tracker)).rejects.toThrow(
      'worker threw',
    );
    expect(tracker.active).toBe(0);

    const end = tracker.begin();
    end();
    end();
    expect(tracker.active).toBe(0);
  });
});
