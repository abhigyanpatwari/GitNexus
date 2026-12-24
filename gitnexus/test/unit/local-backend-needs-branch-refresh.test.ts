import { describe, expect, it } from 'vitest';
import { needsBranchRefresh } from '../../src/mcp/local/local-backend.js';

describe('needsBranchRefresh', () => {
  it('returns false when flat meta branch matches requested branch', () => {
    expect(needsBranchRefresh({ branch: 'main' } as any, 'main', 'main')).toBe(false);
  });

  it('returns true when handle branch matches but flat meta shows different label', () => {
    expect(needsBranchRefresh({ branch: 'main' } as any, 'main', 'feature')).toBe(true);
  });

  it('returns false when handle branch matches and no flat meta label', () => {
    expect(needsBranchRefresh({ branch: 'main' } as any, 'main', undefined)).toBe(false);
  });

  it('returns false when a pinned summary exists for requested branch', () => {
    expect(
      needsBranchRefresh({ branch: 'main', branches: [{ branch: 'feature' }] } as any, 'feature'),
    ).toBe(false);
  });

  it('returns true when no summary exists for requested branch', () => {
    expect(needsBranchRefresh({ branch: 'main', branches: [] } as any, 'feature')).toBe(true);
  });
});
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';

describe('LocalBackend.applyBranchScope (branch refresh)', () => {
  it('returns flat-slot handle when flat meta branch matches requested branch', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-lb-'));
    try {
      await fs.writeFile(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          repoPath: dir,
          indexedAt: '2024-01-01',
          lastCommit: 'abc',
          branch: 'main',
          stats: { nodes: 1 },
        }),
      );
      const backend = Object.create(LocalBackend.prototype) as any;
      backend.repos = new Map();
      backend.refreshRepos = async () => {};
      const handle = {
        id: 'r1',
        repoPath: dir,
        storagePath: dir,
        lbugPath: path.join(dir, 'lbug'),
        branch: 'other',
        indexedAt: 'old',
        lastCommit: 'old',
        stats: {},
      };
      backend.repos.set('r1', handle);
      const res = await backend.applyBranchScope(handle, 'main');
      expect(res.branch).toBe('main');
      expect(res.lastCommit).toBe('abc');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refreshes when cached handle is stale and uses refreshed handle', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-lb-'));
    try {
      await fs.writeFile(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          repoPath: dir,
          indexedAt: '2024-01-01',
          lastCommit: 'abc',
          branch: 'main',
        }),
      );
      const backend = Object.create(LocalBackend.prototype) as any;
      let refreshed = 0;
      const stale = {
        id: 'r1',
        repoPath: dir,
        storagePath: dir,
        lbugPath: path.join(dir, 'lbug'),
        branch: 'old',
        indexedAt: 'old',
        lastCommit: 'old',
        stats: {},
      };
      const fresh = { ...stale, branch: 'feature', lastCommit: 'new' };
      backend.repos = new Map([['r1', fresh]]);
      backend.refreshRepos = async () => {
        refreshed++;
        await fs.writeFile(
          path.join(dir, 'meta.json'),
          JSON.stringify({
            repoPath: dir,
            indexedAt: '2024-01-02',
            lastCommit: 'def',
            branch: 'feature',
          }),
        );
      };
      const res = await backend.applyBranchScope(stale, 'feature');
      expect(refreshed).toBe(1);
      expect(res.branch).toBe('feature');
      expect(res.lastCommit).toBe('def');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to handle when branch matches but flat meta has no branch', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-lb-'));
    try {
      await fs.writeFile(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          repoPath: dir,
          indexedAt: '2024-01-01',
          lastCommit: 'abc',
        }),
      );
      const backend = Object.create(LocalBackend.prototype) as any;
      backend.repos = new Map();
      backend.refreshRepos = async () => {};
      const handle = {
        id: 'r1',
        repoPath: dir,
        storagePath: dir,
        lbugPath: path.join(dir, 'lbug'),
        branch: 'main',
        indexedAt: 'old',
        lastCommit: 'old',
        stats: {},
      };
      const res = await backend.applyBranchScope(handle, 'main');
      expect(res).toBe(handle);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
