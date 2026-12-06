import fs from 'node:fs/promises';
import os from 'node:os';
import { createServer } from 'node:http';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { loadMeta, saveMeta } from '../../src/storage/repo-manager.js';

it('publishes searchable commits in flat and branch slots before embeddings start', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gn-defer-')));
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  let paused = false;
  let requestsWhilePaused = 0;
  const provider = createServer(async (req, res) => {
    if (paused) {
      requestsWhilePaused++;
      res.writeHead(503).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { input } = JSON.parse(body) as { input: string[] };
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }),
    );
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Missing provider port');
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--max-old-space-size=512',
        fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url)),
        ...args,
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          GITNEXUS_MEMORY: '',
          GITNEXUS_HOME: path.join(root, 'home'),
          GITNEXUS_SHARED_STORE: 'off',
          GITNEXUS_EMBEDDING_URL: `http://127.0.0.1:${address.port}/v1`,
          GITNEXUS_EMBEDDING_MODEL: 'graph-fixture',
          GITNEXUS_EMBEDDING_DIMS: '4',
          GITNEXUS_EMBEDDING_MAX_ATTEMPTS: '1',
        },
      },
    );
    return stdout;
  };
  try {
    git('init', '-q', '-b', 'main');
    const analyze = (...args: string[]) =>
      cli('analyze', repo, '--index-only', '--resource-budget', '4096', '--workers', '1', ...args);
    const slot = path.join(repo, '.gitnexus');
    await fs.writeFile(
      path.join(repo, 'billing.ts'),
      'export function obsoleteAmberAccount() { return 2; }',
    );
    git('add', 'billing.ts');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ready graph');
    await analyze('--embeddings', '0', '--branch', 'main');
    const ready = await loadMeta(slot);
    expect(ready?.vectorGeneration?.chunks).toBeGreaterThan(0);
    paused = true;
    for (const [branch, symbol] of [
      ['main', 'calculateBlueInvoice'],
      ['feature', 'calculateGreenRefund'],
    ]) {
      if (branch !== 'main') git('switch', '-qc', branch);
      await fs.writeFile(
        path.join(repo, 'billing.ts'),
        `export function ${symbol}() { return 1; }\n`,
      );
      git('add', 'billing.ts');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', symbol);
      const selector = ['--branch', branch];
      await analyze('--defer-embeddings', ...(branch === 'main' ? ['--force'] : []), ...selector);
      const graph = await cli('cypher', 'MATCH (n:Function) RETURN n.name', ...selector);
      expect(graph).toContain(symbol);
      expect(graph).not.toContain('obsoleteAmberAccount');
      const hybrid = await cli('query', symbol, ...selector);
      expect(hybrid).toContain(symbol);
      expect(hybrid).not.toContain('obsoleteAmberAccount');
      expect(hybrid).toMatch(/embeddings are pending/i);
      if (branch === 'feature') {
        expect(graph).not.toContain('calculateBlueInvoice');
        expect(hybrid).not.toContain('calculateBlueInvoice');
      } else {
        const current = await loadMeta(slot);
        expect(current?.lastCommit).toBe(git('rev-parse', 'HEAD').toString().trim());
        expect(current?.graphGeneration?.id).not.toBe(ready?.graphGeneration?.id);
        // Simulate a legacy interrupted checkpoint from a different provider.
        if (!current) throw new Error('Missing published graph');
        await saveMeta(slot, {
          ...current,
          embeddingCheckpoint: {
            kind: 'interrupted',
            at: new Date().toISOString(),
            nodesProcessed: 0,
            totalNodes: 1,
            chunksProcessed: 0,
            dimensions: 4,
            model: 'old-model',
            provider: 'local',
          },
        });
        await analyze('--defer-embeddings', ...selector);
        expect((await loadMeta(slot))?.graphGeneration?.id).toBe(current?.graphGeneration?.id);
      }
    }
    expect(requestsWhilePaused).toBe(0);
  } finally {
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}, 120_000);
