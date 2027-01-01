import { describe, expect, it, vi } from 'vitest';
import { escapeCypherString } from 'gitnexus-shared';
import { createGraphRAGTools, type GraphRAGBackend } from '../../src/core/llm/tools';

const noOpBackend: GraphRAGBackend = {
  executeQuery: async () => [],
  search: async () => ({ results: [] }),
  grep: async () => ({ results: [], timedOut: false }),
  readFile: async () => '',
};

function impactTool(backend: GraphRAGBackend) {
  return createGraphRAGTools(backend).find((candidate) => candidate.name === 'impact')!;
}

describe('Graph-RAG impact risk contract', () => {
  it('advertises the edit gate, shared axes, and MCP File difference', () => {
    const description = impactTool(noOpBackend).description;
    expect(description).toContain('RISK is the edit gate');
    expect(description).toContain('Shared-axes risk');
    expect(description).toContain('riskScale');
    expect(description).toContain('MCP File impact does not');
  });

  it.each(['upstream', 'downstream'] as const)(
    'reports omitted name-only calls and never expands them on a %s walk',
    async (direction) => {
      const executeQuery = vi.fn(async (query: string) =>
        query.includes("WHERE n.name = 'target'")
          ? [{ id: 'target-id', nodeType: 'Function', filePath: 'target.ts' }]
          : query.includes('1 AS depth')
            ? [
                {
                  id: 'candidate',
                  filePath: 'caller.c',
                  edgeType: 'CALLS',
                  reason: 'global-name-fallback',
                },
              ]
            : [],
      );
      const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
        target: 'target',
        direction,
        maxDepth: 3,
      });
      for (const [depth, aliases] of [
        [2, ['r1']],
        [3, ['r1', 'r2']],
      ] as const) {
        const query = executeQuery.mock.calls
          .map(([sql]) => sql)
          .find((sql) => sql.includes(depth + ' AS depth'));
        for (const alias of aliases)
          expect(query).toContain(alias + ".reason <> 'global-name-fallback'");
      }
      expect(output).toContain('RISK: UNKNOWN');
      expect(output).toContain('Calls omitted because only the name matched: 1');
    },
  );

  it.each(['upstream', 'downstream'] as const)(
    'follows the symbols of a target file beyond its direct neighbours on a %s walk',
    async (direction) => {
      const file = { id: 'File:src/target.ts', nodeType: 'File', filePath: 'src/target.ts' };
      const executeQuery = vi.fn(async (query: string) =>
        query.includes("CONTAINS 'src/target.ts'") ? [file] : [],
      );
      await impactTool({ ...noOpBackend, executeQuery }).invoke({
        target: 'src/target.ts',
        direction,
        maxDepth: 3,
      });
      for (const [depth, others] of [
        [2, ['a', 'affected']],
        [3, ['a', 'b', 'affected']],
      ] as const) {
        const query = executeQuery.mock.calls
          .map(([sql]) => sql)
          .find((sql) => sql.includes(depth + ' AS depth'));
        expect(query).not.toContain(file.id);
        expect(query).toContain("target.filePath = 'src/target.ts'");
        expect(query).toContain('coalesce(affected.name, affected.label) AS name');
        for (const node of others)
          expect(query).toContain(
            `(${node}.filePath IS NULL OR ${node}.filePath <> 'src/target.ts')`,
          );
      }
      const direct = executeQuery.mock.calls
        .map(([sql]) => sql)
        .find((sql) => sql.includes('1 AS depth'));
      expect(direct).toContain('coalesce(affected.name, affected.label) AS name');
      expect(direct).toContain(
        "(affected.filePath IS NULL OR affected.filePath <> 'src/target.ts')",
      );
    },
  );

  it('scores processes reached directly from a file even when their labels coincide', async () => {
    const target = 'src/target.ts';
    const executeQuery = async (query: string) => {
      if (query.includes('filePath CONTAINS'))
        return [{ id: 'file', nodeType: 'File', filePath: target }];
      if (query.includes('1 AS depth') && query.includes("r.type IN ['STEP_IN_PROCESS']"))
        return ['p1', 'p2', 'p3'].map((id) => ({
          id,
          name: 'Build',
          nodeType: 'Process',
          edgeType: 'STEP_IN_PROCESS',
        }));
      return [];
    };
    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target,
      direction: 'downstream',
      relationTypes: ['STEP_IN_PROCESS'],
      maxDepth: 1,
    });
    expect(output).toContain('AFFECTED PROCESSES:\n- Build');
    expect(output).toContain('- Processes affected: 3');
    expect(output).toContain('RISK: HIGH');
    expect(output).toContain('Shared-axes: LOW');
  });

  it('merges reached processes and communities with symbol memberships by ID', async () => {
    const target = 'src/target.ts';
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes('filePath CONTAINS'))
        return [{ id: 'file', nodeType: 'File', filePath: target }];
      if (query.includes('1 AS depth'))
        return [
          { id: 'p1', name: 'Build', nodeType: 'Process', edgeType: 'STEP_IN_PROCESS' },
          { id: 'c1', name: 'Core', nodeType: 'Community', edgeType: 'MEMBER_OF' },
          { id: 'c2', name: 'UI', nodeType: 'Community', edgeType: 'MEMBER_OF' },
          { id: 'fn', name: 'run', nodeType: 'Function', edgeType: 'CALLS' },
        ];
      if (query.includes('2 AS depth'))
        return [{ id: 'fn2', name: 'start', nodeType: 'Function', edgeType: 'CALLS' }];
      if (query.includes('STEP_IN_PROCESS'))
        return [{ id: 'p1', label: 'Build', hits: 1, minStep: 2, stepCount: 4 }];
      if (query.includes('RETURN DISTINCT')) return [];
      if (query.includes('MEMBER_OF'))
        return [
          { id: 'c1', label: 'Core', hits: 1 },
          { id: 'c3', label: 'Core', hits: 1 },
        ];
      return [];
    });
    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target,
      direction: 'downstream',
      relationTypes: ['STEP_IN_PROCESS', 'MEMBER_OF', 'CALLS'],
      maxDepth: 2,
    });
    expect(executeQuery).toHaveBeenCalledWith(expect.stringContaining('p.id AS id'));
    expect(executeQuery).toHaveBeenCalledWith(expect.stringContaining('c.id AS id'));
    expect(output).toContain('- Processes affected: 1');
    expect(output).toContain('- Build - BROKEN at step 2 (1 symbols, 4 steps)');
    expect(output).toContain('- Clusters affected: 3');
    expect(output).toContain('- UI (direct)');
    expect(output).toContain('- Core (direct, 1 symbols)');
    expect(output).toContain('- Core (indirect, 1 symbols)');
    expect(output).toContain('RISK: HIGH');
  });

  it.each([
    { aggregate: 'failed', classification: 'direct', count: 'at least 2' },
    { aggregate: 'limited', classification: 'direct', count: 'at least 22' },
    { aggregate: 'limited', classification: 'classification-unavailable', count: 'at least 22' },
  ])(
    'labels a reached community $classification when the aggregate query is $aggregate',
    async ({ aggregate, classification, count }) => {
      const target = 'src/target.ts';
      const executeQuery = async (query: string) => {
        if (query.includes('filePath CONTAINS'))
          return [{ id: 'file', nodeType: 'File', filePath: target }];
        if (query.includes('1 AS depth'))
          return [
            { id: 'ui', name: 'UI', nodeType: 'Community', edgeType: 'MEMBER_OF' },
            { id: 'fn', name: 'run', nodeType: 'Function', edgeType: 'CALLS' },
          ];
        if (query.includes('2 AS depth'))
          return [{ id: 'core', name: 'Core', nodeType: 'Community', edgeType: 'MEMBER_OF' }];
        if (query.includes('RETURN DISTINCT c.id')) {
          if (classification === 'classification-unavailable') throw new Error('lookup failed');
          return [{ id: 'core' }];
        }
        if (query.includes('MEMBER_OF')) {
          if (aggregate === 'failed') throw new Error('aggregate failed');
          return Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, label: `C${i}`, hits: 2 }));
        }
        if (query.includes('STEP_IN_PROCESS'))
          return Array.from({ length: 20 }, (_, i) => ({
            id: `p${i}`,
            label: `P${i}`,
            hits: 1,
            minStep: 1,
            stepCount: 3,
          }));
        return [];
      };
      const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
        target,
        direction: 'downstream',
        relationTypes: ['CALLS', 'MEMBER_OF'],
        maxDepth: 2,
      });
      expect(output).toContain('- UI (direct)');
      expect(output).toContain(`- Core (${classification})`);
      expect(output).toContain(`- Clusters affected: ${count}`);
      expect(output).toContain('- Processes affected: at least 20');
    },
  );

  it('withholds a low verdict when direct callers are unavailable but depth two succeeds', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'"))
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'target.ts' }];
      if (query.includes('1 AS depth')) throw new Error('depth one failed');
      if (query.includes('2 AS depth'))
        return [{ id: 'indirect', name: 'indirect', nodeType: 'Function', filePath: 'two.ts' }];
      return [];
    });
    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'target',
      direction: 'upstream',
      maxDepth: 2,
    });
    expect(output).toContain('indirect');
    expect(output).toContain('RISK: UNKNOWN');
    expect(output).toContain('Shared-axes: UNKNOWN');
    expect(output).toContain('Failed depth queries: 1');
    expect(output).toContain('Direct callers: unavailable');
  });

  it.each([
    [2, 200, 200],
    [2, 200, 201],
    [3, 100, 100],
    [3, 100, 101],
  ])('checks d=%i with a %i-row budget and %i available rows', async (depth, limit, rows) => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'"))
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'src/target.ts' }];
      if (query.includes('1 AS depth')) return [{ id: 'direct', filePath: 'src/one.ts' }];
      if (query.includes(depth + ' AS depth')) {
        return Array.from({ length: rows }, (_, i) => ({
          id: 'leaf-' + i,
          filePath: 'src/leaf.ts',
        }));
      }
      return [];
    });
    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'target',
      direction: 'upstream',
      maxDepth: depth,
    });
    expect(executeQuery).toHaveBeenCalledWith(expect.stringContaining('LIMIT ' + (limit + 1)));
    expect(output).toContain(limit + 1 + ' affected');
    if (rows === limit) {
      expect(output).toContain('RISK: LOW');
      expect(output).not.toContain('Incomplete traversal');
      expect(output).toContain('GRAPH ANALYSIS COMPLETE');
    } else {
      expect(output).toContain('RISK: UNKNOWN');
      expect(output).toContain('Row limit exceeded at d=' + depth);
      expect(output).not.toContain('GRAPH ANALYSIS COMPLETE');
    }
  });

  it('reports an incomplete walk when every retained row is filtered out', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'"))
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'src/target.ts' }];
      if (query.includes('1 AS depth'))
        return Array.from({ length: 301 }, (_, i) => ({
          id: 'node-' + i,
          filePath: i < 300 ? 'a.test.ts' : 'src/overflow.ts',
        }));
      return [];
    });
    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'target',
      direction: 'downstream',
      maxDepth: 1,
    });
    expect(output).toContain('RISK: UNKNOWN');
    expect(output).toContain('Row limit exceeded at d=1');
    expect(output).not.toContain('self-contained');
    expect(executeQuery).toHaveBeenCalledWith(expect.stringContaining('LIMIT 301'));
  });

  it('shows 1-based lines and the matching source line for 0-based graph rows', async () => {
    const caller = { nodeType: 'Function', edgeType: 'CALLS', confidence: 1 };
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'"))
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'src/target.ts' }];
      if (query.includes('1 AS depth'))
        return [
          { ...caller, id: 'first', name: 'first', filePath: 'src/a.ts', startLine: 0 },
          { ...caller, id: 'later', name: 'later', filePath: 'src/a.ts', startLine: 2 },
          { ...caller, id: 'file', name: 'b.ts', filePath: 'src/b.ts', startLine: null },
          { id: 'module', name: 'A', nodeType: 'Module', filePath: 'Sources/A', startLine: -1 },
          { ...caller, id: 'bad', name: 'bad', filePath: 'src/bad.ts', startLine: 0.5 },
        ];
      return [];
    });
    const readFile = vi.fn(async () => 'function first() {\n}\nfunction later() {\n}\n');

    const output = await impactTool({ ...noOpBackend, executeQuery, readFile }).invoke({
      target: 'target',
      direction: 'upstream',
      maxDepth: 1,
    });

    expect(output).toContain('|first|a.ts:1|CALLS|100%\n    ↳ "function first() {"');
    expect(output).toContain('|later|a.ts:3|CALLS|100%\n    ↳ "function later() {"');
    expect(output).toContain('|b.ts|b.ts|CALLS|100%\n');
    expect(output).toContain('Module|A|A|');
    expect(output).toContain('|bad|bad.ts|CALLS|100%\n');
    expect(readFile).not.toHaveBeenCalledWith('Sources/A');
    expect(readFile).not.toHaveBeenCalledWith('src/bad.ts');
  });

  it('renders failed enrichment as unavailable and fails the risk gate closed', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'")) {
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'src/target.ts' }];
      }
      if (query.includes('MATCH (affected)-[r:CodeRelation]->(target)')) {
        return [
          {
            id: 'caller-id',
            name: 'caller',
            nodeType: 'Function',
            filePath: 'src/caller.ts',
            startLine: 4,
            edgeType: 'CALLS',
            confidence: 1,
          },
        ];
      }
      if (query.includes('STEP_IN_PROCESS')) throw new Error('process query failed');
      if (query.includes('MEMBER_OF')) return [];
      return [];
    });

    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'target',
      direction: 'upstream',
      maxDepth: 1,
    });

    expect(output).toContain('AFFECTED PROCESSES:\n- Unavailable (enrichment query failed)');
    expect(output).not.toContain('AFFECTED PROCESSES:\n- None found');
    expect(output).toContain('RISK: UNKNOWN');
    expect(output).toContain('risk is unresolved because enrichment failed');
    expect(output).not.toContain('GRAPH ANALYSIS COMPLETE');
    expect(output).toContain('- Processes affected: unavailable');
  });

  it('preserves proved CRITICAL risk from direct callers when the cluster query fails', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'")) {
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'src/target.ts' }];
      }
      if (query.includes('MATCH (affected)-[r:CodeRelation]->(target)')) {
        return Array.from({ length: 301 }, (_, i) => ({
          id: 'caller-' + i,
          name: 'caller' + i,
          nodeType: 'Function',
          filePath: 'src/caller.ts',
          edgeType: 'CALLS',
          confidence: 1,
        }));
      }
      if (query.includes('STEP_IN_PROCESS')) {
        return Array.from({ length: 5 }, (_, index) => ({
          id: `p${index}`,
          label: `process-${index}`,
          hits: 1,
          minStep: index + 1,
          stepCount: 5,
        }));
      }
      if (query.includes('MEMBER_OF') && query.includes('COUNT(DISTINCT s.id)')) {
        throw new Error('cluster query failed');
      }
      if (query.includes('MEMBER_OF')) return [];
      return [];
    });

    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'target',
      direction: 'upstream',
      maxDepth: 1,
    });

    expect(output).toContain('RISK: CRITICAL');
    expect(output).toContain('Shared-axes: CRITICAL');
    expect(output).toContain('Direct callers: at least 300');
    expect(output).toContain('Row limit exceeded at d=1');
    expect(output).toContain('AFFECTED CLUSTERS:\n- Unavailable (enrichment query failed)');
    expect(output).toContain('- Processes affected: at least 5');
    expect(output).toContain('- Clusters affected: unavailable');
  });

  it.each([
    { maxDepth: 3, levels: 3, incomplete: false },
    { maxDepth: 4, levels: 3, incomplete: true },
    { maxDepth: 10, levels: 2, incomplete: false },
  ])(
    'reports levels it does not walk for maxDepth $maxDepth and $levels levels',
    async ({ maxDepth, levels, incomplete }) => {
      const executeQuery = vi.fn(async (query: string) => {
        if (query.includes("WHERE n.name = 'target'"))
          return [{ id: 'target-id', nodeType: 'Function', filePath: 'target.ts' }];
        const level = Number(/(\d) AS depth/.exec(query)?.[1]);
        return level <= levels
          ? [{ id: 'level' + level, name: 'level' + level, filePath: level + '.ts' }]
          : [];
      });
      const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
        target: 'target',
        direction: 'upstream',
        maxDepth,
      });
      expect(output.includes('Only 3 levels are checked')).toBe(incomplete);
      expect(output.includes('GRAPH ANALYSIS COMPLETE')).toBe(!incomplete);
    },
  );

  it.each(['upstream', 'downstream'] as const)(
    'distinguishes a cut %s file walk from one that runs out of calls',
    async (direction) => {
      const file = { id: 'File:src/base.ts', nodeType: 'File', filePath: 'src/base.ts' };
      const walk = (hops: number) => {
        const executeQuery = async (query: string) => {
          if (query.includes("CONTAINS 'src/base.ts'")) return [file];
          // The CALLS chain starts at a symbol in the file. The File node has no calls.
          if (query.includes(file.id) || !query.includes(".filePath = 'src/base.ts'")) return [];
          const level = Number(/(\d+) AS depth/.exec(query)?.[1]);
          return level <= hops
            ? [{ id: 'level' + level, name: 'level' + level, filePath: level + '.ts' }]
            : [];
        };
        return impactTool({ ...noOpBackend, executeQuery }).invoke({
          target: file.filePath,
          direction,
          relationTypes: ['CALLS'],
          maxDepth: 6,
        });
      };

      const cut = await walk(6);
      expect(cut).toContain('at least 3 affected');
      expect(cut).toContain('Only 3 levels are checked, not the requested 6');
      expect(cut).toContain('RISK: UNKNOWN');
      expect(cut).not.toContain('GRAPH ANALYSIS COMPLETE');

      const exhausted = await walk(2);
      expect(exhausted).toContain('2 affected');
      expect(exhausted).toContain('GRAPH ANALYSIS COMPLETE');
    },
  );

  it.each([
    { hidden: 'a test file', row: { id: 'helper', name: 'helper', filePath: 'helper.test.ts' } },
    { hidden: 'a repeated node', row: { id: 'direct', name: 'direct', filePath: 'direct.ts' } },
  ])('reports an unchecked level when the last one only holds $hidden', async ({ row }) => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'"))
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'target.ts' }];
      if (query.includes('1 AS depth'))
        return [{ id: 'direct', name: 'direct', filePath: 'direct.ts' }];
      return query.includes('3 AS depth') ? [row] : [];
    });
    const invoke = (maxDepth: number) =>
      impactTool({ ...noOpBackend, executeQuery }).invoke({
        target: 'target',
        direction: 'upstream',
        maxDepth,
      });
    expect(await invoke(4)).toContain('Only 3 levels are checked');
    expect(await invoke(3)).toContain('GRAPH ANALYSIS COMPLETE');
  });

  it('does not invent direct/indirect cluster classification after its query fails', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'")) {
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'src/target.ts' }];
      }
      if (query.includes('MATCH (affected)-[r:CodeRelation]->(target)')) {
        return [
          {
            id: 'caller-id',
            name: 'caller',
            nodeType: 'Function',
            filePath: 'src/caller.ts',
            edgeType: 'CALLS',
            confidence: 1,
          },
        ];
      }
      if (query.includes('STEP_IN_PROCESS')) return [];
      if (query.includes('MEMBER_OF') && query.includes('RETURN DISTINCT')) {
        throw new Error('classification query failed');
      }
      if (query.includes('MEMBER_OF')) return [{ id: 'c1', label: 'Core', hits: 1 }];
      return [];
    });

    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'target',
      direction: 'upstream',
      maxDepth: 1,
    });

    expect(output).toContain('- Core (classification-unavailable, 1 symbols)');
    expect(output).toContain('direct/indirect cluster classification is unavailable');
    expect(output).not.toContain('GRAPH ANALYSIS COMPLETE');
    expect(output).not.toContain('process/module axes were unused');
  });

  it('treats successful File expansion as comparable because enrichment runs on member symbols', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("n.filePath CONTAINS 'src/target.ts'")) {
        return [{ id: 'file-id', nodeType: 'File', filePath: 'src/target.ts' }];
      }
      if (query.includes("callee.filePath = 'src/target.ts'")) {
        return [
          {
            id: 'caller-id',
            name: 'caller',
            nodeType: 'Function',
            filePath: 'src/caller.ts',
            edgeType: 'CALLS',
            confidence: 1,
          },
        ];
      }
      if (query.includes('STEP_IN_PROCESS')) {
        return [{ id: 'p1', label: 'Build', hits: 1, minStep: 1, stepCount: 1 }];
      }
      if (query.includes('MEMBER_OF') && query.includes('RETURN DISTINCT')) {
        return [{ id: 'c1' }];
      }
      if (query.includes('MEMBER_OF')) return [{ id: 'c1', label: 'Core', hits: 1 }];
      return [];
    });

    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'src/target.ts',
      direction: 'upstream',
      maxDepth: 1,
    });

    expect(output).toContain('process/cluster axes are comparable here when enrichment succeeds');
    expect(output).toContain('- Processes affected: 1');
    expect(output).toContain('- Clusters affected: 1');
    expect(output).not.toContain('process/module axes were unused');
  });

  it('surfaces the 500-symbol enrichment cap as partial', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes("WHERE n.name = 'target'")) {
        return [{ id: 'target-id', nodeType: 'Function', filePath: 'src/target.ts' }];
      }
      const depth = query.includes('3 AS depth') ? 3 : query.includes('2 AS depth') ? 2 : 1;
      if (query.includes('CodeRelation') && query.includes(` ${depth} AS depth`)) {
        return Array.from({ length: [300, 200, 1][depth - 1] }, (_, index) => ({
          id: `d${depth}-${index}`,
          name: `node-${depth}-${index}`,
          nodeType: 'Function',
          filePath: `src/d${depth}-${index}.ts`,
          edgeType: 'CALLS',
          confidence: 1,
        }));
      }
      if (query.includes('STEP_IN_PROCESS') || query.includes('MEMBER_OF')) return [];
      return [];
    });

    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'target',
      direction: 'upstream',
      maxDepth: 3,
    });

    expect(output).toContain('process/cluster enrichment is partial (first 500 symbols)');
    expect(output).not.toContain('GRAPH ANALYSIS COMPLETE');
    expect(output).toContain('enrichment-truncated');
    expect(output).not.toContain('enrichment-budget-exhausted');
  });

  describe('when several symbols share a name', () => {
    const symbols = ['Function:shop/a.ts:save', 'Class:shop/a.ts:save', 'Macro:jobs/b.rs:save'].map(
      (id) => ({
        id,
        nodeType: id.split(':')[0],
        filePath: id.split(':')[1],
        name: 'save',
      }),
    );
    const missing = 'Function:shop/a.ts:gone';
    const file = (filePath: string) => ({
      id: `File:${filePath}`,
      nodeType: 'File',
      filePath,
      name: 'a.ts',
    });
    const nodes = [
      ...symbols,
      { id: 'Method:job.m:Process:', nodeType: 'Method', filePath: 'job.m', name: 'Process:' },
      { ...symbols[0], id: 'Function:shop/a.ts:$save', name: '$save' },
      file('shop/a.ts'),
      file('File:shop/a.ts'),
      file('File:jobs/a.ts'),
      file('src/File:jobs/a.ts'),
      file('src/File:tools/a.ts'),
      file('src/notFile:tasks/a.ts'),
      file('src/Function:tools/a.ts'),
      file('app/File:shared/a.ts'),
      file('lib/File:shared/a.ts'),
      file(`src/${missing}`),
    ];
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes(`CONTAINS '${missing}'`)) return [file(`src/${missing}`)];
      if (query.includes('MATCH (n:File)')) {
        const suffix = /WHERE n\.filePath ENDS WITH '([^']+)'/.exec(query)?.[1];
        return nodes.filter((n) => n.nodeType === 'File' && suffix && n.filePath.endsWith(suffix));
      }
      if (query.includes('MATCH (n)')) {
        // ORDER BY ranks a match but cannot select a node.
        const where = /\bWHERE\b(.*?)\bRETURN\b/s.exec(query)?.[1] ?? '';
        return nodes.filter(
          ({ id, name }) =>
            where.includes(`n.id = '${id}'`) || where.includes(`n.name = '${name}'`),
        );
      }
      if (!query.includes('1 AS depth')) return [];
      const node = nodes.find(({ id, nodeType, filePath }) =>
        nodeType === 'File'
          ? query.includes(`callee.filePath = '${filePath}'`)
          : query.includes(`{id: '${id}'}`),
      );
      if (!node) return [];
      const name = `use${node.nodeType}`;
      return [
        {
          id: `Function:c.ts:${name}`,
          name,
          nodeType: 'Function',
          filePath: 'c.ts',
          edgeType: 'CALLS',
        },
      ];
    });
    const impact = (target: string) => {
      executeQuery.mockClear();
      return impactTool({ ...noOpBackend, executeQuery }).invoke({ target, direction: 'upstream' });
    };
    const walks = () =>
      executeQuery.mock.calls.map(([query]) => query).filter((query) => / AS depth/.test(query));

    it('lists the ID of each one, and every listed ID can be analyzed', async () => {
      const output = String(await impact('save'));
      const ids = [...output.matchAll(/^\d+\. (.+)$/gm)].map(([, id]) => id);
      expect(output).toContain('AMBIGUOUS TARGET: Multiple matches for "save"');
      expect(ids).toEqual(symbols.map(({ id }) => id));
      expect(output).not.toContain('There can be more');
      expect(walks()).toEqual([]);

      for (const id of ids) {
        const result = await impact(id);
        expect(result).toContain(`IMPACT: ${id} | upstream | 1 affected`);
        expect(result).toContain(`|use${id.split(':')[0]}|`);
        expect(walks()).not.toHaveLength(0);
        for (const query of walks()) expect(query).toContain(`{id: '${id}'}`);
      }
    });

    it('quotes the example ID and warns when the result page is full', async () => {
      const page = Array.from({ length: 10 }, (_, i) => ({
        ...symbols[0],
        id: `Function:shop/"${i}"\\a.ts:save`,
      }));
      executeQuery.mockResolvedValueOnce(page);
      const result = await impact('save');
      expect(result).toContain(`impact(${JSON.stringify(page[0].id)})`);
      expect(result).toContain('There can be more than these 10.');
      expect(walks()).toEqual([]);
    });

    it('suggests a literal regex for the resolved name', async () => {
      expect(await impact('Function:shop/a.ts:save')).toContain('Optional: grep("save")');
      expect(await impact('Function:shop/a.ts:$save')).toContain('Optional: grep("\\\\$save")');
    });

    it('prioritizes a File ID over a path with the same spelling before the limit', async () => {
      expect(await impact('File:shop/a.ts')).toContain('|useFile|');
      expect(executeQuery.mock.calls[0][0]).toMatch(
        /ORDER BY n\.id = 'File:shop\/a\.ts' DESC, id\s+LIMIT 10/,
      );
      expect(walks()).not.toHaveLength(0);
      for (const query of walks()) {
        expect(query).toContain("'shop/a.ts'");
        expect(query).not.toContain('{id: ');
      }
    });

    it('resolves exact names and paths that start with a node label', async () => {
      expect(await impact('Process:')).toContain('|useMethod|');
      expect(await impact('File:jobs/a.ts')).toContain('|useFile|');
      expect(walks()[0]).toContain("callee.filePath = 'File:jobs/a.ts'");
    });

    it.each(['File:tools/a.ts', 'Function:tools/a.ts'])(
      'finds a unique, complete path suffix for %s after an ID miss',
      async (target) => {
        expect(await impact(target)).toContain('|useFile|');
        expect(walks()[0]).toContain(`callee.filePath = 'src/${target}'`);
      },
    );

    it('does not bind a label-prefixed path inside a longer directory name', async () => {
      expect(await impact('File:tasks/a.ts')).toContain('Could not find');
      expect(walks()).toEqual([]);
    });

    it('asks for a more specific path when a label-prefixed suffix matches twice', async () => {
      const output = await impact('File:shared/a.ts');
      expect(output).toContain('AMBIGUOUS TARGET');
      expect(output).toContain('app/File:shared/a.ts');
      expect(output).toContain('lib/File:shared/a.ts');
      expect(walks()).toEqual([]);
    });

    it('does not rebind a missing ID to a path containing it', async () => {
      expect(await impact(missing)).toContain('Could not find');
      expect(executeQuery).toHaveBeenCalledTimes(1);
      expect(walks()).toEqual([]);
    });
  });

  it('does not treat a filename substring as a unique File suffix', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes('filePath CONTAINS')) {
        return [
          { id: 'file-mylib', nodeType: 'File', filePath: 'src/mylib/foo.ts' },
          { id: 'fn-mylib', nodeType: 'Function', filePath: 'src/mylib/foo.ts' },
        ];
      }
      return [];
    });

    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'lib/foo.ts',
      direction: 'upstream',
      maxDepth: 1,
    });

    expect(output).toContain('AMBIGUOUS TARGET');
    expect(output).toContain('lib/foo.ts');
  });

  it('does not accept a unique File suffix from a truncated CONTAINS page', async () => {
    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes('filePath CONTAINS')) {
        return [
          ...Array.from({ length: 9 }, (_, index) => ({
            id: `sym-${index}`,
            nodeType: 'Function',
            filePath: `src/other-${index}.ts`,
          })),
          { id: 'file-visible', nodeType: 'File', filePath: 'apps/web/lib/foo.ts' },
        ];
      }
      return [];
    });

    const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: 'lib/foo.ts',
      direction: 'upstream',
      maxDepth: 1,
    });

    expect(output).toContain('AMBIGUOUS TARGET');
    expect(output).toContain('Could not uniquely match');
  });

  it.each([
    ['upstream', "src/a'b\\c.ts", "src/a\\'b\\\\c.ts"],
    ['downstream', "src/a'b\\c.ts", "src/a\\'b\\\\c.ts"],
    ['upstream', undefined, "a\\'b\\\\c.ts"],
    ['downstream', undefined, "a\\'b\\\\c.ts"],
  ] as const)(
    'escapes %s File queries with stored path %s',
    async (direction, filePath, escapedPath) => {
      const executeQuery = vi.fn(async (query: string) => {
        if (query.includes('LIMIT 10')) return [{ id: 'file-id', nodeType: 'File', filePath }];
        if (query.includes('1 AS depth')) {
          return [{ id: 'other-id', name: 'other', nodeType: 'Function', filePath: 'other.ts' }];
        }
        return [];
      });

      const output = await impactTool({ ...noOpBackend, executeQuery }).invoke({
        target: "a'b\\c.ts",
        direction,
        maxDepth: 1,
      });

      const owner = direction === 'upstream' ? 'callee' : 'caller';
      expect(executeQuery).toHaveBeenCalledWith(
        expect.stringContaining(`WHERE ${owner}.filePath = '${escapedPath}'`),
      );
      expect(output).toContain('other.ts');
    },
  );

  it('escapes Cypher string literals with backslash escapes rather than SQL quote doubling', async () => {
    expect(escapeCypherString("we'ird\\path")).toBe("we\\'ird\\\\path");

    const executeQuery = vi.fn(async (query: string) => {
      if (query.includes('LIMIT 10')) {
        return [
          { id: "Function:src/a'b\\c.ts:fn", nodeType: 'Function', filePath: "src/a'b\\c.ts" },
        ];
      }
      if (query.includes('FROM Process') || query.includes('MATCH (p:Process)')) {
        return [{ id: "proc'1\\a", label: 'Proc 1', type: 'cross_community', stepCount: 1 }];
      }
      if (query.includes('MATCH (c:Community)')) {
        return [
          { id: "comm'1\\a", label: 'Comm 1', cohesion: 0.9, symbolCount: 2, description: 'desc' },
        ];
      }
      if (query.includes('LIMIT 5')) {
        return [
          {
            id: "Function:src/sym'bol\\name.ts:fn",
            name: "sym'bol\\name",
            filePath: "src/sym'bol\\name.ts",
            nodeType: 'Function',
          },
        ];
      }
      return [];
    });

    await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: "a'b\\c",
      direction: 'upstream',
      maxDepth: 2,
    });
    await impactTool({ ...noOpBackend, executeQuery }).invoke({
      target: "src/a'b\\c.ts",
      direction: 'downstream',
      maxDepth: 2,
    });

    const queries = executeQuery.mock.calls.map(([sql]) => sql);
    expect(queries.some((sql) => sql.includes("a\\'b\\\\c"))).toBe(true);
    expect(queries.some((sql) => sql.includes("Function:src/a\\'b\\\\c.ts:fn"))).toBe(true);
    expect(queries.some((sql) => sql.includes("src/a\\'b\\\\c.ts"))).toBe(true);
    expect(queries.some((sql) => sql.includes("''"))).toBe(false);

    const explore = createGraphRAGTools({ ...noOpBackend, executeQuery }).find(
      (candidate) => candidate.name === 'explore',
    )!;
    executeQuery.mockClear();
    await explore.invoke({ target: "sym'bol\\name", type: 'symbol' });
    await explore.invoke({ target: "proc'1\\a", type: 'process' });
    await explore.invoke({ target: "comm'1\\a", type: 'cluster' });

    const exploreQueries = executeQuery.mock.calls.map(([sql]) => sql);
    expect(exploreQueries.some((sql) => sql.includes("sym\\'bol\\\\name"))).toBe(true);
    expect(exploreQueries.some((sql) => sql.includes("proc\\'1\\\\a"))).toBe(true);
    expect(exploreQueries.some((sql) => sql.includes("comm\\'1\\\\a"))).toBe(true);
    expect(exploreQueries.some((sql) => sql.includes("''"))).toBe(false);
  });

  it.each(['symbol', 'cluster', 'process'] as const)(
    'explore returns a not-found message when type %s has no match',
    async (type) => {
      const executeQuery = vi.fn(async () => []);
      const explore = createGraphRAGTools({ ...noOpBackend, executeQuery }).find(
        (candidate) => candidate.name === 'explore',
      )!;

      const output = await explore.invoke({ target: 'missing', type });

      expect(output).toBe(`Could not find "missing" as a ${type}. Try search first.`);
    },
  );
});
