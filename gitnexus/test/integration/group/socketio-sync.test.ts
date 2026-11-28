import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseGroupConfig } from '../../../src/core/group/config-parser.js';
import { syncGroup } from '../../../src/core/group/sync.js';

// Use temporary source files without opening a database or reading the user's registry.
vi.mock('../../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: async () => {},
  pinRepo: () => () => {},
  executeParameterized: async () => [],
  getMaxResidentRepos: () => 5,
}));

vi.mock('../../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/storage/repo-manager.js')>(),
  readRegistryStrict: async () => [],
  readRegistry: async () => [],
}));

it('links a TypeScript listener to the Python sender of the same Socket.IO event', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-sync-'));
  try {
    const config = parseGroupConfig(`
version: 1
name: socketio-test
repos:
  backend: python-service
  frontend: web-client
detect:
  http: false
  grpc: false
  thrift: false
  topics: false
  socketio: true
`);

    const files = [
      {
        repo: 'backend',
        file: 'sender.py',
        code: [
          'import socketio',
          'sio = socketio.AsyncClient()',
          'async def send_progress():',
          '    await sio.emit("question.progress", {"percent": 50})',
        ].join('\n'),
      },
      {
        repo: 'frontend',
        file: 'client.tsx',
        code: [
          "import { io } from 'socket.io-client';",
          'const socket = io();',
          "function Progress() {",
          "  useEffect(() => { socket.on('question.progress', () => {}); }, []);",
          "  return <progress />;",
          "}",
        ].join('\n'),
      },
    ];

    for (const { repo, file, code } of files) {
      const dir = path.join(root, repo);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, file), code);
    }

    const options = {
      skipWrite: true,
      resolveRepoHandle: async (id: string, repo: string) => {
        const dir = path.join(root, repo);
        return { id, path: repo, repoPath: dir, storagePath: path.join(dir, '.gitnexus') };
      },
    };

    const disabled = await syncGroup({
      ...config,
      detect: { ...config.detect, socketio: false },
    }, options);
    expect(disabled.failedRepos).toEqual([]);
    expect(disabled.missingRepos).toEqual([]);
    expect(disabled.crossLinks).toHaveLength(0);

    const result = await syncGroup(config, options);
    expect(result.failedRepos).toEqual([]);
    expect(result.missingRepos).toEqual([]);
    expect(result.crossLinks).toHaveLength(1);
    expect(result.crossLinks[0]).toMatchObject({
      type: 'socketio',
      contractId: 'socketio::question.progress',
      matchType: 'exact',
      from: { repo: 'frontend', symbolRef: { filePath: 'client.tsx' } },
      to: { repo: 'backend', symbolRef: { filePath: 'sender.py' } },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
