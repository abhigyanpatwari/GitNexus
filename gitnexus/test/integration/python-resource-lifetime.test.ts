import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadParseCache, pruneCache, saveParseCache } from '../../src/storage/parse-cache.js';
import {
  getDurableParsedFileDir,
  pruneAndSaveDurableParsedFileStore,
} from '../../src/storage/parsedfile-store.js';
import { runtimeParseIdentity } from '../helpers/runtime-parse-identity.js';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';

const fixture = fileURLToPath(new URL('../fixtures/fastapi-resource-lifetime/', import.meta.url));

describe('Python dependency resource lifetimes', () => {
  let graph: Awaited<ReturnType<typeof runPipelineFromRepo>>['graph'];

  beforeAll(async () => {
    ({ graph } = await runPipelineFromRepo(fixture, () => {}, {}));
  }, 120_000);

  function targets(source: string, type: string) {
    const owner = graph.nodes.find((n) => n.properties.name === source && n.label === 'Function');
    if (!owner) throw new Error(`Missing fixture function ${source}`);
    return graph.relationships
      .filter((edge) => edge.sourceId === owner.id && edge.type === type)
      .map((edge) => {
        const target = graph.getNode(edge.targetId);
        if (!target) throw new Error(`Missing target ${edge.targetId}`);
        return target;
      });
  }

  it('lets a reader follow the handler to the provider, binding, and explicit cleanup site', () => {
    expect(targets('studies', 'CALLS').map((n) => n.properties.name)).toContain('request_session');
    const resources = targets('request_session', 'OWNS_RESOURCE');
    expect(resources.map((n) => n.properties.name)).toEqual(['session']);
    expect(resources[0].properties.startLine).toBe(4);
    const closes = graph.relationships.filter(
      (edge) => edge.sourceId === resources[0].id && edge.type === 'CLEANUP_AT',
    );
    expect(closes).toHaveLength(1);
    expect(graph.getNode(closes[0].targetId)?.properties).toMatchObject({
      filePath: 'database.py',
      startLine: 8,
      endLine: 8,
    });
  });

  it('records the context-manager exit for a yielded binding', () => {
    const resources = targets('managed_session', 'MANAGES_CONTEXT');
    expect(resources.map((n) => n.properties.name)).toEqual(['open_session']);
    expect(targets('managed_session', 'OWNS_RESOURCE')).toEqual([]);
    const exit = graph.relationships.find(
      (edge) => edge.sourceId === resources[0].id && edge.type === 'CLEANUP_AT',
    );
    if (!exit) throw new Error('Missing context-manager exit');
    expect(exit.reason).toBe('context-manager exit');
    expect(graph.getNode(exit.targetId)?.properties).toMatchObject({ startLine: 12, endLine: 13 });
  });

  it('leaves opaque factory returns and cleanup of a different binding unknown', () => {
    expect(targets('borrowed_session', 'OWNS_RESOURCE')).toEqual([]);
    expect(targets('unrelated_cleanup', 'OWNS_RESOURCE')).toEqual([]);
    expect(targets('studies', 'OWNS_RESOURCE')).toEqual([]);
    expect(targets('conditional_cleanup', 'OWNS_RESOURCE')).toEqual([]);
    expect(targets('discarded_session_close', 'OWNS_RESOURCE')).toEqual([]);
    expect(
      targets('discarded_session_close', 'CONTAINS').map((node) => node.properties.name),
    ).toContain('close call');
  });
});

