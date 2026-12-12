import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clientError,
  createFaultScope,
  faultOf,
  type FaultClass,
} from '../../src/core/fault-class.js';
import { GroupService, type GroupToolPort } from '../../src/core/group/service.js';
import { GroupNotFoundError } from '../../src/core/group/config-parser.js';
import { GroupSyncLockError } from '../../src/core/group/group-lock.js';
import { validateGroupName } from '../../src/core/group/storage.js';
import { ensureBridgeReady } from '../../src/core/group/cross-impact.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer, MCP_FAULT_META_KEY } from '../../src/mcp/server.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { BRIDGE_SCHEMA_VERSION } from '../../src/core/group/bridge-schema.js';

// Fails the next read of a group.yaml with an injected error code, so each code
// is checked where it is born whatever this platform's filesystem would report.
// `windowsPaths` reports ENOENT where a path runs through a file, as Windows does.
const { groupYamlFailure } = vi.hoisted(() => ({
  groupYamlFailure: {
    code: undefined as string | undefined,
    windowsPaths: false,
    stat: undefined as { path: string; code: string } | undefined,
  },
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const asOnWindows = (err: NodeJS.ErrnoException) => {
    if (groupYamlFailure.windowsPaths && err.code === 'ENOTDIR') err.code = 'ENOENT';
    throw err;
  };
  const readFile = ((file: unknown, ...rest: unknown[]) => {
    const code = groupYamlFailure.code;
    if (code && String(file).endsWith('group.yaml')) {
      groupYamlFailure.code = undefined;
      return Promise.reject(
        Object.assign(new Error(`${code}: injected, open '${file}'`), { code }),
      );
    }
    return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(file, ...rest).catch(
      asOnWindows,
    );
  }) as typeof actual.readFile;
  const stat = ((...args: Parameters<typeof actual.stat>) => {
    const failure = groupYamlFailure.stat;
    if (failure && String(args[0]) === failure.path) {
      return Promise.reject(
        Object.assign(new Error(`${failure.code}: injected, stat '${failure.path}'`), {
          code: failure.code,
        }),
      );
    }
    return actual.stat(...args).catch(asOnWindows);
  }) as typeof actual.stat;
  const lstat = ((...args: Parameters<typeof actual.lstat>) =>
    actual.lstat(...args).catch(asOnWindows)) as typeof actual.lstat;
  const access = ((...args: Parameters<typeof actual.access>) =>
    actual.access(...args).catch(asOnWindows)) as typeof actual.access;
  const defaultExport = (actual as unknown as { default: object }).default;
  return {
    ...actual,
    readFile,
    stat,
    lstat,
    access,
    default: { ...defaultExport, readFile, stat, lstat, access },
  };
});

describe('group-mode fault classes', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('an unknown group and an invalid group name are client faults', () => {
    expect(faultOf(new GroupNotFoundError('missing'))).toBe('client');
    let error: unknown;
    try {
      validateGroupName('../escape');
    } catch (e) {
      error = e;
    }
    expect((error as Error).message).toMatch(/^Invalid group name "\.\.\/escape"\./);
    expect(faultOf(error)).toBe('client');
  });

  it('a sync lock held by another sync is a client fault; a broken lock is a server fault', () => {
    expect(faultOf(new GroupSyncLockError('timeout', '/g', 'busy'))).toBe('client');
    expect(faultOf(new GroupSyncLockError('unavailable', '/g', 'no lock'))).toBe('server');
  });

  it('a group without a bridge reports a client fault', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-group-fault-'));
    const scope = createFaultScope();
    const result = await scope.run(() => ensureBridgeReady(dir!));
    expect(result).toMatchObject({ error: expect.stringMatching(/^No bridge\.lbug/) });
    expect(scope.fault()).toBe('client');
  });

  it('every caller sharing one failed bridge open reports a server fault', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-group-fault-'));
    await fs.writeFile(path.join(dir, 'bridge.lbug'), 'not a database');
    const scopes = [createFaultScope(), createFaultScope()];
    const results = await Promise.all(
      scopes.map((scope) => scope.run(() => ensureBridgeReady(dir!))),
    );
    for (const result of results) {
      expect(result).toMatchObject({
        error: expect.stringMatching(/^Could not open bridge\.lbug/),
      });
    }
    expect(scopes.map((scope) => scope.fault())).toEqual(['server', 'server']);
  });
});

