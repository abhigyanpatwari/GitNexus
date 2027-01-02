import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { formatCompactQuery } from '../../src/cli/compact-query.js';
import { resolveAnalyzeInstallPolicy } from '../../src/core/lbug/extension-loader.js';
import { closeLbug, initLbug, loadFTSExtension } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { cliAnalysisEnv, CLI_SPAWN_PREFIX } from '../helpers/cli-entry.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

describe('compact query against indexed repositories', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let repo: string;
  let sibling: string;
  let noFts: string;
  let ftsLoaded: boolean;
  const backend = new LocalBackend();
  const policyQuery = 'cold chain escalation';
  const mainPolicy = 'config/cold-chain-escalation.json';
  const releasePolicy = 'config/release-cold-chain-escalation.json';
  const siblingPolicy = 'config/sibling-cold-chain-escalation.json';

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
    // Use the same offline policy for the probe and every analysis in this fixture.
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    vi.stubEnv('GITNEXUS_SKIP_FTS', undefined);
    vi.stubEnv('GITNEXUS_LANG', 'en');
    await initLbug(path.join(root, 'fts-probe'));
    try {
      ftsLoaded = await loadFTSExtension(undefined, { policy: resolveAnalyzeInstallPolicy() });
      if (!ftsLoaded && process.env.GITNEXUS_REQUIRE_FTS === '1') {
        throw new Error('FTS is required for compact query integration tests');
      }
    } finally {
      await closeLbug();
    }

    repo = path.join(root, 'warehouse');
    sibling = path.join(root, 'sibling');
    noFts = path.join(root, 'no-fts');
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
    await write(repo, 'src/payments.ts', '\nexport function resolveInvoice() { return 1; }\n');
    await write(
      repo,
      'src/resolve_invoice.ts',
      "export function label() { return 'resolveInvoice'; }\n",
    );
    await write(repo, '.gitnexusignore', '!**/*.test.ts\n');
    await write(
      repo,
      'src/shared.ts',
      '/** Shared dispatch router. */\nexport class SharedDispatchRouter {}\n',
    );
    for (const kind of ['Fast', 'Slow']) {
      await write(
        repo,
        `src/${kind.toLowerCase()}.ts`,
        `import { SharedDispatchRouter } from './shared.js';\n/** A concrete dispatch router. */\nexport class ${kind}DispatchRouter extends SharedDispatchRouter {}\n`,
      );
    }
    for (const kind of ['Audit', 'Cache', 'Control', 'Filter', 'Queue']) {
      await write(
        repo,
        `src/dispatch-router-${kind.toLowerCase()}.ts`,
        `export function dispatchRouter${kind}() {}\n`,
      );
    }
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

    const options = {
      skipAgentsMd: true,
      skipSkills: true,
      skipFts: !ftsLoaded,
      workerPoolSize: 1,
    };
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
    // Keep the same searchable declarations, but only one class inherits from Shared.
    await write(
      repo,
      'src/slow.ts',
      "import { SharedDispatchRouter } from './shared.js';\n/** A concrete dispatch router. */\nexport class SlowDispatchRouter { base?: SharedDispatchRouter; }\n",
    );
    commitAll(repo, 'release fixture');
    await runFullAnalysis(repo, { ...options, branch: 'pinned-release' }, callbacks);
    execFileSync('git', ['checkout', '-q', branch], { cwd: repo });

    await write(sibling, siblingPolicy, policy);
    await write(sibling, 'src/sibling.ts', 'export function flushBuffer() { return 2; }\n');
    // A File-only match whose strongest BM25 hit sorts last by node ID.
    await write(sibling, 'config/z.json', '{"value":"needle needle needle needle needle"}');
    for (const name of ['a', 'b', 'c', 'd']) {
      await write(sibling, `config/${name}.json`, '{"value":"needle in a longer field of text"}');
    }
    initGitRepo(sibling);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: sibling });
    commitAll(sibling, 'sibling fixture');
    await runFullAnalysis(sibling, options, callbacks);

    // Both sets sort before the wanted declarations and can fill the entire exact lookup.
    await write(
      noFts,
      'src/caches.ts',
      Array.from(
        { length: 50 },
        (_, i) =>
          `export class Cache${i} { get() { return ${i}; } }\n` +
          `export function payload${i}() { return { message: ${i} }; }\n`,
      ).join(''),
    );
    await write(
      noFts,
      'src/service.ts',
      'export function flushBuffer() { return 3; }\n' +
        'export function zUnique() { return 4; }\n' +
        'export function message() { return 5; }\n' +
        'export const defaults = { message: 6 };\n',
    );
    await write(
      noFts,
      'src/vector.cpp',
      'struct Vector {\n' +
        '  Vector operator +(Vector rhs) const { return rhs; }\n' +
        '  void* operator new(unsigned long bytes) { return nullptr; }\n' +
        '  operator double() const { return 1.0; }\n' +
        '  Vector operator,(Vector rhs) const { return rhs; }\n' +
        '};\n',
    );
    await write(
      noFts,
      'src/helpers.R',
      '`%+%` <- function(a, b) a + b\n' +
        'print.foo <- function(x, ...) x\n' +
        '`foo-bar` <- function(x) x\n',
    );
    await write(noFts, 'docs/status.md', '# 404\n');
    initGitRepo(noFts);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: noFts });
    commitAll(noFts, 'exact lookup fixture');
    await runFullAnalysis(noFts, { ...options, skipFts: true }, callbacks);
    expect(await backend.init()).toBe(true);
  }, 180_000);

  // Release native reader pools before the next checkout or branch is opened.
  afterEach(() => backend.dispose());

  afterAll(async () => {
    await closeLbug();
    vi.unstubAllEnvs();
    await temp?.cleanup();
  });

  async function compact(query: string, branch?: string) {
    const { root, result } = await backend.queryCompact({ repo, branch, search_query: query });
    expect(result.error).toBeUndefined();
    const lines = (limit: number) =>
      formatCompactQuery(result, root, limit, repo, query).split('\n');
    return {
      result,
      lines,
      // Branch and provenance notices precede the file pointers and do not count against the cap.
      pointers: (limit: number) =>
        lines(limit).filter((line) => /^(?:config|docs|src)[/\\]/.test(line)),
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
    const { result, pointers } = await compact(policyQuery);
    expect(result.partial).toBeUndefined();
    expect(result.definitions).toEqual(stock.definitions);
    expect(result.process_symbols).toEqual(stock.process_symbols);
    expect(result.compactCandidates?.filePaths).toContain(mainPolicy);
    expect(pointers(1)).toEqual([path.normalize(mainPolicy)]);
    expect(pointers(5)[0]).toBe(pointers(1)[0]);
  });

  it('promotes an indexed shared base only when both derived files support it', (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const query = (args: string[]) =>
      execFileSync(
        process.execPath,
        [...CLI_SPAWN_PREFIX, 'query', 'dispatch router', '--compact', '-l', '5', ...args],
        {
          cwd: repo,
          env: cliAnalysisEnv(),
          encoding: 'utf8',
          timeout: 30_000,
        },
      )
        .split('\n')
        .filter((line) => line.startsWith('src' + path.sep));
    const control = query(['--branch', 'pinned-release']);
    const ranked = query([]);
    const base = path.normalize('src/shared.ts') + ':2 SharedDispatchRouter';
    expect(control).toHaveLength(5);
    expect(control).not.toContain(base);
    expect(ranked).toHaveLength(5);
    expect(ranked.slice(0, 3)).toEqual(control.slice(0, 3));
    expect(ranked[3]).toBe(base);
  }, 65_000);

  it('preserves lexical order when all native hits are File nodes', async (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const query = 'needle';
    const { root, result } = await backend.queryCompact({ repo: sibling, search_query: query });
    const paths = result.compactCandidates?.filePaths ?? [];
    expect(paths).toHaveLength(5);
    expect(paths[0]).toBe('config/z.json');
    expect(result.compactCandidates?.symbols).toEqual([]);
    const pointers = formatCompactQuery(result, root, 5, sibling, query)
      .split('\n')
      .filter((line) => line.startsWith('config' + path.sep))
      .map((line) => line.split(' ')[0]);
    expect(pointers).toEqual(paths.map((file) => path.normalize(file)));
  });

  it('ranks an exact definition ahead of a matching filename that only mentions it', async (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const { result, pointers } = await compact('resolveInvoice');
    expect(result.compactCandidates?.filePaths).toContain('src/resolve_invoice.ts');
    expect(result.compactCandidates?.exactSymbols).toEqual([
      expect.objectContaining({
        name: 'resolveInvoice',
        filePath: 'src/payments.ts',
        startLine: 1,
      }),
    ]);
    expect(pointers(1)).toEqual([path.normalize('src/payments.ts') + ':2 resolveInvoice']);
  });

  it('ranks colliding and compound symbols, and respects documentation and test intent', async (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const { result, pointers } = await compact('queue flushBuffer');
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
    expect(pointers(1)).toEqual([path.normalize('src/queue/worker.ts') + ':1 flushBuffer']);
    expect((await compact('queue flush buffer')).pointers(1)).toEqual(pointers(1));
    expect((await compact('queue flush buffer docs')).pointers(1)[0]).toContain(
      path.normalize('docs/queue-buffer.md'),
    );
    expect((await compact('queue flush buffer tests')).pointers(1)[0]).toContain(
      path.normalize('src/queue/buffer.test.ts'),
    );
  });

  it('keeps File FTS hits on the selected branch even with a searchable sibling', async (ctx) => {
    if (!ftsLoaded) ctx.skip('FTS unavailable');
    const control = await backend.queryCompact({ repo: sibling, search_query: policyQuery });
    expect(control.result.compactCandidates?.filePaths).toContain(siblingPolicy);
    const branch = 'pinned-release';
    const stock = await backend.callTool('query', { repo, branch, search_query: policyQuery });
    expect(stock.error).toBeUndefined();
    expect(stock.staleness).toMatchObject({ branch });
    const stockPaths = [...stock.process_symbols, ...stock.definitions].map((hit) => hit.filePath);
    expect(stockPaths).toContainEqual(expect.stringMatching(/^src\/carriers\//));
    expect(stockPaths).not.toContain(releasePolicy);
    const { result, pointers } = await compact(policyQuery, branch);
    expect(result.staleness).toMatchObject({ branch });
    expect(result.partial).toBeUndefined();
    expect(result.compactCandidates?.filePaths).toContain(releasePolicy);
    expect(result.compactCandidates?.filePaths).not.toContain(mainPolicy);
    expect(result.compactCandidates?.filePaths).not.toContain(siblingPolicy);
    expect(pointers(1)).toEqual([path.normalize(releasePolicy)]);
  });

  it('labels a release-only exact hit while the checkout is on the original branch', async () => {
    await expect(fs.access(path.join(repo, 'src/release.ts'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const { result, lines } = await compact('flushBuffer', 'pinned-release');
    const exact = result.compactCandidates?.exactSymbols;
    expect(exact).toContainEqual(
      expect.objectContaining({ filePath: 'src/release.ts', startLine: 1 }),
    );
    expect(exact?.map((hit) => hit.filePath)).not.toContain('src/sibling.ts');
    expect(
      (await compact('flushBuffer')).result.compactCandidates?.exactSymbols.map(
        (hit) => hit.filePath,
      ),
    ).not.toContain('src/release.ts');
    expect(lines(5)).toContain(path.normalize('src/release.ts') + ':2 flushBuffer');
    expect(lines(5)).toContain('Indexed branch: pinned-release');
  });

  it('retains a rarer identifier in either order when one name can fill the lookup', async () => {
    const methods = await backend.executeCypher(
      noFts,
      "MATCH (m:Method {name: 'get'}) RETURN m.id",
    );
    expect(methods).toHaveLength(50);
    for (const query of ['get zUnique', 'zUnique get']) {
      const { result } = await backend.queryCompact({ repo: noFts, search_query: query });
      const exact = result.compactCandidates?.exactSymbols;
      expect(exact?.length).toBeLessThanOrEqual(50);
      expect(exact).toContainEqual(expect.objectContaining({ name: 'get', type: 'Method' }));
      expect(exact).toContainEqual(
        expect.objectContaining({ name: 'zUnique', filePath: 'src/service.ts', startLine: 1 }),
      );
    }
  });

  it('filters anonymous return keys before the cap and keeps declared properties and functions', async () => {
    const details = await backend.executeCypher(
      noFts,
      "MATCH (p:Property {name: 'message'}) WHERE p.isDetail = true RETURN p.id",
    );
    expect(details).toHaveLength(50);
    const { result } = await backend.queryCompact({ repo: noFts, search_query: 'message' });
    const exact = result.compactCandidates?.exactSymbols;
    expect(exact).toHaveLength(2);
    expect(exact).toContainEqual(
      expect.objectContaining({ type: 'Function', filePath: 'src/service.ts', startLine: 2 }),
    );
    expect(exact).toContainEqual(
      expect.objectContaining({ type: 'Property', filePath: 'src/service.ts', startLine: 3 }),
    );
  });

  it.each([
    ['operator +', 'operator +', 'src/vector.cpp', 1],
    ['operator new', 'operator new', 'src/vector.cpp', 2],
    ['Vector operator +', 'operator +', 'src/vector.cpp', 1],
    ['Vector operator new', 'operator new', 'src/vector.cpp', 2],
    ['Vector operator double() const', 'operator double() const', 'src/vector.cpp', 3],
    [
      Array.from({ length: 40 }, (_, i) => 'word' + i).join(' ') + ' operator double() const',
      'operator double() const',
      'src/vector.cpp',
      3,
    ],
    ['find operator, now', 'operator,', 'src/vector.cpp', 4],
    ['find print.foo', 'print.foo', 'src/helpers.R', 1],
    ['find 404 section', '404', 'docs/status.md', 0],
    [
      'find operator new from one two three four five six seven eight',
      'operator new',
      'src/vector.cpp',
      2,
    ],
    ['find foo-bar', '`foo-bar`', 'src/helpers.R', 2],
    ['where is %+%, please', '`%+%`', 'src/helpers.R', 0],
    ['find `foo-bar`', '`foo-bar`', 'src/helpers.R', 2],
    [
      'where is the function that handles all requests for our new internal api flushBuffer',
      'flushBuffer',
      'src/service.ts',
      0,
    ],
    ['`%+%`', '`%+%`', 'src/helpers.R', 0],
    ['%+%', '`%+%`', 'src/helpers.R', 0],
    ['where is %+% used in the API and where is it used in the CLI', '`%+%`', 'src/helpers.R', 0],
  ] as const)(
    'recovers the declaration for %s without keyword search',
    async (query, name, filePath, startLine) => {
      const { root, result } = await backend.queryCompact({ repo: noFts, search_query: query });
      expect(result.compactCandidates?.exactSymbols).toContainEqual(
        expect.objectContaining({ name, filePath, startLine }),
      );
      expect(formatCompactQuery(result, root, 1, noFts, query)).toContain(
        path.normalize(filePath) + ':' + (startLine + 1) + ' ' + name,
      );
    },
  );

  it('retains the FTS warning while recovering an exact identifier in the selected repository', async () => {
    const query = 'flushBuffer';
    const { root, result } = await backend.queryCompact({ repo: noFts, search_query: query });
    expect(result.warning).toContain('FTS disabled for this index');
    expect(result.compactCandidates?.filePaths).toEqual([]);
    expect(result.compactCandidates?.exactSymbols).toEqual([
      expect.objectContaining({ filePath: 'src/service.ts', startLine: 0 }),
    ]);
    expect(formatCompactQuery(result, root, 1, noFts, query)).toContain(
      path.normalize('src/service.ts') + ':1 flushBuffer',
    );
  });
});
