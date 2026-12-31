/**
 * A value passed to `.json({ key: value })` is not a response key, end to end:
 * a real analyze of a small Express application, then `shape_check` and
 * `api_impact` through LocalBackend.
 *
 * Both routes answer `{ data: … }` and both consumers read a key the route
 * does not return. `/api/items` names its value after that key
 * (`data: items`): recorded as a response key, `items` hid the mismatch that
 * `/api/users` (`data: rows`) reported.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

const SOURCES: Record<string, string> = {
  'server.js': `const express = require('express');
const { loadItems, loadUsers } = require('./store');

const app = express();

app.get('/api/items', (req, res) => {
  const items = loadItems();
  res.json({ data: items });
});

app.get('/api/users', (req, res) => {
  const rows = loadUsers();
  res.json({ data: rows });
});

module.exports = app;
`,
  'store.js': 'exports.loadItems = () => [];\nexports.loadUsers = () => [];\n',
  'web/items.js': `export async function fetchItems() {
  const res = await fetch('/api/items');
  const data = await res.json();
  return data.items;
}
`,
  'web/users.js': `export async function fetchUsers() {
  const res = await fetch('/api/users');
  const data = await res.json();
  return data.users;
}
`,
};

interface ShapeCheckRoute {
  route: string;
  status?: string;
  responseKeys?: string[];
  consumers: { filePath: string; mismatched?: string[] }[];
}

describe('shape_check does not take a response value for a key', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let repo: string;
  let backend: LocalBackend;

  beforeAll(async () => {
    temp = await createTempDir();
    const root = await fs.realpath(temp.dbPath);
    const userHome = path.join(root, 'user-home');
    await fs.mkdir(userHome);
    vi.stubEnv('HOME', userHome);
    vi.stubEnv('USERPROFILE', userHome);
    vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
    vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
    vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
    vi.stubEnv('GITNEXUS_CONTENT_RETENTION', 'full');
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    vi.stubEnv('GITNEXUS_WAL_MANUAL_CHECKPOINT', '1');
    repo = path.join(root, 'repo');
    for (const [file, source] of Object.entries(SOURCES)) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
    await fs.writeFile(path.join(repo, '.gitignore'), '.gitnexus/\n');
    initGitRepo(repo);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    commitAll(repo, 'two routes and their consumers');
    await runFullAnalysis(repo, { skipAgentsMd: true, skipSkills: true }, { onProgress: () => {} });
    backend = new LocalBackend();
    await backend.init();
  }, 180_000);

  afterAll(async () => {
    await backend?.dispose();
    vi.unstubAllEnvs();
    await temp?.cleanup();
  });

  it.each([
    { route: '/api/items', consumer: 'web/items.js', missing: 'items' },
    { route: '/api/users', consumer: 'web/users.js', missing: 'users' },
  ])('reports the key $missing read from $route', async ({ route, consumer, missing }) => {
    const result = await backend.callTool('shape_check', { repo });
    expect(result).not.toHaveProperty('error');
    const checked = (result.routes as ShapeCheckRoute[]).find((entry) => entry.route === route);
    expect(checked?.responseKeys).toEqual(['data']);
    expect(checked?.status).toBe('MISMATCH');
    expect(checked?.consumers).toEqual([
      expect.objectContaining({ filePath: consumer, mismatched: [missing] }),
    ]);
  });

  it('gives api_impact the same mismatch for the route whose value has the key name', async () => {
    const result = await backend.callTool('api_impact', { route: '/api/items', repo });
    expect(result).not.toHaveProperty('error');
    expect(result.responseShape.success).toEqual(['data']);
    expect(result.mismatches).toEqual([
      expect.objectContaining({ consumer: 'web/items.js', field: 'items' }),
    ]);
  });
});
