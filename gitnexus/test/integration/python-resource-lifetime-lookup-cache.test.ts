import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import * as references from '../../src/core/ingestion/resolve-references.js';
import * as receiverCalls from '../../src/core/ingestion/scope-resolution/passes/receiver-bound-calls.js';
import * as lookup from '../../src/core/ingestion/scope-resolution/scope/name-lookup-cache.js';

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
    const cache = vi.spyOn(lookup, 'withCachedNameLookups');
    const cachedPasses = new Set<string>();
    function trackCache<T>(pass: string, resolve: () => T): T {
      const before = cache.mock.calls.length;
      const result = resolve();
      if (cache.mock.calls.length > before) cachedPasses.add(pass);
      return result;
    }

    const { resolveReferenceSites } = references;
    const { emitReceiverBoundCalls } = receiverCalls;
    vi.spyOn(references, 'resolveReferenceSites').mockImplementation((input) =>
      trackCache('reference sites', () => resolveReferenceSites(input)),
    );
    vi.spyOn(receiverCalls, 'emitReceiverBoundCalls').mockImplementation((...args) =>
      trackCache('receiver-bound calls', () => emitReceiverBoundCalls(...args)),
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    expect(graph.relationships.some((edge) => edge.type === 'OWNS_RESOURCE')).toBe(true);
    expect(cachedPasses).toEqual(new Set(['reference sites', 'receiver-bound calls']));
  } finally {
    vi.restoreAllMocks();
    await rm(repo, { recursive: true, force: true });
  }
}, 120_000);
