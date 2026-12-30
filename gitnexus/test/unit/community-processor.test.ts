import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, it, expect, vi } from 'vitest';
import { tsxLoaderUrl } from '../helpers/cli-entry.js';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import type { GraphNode, GraphRelationship } from 'gitnexus-shared';
import {
  getCommunityColor,
  COMMUNITY_COLORS,
  buildCommunityCsr,
  buildCommunityProjection,
  buildIcebugWorkerSource,
  processCommunities,
  stableCommunityIds,
  resolveCommunityDetectionEngine,
} from '../../src/core/ingestion/community-processor.js';

function makeNode(
  id: string,
  name: string,
  label: GraphNode['label'] = 'Function',
  filePath = `/src/${name}.ts`,
): GraphNode {
  return {
    id,
    label,
    properties: { name, filePath, startLine: 1, endLine: 10, isExported: false },
  };
}

function makeRel(
  id: string,
  sourceId: string,
  targetId: string,
  type: GraphRelationship['type'] = 'CALLS',
): GraphRelationship {
  return { id, sourceId, targetId, type, confidence: 1.0, reason: '' };
}

describe('stable community identity', () => {
  it('uses the smallest member regardless of partition numbering or member order', () => {
    const before = stableCommunityIds({ 'fn:b': 0, 'fn:a': 0, 'fn:c': 1, 'fn:d': 1 });
    const after = stableCommunityIds({ 'fn:d': 7, 'fn:c': 7, 'fn:a': 9, 'fn:b': 9 });
    expect(before.get(0)).toBe(after.get(9));
    expect(before.get(1)).toBe(after.get(7));
    expect(before.get(0)).toBe('comm_7efbeac6286b');
    expect(before.get(0)).not.toBe(before.get(1));
    expect(stableCommunityIds({}).size).toBe(0);
  });

  it('keeps identity when a non-minimal member is added but changes it when the anchor leaves', () => {
    const before = stableCommunityIds({ 'fn:a': 0, 'fn:b': 0 }).get(0);
    expect(stableCommunityIds({ 'fn:z': 5, 'fn:b': 5, 'fn:a': 5 }).get(5)).toBe(before);
    expect(stableCommunityIds({ 'fn:b': 5, 'fn:z': 5 }).get(5)).not.toBe(before);
  });

  it('assigns collision suffixes in anchor order instead of partition order', () => {
    const spy = vi.spyOn(crypto.Hash.prototype, 'digest').mockReturnValue('0'.repeat(40));
    try {
      const before = stableCommunityIds({ 'fn:z': 0, 'fn:a': 1, 'fn:m': 2 });
      const after = stableCommunityIds({ 'fn:m': 7, 'fn:z': 8, 'fn:a': 9 });
      expect([...before.values()]).toEqual([
        'comm_000000000000',
        'comm_000000000000_2',
        'comm_000000000000_3',
      ]);
      expect(before.get(0)).toBe(after.get(8));
      expect(before.get(1)).toBe(after.get(9));
      expect(before.get(2)).toBe(after.get(7));
    } finally {
      spy.mockRestore();
    }
  });

  const disconnectedFlows = (groups: string[], genericLabels = false) => {
    const graph = createKnowledgeGraph();
    for (const group of groups) {
      for (let i = 0; i < 3; i++) {
        graph.addNode(
          makeNode(
            `fn:${group}${i}`,
            `${group}${i}`,
            'Function',
            // No path, so labels fall through to name prefixes or Cluster_ ids
            genericLabels ? '' : `src/${group}/flow.ts`,
          ),
        );
      }
      for (let i = 0; i < 2; i++) {
        graph.addRelationship(makeRel(`${group}${i}`, `fn:${group}${i}`, `fn:${group}${i + 1}`));
      }
    }
    return graph;
  };

  it('preserves existing communities and memberships when an unrelated flow is added or removed', async () => {
    const before = await processCommunities(disconnectedFlows(['b', 'c']));
    const after = await processCommunities(disconnectedFlows(['a', 'b', 'c']));
    expect(before.communities).toHaveLength(2);
    expect(after.communities).toHaveLength(3);
    const existingMembers = new Set(before.memberships.map(({ nodeId }) => nodeId));
    expect(after.memberships.filter(({ nodeId }) => existingMembers.has(nodeId))).toEqual(
      before.memberships,
    );
    expect(after.rawMemberships?.filter(({ nodeId }) => existingMembers.has(nodeId))).toEqual(
      before.rawMemberships,
    );
    expect(after.communities.filter(({ label }) => label !== 'A')).toEqual(before.communities);
  });

  it('preserves generic labels when an unrelated partition is added', async () => {
    const before = await processCommunities(disconnectedFlows(['b', 'c'], true));
    const after = await processCommunities(disconnectedFlows(['a', 'b', 'c'], true));
    const communityFor = (result: typeof before, nodeId: string) => {
      const id = result.memberships.find((member) => member.nodeId === nodeId)?.communityId;
      return result.communities.find((community) => community.id === id);
    };
    expect(communityFor(before, 'fn:b0')?.label).toMatch(/^Cluster_/);
    expect(communityFor(after, 'fn:b0')).toEqual(communityFor(before, 'fn:b0'));
    expect(communityFor(after, 'fn:c0')).toEqual(communityFor(before, 'fn:c0'));
  });
});

