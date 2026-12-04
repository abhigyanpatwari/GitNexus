/**
 * Regression tests for LadybugDB scalar `labels(node)` projection.
 *
 * LadybugDB returns `labels(n)` as a scalar STRING, not a list; subscripting
 * a string with `[0]` indexes characters 1-based and always evaluates to `''`.
 * These tests project `labels(alias)` vs `labels(alias)[0]` from the Cypher
 * text so regressions back to `[0]` fail immediately.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { lbugMocks, repoMocks } = vi.hoisted(() => ({
  lbugMocks: {
    initLbug: vi.fn().mockResolvedValue(undefined),
    executeQuery: vi.fn().mockResolvedValue([]),
    executeParameterized: vi.fn().mockResolvedValue([]),
    ensureVectorExtension: vi.fn().mockResolvedValue(true),
    closeLbug: vi.fn().mockResolvedValue(undefined),
    isLbugReady: vi.fn().mockReturnValue(true),
  },
  repoMocks: {
    listRegisteredRepos: vi.fn().mockResolvedValue([]),
    cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
    findSiblingClones: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../../../src/core/lbug/pool-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/lbug/pool-adapter.js')>();
  return { ...actual, ...lbugMocks };
});

vi.mock('../../../src/mcp/core/lbug-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/mcp/core/lbug-adapter.js')>();
  return { ...actual, ...lbugMocks };
});

vi.mock('../../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    ...repoMocks,
    loadMeta: vi.fn().mockResolvedValue({ stats: { nodes: 10, edges: 10 } }),
  };
});

vi.mock('../../../src/core/git-staleness.js', () => ({
  checkStaleness: vi.fn().mockReturnValue({ isStale: false, commitsBehind: 0 }),
  checkStalenessAsync: vi.fn().mockResolvedValue({ isStale: false, commitsBehind: 0 }),
  checkCwdMatch: vi.fn().mockResolvedValue({ match: 'none' }),
}));

import { LocalBackend } from '../../../src/mcp/local/local-backend.js';
import { readResource } from '../../../src/mcp/resources.js';

/**
 * Simulate LadybugDB's scalar-string `labels(alias)` projection:
 * `labels(alias)` -> `actualLabel`, `labels(alias)[0]` -> `''`.
 */
function projectScalarLabel(query: string, alias: string, actualLabel: string): string {
  const re = new RegExp(`labels\\(${alias}\\)(?:\\[(\\d+)\\])?\\s+AS\\s+\\w+`);
  const match = re.exec(query);
  if (!match) {
    throw new Error(`Expected labels(${alias}) projection in query:\n${query}`);
  }
  const subscript = match[1];
  return subscript === undefined ? actualLabel : (actualLabel[Number(subscript) - 1] ?? '');
}

