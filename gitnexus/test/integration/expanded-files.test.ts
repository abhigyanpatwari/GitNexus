import { execFileSync } from 'node:child_process';
import { writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTempDir } from '../helpers/test-db.js';
import { resolveAnalyzeInstallPolicy } from '../../src/core/lbug/extension-loader.js';
import { closeLbug, initLbug, loadFTSExtension } from '../../src/core/lbug/lbug-adapter.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { expandedQuery, supplement } from '../../src/cli/expanded-query.js';
import { stockPointers } from '../../src/cli/expanded-files.js';

it('isolates colliding names and zero-based symbol lines in a real pinned branch', async () => {
  const home = await createTempDir('expand-home-');
  const repo = await createTempDir('expand-repo-');
  vi.stubEnv('GITNEXUS_HOME', home.dbPath);
  vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
  vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
  vi.stubEnv('GITNEXUS_CONTENT_RETENTION', 'full');
  vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
  vi.stubEnv('GITNEXUS_SKIP_FTS', undefined);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo.dbPath, stdio: 'pipe' });
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
  };
  const backend = new LocalBackend();
  try {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    await initLbug(path.join(home.dbPath, 'fts-probe'));
    let ftsLoaded: boolean;
    try {
      ftsLoaded = await loadFTSExtension(undefined, { policy: resolveAnalyzeInstallPolicy() });
      if (!ftsLoaded && process.env.GITNEXUS_REQUIRE_FTS === '1') {
        throw new Error('FTS is required for expanded query integration tests');
      }
    } finally {
      await closeLbug();
    }
    const options = { skipFts: !ftsLoaded };
    const hooks = { onProgress: () => {} };
    git('init', '-b', 'main');
    const source = 'export function openSession() { return true; }\n';
    const flat = path.join(repo.dbPath, 'flat.ts');
    await writeFile(flat, source);
    commit();
    await runFullAnalysis(repo.dbPath, options, hooks);
    git('checkout', '-b', 'feature/x');
    await rename(flat, path.join(repo.dbPath, 'feature.ts'));
    await writeFile(path.join(repo.dbPath, 'other.ts'), '\n' + source);
    // As in compact-query, fill the stock definitions page with declarations
    // while keeping a File-only hit available to the branch's lexical search.
    const query = 'cold chain escalation';
    const policy = 'cold-chain-escalation.json';
    await writeFile(path.join(repo.dbPath, policy), JSON.stringify({ policy: query }));
    for (let i = 0; i < 8; i++) {
      const methods = ['reportIncident', 'buildAlert', 'recordEvent'].map(
        (name) => `export function ${name}() { return '${i} ${query}'; }`,
      );
      await writeFile(path.join(repo.dbPath, `carrier${i}.ts`), methods.join('\n'));
    }
    await writeFile(
      path.join(repo.dbPath, 'factory.ts'),
      'export function make() { return { message: "ok" }; }',
    );
    await writeFile(path.join(repo.dbPath, 'z.json'), '{"label":"needle needle needle"}');
    await writeFile(path.join(repo.dbPath, 'a.json'), '{"label":"needle"}');
    commit();
    await runFullAnalysis(repo.dbPath, { ...options, branch: 'feature/x' }, hooks);
    await backend.init();
    const search = (branch: string) =>
      expandedQuery(backend, 'openSession', { repo: repo.dbPath, branch });
    const pinned = await search('feature/x');
    if (!ftsLoaded) {
      expect(pinned).toMatchObject({
        partial: true,
        files: expect.any(Array),
        warning: expect.any(String),
      });
      return;
    }
    expect(pinned).not.toHaveProperty('partial', true);
    expect(pinned.files).toHaveLength(2);
    expect(pinned.files).toEqual(
      expect.arrayContaining([
        { filePath: 'feature.ts', name: 'openSession', startLine: 1 },
        { filePath: 'other.ts', name: 'openSession', startLine: 2 },
      ]),
    );
    const main = await search('main');
    expect(main).not.toHaveProperty('partial', true);
    expect(main.files).toEqual([{ filePath: 'flat.ts', name: 'openSession', startLine: 1 }]);

    const scope = { repo: repo.dbPath, branch: 'feature/x' };
    const stock = await backend.callTool('query', { ...scope, search_query: query });
    expect(stock).not.toHaveProperty('error');
    expect(stockPointers(stock).map((p) => p.filePath)).not.toContain(policy);
    const expanded = await expandedQuery(backend, query, { ...scope, limit: '20' });
    expect(expanded).not.toHaveProperty('partial', true);
    expect(expanded.files).toContainEqual({ filePath: policy });
    const flatResult = await expandedQuery(backend, query, {
      ...scope,
      branch: 'main',
      limit: '20',
    });
    expect(flatResult.files).not.toContainEqual(expect.objectContaining({ filePath: policy }));

    const selected = await backend.selectToolRepository(scope.repo, scope.branch);
    const detail = await supplement(selected, 'message');
    expect(detail?.exact).toEqual([]);
    expect(detail?.symbols).not.toContainEqual(expect.objectContaining({ name: 'message' }));
    const json = await supplement(selected, 'needle');
    expect(json?.lexical.map((row) => row.filePath)).toContain('z.json');
    expect(json?.symbols).toEqual([]);
    const files = await expandedQuery(backend, 'needle', scope);
    expect(files.files[0].filePath).toBe(json?.lexical[0].filePath);
  } finally {
    await backend.disconnect();
    vi.unstubAllEnvs();
    await repo.cleanup();
    await home.cleanup();
  }
}, 180_000);