describe('community-processor', () => {
  describe('COMMUNITY_COLORS', () => {
    it('has 12 colors', () => {
      expect(COMMUNITY_COLORS).toHaveLength(12);
    });

    it('contains valid hex color strings', () => {
      for (const color of COMMUNITY_COLORS) {
        expect(color).toMatch(/^#[0-9a-fA-F]{6}$/);
      }
    });

    it('has no duplicate colors', () => {
      const unique = new Set(COMMUNITY_COLORS);
      expect(unique.size).toBe(COMMUNITY_COLORS.length);
    });
  });

  describe('getCommunityColor', () => {
    it('returns first color for index 0', () => {
      expect(getCommunityColor(0)).toBe(COMMUNITY_COLORS[0]);
    });

    it('wraps around when index exceeds color count', () => {
      expect(getCommunityColor(12)).toBe(COMMUNITY_COLORS[0]);
      expect(getCommunityColor(13)).toBe(COMMUNITY_COLORS[1]);
    });

    it('returns different colors for different indices', () => {
      const c0 = getCommunityColor(0);
      const c1 = getCommunityColor(1);
      expect(c0).not.toBe(c1);
    });
  });

  describe('community engine selection', () => {
    it('defaults unknown engine values to graphology', () => {
      expect(resolveCommunityDetectionEngine(undefined)).toBe('graphology');
      expect(resolveCommunityDetectionEngine('')).toBe('graphology');
      expect(resolveCommunityDetectionEngine('native')).toBe('graphology');
    });

    it('accepts graphology, icebug, and auto engine values', () => {
      expect(resolveCommunityDetectionEngine('graphology')).toBe('graphology');
      expect(resolveCommunityDetectionEngine('icebug')).toBe('icebug');
      expect(resolveCommunityDetectionEngine('auto')).toBe('auto');
      expect(resolveCommunityDetectionEngine(' ICEBUG ')).toBe('icebug');
    });
  });

  describe('community projection and CSR', () => {
    it('projects only connected community symbols and deduplicates undirected edges', () => {
      const graph = createKnowledgeGraph();
      graph.addNode(makeNode('fn:a', 'a'));
      graph.addNode(makeNode('fn:b', 'b', 'Method'));
      graph.addNode(makeNode('file:a', 'file', 'File'));
      graph.addNode(makeNode('fn:isolated', 'isolated'));

      graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));
      graph.addRelationship(makeRel('rel:ba', 'fn:b', 'fn:a'));
      graph.addRelationship(makeRel('rel:file', 'fn:a', 'file:a'));

      const projection = buildCommunityProjection(graph);

      expect(projection.nodes.map((node) => node.id)).toEqual(['fn:a', 'fn:b']);
      expect(projection.edges).toEqual([[0, 1]]);
      expect(projection.symbolCount).toBe(3);
    });

    it('produces the same projection regardless of graph insertion order', () => {
      const first = createKnowledgeGraph();
      for (const id of ['fn:c', 'fn:a', 'fn:b']) {
        first.addNode(makeNode(id, id.slice(3)));
      }
      first.addRelationship(makeRel('rel:ac', 'fn:a', 'fn:c'));
      first.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));
      first.addRelationship(makeRel('rel:bc', 'fn:b', 'fn:c'));

      const second = createKnowledgeGraph();
      for (const id of ['fn:b', 'fn:c', 'fn:a']) {
        second.addNode(makeNode(id, id.slice(3)));
      }
      second.addRelationship(makeRel('rel:bc', 'fn:c', 'fn:b'));
      second.addRelationship(makeRel('rel:ab', 'fn:b', 'fn:a'));
      second.addRelationship(makeRel('rel:ac', 'fn:c', 'fn:a'));

      expect(buildCommunityProjection(second)).toEqual(buildCommunityProjection(first));
    });

    it('exports a deterministic undirected CSR adjacency', () => {
      const projection = {
        nodes: [
          { id: 'a', name: 'a', filePath: '/a.ts', type: 'Function' as const },
          { id: 'b', name: 'b', filePath: '/b.ts', type: 'Function' as const },
          { id: 'c', name: 'c', filePath: '/c.ts', type: 'Function' as const },
        ],
        edges: [
          [0, 2],
          [0, 1],
        ] as Array<readonly [number, number]>,
        symbolCount: 3,
        isLarge: false,
      };

      const csr = buildCommunityCsr(projection);

      expect([...csr.indptr].map(Number)).toEqual([0, 2, 3, 4]);
      expect([...csr.indices].map(Number)).toEqual([1, 2, 0, 0]);
    });
  });

  describe('processCommunities engine fallback', () => {
    let terminateCalls = 0;

    it('falls back to graphology when explicit icebug engine is unavailable', async () => {
      const graph = createKnowledgeGraph();
      graph.addNode(makeNode('fn:a', 'a', 'Function', '/src/group/a.ts'));
      graph.addNode(makeNode('fn:b', 'b', 'Function', '/src/group/b.ts'));
      graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));

      const progress: string[] = [];
      const result = await processCommunities(graph, (message) => progress.push(message), {
        engine: 'icebug',
      });

      expect(result.stats.engineRequested).toBe('icebug');
      expect(result.stats.engine).toBe('graphology');
      expect(result.stats.fallbackReason).toBeTruthy();
      expect(progress.some((message) => message.includes('falling back to Graphology'))).toBe(true);
      expect(result.communities).toHaveLength(1);
      expect(result.memberships).toHaveLength(2);
    });

    it('announces the experimental engine on request, before any fallback', async () => {
      const graph = createKnowledgeGraph();
      graph.addNode(makeNode('fn:a', 'a', 'Function', '/src/group/a.ts'));
      graph.addNode(makeNode('fn:b', 'b', 'Function', '/src/group/b.ts'));
      graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));

      const experimental: string[] = [];
      await processCommunities(graph, (message) => experimental.push(message), { engine: 'auto' });
      const notice = experimental.findIndex((message) => message.startsWith('Experimental auto'));
      const fallback = experimental.findIndex((message) =>
        message.includes('falling back to Graphology'),
      );

      expect(experimental[notice]).toContain('will not match the Graphology default');
      expect(notice).toBeLessThan(fallback);

      const defaultEngine: string[] = [];
      await processCommunities(graph, (message) => defaultEngine.push(message));

      expect(defaultEngine.some((message) => message.startsWith('Experimental'))).toBe(false);
    });

    it('falls back to graphology when icebug returns invalid modularity', async () => {
      vi.resetModules();
      vi.doMock('node:worker_threads', () => {
        class MockWorker extends EventEmitter {
          constructor(_source?: string, options?: { workerData?: { graphologyPath?: string } }) {
            super();
            queueMicrotask(() => {
              if (options?.workerData?.graphologyPath) {
                // The Graphology Leiden worker: answer as the real one would.
                this.emit('message', {
                  ok: true,
                  communities: { 'fn:a': 0, 'fn:b': 0 },
                  count: 1,
                  modularity: 0,
                });
                return;
              }
              this.emit('message', { ok: true, partition: [0, 0], modularity: Number.NaN });
            });
          }

          terminate(): Promise<number> {
            terminateCalls++;
            return Promise.resolve(0);
          }

          unref(): void {}
        }

        return { Worker: MockWorker };
      });

      try {
        const { processCommunities: processCommunitiesWithMockWorker } =
          await import('../../src/core/ingestion/community-processor.js');
        const graph = createKnowledgeGraph();
        graph.addNode(makeNode('fn:a', 'a', 'Function', '/src/group/a.ts'));
        graph.addNode(makeNode('fn:b', 'b', 'Function', '/src/group/b.ts'));
        graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));

        const progress: string[] = [];
        const result = await processCommunitiesWithMockWorker(
          graph,
          (message) => progress.push(message),
          { engine: 'icebug' },
        );

        expect(result.stats.engineRequested).toBe('icebug');
        expect(result.stats.engine).toBe('graphology');
        expect(result.stats.fallbackReason).toBe('optional icebug modularity was not finite');
        expect(progress.some((message) => message.includes('falling back to Graphology'))).toBe(
          true,
        );
        // GUARDRAILS non-negotiable 6 (#2432): the icebug worker spends its whole
        // life inside N-API, so terminating it aborts the process instead of
        // falling back. It ends after one postMessage and exits on its own.
        expect(terminateCalls).toBe(0);
      } finally {
        vi.doUnmock('node:worker_threads');
        vi.resetModules();
      }
    });

    it.each([
      ['spawns both community workers plainly before any parser worker', false],
      ['starts both community workers through the heap lease after a parser worker', true],
    ])('%s', async (_label, parserWorkerStarted) => {
      const execArgv = process.execArgv;
      const nodeOptions = process.env.NODE_OPTIONS;
      process.execArgv = ['--max-old-space-size=3000'];
      process.env.NODE_OPTIONS = '--max-semi-space-size=64';
      const limits: Record<string, unknown> = {};
      // V8 flags are process-wide: record the lease's writes instead of applying them.
      const flagWrites: string[] = [];
      const writesAtSpawn: Record<string, string[]> = {};
      vi.resetModules();
      vi.doMock('node:v8', async () => {
        const actual = await vi.importActual<typeof import('node:v8')>('node:v8');
        const mocked = {
          ...actual,
          setFlagsFromString: (flags: string) => void flagWrites.push(flags),
          // The main heap those flags give: old space plus three 64 MiB semi-spaces.
          getHeapStatistics: () => ({
            ...actual.getHeapStatistics(),
            heap_size_limit: (3000 + 3 * 64) * 1024 * 1024,
          }),
        };
        return { ...mocked, default: mocked };
      });
      vi.doMock('node:worker_threads', () => {
        class MockWorker extends EventEmitter {
          constructor(
            _source?: string,
            options?: { workerData?: { graphologyPath?: string }; resourceLimits?: unknown },
          ) {
            super();
            const graphology = Boolean(options?.workerData?.graphologyPath);
            limits[graphology ? 'graphology' : 'icebug'] = options?.resourceLimits;
            writesAtSpawn[graphology ? 'graphology' : 'icebug'] = [...flagWrites];
            queueMicrotask(() => {
              if (graphology) {
                this.emit('message', {
                  ok: true,
                  communities: { 'fn:a': 0, 'fn:b': 0 },
                  count: 1,
                  modularity: 0,
                });
                return;
              }
              this.emit('message', { ok: true, partition: [0, 0], modularity: Number.NaN });
            });
          }

          terminate(): Promise<number> {
            return Promise.resolve(0);
          }

          unref(): void {}
        }

        return { Worker: MockWorker };
      });

      try {
        if (parserWorkerStarted) {
          // A parser worker has already started under the cleared flags.
          const { spawnWithOwnHeapLimit } =
            await import('../../src/core/ingestion/workers/worker-heap-limit.js');
          spawnWithOwnHeapLimit(() => new EventEmitter() as unknown as Worker).emit('online');
          flagWrites.length = 0;
        }
        const { processCommunities: processCommunitiesWithMockWorker } =
          await import('../../src/core/ingestion/community-processor.js');
        const graph = createKnowledgeGraph();
        graph.addNode(makeNode('fn:a', 'a', 'Function', '/src/group/a.ts'));
        graph.addNode(makeNode('fn:b', 'b', 'Function', '/src/group/b.ts'));
        graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));

        await processCommunitiesWithMockWorker(graph, undefined, { engine: 'icebug' });

        if (!parserWorkerStarted) {
          // As before the lease: the inherited flags give these workers their heap.
          expect(limits).toEqual({ icebug: undefined, graphology: undefined });
          expect(writesAtSpawn).toEqual({ icebug: [], graphology: [] });
          expect(flagWrites).toEqual([]);
          return;
        }
        // Old space and three semi-spaces keep these workers' heaps where the
        // flags put them, although each starts with the flags cleared.
        const inherited = { maxOldGenerationSizeMb: 3000, maxYoungGenerationSizeMb: 192 };
        expect(limits).toEqual({ icebug: inherited, graphology: inherited });
        const cleared = ['--max-old-space-size=0', '--max-semi-space-size=0'];
        const restored = ['--max-old-space-size=3000', '--max-semi-space-size=64'];
        expect(writesAtSpawn).toEqual({
          icebug: cleared,
          graphology: [...cleared, ...restored, ...cleared],
        });
        expect(flagWrites).toEqual([...cleared, ...restored, ...cleared, ...restored]);
      } finally {
        process.execArgv = execArgv;
        if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = nodeOptions;
        vi.doUnmock('node:worker_threads');
        vi.doUnmock('node:v8');
        vi.resetModules();
      }
    });

    it.each(['icebug', 'auto'] as const)(
      'preserves both fallback reasons when %s fails and Graphology times out',
      async (engine) => {
        vi.resetModules();
        vi.useFakeTimers();
        const icebugError = 'optional icebug could not load';
        vi.doMock('node:worker_threads', () => {
          class MockWorker extends EventEmitter {
            constructor(_source?: string, options?: { workerData?: { graphologyPath?: string } }) {
              super();
              if (!options?.workerData?.graphologyPath) {
                queueMicrotask(() => this.emit('message', { ok: false, error: icebugError }));
              }
              // The Graphology worker stays silent until its real deadline fires.
            }

            terminate(): Promise<number> {
              return Promise.resolve(0);
            }

            unref(): void {}
          }

          return { Worker: MockWorker };
        });

        try {
          const { processCommunities: processCommunitiesWithMockWorker } =
            await import('../../src/core/ingestion/community-processor.js');
          const graph = createKnowledgeGraph();
          graph.addNode(makeNode('fn:a', 'a'));
          graph.addNode(makeNode('fn:b', 'b'));
          graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));

          const pending = processCommunitiesWithMockWorker(graph, undefined, { engine });
          await vi.advanceTimersByTimeAsync(60_000);
          const result = await pending;

          expect(result.stats).toMatchObject({
            engineRequested: engine,
            engine: 'graphology',
            fallbackReason: `${icebugError}; Graphology Leiden timeout`,
            totalCommunities: 1,
            modularity: 0,
            nodesProcessed: 2,
          });
          expect(result.memberships).toEqual([
            { nodeId: 'fn:a', communityId: 'comm_7efbeac6286b' },
            { nodeId: 'fn:b', communityId: 'comm_7efbeac6286b' },
          ]);
        } finally {
          vi.useRealTimers();
          vi.doUnmock('node:worker_threads');
          vi.resetModules();
        }
      },
    );

    it('falls back before icebug worker launch for nondeterministic options', async () => {
      const graph = createKnowledgeGraph();
      graph.addNode(makeNode('fn:a', 'a', 'Function', '/src/group/a.ts'));
      graph.addNode(makeNode('fn:b', 'b', 'Function', '/src/group/b.ts'));
      graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));

      const threadResult = await processCommunities(graph, undefined, {
        engine: 'icebug',
        icebug: { threads: 2 },
      });
      expect(threadResult.stats.engine).toBe('graphology');
      expect(threadResult.stats.fallbackReason).toContain('threads=1');

      const randomizeResult = await processCommunities(graph, undefined, {
        engine: 'icebug',
        icebug: { randomize: true },
      });
      expect(randomizeResult.stats.engine).toBe('graphology');
      expect(randomizeResult.stats.fallbackReason).toContain('randomize=false');
    });
  });

  describe('icebug worker source', () => {
    // Executes the real worker source against a stub shaped like
    // @ladybugmem/icebug, so the package name, class names, constructor
    // argument order and getPartition() shape are all pinned. The native
    // package itself cannot run in CI (its prebuilds need system Arrow 24,
    // libomp and glibc >= 2.38).
    const STUB = `
'use strict';
const fs = require('node:fs');
const calls = [];
const log = () => fs.writeFileSync(process.env.ICEBUG_STUB_LOG, JSON.stringify(calls));

class GraphR {
  constructor(n, directed, outIndices, outIndptr) {
    calls.push(['GraphR', n, directed, Array.from(outIndices, Number), Array.from(outIndptr, Number)]);
  }
}

class Leiden {
  constructor(graph, iterations, randomize, gamma) {
    calls.push(['Leiden', graph instanceof GraphR, iterations, randomize, gamma]);
  }
  run() {
    calls.push(['run']);
    log();
  }
  getPartition() {
    return { membership: Float64Array.from([7, 7, 3]), count: 2 };
  }
  modularity() {
    return 0.25;
  }
}

module.exports = {
  GraphR,
  Leiden,
  setNumberOfThreads: (n) => calls.push(['setNumberOfThreads', n]),
  setSeed: (seed, useThreadId) => calls.push(['setSeed', seed, useThreadId]),
};
`;

    const runWorkerAgainstStub = async (stubSource: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'icebug-stub-'));
      const stubPath = join(dir, 'stub.cjs');
      const logPath = join(dir, 'calls.json');
      writeFileSync(stubPath, stubSource);

      const worker = new Worker(buildIcebugWorkerSource(stubPath), {
        eval: true,
        env: { ...process.env, ICEBUG_STUB_LOG: logPath },
        workerData: {
          nodeCount: 3,
          indices: BigUint64Array.from([1n, 0n, 2n, 1n]),
          indptr: BigUint64Array.from([0n, 1n, 3n, 4n]),
          threads: 1,
          seed: 49374,
          iterations: 4,
          gamma: 1.0,
          randomize: false,
        },
      });

      try {
        const message = await new Promise<Record<string, unknown>>((resolve, reject) => {
          worker.once('message', resolve);
          worker.once('error', reject);
        });
        // Absent when the worker bailed before run() — an empty call log.
        const calls: unknown[] = existsSync(logPath)
          ? JSON.parse(readFileSync(logPath, 'utf8'))
          : [];
        return { message, calls };
      } finally {
        await worker.terminate();
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it('drives GraphR + Leiden in the order the published API expects', async () => {
      const { message, calls } = await runWorkerAgainstStub(STUB);

      expect(calls).toEqual([
        ['setNumberOfThreads', 1],
        ['setSeed', 49374, false],
        ['GraphR', 3, false, [1, 0, 2, 1], [0, 1, 3, 4]],
        // (graph, iterations, randomize, gamma) — randomize precedes gamma.
        ['Leiden', true, 4, false, 1.0],
        ['run'],
      ]);
      expect(message).toMatchObject({ ok: true, modularity: 0.25 });
      expect(Array.from(message.partition as Float64Array)).toEqual([7, 7, 3]);
    });

    it('refuses a build without the deterministic thread and seed controls', async () => {
      const { message } = await runWorkerAgainstStub(
        STUB.replace("setNumberOfThreads: (n) => calls.push(['setNumberOfThreads', n]),", ''),
      );

      expect(message).toMatchObject({ ok: false });
      expect(message.error).toContain('deterministic thread/seed controls');
    });
  });

  describe('graphology Leiden timeout', () => {
    it('returns the fallback and exits naturally after terminating the hanging worker', () => {
      const childPath = fileURLToPath(
        new URL('../helpers/leiden-timeout-child.ts', import.meta.url),
      );
      // A fallback alone is not enough: the child must exit without process.exit().
      // SIGKILL bounds cleanup if a regression leaves its worker running forever.
      const child = spawnSync(process.execPath, ['--import', tsxLoaderUrl(), childPath], {
        encoding: 'utf8',
        timeout: 10_000,
        killSignal: 'SIGKILL',
      });

      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status, child.stderr).toBe(0);
      const result = JSON.parse(child.stdout);

      expect(result.fallbackReason).toBe('Graphology Leiden timeout');
      expect(result.count).toBe(1);
      expect(new Set(Object.values(result.communities))).toEqual(new Set([0]));
      expect(Object.keys(result.communities)).toHaveLength(105);
    }, 15_000);
  });

  describe('vendored Leiden partitioning', () => {
    // Golden values for the seeded graph below, captured from the vendored
    // implementation. They pin the partition, not just its shape.
    const GOLDEN_COMMUNITY_COUNT = 99;
    const GOLDEN_NODES_PROCESSED = 1199;
    const GOLDEN_MODULARITY = 0.7032803125;

    // Guards the mergeNodesSubset scratch-buffer change in vendor/leiden/utils.cjs
    // (#2337): the pre-merge snapshot must still hold each subset node's
    // externalEdgeWeightPerCommunity from *before* the merge loop. Getting the
    // snapshot wrong shifts the partition, which these golden values catch.
    // Seeded planted partition with cross-community noise. Unlike clean cliques,
    // the noisy edges make the outcome sensitive to the merge-phase bookkeeping
    // that `microDegrees` feeds, so a wrong snapshot shifts the golden values.
    const buildPlantedGraph = (nodeCount: number, edgeCount: number, groupCount: number) => {
      let state = 0x1234_5678;
      const random = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
      };

      const graph = createKnowledgeGraph();
      const groups: number[][] = Array.from({ length: groupCount }, () => []);

      for (let node = 0; node < nodeCount; node++) {
        const group = Math.floor(random() * groupCount);
        groups[group].push(node);
        graph.addNode(makeNode(`fn:${node}`, `f${node}`, 'Function', `/src/g${group}/f${node}.ts`));
      }

      const seen = new Set<string>();
      let added = 0;
      let guard = edgeCount * 50;

      while (added < edgeCount && guard-- > 0) {
        const group = groups[Math.floor(random() * groupCount)];
        const intraCommunity = random() < 0.85 && group.length >= 2;
        const source = intraCommunity
          ? group[Math.floor(random() * group.length)]
          : Math.floor(random() * nodeCount);
        const target = intraCommunity
          ? group[Math.floor(random() * group.length)]
          : Math.floor(random() * nodeCount);
        const low = Math.min(source, target);
        const high = Math.max(source, target);
        const key = `${low}:${high}`;

        if (low === high || seen.has(key)) continue;

        seen.add(key);
        graph.addRelationship(makeRel(`rel:${key}`, `fn:${low}`, `fn:${high}`));
        added++;
      }

      return graph;
    };

    it('recovers the planted partition with the expected golden quality', async () => {
      const result = await processCommunities(buildPlantedGraph(1200, 4000, 60));

      expect(result.stats).toMatchObject({
        engine: 'graphology',
        totalCommunities: GOLDEN_COMMUNITY_COUNT,
        nodesProcessed: GOLDEN_NODES_PROCESSED,
      });
      expect(result.stats.modularity).toBeCloseTo(GOLDEN_MODULARITY, 6);
    });

    it('produces an identical partition across repeated runs', async () => {
      const graph = buildPlantedGraph(600, 2000, 30);
      const first = await processCommunities(graph);
      const second = await processCommunities(graph);

      expect(second.memberships).toEqual(first.memberships);
      expect(second.rawMemberships).toEqual(first.rawMemberships);
      expect(second.stats.modularity).toBe(first.stats.modularity);
    });
  });
});

