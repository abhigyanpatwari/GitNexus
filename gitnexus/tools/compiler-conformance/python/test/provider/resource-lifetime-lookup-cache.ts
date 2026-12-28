import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

const ingestion = new URL('../../../../../dist/core/ingestion/', import.meta.url);

it('keeps cached name lookups when only a Python lifetime requests bindings', async (t) => {
  const lookups = new URL('scope-resolution/scope/name-lookup-cache.js', ingestion).href;
  const references = new URL('resolve-references.js', ingestion).href;
  const receivers = new URL('scope-resolution/passes/receiver-bound-calls.js', ingestion).href;
  const cachedPasses = new Set<string>();
  let cacheUses = 0;
  function trackCache<T>(pass: string, resolve: () => T): T {
    const before = cacheUses;
    const result = resolve();
    if (cacheUses > before) cachedPasses.add(pass);
    return result;
  }

  // Replace the cache first: both passes bind it when they load.
  const lookup: typeof import('../../../../../dist/core/ingestion/scope-resolution/scope/name-lookup-cache.js') =
    await import(lookups);
  t.mock.module(lookups, {
    namedExports: {
      ...lookup,
      withCachedNameLookups: (...args: Parameters<typeof lookup.withCachedNameLookups>) => {
        cacheUses++;
        return lookup.withCachedNameLookups(...args);
      },
    },
  });
  const reference: typeof import('../../../../../dist/core/ingestion/resolve-references.js') =
    await import(references);
  t.mock.module(references, {
    namedExports: {
      ...reference,
      resolveReferenceSites: (...args: Parameters<typeof reference.resolveReferenceSites>) =>
        trackCache('reference sites', () => reference.resolveReferenceSites(...args)),
    },
  });
  const receiver: typeof import('../../../../../dist/core/ingestion/scope-resolution/passes/receiver-bound-calls.js') =
    await import(receivers);
  t.mock.module(receivers, {
    namedExports: {
      ...receiver,
      emitReceiverBoundCalls: (...args: Parameters<typeof receiver.emitReceiverBoundCalls>) =>
        trackCache('receiver-bound calls', () => receiver.emitReceiverBoundCalls(...args)),
    },
  });
  const { runPipelineFromRepo } = await import('../../../../../dist/core/ingestion/pipeline.js');

  const repo = await mkdtemp(join(tmpdir(), 'gitnexus-lifetime-lookup-cache-'));
  try {
    await writeFile(
      join(repo, 'dependency.py'),
      [
        'class Resource:',
        '    def close(self):',
        '        self.closed = True',
        'def provide():',
        '    resource = Resource()',
        '    try:',
        '        yield resource',
        '    finally:',
        '        resource.close()',
      ].join('\n'),
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    assert.ok(graph.relationships.some((edge) => edge.type === 'OWNS_RESOURCE'));
    assert.deepEqual(cachedPasses, new Set(['reference sites', 'receiver-bound calls']));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
