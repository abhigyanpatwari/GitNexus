import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { createMCPServer } from '../../src/mcp/server.js';
import { HISTORY_FILE } from '../../src/core/history/commit-history.js';
import { searchHistory } from '../../src/core/history/commit-store.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { cliAnalysisEnv, CLI_SPAWN_PREFIX } from '../helpers/cli-entry.js';
import { initGitRepo, commitAll } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

function isolateStorage(root: string) {
  vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
  vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
  vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
}

function analyze(cwd: string, ...flags: string[]) {
  execFileSync(
    process.execPath,
    [...CLI_SPAWN_PREFIX, 'analyze', '--index-only', '--skip-fts', ...flags],
    {
      cwd,
      env: cliAnalysisEnv(),
      stdio: 'pipe',
      timeout: 60000,
    },
  );
}

it('indexes the linked worktree HEAD in the target branch slot', async () => {
  const temp = await createTempDir();
  try {
    const root = await fs.realpath(temp.dbPath);
    isolateStorage(root);
    const cwd = path.join(root, 'target');
    const source = path.join(root, 'linked');
    const branch = 'history-feature';
    await fs.mkdir(cwd);
    initGitRepo(cwd);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd });
    await fs.writeFile(path.join(cwd, 'example.ts'), 'export const current = 1;\n');
    commitAll(cwd, 'base');
    execFileSync('git', ['worktree', 'add', '-qb', branch, source], { cwd });
    await fs.writeFile(path.join(source, 'example.ts'), 'export const current = 2;\n');
    commitAll(source, 'linked change');
    const tip = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: source,
      encoding: 'utf8',
    }).trim();

    analyze(cwd, '--branch', branch, '--source-worktree', source, '--index-commits');

    const slot = path.dirname(getStoragePaths(cwd, branch).metaPath);
    expect(searchHistory(path.join(slot, HISTORY_FILE), 'linked', 1)).toMatchObject({
      tip,
      hits: [{ hash: tip, subject: 'linked change' }],
    });
    expect(existsSync(path.join(cwd, '.gitnexus', HISTORY_FILE))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await temp.cleanup();
  }
}, 90000);

it('opts in on a current graph and searches both histories via read-only MCP', async () => {
  const temp = await createTempDir();
  const root = await fs.realpath(temp.dbPath);
  isolateStorage(root);
  vi.stubEnv('GITNEXUS_MCP_READ_ONLY', '1');
  const backend = new LocalBackend();
  const client = new Client({ name: 'history-test', version: '1' });
  const server = createMCPServer(backend);
  // Code-unit path order puts Z before a, even when the repo names sort the other way.
  const repos = { alpha: path.join(root, 'a', 'alpha'), beta: path.join(root, 'Z', 'beta') };
  try {
    for (const [name, cwd] of Object.entries(repos)) {
      await fs.mkdir(cwd, { recursive: true });
      initGitRepo(cwd);
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd });
      await fs.writeFile(path.join(cwd, 'example.ts'), 'export const current = 1;\n');
      commitAll(cwd, 'remove redis cache in ' + name);
      const file = path.join(cwd, '.gitnexus', HISTORY_FILE);
      if (name === 'alpha') {
        analyze(cwd);
        expect(existsSync(file)).toBe(false);
      }
      analyze(cwd, '--index-commits');
      expect(existsSync(file)).toBe(true);
    }
    await backend.init();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === 'search_commits')?.inputSchema;
    expect(schema?.properties?.branch).toMatchObject({ type: 'string' });
    expect(schema?.required).not.toContain('branch');
    const request = async (limit: number, repo = ['alpha', 'beta', 'alpha']) => {
      const result = await client.callTool({
        name: 'search_commits',
        arguments: { repo, search_query: 'redis cache', limit },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return JSON.parse((result.content as { text: string }[])[0].text);
    };
    const response = await request(10);
    expect(response.partial, JSON.stringify(response)).toBe(false);
    expect(response.results.map((r: { repo: string }) => r.repo)).toEqual(['beta', 'alpha']);
    expect(response.results[0]).toMatchObject({
      hash: expect.stringMatching(/^[a-f0-9]{40,64}$/u),
      score: expect.any(Number),
    });
    expect((await request(1)).results).toMatchObject([{ repo: 'beta' }]);
    expect((await request(1, ['beta', 'alpha'])).results).toMatchObject([{ repo: 'beta' }]);
    await fs.unlink(path.join(repos.alpha, '.gitnexus', HISTORY_FILE));
    expect(await request(10)).toMatchObject({ partial: true, results: [{ repo: 'beta' }] });
  } finally {
    await client.close();
    await server.close();
    await backend.dispose();
    vi.unstubAllEnvs();
    await temp.cleanup();
  }
}, 120000);
