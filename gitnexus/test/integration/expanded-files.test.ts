import { execFileSync } from 'node:child_process';
import { writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTempDir } from '../helpers/test-db.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { expandedQuery } from '../../src/cli/expanded-query.js';

it('isolates colliding names and zero-based symbol lines in a real pinned branch', async () => {
  const home = await createTempDir('expand-home-');
  const repo = await createTempDir('expand-repo-');
  vi.stubEnv('GITNEXUS_HOME', home.dbPath);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo.dbPath, stdio: 'pipe' });
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
  };
  const backend = new LocalBackend();
  try {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    const hooks = { onProgress: () => {} };
    git('init', '-b', 'main');
    const source = 'export function openSession() { return true; }\n';
    const flat = path.join(repo.dbPath, 'flat.ts');
    await writeFile(flat, source);
    commit();
    await runFullAnalysis(repo.dbPath, {}, hooks);
    git('checkout', '-b', 'feature/x');
    await rename(flat, path.join(repo.dbPath, 'feature.ts'));
    await writeFile(path.join(repo.dbPath, 'other.ts'), '\n' + source);
    commit();
    await runFullAnalysis(repo.dbPath, { branch: 'feature/x' }, hooks);
    await backend.init();
    const search = (branch: string) =>
      expandedQuery(backend, 'openSession', { repo: repo.dbPath, branch });
    const pinned = await search('feature/x');
    expect(pinned.files).toHaveLength(2);
    expect(pinned.files).toEqual(
      expect.arrayContaining([
        { filePath: 'feature.ts', name: 'openSession', startLine: 1 },
        { filePath: 'other.ts', name: 'openSession', startLine: 2 },
      ]),
    );
    expect((await search('main')).files).toEqual([
      { filePath: 'flat.ts', name: 'openSession', startLine: 1 },
    ]);
  } finally {
    await backend.disconnect();
    vi.unstubAllEnvs();
    await repo.cleanup();
    await home.cleanup();
  }
}, 180_000);
