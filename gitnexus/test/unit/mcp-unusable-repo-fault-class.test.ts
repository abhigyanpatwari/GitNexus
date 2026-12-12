/**
 * Fault class of a call naming a registered repository whose index is missing
 * or unusable. The registry, its validation and the pool's existence check are
 * real; the checkouts are temp directories with repository-local storage and a
 * placeholder graph file that is never opened, and GITNEXUS_HOME points at a
 * temp directory, so nothing touches ~/.gitnexus.
 *
 * The class must not depend on the server's cache: before a registry refresh
 * the open fails, after one the repository is no longer listed, and with no
 * usable repository left none is. All three are the server's. A name the
 * registry never listed, or a prefix of a dropped one, stays the caller's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

vi.mock('../../src/core/git-staleness.js', () => ({
  checkStaleness: vi.fn().mockReturnValue({ isStale: false, commitsBehind: 0 }),
  checkStalenessAsync: vi.fn().mockResolvedValue({ isStale: false, commitsBehind: 0 }),
  checkCwdMatch: vi.fn().mockResolvedValue({ match: 'none' }),
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { createMCPServer } from '../../src/mcp/server.js';

const KEY = 'io.github.abhigyanpatwari.gitnexus/fault';

let home: string;
let root: string;
let backend: LocalBackend;

/** A checkout with repository-local storage whose graph file exists until removed. */
async function makeRepo(name: string): Promise<string> {
  const repo = path.join(root, name);
  const storage = path.join(repo, '.gitnexus');
  await fs.mkdir(storage, { recursive: true });
  await fs.writeFile(
    path.join(storage, 'gitnexus.json'),
    JSON.stringify({ repoPath: repo, indexedAt: '2026-01-01T00:00:00Z', lastCommit: 'abc123' }),
  );
  await fs.writeFile(path.join(storage, 'lbug'), 'placeholder, never opened');
  return repo;
}

async function register(...repos: string[]): Promise<void> {
  await fs.writeFile(
    path.join(home, 'registry.json'),
    JSON.stringify(
      repos.map((repo) => ({
        name: path.basename(repo),
        path: repo,
        storagePath: path.join(repo, '.gitnexus'),
        indexedAt: '2026-01-01T00:00:00Z',
        lastCommit: 'abc123',
      })),
    ),
  );
}

const removeGraph = (repo: string) => fs.rm(path.join(repo, '.gitnexus', 'lbug'), { force: true });

async function callTool(name: string, args: Record<string, unknown>) {
  const server = createMCPServer(backend);
  const client = new Client({ name: 'unusable-repo-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
    const text = response.content.find((item) => item.type === 'text')?.text ?? '';
    return {
      text,
      ...('isError' in response ? { isError: response.isError } : {}),
      meta: response._meta,
    };
  } finally {
    await client.close();
    await server.close();
  }
}

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-unusable-home-')));
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-unusable-repos-')));
  vi.stubEnv('GITNEXUS_HOME', home);
  vi.stubEnv('GITNEXUS_MCP_ALLOWED_REPOS', undefined);
  vi.stubEnv('GITNEXUS_MCP_DEFAULT_REPO', undefined);
  backend = new LocalBackend();
});

afterEach(async () => {
  await backend.disconnect().catch(() => {});
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(root, { recursive: true, force: true });
});

