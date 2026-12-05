import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseGroupConfig } from '../../../src/core/group/config-parser.js';
import { runGroupImpact } from '../../../src/core/group/cross-impact.js';
import {
  closeAllCachedBridges,
  getCachedBridgeReadOnly,
  queryBridge,
  writeBridge,
} from '../../../src/core/group/bridge-db.js';
import type { GroupToolPort } from '../../../src/core/group/service.js';
import { syncGroup } from '../../../src/core/group/sync.js';

// Member indexes and registry are isolated. The impact test writes a real temporary bridge.
vi.mock('../../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: async () => {},
  pinRepo: () => () => {},
  executeParameterized: async () => [],
  getMaxResidentRepos: () => 5,
}));

vi.mock('../../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/storage/repo-manager.js')>()),
  readRegistryStrict: async () => [],
  readRegistry: async () => [],
}));

const yaml = `
version: 1
name: sockets
repos:
  backend: backend
  relay: relay
  frontend: frontend
detect:
  http: false
  grpc: false
  thrift: false
  topics: false
  socketio: true
socketio_servers:
  relay/server.ts: https://events.example
`;

function fixture(broadcast: boolean) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-sync-'));
  function write(file: string, source: string) {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  write('groups/sockets/group.yaml', yaml);
  write(
    'backend/sender.py',
    [
      'import socketio',
      'sio = socketio.AsyncClient()',
      'async def send():',
      '    await sio.connect("https://events.example", namespaces=["/jobs"])',
      '    await sio.emit("progress", {}, namespace="/jobs")',
    ].join('\n'),
  );
  write(
    'relay/server.ts',
    `
    import { Server } from 'socket.io';
    const server = new Server(3000);
    server.of('/jobs').on('connection', socket => {
      socket.on('progress', data => {
        ${broadcast ? "server.of('/jobs').emit('progress', data);" : 'console.log(data);'}
      });
    });
    server.of('/jobs').emit('unrelated-event', {});
  `,
  );
  for (const [file, url, options = ''] of [
    ['first.ts', 'https://events.example/jobs'],
    ['second.tsx', 'https://events.example/jobs', ', { reconnection: true }'],
    ['custom.ts', 'https://events.example/jobs', ", { path: '/other/socket.io' }"],
    ['dynamic.ts', 'https://events.example/jobs', ', optionsFromEnvironment'],
    ['spread.ts', 'https://events.example/jobs', ', { ...optionsFromEnvironment }'],
    ['unrelated.ts', 'https://other.example/jobs'],
    ['private.ts', 'https://events.example/private'],
  ]) {
    write(
      'frontend/' + file,
      `
      import { io } from 'socket.io-client';
      let listener = io('${url}'${options});
      function setup() { listener.on('progress', handler); }
    `,
    );
  }
  const options = {
    skipWrite: true,
    resolveRepoHandle: async (id: string, repo: string) => ({
      id,
      path: repo,
      repoPath: path.join(home, repo),
      storagePath: path.join(home, repo, '.gitnexus'),
    }),
  };
  return { home, options, config: parseGroupConfig(yaml) };
}

it.each([true, false])('matches only the observed relay hops (broadcast=%s)', async (broadcast) => {
  const { home, options, config } = fixture(broadcast);
  try {
    const disabled = await syncGroup(
      { ...config, detect: { ...config.detect, socketio: false } },
      options,
    );
    expect(disabled.crossLinks).toEqual([]);
    const result = await syncGroup(config, options);
    expect(result.failedRepos).toEqual([]);
    expect(result.missingRepos).toEqual([]);
    const edges = result.crossLinks
      .map((l) => [l.from.symbolUid, l.to.symbolUid, l.matchType])
      .sort();
    const incoming = ['File:server.ts', 'File:sender.py', 'exact'];
    expect(edges).toEqual(
      broadcast
        ? [
            ['File:first.ts', 'File:server.ts', 'exact'],
            ['File:second.tsx', 'File:server.ts', 'exact'],
            incoming,
          ]
        : [incoming],
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// Same native writer/read-only reopen limitation as manifest-synthetic-impact-lbug.
it.skipIf(process.platform === 'win32')(
  'group impact reaches both listener files through the persisted bridge',
  async () => {
    const { home, options, config } = fixture(true);
    try {
      const sync = await syncGroup(config, options);
      const report = await writeBridge(path.join(home, 'groups', 'sockets'), {
        contracts: sync.contracts,
        crossLinks: sync.crossLinks,
        repoSnapshots: {},
        missingRepos: [],
      });
      expect(report.linksInserted).toBe(3);
      const bridge = await getCachedBridgeReadOnly(path.join(home, 'groups', 'sockets'));
      if (!bridge) throw new Error('Expected persisted bridge');
      const mismatches = await queryBridge(
        bridge,
        `
        MATCH (a:Contract)-[l:ContractLink]->(b:Contract)
        WHERE a.contractId <> l.contractId OR b.contractId <> l.contractId
        RETURN l.contractId
      `,
      );
      expect(mismatches).toEqual([]);
      const impactByUid = vi.fn(async () => null);
      const port: GroupToolPort = {
        resolveRepo: vi.fn(async (name: string) => ({
          id: name,
          name,
          repoPath: name,
          storagePath: path.join(home, name),
        })),
        impact: vi.fn(async () => ({
          target: { id: 'File:server.ts', filePath: 'server.ts' },
          byDepth: {},
          summary: { direct: 0, processes_affected: 0, modules_affected: 0 },
          risk: 'LOW',
        })),
        impactByUid,
        query: vi.fn(),
        context: vi.fn(),
      };
      const impact = await runGroupImpact(
        { port, gitnexusDir: home },
        {
          name: 'sockets',
          repo: 'relay',
          target: 'server.ts',
          direction: 'upstream',
        },
      );
      if ('error' in impact) throw new Error(impact.error);
      expect(impactByUid.mock.calls.map((args: unknown[]) => args[1]).sort()).toEqual([
        'File:first.ts',
        'File:second.tsx',
      ]);
    } finally {
      await closeAllCachedBridges();
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);
