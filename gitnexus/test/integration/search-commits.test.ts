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
import { initGitRepo, commitAll } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

it('opts in on a current graph and searches both histories via read-only MCP', async () => {
  const temp = await createTempDir();
  const root = await fs.realpath(temp.dbPath);
  vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
  vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
  vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
  vi.stubEnv('GITNEXUS_MCP_READ_ONLY', '1');
  const backend = new LocalBackend();
  const client = new Client({ name: 'history-test', version: '1' });
  const server = createMCPServer(backend);
  const cli = path.resolve('dist/cli/index.js');
  const analyze = (cwd: string, ...flags: string[]) =>
    execFileSync(process.execPath, [cli, 'analyze', '--index-only', '--skip-fts', ...flags], {
      cwd,
      stdio: 'pipe',
      timeout: 60000,
    });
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