describe('a registered repository whose index is missing', () => {
  it('is a server fault while the server still holds its handle', async () => {
    const alpha = await makeRepo('alpha');
    const gamma = await makeRepo('gamma');
    await register(alpha, gamma);
    await backend.init();
    await removeGraph(gamma);
    const response = await callTool('context', { name: 'needle', repo: gamma });
    expect(response.isError).toBe(true);
    expect(response.text).toMatch(/^Error: LadybugDB not found at /);
    expect(response.meta?.[KEY]).toBe('server');
  });

  it.each([
    ['its path', (gamma: string) => gamma],
    ['its name', () => 'gamma'],
    ['its name in another case', () => 'GAMMA'],
  ])('is a server fault after a registry refresh, named by %s', async (_label, named) => {
    const alpha = await makeRepo('alpha');
    const gamma = await makeRepo('gamma');
    await register(alpha, gamma);
    await backend.init();
    await removeGraph(gamma);
    await callTool('list_repos', {});
    const repo = named(gamma);
    const response = await callTool('context', { name: 'needle', repo });
    expect(response.isError).toBe(true);
    expect(response.text).toBe(`Error: Repository "${repo}" not found. Available: alpha`);
    expect(response.meta?.[KEY]).toBe('server');
  });

  it('is a server fault as one element of a repository array', async () => {
    const alpha = await makeRepo('alpha');
    const gamma = await makeRepo('gamma');
    await register(alpha, gamma);
    await removeGraph(gamma);
    await backend.init();
    const response = await callTool('query', { search_query: 'needle', repo: [alpha, gamma] });
    expect(response.isError).toBe(true);
    expect(response.text).toMatch(/^Error: Repository ".*gamma" not found\. Available: alpha/);
    expect(response.meta?.[KEY]).toBe('server');
  });

  it.each([
    ['named', (gamma: string) => ({ repo: gamma })],
    ['omitted', () => ({})],
  ])(
    'is a server fault with no usable repository left, the repository %s',
    async (_label, args) => {
      const gamma = await makeRepo('gamma');
      await register(gamma);
      await removeGraph(gamma);
      await backend.init();
      const response = await callTool('context', { name: 'needle', ...args(gamma) });
      expect(response.isError).toBe(true);
      expect(response.text).toBe('Error: No indexed repositories. Run: gitnexus analyze');
      expect(response.meta?.[KEY]).toBe('server');
    },
  );

  // The refresh that prunes a registration whose storage directory is gone is
  // the only one that sees it; later calls find no registration at all.
  it('is a server fault on the call that prunes it, and the caller’s afterwards', async () => {
    const alpha = await makeRepo('alpha');
    const gamma = await makeRepo('gamma');
    await register(alpha, gamma);
    await removeGraph(gamma);
    await backend.init();
    await fs.rm(path.join(gamma, '.gitnexus'), { recursive: true });
    const first = await callTool('context', { name: 'needle', repo: 'gamma' });
    expect(first.text).toBe('Error: Repository "gamma" not found. Available: alpha');
    expect(first.meta?.[KEY]).toBe('server');
    const second = await callTool('context', { name: 'needle', repo: 'gamma' });
    expect(second.text).toBe(first.text);
    expect(second.meta?.[KEY]).toBe('client');
  });
});

describe('a repository the registry does not list', () => {
  it.each([
    ['a name never registered', 'nosuchrepo'],
    ['a prefix of a dropped name', 'gam'],
    ['a path under a dropped checkout', 'gamma/src'],
  ])('is a client fault: %s', async (_label, repo) => {
    const alpha = await makeRepo('alpha');
    const gamma = await makeRepo('gamma');
    await register(alpha, gamma);
    await removeGraph(gamma);
    await backend.init();
    const named = repo.includes('/') ? path.join(root, repo) : repo;
    const response = await callTool('context', { name: 'needle', repo: named });
    expect(response.isError).toBe(true);
    expect(response.text).toBe(`Error: Repository "${named}" not found. Available: alpha`);
    expect(response.meta?.[KEY]).toBe('client');
  });
});

// The registry read is lenient, so a malformed row reaches validation and is
// dropped with the unusable rows; it must not break the not-found decision.
describe('a registry with malformed rows', () => {
  async function addMalformedRows(): Promise<void> {
    const file = path.join(home, 'registry.json');
    const rows = JSON.parse(await fs.readFile(file, 'utf8')) as unknown[];
    rows.push({}, { name: 7, path: null });
    await fs.writeFile(file, JSON.stringify(rows));
  }

  it.each([
    ['a name the registry does not list', 'nosuchrepo', 'client'],
    ['the dropped repository', 'gamma', 'server'],
  ] as const)('naming %s (%s) is a %s fault', async (_label, repo, expected) => {
    const alpha = await makeRepo('alpha');
    const gamma = await makeRepo('gamma');
    await register(alpha, gamma);
    await addMalformedRows();
    await removeGraph(gamma);
    await backend.init();
    const response = await callTool('context', { name: 'needle', repo });
    expect(response.isError).toBe(true);
    expect(response.text).toBe(`Error: Repository "${repo}" not found. Available: alpha`);
    expect(response.meta?.[KEY]).toBe(expected);
  });
});
