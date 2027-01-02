/**
 * Documents MCP → GroupService mapping: callers use `name` + concrete params;
 * the "@group" string is interpreted only in LocalBackend.callTool (Issue #794).
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  GroupService,
  type GroupToolPort,
  type GroupRepoHandle,
} from '../../../src/core/group/service.js';

function makeTmpGroup(): { tmpDir: string; cleanup: () => void } {
  const tmpDir = path.join(os.tmpdir(), `gitnexus-gmode-${Date.now()}`);
  const groupDir = path.join(tmpDir, 'groups', 'test-group');
  fs.mkdirSync(groupDir, { recursive: true });
  fs.writeFileSync(
    path.join(groupDir, 'group.yaml'),
    `version: 1
name: test-group
repos:
  app/backend: test-backend
  app/frontend: test-frontend
`,
  );
  return { tmpDir, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

function makePort(overrides: Partial<GroupToolPort> = {}): GroupToolPort {
  return {
    resolveRepo: vi.fn(
      async (name?: string): Promise<GroupRepoHandle> => ({
        id: name || 'test',
        name: name || 'test',
        repoPath: '/tmp/repo',
        storagePath: '/tmp/repo/.gitnexus',
      }),
    ),
    impact: vi.fn(async () => ({ target: {}, byDepth: {} })),
    query: vi.fn(async () => ({
      processes: [{ id: 'p1', heuristicLabel: 'Proc' }],
      process_symbols: [
        { id: 's1', process_id: 'p1', filePath: 'services/auth/a.ts' },
        { id: 's2', process_id: 'p1', filePath: 'other/b.ts' },
      ],
    })),
    impactByUid: vi.fn(async () => null),
    context: vi.fn(async () => ({
      status: 'found',
      symbol: { filePath: 'services/auth/x.ts', uid: 'u1', name: 'X' },
    })),
    ...overrides,
  };
}

describe('GroupService group-mode API surface', () => {
  it('groupQuery with service keeps a hub-only process after pair-key attaches (AE3)', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const query = vi.fn(async () => ({
        processes: [{ id: 'proc:A' }, { id: 'proc:B' }],
        process_symbols: [
          { id: 'func:validate', process_id: 'proc:A', filePath: 'services/auth/a.ts' },
          { id: 'func:validate', process_id: 'proc:B', filePath: 'services/auth/b.ts' },
        ],
      }));
      const svc = new GroupService(makePort({ query }));
      const r = (await svc.groupQuery({
        name: 'test-group',
        query: 'validate',
        service: 'services/auth',
      })) as {
        results: Array<{ id?: string; symbol_count?: number }>;
        process_symbols?: unknown;
      };
      const resultIds = r.results.map((row) => row.id);
      expect(resultIds).toContain('proc:A');
      expect(resultIds).toContain('proc:B');
      expect(r.results.find((row) => row.id === 'proc:A')?.symbol_count).toBe(1);
      expect(r.results.find((row) => row.id === 'proc:B')?.symbol_count).toBe(1);
      expect(r).not.toHaveProperty('process_symbols');
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });

  it('groupQuery counts only in-prefix attaches on a kept process', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const query = vi.fn(async () => ({
        processes: [{ id: 'proc:B', symbol_count: 9 }],
        process_symbols: [
          { id: 'func:a', process_id: 'proc:B', filePath: 'services/auth/a.ts' },
          { id: 'func:b', process_id: 'proc:B', filePath: 'services/auth/b.ts' },
          { id: 'func:c', process_id: 'proc:B', filePath: 'other/c.ts' },
        ],
      }));
      const svc = new GroupService(makePort({ query }));
      const r = (await svc.groupQuery({
        name: 'test-group',
        query: 'validate',
        service: 'services/auth',
      })) as { results: Array<{ id?: string; symbol_count?: number }> };
      expect(r.results.every((row) => row.id === 'proc:B' && row.symbol_count === 2)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });

  it('groupQuery drops a hub process whose only attach is outside the service prefix', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const query = vi.fn(async () => ({
        processes: [
          { id: 'proc:A', symbol_count: 5 },
          { id: 'proc:B', symbol_count: 5 },
        ],
        process_symbols: [
          { id: 'func:validate', process_id: 'proc:A', filePath: 'other/outside.ts' },
          { id: 'func:validate', process_id: 'proc:B', filePath: 'services/auth/b.ts' },
        ],
      }));
      const svc = new GroupService(makePort({ query }));
      const r = (await svc.groupQuery({
        name: 'test-group',
        query: 'validate',
        service: 'services/auth',
      })) as {
        results: Array<{ id?: string; symbol_count?: number }>;
        process_symbols?: unknown;
      };
      const resultIds = r.results.map((row) => row.id);
      expect(resultIds).toContain('proc:B');
      expect(resultIds).not.toContain('proc:A');
      expect(r.results.every((row) => row.id === 'proc:B' && row.symbol_count === 1)).toBe(true);
      expect(r).not.toHaveProperty('process_symbols');
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });

  it('groupQuery uses name (never @-repo) and optional service filters processes', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const query = vi.fn(async () => ({
        processes: [{ id: 'p1' }],
        process_symbols: [
          { id: 's1', process_id: 'p1', filePath: 'services/auth/a.ts' },
          { id: 's2', process_id: 'p1', filePath: 'other/b.ts' },
        ],
      }));
      const svc = new GroupService(makePort({ query }));
      const r = (await svc.groupQuery({
        name: 'test-group',
        query: 'oauth',
        service: 'services/auth',
      })) as { results: Array<{ id?: string; symbol_count?: number }> };
      expect(query).toHaveBeenCalled();
      expect(r.results.every((row) => row.id === 'p1')).toBe(true);
      expect(r.results.every((row) => row.symbol_count === 1)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });

  it('groupQuery rejects empty service string', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const svc = new GroupService(makePort());
      const r = await svc.groupQuery({ name: 'test-group', query: 'x', service: '  ' });
      expect(r).toEqual({ error: 'service must not be an empty string' });
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });

  it('groupContext uses name + target (MCP maps @group to name)', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const svc = new GroupService(makePort());
      const r = await svc.groupContext({ name: 'test-group', target: 'MySym' });
      expect(r.group).toBe('test-group');
      expect(r.results).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });

  it('groupContext passes file_path and kind to every member', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const port = makePort();
      await new GroupService(port).groupContext({
        name: 'test-group',
        target: 'total',
        file_path: 'src/bill.ts',
        kind: 'Method',
      });
      expect(port.context).toHaveBeenCalledTimes(2);
      for (const [, params] of vi.mocked(port.context).mock.calls) {
        expect(params).toMatchObject({ name: 'total', file_path: 'src/bill.ts', kind: 'Method' });
      }
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });

  it('groupImpact with mock port returns structured result without @ in params', async () => {
    const { tmpDir, cleanup } = makeTmpGroup();
    vi.stubEnv('GITNEXUS_HOME', tmpDir);
    try {
      const svc = new GroupService(makePort());
      const r = (await svc.groupImpact({
        name: 'test-group',
        repo: 'app/backend',
        target: 't',
        direction: 'upstream',
      })) as { group?: string; error?: string };
      expect(r.error).toBeUndefined();
      expect(r.group).toBe('test-group');
    } finally {
      vi.unstubAllEnvs();
      cleanup();
    }
  });
});
