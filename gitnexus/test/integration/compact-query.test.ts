import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { formatCompactQuery } from '../../src/cli/compact-query.js';
import { closeLbug, initLbug, loadFTSExtension } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

describe('compact query against indexed repositories', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let repo: string;
  let sibling: string;
  let ftsLoaded: boolean;
  const backend = new LocalBackend();
  const policyQuery = 'cold chain escalation';
  const mainPolicy = 'config/cold-chain-escalation.json';
  const releasePolicy = 'config/release-cold-chain-escalation.json';

  async function write(root: string, file: string, content: string) {
    const absolute = path.join(root, file);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content);
  }

  beforeAll(async () => {
    temp = await createTempDir();
    const root = await fs.realpath(temp.dbPath);
    vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
    vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
    vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
    vi.stubEnv('GITNEXUS_CONTENT_RETENTION', 'full');
    vi.stubEnv('GITNEXUS_SKIP_FTS', undefined);
    vi.stubEnv('GITNEXUS_LANG', 'en');
    await initLbug(path.join(root, 'fts-probe'));
    try {
      ftsLoaded = await loadFTSExtension();
      if (!ftsLoaded && process.env.GITNEXUS_REQUIRE_FTS === '1') {
        throw new Error('FTS is required for compact query integration tests');
      }
    } finally {
      await closeLbug();
    }

    repo = path.join(root, 'warehouse');
    sibling = path.join(root, 'sibling');
    const policy = JSON.stringify({ policy: policyQuery, threshold: 8, notify: 'supervisor' });
    await write(repo, mainPolicy, policy);
    await write(
      repo,
      'src/queue/worker.ts',
      "export function flushBuffer() { return 'flush buffer'; }\n",
    );
    await write(
      repo,
      'src/http/worker.ts',
      "\n\nexport function flushBuffer() { return 'flush buffer'; }\n",
    );
    await write(
      repo,
      'src/queue/buffer.test.ts',
      "export function flushBuffer() { return 'flush buffer tests'; }\n",
    );
    await write(
      repo,
      'docs/queue-buffer.md',
      '# Queue buffer\n\nThe queue can flush buffer data.\n',
    );
    await write(repo, '.gitnexusignore', '!**/*.test.ts\n');
    for (const carrier of [
      'alpine',
      'boreal',
      'crest',
      'delta',
      'ember',
      'fjord',
      'grove',
      'harbor',
    ]) {
      await write(
        repo,
        `src/carriers/${carrier}.ts`,
        `export function reportIncident() { return '${carrier} ${policyQuery}'; }\nexport function buildAlert() { return '${carrier} ${policyQuery}'; }\nexport function recordEvent() { return '${carrier} ${policyQuery}'; }\n`,
      );
    }

    const options = { skipAgentsMd: true, skipSkills: true, skipFts: !ftsLoaded };
    const callbacks = { onProgress() {} };
    initGitRepo(repo);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    commitAll(repo, 'workspace fixture');
    const branch = execFileSync('git', ['branch', '--show-current'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    await runFullAnalysis(repo, options, callbacks);

    execFileSync('git', ['checkout', '-qb', 'pinned-release'], { cwd: repo });
    await fs.rename(path.join(repo, mainPolicy), path.join(repo, releasePolicy));
    await write(repo, 'src/release.ts', '\nexport function flushBuffer() { return 1; }\n');
    commitAll(repo, 'release fixture');
    await runFullAnalysis(repo, { ...options, branch: 'pinned-release' }, callbacks);
    execFileSync('git', ['checkout', '-q', branch], { cwd: repo });

    await write(sibling, 'config/sibling-cold-chain-escalation.json', policy);
    await write(sibling, 'src/sibling.ts', 'export function flushBuffer() { return 2; }\n');
    initGitRepo(sibling);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: sibling });
    commitAll(sibling, 'sibling fixture');
    await runFullAnalysis(sibling, { ...options, skipFts: true }, callbacks);
    expect(await backend.init()).toBe(true);
  }, 180_000);

  afterAll(async () => {
    await backend.dispose();
    await closeLbug();
    vi.unstubAllEnvs();
    await temp?.cleanup();
  });

  async function compact(query: string, branch?: string) {
    const { root, result } = await backend.queryCompact({ repo, branch, search_query: query });
    expect(result.error).toBeUndefined();
    return {
      result,
      output: (limit: number) => formatCompactQuery(result, root, limit, repo, query),
    };
  }

  it('recovers a real File FTS hit omitted from the stock result', async (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const stock = await backend.callTool('query', { repo, search_query: policyQuery });
    expect(stock.error).toBeUndefined();
    expect(stock).not.toHaveProperty('compactCandidates');
    expect(
      [...stock.process_symbols, ...stock.definitions].map((hit) => hit.filePath),
    ).not.toContain(mainPolicy);
    const { result, output } = await compact(policyQuery);
    expect(result.definitions).toEqual(stock.definitions);
    expect(result.process_symbols).toEqual(stock.process_symbols);
    expect(result.compactCandidates?.filePaths).toContain(mainPolicy);
    expect(output(1)).toBe(path.normalize(mainPolicy));
    expect(output(5).split('\n')[0]).toBe(output(1));
  });

  it('ranks colliding and compound symbols, and respects documentation and test intent', async (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const { result, output } = await compact('queue flushBuffer');
    expect(result.compactCandidates?.exactSymbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'flushBuffer',
          filePath: 'src/queue/worker.ts',
          startLine: 0,
        }),
        expect.objectContaining({
          name: 'flushBuffer',
          filePath: 'src/http/worker.ts',
          startLine: 2,
        }),
      ]),
    );
    expect(output(1)).toBe(path.normalize('src/queue/worker.ts') + ':1 flushBuffer');
    expect((await compact('queue flush buffer')).output(1)).toBe(output(1));
    expect((await compact('queue flush buffer docs')).output(1)).toContain(
      path.normalize('docs/queue-buffer.md'),
    );
    expect((await compact('queue flush buffer tests')).output(1)).toContain(
      path.normalize('src/queue/buffer.test.ts'),
    );
  });

  it('keeps both supplemental searches on the selected branch', async (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const { result } = await compact(policyQuery, 'pinned-release');
    expect(result.staleness).toMatchObject({ branch: 'pinned-release' });
    expect(result.compactCandidates?.filePaths).toContain(releasePolicy);
    expect(result.compactCandidates?.filePaths).not.toContain(mainPolicy);
    expect(result.compactCandidates?.filePaths).not.toContain(
      'config/sibling-cold-chain-escalation.json',
    );

    const exact = (await compact('flushBuffer', 'pinned-release')).result.compactCandidates
      ?.exactSymbols;
    expect(exact).toContainEqual(
      expect.objectContaining({ filePath: 'src/release.ts', startLine: 1 }),
    );
    expect(exact?.map((hit) => hit.filePath)).not.toContain('src/sibling.ts');
    expect(
      (await compact('flushBuffer')).result.compactCandidates?.exactSymbols.map(
        (hit) => hit.filePath,
      ),
    ).not.toContain('src/release.ts');
  });

  it('retains the FTS warning while recovering an exact identifier in the selected repository', async () => {
    const query = 'flushBuffer';
    const { root, result } = await backend.queryCompact({ repo: sibling, search_query: query });
    expect(result.warning).toContain('FTS disabled for this index');
    expect(result.compactCandidates?.filePaths).toEqual([]);
    expect(result.compactCandidates?.exactSymbols).toEqual([
      expect.objectContaining({ filePath: 'src/sibling.ts', startLine: 0 }),
    ]);
    expect(formatCompactQuery(result, root, 1, sibling, query)).toContain(
      path.normalize('src/sibling.ts') + ':1 flushBuffer',
    );
  });
});