describe('community labels', () => {
  // Fully connected symbols form one community; each entry is a member's filePath.
  const labelFor = async (filePaths: string[]) => {
    const graph = createKnowledgeGraph();
    filePaths.forEach((filePath, i) => {
      graph.addNode(makeNode(`fn:m${i}`, `m${i}`, 'Function', filePath));
      for (let j = 0; j < i; j++)
        graph.addRelationship(makeRel(`r${j}-${i}`, `fn:m${j}`, `fn:m${i}`));
    });
    const result = await processCommunities(graph, undefined, { engine: 'graphology' });
    expect(result.communities).toHaveLength(1);
    return result.communities[0].label;
  };

  it.each([
    ['parent folder', ['src/auth/a.ts', 'src/auth/b.ts', 'src/auth/c.ts'], 'Auth'],
    [
      'nearest non-generic ancestor',
      ['src/auth/utils/a.ts', 'src/auth/utils/b.ts', 'src/pay/c.ts'],
      'Auth',
    ],
    [
      'file stem when every folder is generic',
      ['src/core/parser.ts', 'src/core/parser.ts', 'lib/x.ts'],
      'Parser',
    ],
    ['file stem for root-level files', ['billing.ts', 'billing.ts', 'billing.test.ts'], 'Billing'],
    ['dotted file stem', ['billing.test.ts', 'billing.test.ts', 'billing.ts'], 'Billing.test'],
    ['folder over a more common stem', ['src/pay/a.ts', 'src/core/b.ts', 'src/core/b.ts'], 'Pay'],
    [
      'smaller folder on a count tie',
      ['src/zeta/a.ts', 'src/alpha/b.ts', 'src/zeta/c.ts', 'src/alpha/d.ts'],
      'Alpha',
    ],
    ['smaller stem on a count tie', ['src/zeta.ts', 'src/alpha.ts', ''], 'Alpha'],
    ['non-index stem over index', ['src/index.ts', 'src/index.ts', 'src/server.ts'], 'Server'],
    ['backslash-separated paths', ['src\\auth\\a.ts', 'src\\auth\\b.ts', 'src\\c.ts'], 'Auth'],
  ])('labels by %s', async (_case, filePaths, expected) => {
    expect(await labelFor(filePaths)).toBe(expected);
  });

  it.each([
    ['no file paths', ['', '', '']],
    ['only index files', ['src/index.ts', 'index.ts', 'src/core/index.ts']],
  ])('falls back to a stable Cluster_ label with %s', async (_case, filePaths) => {
    expect(await labelFor(filePaths)).toMatch(/^Cluster_[0-9a-f]{12}$/);
  });

  it('gives the same label when members arrive in a different order', async () => {
    const paths = ['src/zeta.ts', 'src/alpha.ts', 'src/zeta/x.ts', 'src/alpha/y.ts'];
    expect(await labelFor([...paths].reverse())).toBe(await labelFor(paths));
  });
});