it.each([false, true])(
  'resolves the cleanup on the yielded receiver (streaming=%s)',
  async (streamGraphEmit) => {
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-resolved-cleanup-'));
    try {
      await writeFile(
        join(repo, 'sessions.py'),
        [
          'class Immediate:',
          '    def close(self):',
          '        self.closed = True',
          'class Deferred:',
          '    async def close(self):',
          '        self.closed = True',
          'class Wrapped:',
          '    def close(self):',
          '        return Deferred.close(self)',
          'class Lazy:',
          '    def close(self):',
          '        yield self',
          'class Stub:',
          '    def close(self):',
          '        pass',
          'class Inherited(Immediate):',
          '    pass',
          'class Unrelated:',
          '    def close(self):',
          '        self.attempted = True',
          'class Conditional:',
          '    def close(self):',
          '        if False:',
          '            self.closed = True',
          'class Discarded:',
          '    def close(self):',
          '        Deferred.close(self)',
          'class AsyncDiscarded:',
          '    async def close(self):',
          '        Deferred.close(self)',
          'class AsyncOverride(Immediate):',
          '    async def close(self):',
          '        self.closed = True',
          'class New(Immediate):',
          '    def __new__(cls):',
          '        return AsyncOverride()',
          'class ChildNew(New):',
          '    pass',
          'class Meta(type):',
          '    def __call__(cls):',
          '        return AsyncOverride()',
          'class MetaImmediate(Immediate, metaclass=Meta):',
          '    pass',
          'class ChildMeta(MetaImmediate):',
          '    pass',
          'class Acloser:',
          '    async def aclose(self):',
          '        self.closed = True',
          'def make() -> Immediate:',
          '    return AsyncOverride()',
          'def open_immediate() -> Immediate:',
          '    return Immediate()',
        ].join('\n'),
      );
      const cases = [
        ['sync', 'ImmediateAlias', false, false],
        ['sync_in_async_generator', 'ImmediateAlias', true, false],
        ['inherited_sync', 'Inherited', false, false],
        ['unawaited', 'Deferred', false, false],
        ['awaited', 'Deferred', true, true],
        ['wrapped', 'Wrapped', false, false],
        ['lazy', 'Lazy', false, false],
        ['stub', 'Stub', false, false],
        ['unrelated', 'Unrelated', false, false],
        ['conditional', 'Conditional', false, false],
        ['discarded', 'Discarded', false, false],
        ['async_discarded', 'AsyncDiscarded', true, true],
        ['annotation_only', 'make', false, false],
        ['replaced_by_new', 'ChildNew', false, false],
        ['replaced_by_meta', 'ChildMeta', false, false],
        ['simple_factory', 'open_immediate', false, false],
        ['bare_aclose', 'Acloser', false, false],
        ['awaited_aclose', 'Acloser', true, true],
        ['opaque', 'unknown_factory', false, false],
        ['opaque_awaited', 'unknown_factory', true, true],
      ] as const;
      const source = cases.map(([owner, receiver, asyncGenerator, awaited]) =>
        [
          `${asyncGenerator ? 'async ' : ''}def ${owner}():`,
          `    resource = ${receiver}()`,
          '    try:',
          '        yield resource',
          '    finally:',
          `        ${awaited ? 'await ' : ''}resource.${receiver === 'Acloser' ? 'aclose' : 'close'}()`,
        ].join('\n'),
      );
      await writeFile(
        join(repo, 'dependencies.py'),
        [
          'from sessions import (Immediate as ImmediateAlias, Inherited, Deferred, Wrapped, Lazy, Stub,',
          '                      Unrelated, Conditional, Discarded, AsyncDiscarded, make, ChildNew, ChildMeta, open_immediate, Acloser)',
          ...source,
        ].join('\n\n'),
      );
      const { graph, graphEmitManifest } = await runPipelineFromRepo(repo, () => {}, {
        streamGraphEmit,
        graphEmitCsvDir: join(repo, '.gitnexus', 'csv'),
      });
      const owners = graph.relationships
        .filter((edge) => edge.type === 'OWNS_RESOURCE')
        .map((edge) => graph.getNode(edge.sourceId)?.properties.name);
      const expected = [
        'awaited',
        'awaited_aclose',
        'inherited_sync',
        'simple_factory',
        'sync',
        'sync_in_async_generator',
      ];
      const unknown = cases.map(([name]) => name).filter((name) => !expected.includes(name));
      if (streamGraphEmit) {
        const csv = await readFile(
          graphEmitManifest!.relsByPair.get('Function|CodeElement')!.csvPath,
          'utf8',
        );
        const lines = csv.split('\n');
        for (const name of expected) {
          const id = graph.nodes.find(
            (node) => node.label === 'Function' && node.properties.name === name,
          )!.id;
          expect(
            lines.some((line) => line.includes(id + '"') && line.includes('OWNS_RESOURCE')),
            name,
          ).toBe(true);
        }
        expect(lines.filter((line) => line.includes('OWNS_RESOURCE'))).toHaveLength(
          expected.length,
        );
        expect(lines.filter((line) => line.includes('ownership unknown'))).toHaveLength(
          unknown.length,
        );
      } else {
        expect(owners.sort()).toEqual(expected);
        const markers = graph.relationships.filter(
          (edge) => edge.type === 'CONTAINS' && edge.reason.includes('ownership unknown'),
        );
        expect(markers.map((edge) => graph.getNode(edge.sourceId)?.properties.name).sort()).toEqual(
          unknown.sort(),
        );
        expect(graph.relationships.filter((edge) => edge.type === 'CLEANUP_AT')).toHaveLength(
          expected.length,
        );
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  },
);

it('recovers the same lifetime facts from the durable parse cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gitnexus-resource-lifetime-'));
  try {
    const identity = await runtimeParseIdentity();
    const cache = await loadParseCache(dir, identity, dir);
    const cold = await runPipelineFromRepo(fixture, () => {}, {
      parseCache: cache,
      workerPoolSize: 1,
    });
    expect(cold.usedWorkerPool).toBe(true);
    pruneCache(cache, cache.usedKeys);
    const keys = await saveParseCache(dir, cache);
    await pruneAndSaveDurableParsedFileStore(
      getDurableParsedFileDir(dir),
      identity.base,
      new Set(keys),
    );
    const warm = await runPipelineFromRepo(fixture, () => {}, {
      parseCache: await loadParseCache(dir, identity, dir),
      workerPoolSize: 1,
    });
    expect(warm.usedWorkerPool).toBe(false);
    const facts = (result: typeof cold) =>
      result.graph.relationships
        .filter(
          (r) =>
            ['OWNS_RESOURCE', 'MANAGES_CONTEXT', 'CLEANUP_AT'].includes(r.type) ||
            (r.type === 'CONTAINS' && r.reason.includes('ownership unknown')),
        )
        .map((r) => r.id)
        .sort();
    expect(facts(cold)).toHaveLength(5);
    expect(facts(warm)).toEqual(facts(cold));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
