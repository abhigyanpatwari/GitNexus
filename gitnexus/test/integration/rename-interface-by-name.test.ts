/**
 * An interface found by its name keeps its kind. context() used to report it as
 * a Class, and rename, which compares that kind with the label of the graph
 * node, then refused every interface with `stale_graph` on a fresh index. The
 * same rename by UID worked.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

const SOURCES: Record<string, string> = {
  '.gitignore': '.gitnexus/\n',
  'src/types.ts': 'export interface Storable {\n  save(): string;\n}\n',
  'src/cart.ts':
    "import type { Storable } from './types';\n\nexport class Cart implements Storable {\n  save(): string {\n    return 'cart';\n  }\n}\n",
};

let temp: Awaited<ReturnType<typeof createTempDir>>;
let backend: LocalBackend;

beforeAll(async () => {
  temp = await createTempDir();
  const root = await fs.realpath(temp.dbPath);
  vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
  vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
  vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
  vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
  const repo = path.join(root, 'app');
  for (const [file, source] of Object.entries(SOURCES)) {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), source);
  }
  initGitRepo(repo);
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
  commitAll(repo, 'app');
  await runFullAnalysis(
    repo,
    { skipAgentsMd: true, skipSkills: true, skipFts: true, registryName: 'app' },
    { onProgress: () => {} },
  );
  backend = new LocalBackend();
  expect(await backend.init()).toBe(true);
});

afterAll(async () => {
  await backend?.dispose();
  vi.unstubAllEnvs();
  await temp?.cleanup();
});

it('context names the kind of an interface and of a class found by name', async () => {
  for (const [name, kind] of [
    ['Storable', 'Interface'],
    ['Cart', 'Class'],
  ]) {
    const byName = await backend.callTool('context', { repo: 'app', name });
    expect(byName.symbol).toMatchObject({ name, kind });
    const byUid = await backend.callTool('context', { repo: 'app', uid: byName.symbol.uid });
    expect(byUid.symbol.kind).toBe(kind);
  }
});

it('rename previews an interface by name, as it does by UID', async () => {
  const plan = { repo: 'app', new_name: 'Savable', dry_run: true };
  const byName = await backend.callTool('rename', { ...plan, symbol_name: 'Storable' });
  expect(byName).toMatchObject({ status: 'success', total_edits: 3 });
  const byUid = await backend.callTool('rename', {
    ...plan,
    symbol_uid: 'Interface:src/types.ts:Storable',
  });
  expect(byName.changes).toEqual(byUid.changes);
});