describe('LadybugDB scalar labels(node) projections', () => {
  let backend: LocalBackend;

  beforeEach(async () => {
    vi.clearAllMocks();
    repoMocks.listRegisteredRepos.mockResolvedValue([
      {
        name: 'fixture',
        path: '/tmp/fixture',
        storagePath: '/tmp/fixture/.gitnexus',
        indexedAt: '2026-01-01T00:00:00.000Z',
        lastCommit: 'abc1234',
        stats: { files: 2, nodes: 10, edges: 10 },
      },
    ]);
    backend = new LocalBackend();
    await backend.init();
  });

  it('context returns non-empty kind for incoming and outgoing references', async () => {
    lbugMocks.executeParameterized.mockImplementation(async (_db: string, query: string) => {
      if (query.includes('MATCH (n {id: $uid})')) {
        return [
          {
            id: 'Function:src/target.ts:targetFn:0',
            name: 'targetFn',
            type: 'Function',
            filePath: 'src/target.ts',
            startLine: 0,
            endLine: 5,
          },
        ];
      }
      if (query.includes('MATCH (caller)-[r:CodeRelation]->')) {
        return [
          {
            relType: 'CALLS',
            uid: 'Method:src/caller.ts:run:10',
            name: 'run',
            filePath: 'src/caller.ts',
            kind: projectScalarLabel(query, 'caller', 'Method'),
          },
        ];
      }
      if (query.includes('MATCH (n:`Function` {id: $symId})-[r:CodeRelation]->(target)')) {
        return [
          {
            relType: 'CALLS',
            uid: 'Function:src/callee.ts:helper:2',
            name: 'helper',
            filePath: 'src/callee.ts',
            kind: projectScalarLabel(query, 'target', 'Function'),
          },
        ];
      }
      return [];
    });

    const result = await backend.callTool('context', {
      uid: 'Function:src/target.ts:targetFn:0',
      repo: 'fixture',
    });

    expect(result.status).toBe('found');
    expect(result.incoming.calls[0].kind).toBe('Method');
    expect(result.outgoing.calls[0].kind).toBe('Function');
  });

  it('impact returns non-empty type for impacted nodes and process entry points', async () => {
    lbugMocks.executeParameterized.mockImplementation(async (_db: string, query: string) => {
      if (query.includes('MATCH (n {id: $uid})')) {
        return [
          {
            id: 'Function:src/target.ts:targetFn:0',
            name: 'targetFn',
            type: 'Function',
            filePath: 'src/target.ts',
            startLine: 0,
            endLine: 5,
          },
        ];
      }
      if (query.includes('MATCH (caller)-[r:CodeRelation]->(n) WHERE n.id IN $frontierIds')) {
        return [
          {
            sourceId: 'Function:src/target.ts:targetFn:0',
            id: 'Method:src/service.ts:handle:20',
            name: 'handle',
            type: projectScalarLabel(query, 'caller', 'Method'),
            filePath: 'src/service.ts',
            relType: 'CALLS',
            confidence: 1.0,
            staticGated: false,
            reason: '',
          },
        ];
      }
      if (query.includes('OPTIONAL MATCH (ep {id: p.entryPointId})')) {
        return [
          {
            pId: 'proc:handle',
            name: 'HandleFlow',
            processType: 'intra_community',
            entryPointId: 'Method:src/service.ts:handle:20',
            hits: 1,
            minStep: 1,
            stepCount: 2,
            epName: 'handle',
            epType: projectScalarLabel(query, 'ep', 'Method'),
            epFilePath: 'src/service.ts',
          },
        ];
      }
      return [];
    });

    const result = await backend.callTool('impact', {
      target_uid: 'Function:src/target.ts:targetFn:0',
      direction: 'upstream',
      repo: 'fixture',
    });

    expect(result.byDepth[1][0].type).toBe('Method');
    expect(result.affected_processes[0].type).toBe('Method');
  });

  it('queryClusterDetail and queryProcessDetail return real node labels', async () => {
    lbugMocks.executeParameterized.mockImplementation(async (_db: string, query: string) => {
      if (query.includes('MATCH (c:Community)')) {
        return [
          { id: 'comm:1', label: 'Auth', heuristicLabel: 'Auth', cohesion: 0.9, symbolCount: 5 },
        ];
      }
      if (query.includes('MEMBER_OF')) {
        return [
          {
            name: 'AuthService',
            type: projectScalarLabel(query, 'n', 'Class'),
            filePath: 'src/auth.ts',
          },
        ];
      }
      if (query.includes('MATCH (p:Process)')) {
        return [
          {
            id: 'proc:1',
            label: 'LoginFlow',
            heuristicLabel: 'LoginFlow',
            processType: 'intra_community',
            stepCount: 1,
          },
        ];
      }
      if (query.includes('STEP_IN_PROCESS')) {
        return [
          {
            name: 'login',
            type: projectScalarLabel(query, 'n', 'Method'),
            filePath: 'src/auth.ts',
            step: 0,
          },
        ];
      }
      return [];
    });

    const cluster = await backend.queryClusterDetail('Auth', 'fixture');
    expect(cluster.members[0].type).toBe('Class');

    const processDetail = await backend.queryProcessDetail('LoginFlow', 'fixture');
    expect(processDetail.steps[0].type).toBe('Method');
  });

  it('schema resource example uses labels(s) instead of labels(s)[0]', async () => {
    const schema = await readResource('gitnexus://repo/fixture/schema', backend);
    expect(schema).toContain('labels(s) AS type');
    expect(schema).not.toContain('labels(s)[0]');
  });
});
