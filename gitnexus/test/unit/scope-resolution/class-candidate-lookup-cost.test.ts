import { expect, it } from 'vitest';
import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { resolveAmbiguousInheritanceBaseViaImports } from '../../../src/core/ingestion/scope-resolution/scope/walkers.js';
import type { ScopeResolutionIndexes } from '../../../src/core/ingestion/model/scope-resolution-indexes.js';

// Fields named `path` or `name` can number thousands, and every lookup of such
// a name asks which of its definitions are classes.
it('scans the definitions that share a name once, not once for each lookup', () => {
  const module = 'scope:user' as ScopeId;
  const byName = new Map<string, SymbolDefinition[]>([
    ['path', definitions('Property', 500)],
    ['Handler', definitions('Class', 2)],
  ]);
  const byId = new Map([...byName.values()].flat().map((def) => [def.nodeId, def]));
  let reads = 0;
  const scopes = {
    scopeTree: { getScope: () => ({ id: module, kind: 'Module', parent: null }) },
    qualifiedNames: { get: (name: string) => (byName.get(name) ?? []).map((def) => def.nodeId) },
    defs: {
      get: (id: string) => {
        reads++;
        return byId.get(id);
      },
    },
    imports: { reaches: (_scope: ScopeId, file: string) => file === 'Class-1.ts' },
  } as unknown as ScopeResolutionIndexes;
  const lookup = (name: string) =>
    resolveAmbiguousInheritanceBaseViaImports(module, name, scopes)?.nodeId;

  for (let site = 0; site < 100; site++) expect(lookup('path')).toBeUndefined();
  expect(reads).toBe(500);
  expect(lookup('Handler')).toBe('Class:1');
  expect(lookup('missing')).toBeUndefined();
});

function definitions(type: 'Property' | 'Class', count: number): SymbolDefinition[] {
  return Array.from({ length: count }, (_, index) => ({
    nodeId: `${type}:${index}`,
    filePath: `${type}-${index}.ts`,
    type,
  }));
}