const FIXTURE_GROUP_YAML = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/group/group.yaml',
);

/** Run `fn` against a GroupService whose home holds `test-group`, inside a fault scope. */
async function faultOfGroupCall(
  setup: (groupDir: string) => Promise<void>,
  fn: (svc: GroupService, groupDir: string) => Promise<unknown>,
  port: Partial<GroupToolPort> = {},
): Promise<{ result: unknown; fault: FaultClass | undefined }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-group-fault-home-'));
  try {
    const groupDir = path.join(home, 'groups', 'test-group');
    await fs.mkdir(groupDir, { recursive: true });
    await fs.copyFile(FIXTURE_GROUP_YAML, path.join(groupDir, 'group.yaml'));
    await setup(groupDir);
    vi.stubEnv('GITNEXUS_HOME', home);
    const svc = new GroupService({
      resolveRepo: vi.fn(),
      impact: vi.fn(),
      query: vi.fn(),
      impactByUid: vi.fn(),
      context: vi.fn(),
      ...port,
    } as GroupToolPort);
    const scope = createFaultScope();
    const result = await scope.run(() => fn(svc, groupDir));
    return { result, fault: scope.fault() };
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  }
}

describe('group service fault classes', () => {
  const contracts = (svc: GroupService) => svc.groupContracts({ name: 'test-group' });

  it.each([
    ['no contracts.json (never synced)', 'client', async () => {}],
    [
      'unparseable contracts.json',
      'server',
      (dir: string) => fs.writeFile(path.join(dir, 'contracts.json'), '{"contracts": ['),
    ],
    [
      'contracts.json with an invalid root',
      'server',
      (dir: string) => fs.writeFile(path.join(dir, 'contracts.json'), '[]'),
    ],
  ] as const)('group_contracts: %s is a %s fault', async (_label, expected, setup) => {
    const { result, fault } = await faultOfGroupCall(setup, contracts);
    expect(result).toMatchObject({ error: expect.any(String) });
    expect(fault).toBe(expected);
  });

  it('an unknown group is a client fault', async () => {
    const { result, fault } = await faultOfGroupCall(
      async () => {},
      (svc) => svc.groupContext({ name: 'no-such-group', target: 'x' }),
    );
    expect(result).toMatchObject({ error: expect.stringMatching(/not found/) });
    expect(fault).toBe('client');
  });

  it.each([
    ['an unclassified server failure', () => new Error('No indexed repositories'), 'server'],
    ['a client rejection', () => clientError('Repository "x" not found.'), 'client'],
  ] as const)(
    'group trace with no resolvable member keeps the class of %s',
    async (_label, failure, expected) => {
      const { result, fault } = await faultOfGroupCall(
        async () => {},
        (svc) => svc.groupTrace({ name: 'test-group', from: 'a', to: 'b' }),
        {
          resolveRepo: vi.fn(async () => Promise.reject(failure())),
          trace: vi.fn(),
          resolveSymbol: vi.fn(),
        },
      );
      expect(result).toMatchObject({ error: 'No resolvable repos in this group.' });
      expect(fault).toBe(expected);
    },
  );

  // test-backend and test-frontend are the two members of the fixture group.
  const failAfter = (ms: number, err: Error) =>
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(err), ms));

  it.each([
    ['the client failure first', 1, 20],
    ['the server failure first', 20, 1],
  ] as const)(
    'group trace with mixed member failures is a server fault, %s',
    async (_label, clientDelay, serverDelay) => {
      const { result, fault } = await faultOfGroupCall(
        async () => {},
        (svc) => svc.groupTrace({ name: 'test-group', from: 'a', to: 'b' }),
        {
          resolveRepo: vi.fn(async (registryName: string) =>
            registryName === 'test-backend'
              ? failAfter(clientDelay, clientError('Repository "test-backend" not found.'))
              : failAfter(serverDelay, new Error('registry read failed')),
          ),
          trace: vi.fn(),
          resolveSymbol: vi.fn(),
        },
      );
      expect(result).toMatchObject({ error: 'No resolvable repos in this group.' });
      expect(fault).toBe('server');
    },
  );

  /**
   * A group call through tools/call: `run` stands in for the backend's group
   * dispatch, and the result is the call's JSON with the `_meta` it carries.
   */
  const groupCallThroughServer = (
    setup: (groupDir: string) => Promise<void>,
    port: Partial<GroupToolPort>,
    tool: { name: string; arguments: Record<string, unknown> },
    run: (svc: GroupService) => Promise<unknown>,
  ) =>
    faultOfGroupCall(
      setup,
      async (svc) => {
        const backend = {
          callTool: vi.fn(() => run(svc)),
          listRepos: vi.fn().mockResolvedValue([]),
          countRepos: vi.fn().mockResolvedValue(0),
          cachedRepoCount: vi.fn().mockReturnValue(0),
          getContext: vi.fn().mockReturnValue(null),
          disconnect: vi.fn().mockResolvedValue(undefined),
        };
        const server = createMCPServer(backend as never);
        const client = new Client({ name: 'group-fault-client', version: '0.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        try {
          await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
          const response = CallToolResultSchema.parse(await client.callTool(tool));
          return {
            result: JSON.parse(
              response.content[0].type === 'text'
                ? response.content[0].text.split('\n\n---')[0]
                : '',
            ),
            meta: response._meta,
          };
        } finally {
          await client.close();
          await server.close();
        }
      },
      port,
    ).then(
      ({ result }) => result as { result: Record<string, unknown>; meta?: Record<string, unknown> },
    );

  /** Group trace through tools/call: its result and the fault class the response carries. */
  const traceThroughServer = (
    setup: (groupDir: string) => Promise<void>,
    port: Partial<GroupToolPort>,
  ) =>
    groupCallThroughServer(
      setup,
      port,
      { name: 'trace', arguments: { from: 'a', to: 'b', repo: '@test-group' } },
      (svc) => svc.groupTrace({ name: 'test-group', from: 'a', to: 'b' }),
    );

  const reachableBackend = async (registryName?: string) => ({
    id: registryName,
    name: registryName,
    repoPath: `/${registryName}`,
    storagePath: `/${registryName}/.gitnexus`,
  });
  const unreachableBackend = async (registryName?: string) => {
    if (registryName === 'test-backend') throw new Error('registry read failed');
    return reachableBackend(registryName);
  };
  const symbolIn = (id: string) => ({
    kind: 'ok' as const,
    symbol: { id, name: id, type: 'Function', filePath: 'src/x.ts', startLine: 1, endLine: 2 },
  });
  /** Adds a third member, so the two endpoints can resolve in different repos. */
  const addWorker = async (dir: string) => {
    const file = path.join(dir, 'group.yaml');
    const yaml = await fs.readFile(file, 'utf8');
    await fs.writeFile(
      file,
      yaml.replace(
        '  app/frontend: test-frontend\n',
        '  app/frontend: test-frontend\n  app/worker: test-worker\n',
      ),
    );
  };
  /** `a` resolves in the frontend and `b` in the worker; anything else is not found. */
  const endpointsAcrossRepos = async (handle: { id: string }, query: { name?: string }) =>
    (handle.id === 'test-frontend' && query.name === 'a') ||
    (handle.id === 'test-worker' && query.name === 'b')
      ? symbolIn(`${handle.id}:${query.name}`)
      : { kind: 'not_found' as const };

  // The trace ran without one member, so its answer may be incomplete: a
  // result without an error carries the server class of that failure.
  it.each([
    ['not_found', async () => ({ kind: 'not_found' as const })],
    ['ok', async (_handle: unknown, query: { name?: string }) => symbolIn(query.name ?? '')],
  ] as const)(
    'one unreachable member gives a %s result without an error the server class',
    async (status, resolveSymbol) => {
      const { result, meta } = await traceThroughServer(async () => {}, {
        resolveRepo: unreachableBackend,
        trace: vi.fn(async () => ({ status: 'ok', hops: [], edges: [] })),
        resolveSymbol: vi.fn(resolveSymbol),
      });
      expect(result).toMatchObject({ status });
      expect(result).not.toHaveProperty('error');
      expect(meta?.[MCP_FAULT_META_KEY]).toBe('server');
    },
  );

  it('a member the registry does not list leaves an ok trace result without a key', async () => {
    const { result, meta } = await traceThroughServer(async () => {}, {
      resolveRepo: async (registryName?: string) => {
        if (registryName === 'test-backend')
          throw clientError('Repository "test-backend" not found.');
        return reachableBackend(registryName);
      },
      trace: vi.fn(async () => ({ status: 'ok', hops: [], edges: [] })),
      resolveSymbol: vi.fn(async (_handle: unknown, query: { name?: string }) =>
        symbolIn(query.name ?? ''),
      ),
    });
    expect(result).toMatchObject({ status: 'ok' });
    expect(meta).toBeUndefined();
  });

  /**
   * Group impact through tools/call whose local phase rejects with `failure`:
   * at once, or only after its timeout fired, once the timed-out result exists
   * and before the response is built.
   */
  const groupImpactThroughServer = (
    when: 'before the timeout' | 'after the timeout',
    failure: Error = new Error('graph read failed'),
  ) => {
    let rejectLocal: (error: Error) => void = () => {};
    return groupCallThroughServer(
      async () => {},
      {
        resolveRepo: reachableBackend,
        impact: vi.fn(() =>
          when === 'before the timeout'
            ? Promise.reject(failure)
            : new Promise<never>((_resolve, reject) => {
                rejectLocal = reject;
              }),
        ),
      },
      { name: 'impact', arguments: { target: 'x', direction: 'upstream', repo: '@test-group' } },
      async (svc) => {
        const result = await svc.groupImpact({
          name: 'test-group',
          repo: 'app/backend',
          target: 'x',
          direction: 'upstream',
          timeoutMs: 100,
        });
        rejectLocal(failure);
        await new Promise((resolve) => setTimeout(resolve, 0));
        return result;
      },
    );
  };

  it('a local impact that rejects after its timeout leaves the timed-out result without a key', async () => {
    const { result, meta } = await groupImpactThroughServer('after the timeout');
    expect(result).toMatchObject({ local: { error: 'Local impact timed out', partial: true } });
    expect(result).not.toHaveProperty('error');
    expect(meta).toBeUndefined();
  });

  // The failure that decides the race keeps its own class.
  it.each([
    ['an unmarked', 'server', new Error('graph read failed')],
    ['a client-marked', 'client', clientError('bad request')],
  ] as const)(
    'a local impact that rejects before its timeout with %s error is a %s fault',
    async (_label, fault, failure) => {
      const { result, meta } = await groupImpactThroughServer('before the timeout', failure);
      expect(result).toMatchObject({
        error: `Local impact failed for app/backend: ${failure.message}`,
      });
      expect(meta?.[MCP_FAULT_META_KEY]).toBe(fault);
    },
  );

  const groupQueryThroughServer = (port: Partial<GroupToolPort>) =>
    groupCallThroughServer(
      async () => {},
      port,
      { name: 'query', arguments: { search_query: 'auth', repo: '@test-group' } },
      (svc) => svc.groupQuery({ name: 'test-group', query: 'auth' }),
    );

  it('a group query member whose search fails gives the result the server class', async () => {
    const { result, meta } = await groupQueryThroughServer({
      resolveRepo: reachableBackend,
      query: vi.fn(async (handle: { id?: string }) => {
        if (handle.id === 'test-backend') throw new Error('search failed');
        return { processes: [{ id: 'p1', summary: 'auth' }] };
      }),
    });
    expect(result).not.toHaveProperty('error');
    expect(result.per_repo).toEqual([
      { repo: 'app/backend', count: 0 },
      { repo: 'app/frontend', count: 1 },
    ]);
    expect(meta?.[MCP_FAULT_META_KEY]).toBe('server');
  });

  it('a group query member the registry does not list leaves the result without a key', async () => {
    const { result, meta } = await groupQueryThroughServer({
      resolveRepo: async (registryName?: string) => {
        if (registryName === 'test-backend')
          throw clientError('Repository "test-backend" not found.');
        return reachableBackend(registryName);
      },
      query: vi.fn(async () => ({ processes: [{ id: 'p1', summary: 'auth' }] })),
    });
    expect(result).not.toHaveProperty('error');
    expect(meta).toBeUndefined();
  });

  it('a group context member that fails gives the result the server class', async () => {
    const { result, meta } = await groupCallThroughServer(
      async () => {},
      {
        resolveRepo: reachableBackend,
        context: vi.fn(async (handle: { id?: string }) => {
          if (handle.id === 'test-backend') throw new Error('context read failed');
          return { status: 'found', symbol: { name: 'auth', filePath: 'src/x.ts' } };
        }),
      },
      { name: 'context', arguments: { name: 'auth', repo: '@test-group' } },
      (svc) => svc.groupContext({ name: 'test-group', target: 'auth' }),
    );
    expect(result).not.toHaveProperty('error');
    expect(result.results).toContainEqual(
      expect.objectContaining({ payload: { error: 'context read failed' } }),
    );
    expect(meta?.[MCP_FAULT_META_KEY]).toBe('server');
  });

  it('one unreachable member makes a later error result a server fault', async () => {
    // A third member resolves too, so the trace reaches the bridge, which was
    // never synced: alone, that error is the caller's.
    const { result, meta } = await traceThroughServer(addWorker, {
      resolveRepo: unreachableBackend,
      trace: vi.fn(),
      resolveSymbol: vi.fn(endpointsAcrossRepos),
    });
    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/^No bridge\.lbug/),
    });
    expect(meta?.[MCP_FAULT_META_KEY]).toBe('server');
  });

  it('a member whose symbol lookup fails makes a later error result a server fault', async () => {
    // The other two members resolve one endpoint each, so the trace reaches the
    // bridge, which was never synced: alone, that error is the caller's.
    const { result, meta } = await traceThroughServer(addWorker, {
      resolveRepo: reachableBackend,
      trace: vi.fn(),
      resolveSymbol: vi.fn(async (handle: { id: string }, query: { name?: string }) => {
        if (handle.id === 'test-backend') throw new Error('symbol lookup failed');
        return endpointsAcrossRepos(handle, query);
      }),
    });
    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/^No bridge\.lbug/),
    });
    expect(meta?.[MCP_FAULT_META_KEY]).toBe('server');
  });

  /** Both endpoints resolve in the frontend member only, so the trace stays in that repo. */
  const endpointsInFrontend = async (handle: { id: string }, query: { name?: string }) =>
    handle.id === 'test-frontend'
      ? symbolIn(`${handle.id}:${query.name}`)
      : { kind: 'not_found' as const };

  // The segment runs through LocalBackend's own trace, whose graph read fails:
  // the trace answers not_found, and the failed read is the only sign of it.
  it('a same-repo segment whose graph read fails gives a not_found result the server class', async () => {
    const backend = new LocalBackend();
    const internals = backend as unknown as {
      _traceImpl: () => Promise<unknown>;
      traceForGroup: NonNullable<GroupToolPort['trace']>;
    };
    vi.spyOn(internals, '_traceImpl').mockRejectedValue(new Error('graph read failed'));
    const { result, meta } = await traceThroughServer(async () => {}, {
      resolveRepo: reachableBackend,
      trace: (handle, params) => internals.traceForGroup(handle, params),
      resolveSymbol: vi.fn(endpointsInFrontend),
    });
    expect(internals._traceImpl).toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'not_found' });
    expect(result).not.toHaveProperty('error');
    expect(meta?.[MCP_FAULT_META_KEY]).toBe('server');
  });

  it('a member whose symbol lookup fails gives an ok result the server class', async () => {
    const { result, meta } = await traceThroughServer(async () => {}, {
      resolveRepo: reachableBackend,
      trace: vi.fn(async () => ({ status: 'ok', hops: [], edges: [] })),
      resolveSymbol: vi.fn(async (handle: { id: string }, query: { name?: string }) => {
        if (handle.id === 'test-backend') throw new Error('symbol lookup failed');
        return endpointsInFrontend(handle, query);
      }),
    });
    expect(result).toMatchObject({ status: 'ok' });
    expect(result).not.toHaveProperty('error');
    expect(meta?.[MCP_FAULT_META_KEY]).toBe('server');
  });

  /**
   * The error group_list throws for `name`, after `setup` breaks the groups
   * directory, and the fault class its scope recorded.
   */
  const thrownByGroupList = async (
    setup: (groupDir: string) => Promise<void>,
    name = 'test-group',
  ) => {
    let error: unknown;
    const { result, fault } = await faultOfGroupCall(setup, async (svc) =>
      svc.groupList({ name }).catch((err: unknown) => {
        error = err;
        return undefined;
      }),
    );
    return { result, error: error as NodeJS.ErrnoException | undefined, fault };
  };

  const dirBecomesFile = async (dir: string) => {
    await fs.rm(dir, { recursive: true });
    await fs.writeFile(dir, 'x');
  };

  it.each([
    ['ENOTDIR', 'an existing group directory', async () => {}],
    ['EISDIR', 'an existing group directory', async () => {}],
    ['EACCES', 'an existing group directory', async () => {}],
    ['EIO', 'an existing group directory', async () => {}],
    ['ENAMETOOLONG', 'an ordinary group name', async () => {}],
    // Windows reports ENOENT where POSIX reports ENOTDIR for a directory that is a file.
    ['ENOENT', 'a group directory that is a file', dirBecomesFile],
  ] as const)(
    'a group.yaml read failing with %s for %s is a server fault',
    async (code, _label, setup) => {
      groupYamlFailure.code = code;
      const { error, fault } = await thrownByGroupList(setup);
      expect(error?.code).toBe(code);
      expect(faultOf(error)).toBeUndefined();
      expect(fault).toBe('server');
    },
  );

  it('a group.yaml read failing with ENAMETOOLONG for a name over the file-name limit is a client fault', async () => {
    groupYamlFailure.code = 'ENAMETOOLONG';
    const { error, fault } = await thrownByGroupList(async () => {}, 'a'.repeat(300));
    expect(error?.code).toBe('ENAMETOOLONG');
    expect(faultOf(error)).toBe('client');
    expect(fault).toBe('client');
  });

  it('a missing group.yaml in an existing group directory is a client fault', async () => {
    const { result, error, fault } = await thrownByGroupList((dir) =>
      fs.rm(path.join(dir, 'group.yaml')),
    );
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ error: expect.stringMatching(/^Group "test-group" not found/) });
    expect(fault).toBe('client');
  });

  // The rest use the real filesystem. Windows reports ENOENT for a path through
  // a file and for an over-long name, where POSIX systems report ENOTDIR and
  // ENAMETOOLONG; the class must not depend on which.
  const onWindows = (posixCode: string) => (process.platform === 'win32' ? 'ENOENT' : posixCode);

  it.each([
    [
      'group.yaml is a directory',
      'EISDIR',
      async (dir: string) => {
        await fs.rm(path.join(dir, 'group.yaml'));
        await fs.mkdir(path.join(dir, 'group.yaml'));
      },
    ],
    ['the group directory is a file', onWindows('ENOTDIR'), dirBecomesFile],
    [
      'the groups root is a file',
      onWindows('ENOTDIR'),
      (dir: string) => dirBecomesFile(path.dirname(dir)),
    ],
  ] as const)('reading group.yaml when %s is a server fault', async (_label, code, setup) => {
    const { error, fault } = await thrownByGroupList(setup);
    expect(error?.code).toBe(code);
    expect(faultOf(error)).toBeUndefined();
    expect(fault).toBe('server');
  });

  it.for([
    ['group.yaml', (dir: string) => path.join(dir, 'group.yaml'), 'file'],
    ['the group directory', (dir: string) => dir, 'dir'],
    ['the groups root', (dir: string) => path.dirname(dir), 'dir'],
  ] as const)('%s as a broken link is a server fault', async ([, level, type], ctx) => {
    const { error, fault } = await thrownByGroupList(async (dir) => {
      const link = level(dir);
      await fs.rm(link, { recursive: true });
      try {
        await fs.symlink(path.join(path.dirname(link), 'missing-target'), link, type);
      } catch (err) {
        if (['EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) ctx.skip();
        throw err;
      }
    });
    expect(error?.code).toBe('ENOENT');
    expect(fault).toBe('server');
  });

  it.for([
    ['contracts.json', (svc: GroupService) => svc.groupContracts({ name: 'test-group' })],
    ['bridge.lbug', (_svc: GroupService, dir: string) => ensureBridgeReady(dir)],
  ] as const)('%s as a broken link is a server fault', async ([file, read], ctx) => {
    const { result, fault } = await faultOfGroupCall(async (dir) => {
      try {
        await fs.symlink(path.join(dir, 'missing-target'), path.join(dir, file), 'file');
      } catch (err) {
        if (['EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) ctx.skip();
        throw err;
      }
    }, read);
    expect(result).toMatchObject({ error: expect.any(String) });
    expect(fault).toBe('server');
  });

  // What Windows reports for each case: ENOENT whether the group is missing or
  // a level of its path is a file. Only the second is broken storage.
  describe('with Windows path errors', () => {
    afterEach(() => {
      groupYamlFailure.windowsPaths = false;
      groupYamlFailure.stat = undefined;
    });

    // The levels below the failing one are missing, so the walk reaches it.
    const groupDirOf = (dir: string) => dir;
    const groupsRootOf = (dir: string) => path.dirname(dir);
    const homeOf = (dir: string) => path.dirname(path.dirname(dir));
    it.each([
      ['EIO', 'the group directory', groupDirOf, groupDirOf],
      ['EACCES', 'the groups root', groupDirOf, groupsRootOf],
      ['EPERM', 'the GitNexus home', groupsRootOf, homeOf],
    ])(
      'ENOENT when %s on %s hides the path is a server fault',
      async (code, _label, removed, failing) => {
        groupYamlFailure.code = 'ENOENT';
        const { error, fault } = await thrownByGroupList(async (dir) => {
          await fs.rm(removed(dir), { recursive: true });
          groupYamlFailure.stat = { path: failing(dir), code };
        });
        expect(error?.code).toBe('ENOENT');
        expect(fault).toBe('server');
      },
    );

    it.each([
      ['the group directory', (dir: string) => dir],
      ['the groups root', (dir: string) => path.dirname(dir)],
      ['the GitNexus home', (dir: string) => path.dirname(path.dirname(dir))],
    ])('ENOENT because %s is a file is a server fault', async (_label, level) => {
      groupYamlFailure.windowsPaths = true;
      const { error, fault } = await thrownByGroupList((dir) => dirBecomesFile(level(dir)));
      expect(error?.code).toBe('ENOENT');
      expect(fault).toBe('server');
    });

    // The walk goes past the GitNexus home, up to the root of the filesystem.
    it.each([
      ['a file', 'server', (above: string) => fs.writeFile(above, 'x')],
      ['missing', 'client', async () => {}],
    ] as const)(
      'ENOENT because a level above the GitNexus home is %s is a %s fault',
      async (_label, expected, setup) => {
        const { loadGroupConfig } = await import('../../src/core/group/config-parser.js');
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-group-above-home-'));
        try {
          const above = path.join(root, 'above');
          await setup(above);
          groupYamlFailure.windowsPaths = true;
          const error = await loadGroupConfig(
            path.join(above, 'home', 'groups', 'test-group'),
          ).then(
            () => undefined,
            (err: NodeJS.ErrnoException) => err,
          );
          expect(error?.code ?? (error as Error | undefined)?.name).toBe(
            expected === 'server' ? 'ENOENT' : 'GroupNotFoundError',
          );
          expect(faultOf(error) ?? 'server').toBe(expected);
        } finally {
          await fs.rm(root, { recursive: true, force: true });
        }
      },
    );

    // Neither file is read through group.yaml, so each takes the same check.
    const syncedFiles = [
      ['contracts.json', (svc: GroupService) => svc.groupContracts({ name: 'test-group' })],
      ['bridge.lbug', (_svc: GroupService, dir: string) => ensureBridgeReady(dir)],
    ] as const;

    it.each(
      syncedFiles.flatMap(([file, read]) => [
        [file, 'the group directory', (dir: string) => dir, read] as const,
        [file, 'the groups root', (dir: string) => path.dirname(dir), read] as const,
        [
          file,
          'the GitNexus home',
          (dir: string) => path.dirname(path.dirname(dir)),
          read,
        ] as const,
      ]),
    )('reading %s when %s is a file is a server fault', async (_file, _label, level, read) => {
      groupYamlFailure.windowsPaths = true;
      const { result, fault } = await faultOfGroupCall((dir) => dirBecomesFile(level(dir)), read);
      expect(result).toMatchObject({ error: expect.any(String) });
      expect(fault).toBe('server');
    });

    it.each(syncedFiles)(
      'a missing %s in an existing group is a client fault',
      async (_file, read) => {
        groupYamlFailure.windowsPaths = true;
        const { result, fault } = await faultOfGroupCall(async () => {}, read);
        expect(result).toMatchObject({
          error: expect.stringMatching(/^No (contracts\.json|bridge\.lbug)/),
        });
        expect(fault).toBe('client');
      },
    );

    // A sync writes meta.json after contracts.json and bridge.lbug, so with it
    // present a missing one was lost rather than never written.
    it.each(syncedFiles)(
      'a missing %s next to the metadata of a past sync is a server fault',
      async (_file, read) => {
        const { result, fault } = await faultOfGroupCall(
          (dir) =>
            fs.writeFile(
              path.join(dir, 'meta.json'),
              JSON.stringify({
                version: BRIDGE_SCHEMA_VERSION,
                generatedAt: '2026-01-01T00:00:00.000Z',
                missingRepos: [],
              }),
            ),
          read,
        );
        expect(result).toMatchObject({
          error: expect.stringMatching(/^No (contracts\.json|bridge\.lbug)/),
        });
        expect(fault).toBe('server');
      },
    );

    // Any one file a sync writes shows a sync ran, so another one missing is lost.
    it.each([
      [
        'bridge.lbug',
        'contracts.json',
        (_svc: GroupService, dir: string) => ensureBridgeReady(dir),
      ],
      [
        'contracts.json',
        'bridge.lbug',
        (svc: GroupService) => svc.groupContracts({ name: 'test-group' }),
      ],
    ] as const)(
      'a missing %s after a sync that wrote %s is a server fault',
      async (_missing, written, read) => {
        const { result, fault } = await faultOfGroupCall(
          (dir) => fs.writeFile(path.join(dir, written), 'x'),
          read,
        );
        expect(result).toMatchObject({
          error: expect.stringMatching(/^No (contracts\.json|bridge\.lbug)/),
        });
        expect(fault).toBe('server');
      },
    );

    it.each([
      ['the group directory', (dir: string) => dir],
      ['the groups root', (dir: string) => path.dirname(dir)],
      ['the GitNexus home', (dir: string) => path.dirname(path.dirname(dir))],
    ])('ENOENT because %s is missing is a client fault', async (_label, level) => {
      groupYamlFailure.windowsPaths = true;
      const { result, error, fault } = await thrownByGroupList((dir) =>
        fs.rm(level(dir), { recursive: true }),
      );
      expect(error).toBeUndefined();
      expect(result).toMatchObject({
        error: expect.stringMatching(/^Group "test-group" not found/),
      });
      expect(fault).toBe('client');
    });
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'an unreadable group.yaml is a server fault',
    async () => {
      const { error, fault } = await thrownByGroupList((dir) =>
        fs.chmod(path.join(dir, 'group.yaml'), 0o000),
      );
      expect(error?.code).toBe('EACCES');
      expect(faultOf(error)).toBeUndefined();
      expect(fault).toBe('server');
    },
  );

  it('a group name too long for the filesystem is a client fault', async () => {
    const name = 'a'.repeat(300);
    expect(() => validateGroupName(name)).not.toThrow();
    const { result, error, fault } = await thrownByGroupList(async () => {}, name);
    if (process.platform === 'win32') {
      // ENOENT: the group cannot exist under that name.
      expect(error).toBeUndefined();
      expect(result).toMatchObject({ error: expect.stringMatching(/ not found\./) });
    } else {
      expect(error?.code).toBe('ENAMETOOLONG');
      expect(faultOf(error)).toBe('client');
    }
    expect(fault).toBe('client');
  });

  it('group_contracts for a group name too long for the filesystem is a client fault', async () => {
    const name = 'a'.repeat(300);
    const { result, fault } = await faultOfGroupCall(
      async () => {},
      (svc) => svc.groupContracts({ name }),
    );
    // Windows reports ENOENT: the group cannot have been synced under that name.
    expect(result).toMatchObject({
      error: expect.stringMatching(
        process.platform === 'win32' ? /^No contracts\.json/ : /ENAMETOOLONG/,
      ),
    });
    expect(fault).toBe('client');
  });

  // Windows reports ENOENT for this path too, which reads as a group that does
  // not exist: the injected ENAMETOOLONG case above covers the class there.
  it.skipIf(process.platform === 'win32')(
    'an over-long groups root with an ordinary name is a server fault',
    async () => {
      const { loadGroupConfig } = await import('../../src/core/group/config-parser.js');
      // Each component fits the file-name limit; together they exceed the path limit.
      const root = path.join(os.tmpdir(), ...Array.from({ length: 24 }, () => 'r'.repeat(200)));
      const error = await loadGroupConfig(path.join(root, 'groups', 'test-group')).then(
        () => undefined,
        (err: NodeJS.ErrnoException) => err,
      );
      expect(error?.code).toBe('ENAMETOOLONG');
      expect(faultOf(error)).toBeUndefined();
    },
  );
});