describe('community membership integrity', () => {
  it('returns empty raw and retained memberships for an empty graph', async () => {
    const result = await processCommunities(createKnowledgeGraph());

    expect(result.communities).toEqual([]);
    expect(result.memberships).toEqual([]);
    expect(result.rawMemberships).toEqual([]);
    expect(result.stats).toMatchObject({ totalCommunities: 0, modularity: 0, nodesProcessed: 0 });
  });

  it('retains connected members without emitting memberships for a filtered singleton', async () => {
    const graph = createKnowledgeGraph();
    for (const id of ['fn:a', 'fn:b', 'fn:c', 'fn:singleton']) {
      graph.addNode(makeNode(id, id.slice(3)));
    }
    graph.addNode(makeNode('file:target', 'target', 'File'));
    graph.addRelationship(makeRel('rel:ab', 'fn:a', 'fn:b'));
    graph.addRelationship(makeRel('rel:bc', 'fn:b', 'fn:c'));
    graph.addRelationship(makeRel('rel:ca', 'fn:c', 'fn:a'));
    // The symbol enters the projection, but its non-symbol target does not.
    // Leiden therefore partitions it into a singleton, which is not emitted.
    graph.addRelationship(makeRel('rel:singleton', 'fn:singleton', 'file:target'));

    const result = await processCommunities(graph, undefined, { engine: 'graphology' });
    const communityIds = new Set(result.communities.map((community) => community.id));

    expect(result.communities).toHaveLength(1);
    expect(result.communities[0].symbolCount).toBe(3);
    expect(result.stats).toMatchObject({ totalCommunities: 2, nodesProcessed: 4 });
    expect(result.memberships.map((membership) => membership.nodeId).sort()).toEqual([
      'fn:a',
      'fn:b',
      'fn:c',
    ]);
    expect(result.memberships.every((membership) => communityIds.has(membership.communityId))).toBe(
      true,
    );
    expect(result.rawMemberships?.map((membership) => membership.nodeId)).toEqual([
      'fn:a',
      'fn:b',
      'fn:c',
      'fn:singleton',
    ]);
    expect(
      result.rawMemberships?.filter((membership) => communityIds.has(membership.communityId)),
    ).toEqual(result.memberships);
  });

  it('returns no memberships when every detected community is a filtered singleton', async () => {
    const graph = createKnowledgeGraph();
    graph.addNode(makeNode('file:target', 'target', 'File'));
    for (const id of ['fn:a', 'fn:b']) {
      graph.addNode(makeNode(id, id.slice(3)));
      graph.addRelationship(makeRel(`rel:${id}`, id, 'file:target'));
    }

    const result = await processCommunities(graph, undefined, { engine: 'graphology' });

    expect(result.communities).toEqual([]);
    expect(result.memberships).toEqual([]);
    expect(result.rawMemberships).toEqual([
      { nodeId: 'fn:a', communityId: 'comm_7efbeac6286b' },
      { nodeId: 'fn:b', communityId: 'comm_6f8deabedc1a' },
    ]);
    expect(result.stats).toMatchObject({ totalCommunities: 2, nodesProcessed: 2 });
  });
});
