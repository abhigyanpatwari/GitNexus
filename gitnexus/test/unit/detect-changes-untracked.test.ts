/**
 * Scope `all` is `git diff HEAD` — tracked staged + unstaged only. An untracked
 * indexed source never appears in that diff. These tests pin the omission note
 * that keeps a tracked-clean tree from reading as "nothing to review" (#4177).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import * as pool from '../../src/core/lbug/pool-adapter.js';
import * as registry from '../../src/storage/repo-manager.js';
import * as git from '../../src/storage/git.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { findToolDefinition } from '../../src/mcp/tools.js';

const tempDirs = createTempDirPool('gnx-detect-untracked-');

describe('detect_changes scope all — untracked source omission (#4177)', () => {
  let repoDir: string;
  let backend: LocalBackend;
  const params = { scope: 'all', repo: 'untracked-omit' };

  beforeEach(async () => {
    repoDir = tempDirs.dir();
    initGitRepo(repoDir);
    writeFileSync(path.join(repoDir, 'app.ts'), 'export function answer() { return 42; }\n');
    commitAll(repoDir, 'initial');
    const storagePath = path.join(repoDir, '.gitnexus');
    mkdirSync(path.join(storagePath, 'lbug'), { recursive: true });
    writeFileSync(path.join(storagePath, 'meta.json'), '{}');
    vi.spyOn(registry, 'listRegisteredRepos').mockResolvedValue([
      {
        name: params.repo,
        path: repoDir,
        storagePath,
        indexedAt: '2026-01-01T00:00:00Z',
        lastCommit: 'abc1234',
      },
    ]);
    vi.spyOn(pool, 'initLbug').mockResolvedValue(false);
    vi.spyOn(pool, 'isLbugReady').mockReturnValue(true);
    vi.spyOn(pool, 'executeParameterized').mockResolvedValue([]);
    backend = new LocalBackend();
    await backend.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await backend?.dispose();
  });

  it('advertises that scope all covers tracked paths only', () => {
    const tool = findToolDefinition('detect_changes');
    expect(tool?.inputSchema.properties?.scope?.description).toMatch(/untracked/i);
  });

  it('reports omitted untracked indexed sources when the tracked tree is clean', async () => {
    writeFileSync(path.join(repoDir, 'extra.ts'), 'export function added() { return 1; }\n');
    writeFileSync(path.join(repoDir, 'notes.md'), '# scratch\n');

    const result = (await backend.callTool('detect_changes', params)) as {
      summary: { changed_count: number; risk_level: string; message?: string };
      omitted_untracked_sources?: string[];
      partial?: boolean;
    };

    expect(result.summary.changed_count).toBe(0);
    expect(result.summary.risk_level).toBe('none');
    expect(result.partial).toBeUndefined();
    expect(result.omitted_untracked_sources).toEqual(['extra.ts']);
    expect(result.summary.message).toMatch(/No tracked changes vs HEAD/);
  });

  it('names an untracked extensionless script, also from a nested worktree path', async () => {
    const nested = path.join(repoDir, 'src');
    mkdirSync(nested);
    writeFileSync(path.join(repoDir, 'tool'), '#!/usr/bin/env python3\nprint(1)\n');
    writeFileSync(path.join(repoDir, 'NOTES'), 'plain text\n');
    for (const worktree of [repoDir, nested]) {
      expect(await backend.callTool('detect_changes', { ...params, worktree })).toMatchObject({
        omitted_untracked_sources: ['tool'],
      });
    }
  });

  it('keeps a pristine tracked tree as a plain clean result', async () => {
    const result = (await backend.callTool('detect_changes', params)) as {
      summary: { message?: string };
      omitted_untracked_sources?: string[];
    };
    expect(result.omitted_untracked_sources).toBeUndefined();
    expect(result.summary.message).toBe('No changes detected.');
  });

  it('does not apply the omission note when scope is omitted (default unstaged)', async () => {
    writeFileSync(path.join(repoDir, 'extra.ts'), 'export function added() { return 1; }\n');
    // Omit `scope` so this exercises `params.scope || 'unstaged'`, not an
    // explicit unstaged argument that would hide a default-regression.
    const result = (await backend.callTool('detect_changes', {
      repo: params.repo,
    })) as {
      summary: { message?: string };
      omitted_untracked_sources?: string[];
    };
    expect(result.omitted_untracked_sources).toBeUndefined();
    expect(result.summary.message).toBe('No changes detected.');
  });

  it('fails closed when untracked status cannot be listed', async () => {
    vi.spyOn(git, 'listUntrackedPaths').mockReturnValue(null);
    const result = (await backend.callTool('detect_changes', params)) as {
      summary: { message?: string; risk_level?: string };
      omitted_untracked_sources?: string[];
      partial?: boolean;
    };
    expect(result.partial).toBe(true);
    expect(result.summary.risk_level).toBe('unknown');
    expect(result.omitted_untracked_sources).toBeUndefined();
    expect(result.summary.message).toMatch(/Could not list untracked sources/);
  });

  it('still names root-level untracked sources when worktree is a nested path', async () => {
    const nested = path.join(repoDir, 'src');
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(repoDir, 'extra.ts'), 'export function added() { return 1; }\n');

    const result = (await backend.callTool('detect_changes', {
      ...params,
      worktree: nested,
    })) as {
      summary: { message?: string };
      omitted_untracked_sources?: string[];
    };

    expect(result.omitted_untracked_sources).toEqual(['extra.ts']);
    expect(result.summary.message).toMatch(/No tracked changes vs HEAD/);
  });

  it('names untracked indexed sources alongside tracked changes under scope all (#4503)', async () => {
    vi.spyOn(pool, 'executeParameterized').mockImplementation(async (_lbugPath, query) => {
      if (query.includes('RETURN b.path AS diffPath')) {
        return [
          {
            diffPath: 'app.ts',
            id: 'func:app.ts:answer',
            name: 'answer',
            type: 'Function',
            filePath: 'app.ts',
            startLine: 0,
            endLine: 0,
          },
        ];
      }
      return [];
    });
    writeFileSync(path.join(repoDir, 'app.ts'), 'export function answer() { return 99; }\n');
    writeFileSync(path.join(repoDir, 'extra.ts'), 'export function added() { return 1; }\n');
    writeFileSync(path.join(repoDir, 'notes.md'), '# scratch\n');

    const result = (await backend.callTool('detect_changes', params)) as {
      summary: { changed_files: number; changed_count: number; risk_level: string };
      changed_symbols: Array<{ name: string }>;
      omitted_untracked_sources?: string[];
      omitted_untracked_sources_count?: number;
      partial?: boolean;
    };

    expect(result.summary.changed_files).toBe(1);
    expect(result.summary.changed_count).toBe(1);
    expect(result.summary.risk_level).toBe('low');
    expect(result.changed_symbols.map((s) => s.name)).toEqual(['answer']);
    expect(result.omitted_untracked_sources).toEqual(['extra.ts']);
    expect(result.omitted_untracked_sources_count).toBe(1);
    expect(result.partial).toBeUndefined();
  });

  it('does not report untracked sources on a non-empty diff when scope is unstaged (#4503)', async () => {
    writeFileSync(path.join(repoDir, 'app.ts'), 'export function answer() { return 99; }\n');
    writeFileSync(path.join(repoDir, 'extra.ts'), 'export function added() { return 1; }\n');
    const spy = vi.spyOn(git, 'listUntrackedPaths');

    const result = (await backend.callTool('detect_changes', {
      scope: 'unstaged',
      repo: params.repo,
    })) as {
      omitted_untracked_sources?: string[];
      omitted_untracked_sources_count?: number;
    };

    expect(spy).not.toHaveBeenCalled();
    expect(result.omitted_untracked_sources).toBeUndefined();
    expect(result.omitted_untracked_sources_count).toBeUndefined();
  });

  it('fails closed on a non-empty diff when untracked status cannot be listed (#4503)', async () => {
    writeFileSync(path.join(repoDir, 'app.ts'), 'export function answer() { return 99; }\n');
    vi.spyOn(git, 'listUntrackedPaths').mockReturnValue(null);

    const result = (await backend.callTool('detect_changes', params)) as {
      summary: { changed_files: number; risk_level: string };
      omitted_untracked_sources?: string[];
      partial?: boolean;
      untracked_probe_failed?: boolean;
    };

    expect(result.summary.changed_files).toBe(1);
    expect(result.summary.risk_level).toBe('unknown');
    expect(result.partial).toBe(true);
    expect(result.untracked_probe_failed).toBe(true);
    expect(result.omitted_untracked_sources).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'omits only untracked paths after a staged rename',
    async () => {
      const original = '?? old.ts';
      writeFileSync(path.join(repoDir, original), 'export const original = 1;\n');
      commitAll(repoDir, 'track the original path');
      execFileSync('git', ['mv', '--', original, 'renamed.ts'], { cwd: repoDir });
      writeFileSync(path.join(repoDir, 'extra.ts'), 'export const extra = 2;\n');

      const result = await backend.callTool('detect_changes', params);
      expect(result.omitted_untracked_sources).toEqual(['extra.ts']);
      expect(result.omitted_untracked_sources_count).toBe(1);
    },
  );

  it('selects the same ten untracked paths in code-unit order across locales', async () => {
    const names = ['ä.ts', 'z.ts', ...Array.from({ length: 9 }, (_, i) => `file-${i}.ts`)];
    for (const name of names) writeFileSync(path.join(repoDir, name), 'export const value = 1;\n');

    const result = await backend.callTool('detect_changes', params);
    expect(result.omitted_untracked_sources).toHaveLength(10);
    expect(result.omitted_untracked_sources.at(-1)).toBe('z.ts');
    expect(result.omitted_untracked_sources_count).toBe(11);
  });

  it('caps omitted_untracked_sources at 10 entries while keeping total count (#4503)', async () => {
    const untrackedPaths = Array.from(
      { length: 3000 },
      (_, i) => `src-${String(i).padStart(4, '0')}.ts`,
    );
    untrackedPaths.push('notes.md');
    vi.spyOn(git, 'listUntrackedPaths').mockReturnValue([...untrackedPaths].reverse());

    const cleanResult = (await backend.callTool('detect_changes', params)) as {
      omitted_untracked_sources?: string[];
      omitted_untracked_sources_count?: number;
    };
    expect(cleanResult.omitted_untracked_sources).toHaveLength(10);
    expect(cleanResult.omitted_untracked_sources?.[0]).toBe('src-0000.ts');
    expect(cleanResult.omitted_untracked_sources?.[9]).toBe('src-0009.ts');
    expect(cleanResult.omitted_untracked_sources_count).toBe(3000);

    writeFileSync(path.join(repoDir, 'app.ts'), 'export function answer() { return 99; }\n');
    const dirtyResult = (await backend.callTool('detect_changes', params)) as {
      omitted_untracked_sources?: string[];
      omitted_untracked_sources_count?: number;
    };
    expect(dirtyResult.omitted_untracked_sources).toHaveLength(10);
    expect(dirtyResult.omitted_untracked_sources?.[9]).toBe('src-0009.ts');
    expect(dirtyResult.omitted_untracked_sources_count).toBe(3000);
  });
});
