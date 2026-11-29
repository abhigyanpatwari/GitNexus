import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({ passes: 0 }));

vi.mock('../../src/core/ingestion/scope-resolution/scope/name-lookup-cache.js', async (load) => {
  const actual =
    await load<
      typeof import('../../src/core/ingestion/scope-resolution/scope/name-lookup-cache.js')
    >();
  return {
    ...actual,
    withCachedNameLookups: ((scopes, read) => {
      cache.passes++;
      return actual.withCachedNameLookups(scopes, read);
    }) as typeof actual.withCachedNameLookups,
  };
});

const { runPipelineFromRepo } = await import('../../src/core/ingestion/pipeline.js');

it('keeps cached name lookups when only a Python lifetime requests bindings', async () => {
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
    cache.passes = 0;
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    expect(graph.relationships.some((edge) => edge.type === 'OWNS_RESOURCE')).toBe(true);
    expect(cache.passes).toBeGreaterThan(0);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 120_000);
