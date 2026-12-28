import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  buildDefIndex,
  buildMethodDispatchIndex,
  buildModuleScopeIndex,
  buildQualifiedNameIndex,
  createEagerImportVisibility,
  lookupLexicalName,
  type BindingRef,
  type ImportEdge,
  type Range,
  type Scope,
  type ScopeId,
  type SourcePosition,
} from 'gitnexus-shared';
import { resolveReferenceSites } from '../../../src/core/ingestion/resolve-references.js';
import { resolveCallerGraphId } from '../../../src/core/ingestion/scope-resolution/graph-bridge/ids.js';
import type { ScopeResolutionIndexes } from '../../../src/core/ingestion/model/scope-resolution-indexes.js';
import {
  cachedNameLookupStart,
  withCachedNameLookups,
} from '../../../src/core/ingestion/scope-resolution/scope/name-lookup-cache.js';
import { lookupNameClaim } from '../../../src/core/ingestion/scope-resolution/scope/walkers.js';

function fixture(depth: number) {
  const scopes: Scope[] = Array.from({ length: depth + 1 }, (_, i) => ({
    id: `scope${i}`,
    parent: i === 0 ? null : `scope${i - 1}`,
    kind: i === 0 ? 'Module' : 'Function',
    filePath: 'test.dart',
    range: { startLine: i, startCol: 0, endLine: depth * 2 - i, endCol: 1 },
    ownedDefs: [],
    bindings: new Map(),
    typeBindings: new Map(),
    imports: [],
    lexicalNames: new Set(i === 0 ? ['items'] : ['x']),
  }));
  const byId = new Map(scopes.map((scope) => [scope.id, scope]));
  const imports = new Map<ScopeId, readonly ImportEdge[]>();
  let reads = 0;
  const indexes = {
    scopeTree: {
      size: byId.size,
      byId,
      getScope(id: ScopeId) {
        reads++;
        return byId.get(id);
      },
      getChildren(id: ScopeId) {
        const next = Number(id.slice('scope'.length)) + 1;
        return next <= depth ? [`scope${next}`] : [];
      },
    },
    bindings: new Map(),
    imports: createEagerImportVisibility(imports),
    bindingAugmentations: new Map(),
    workspaceFqnBindings: new Map(),
  } as unknown as ScopeResolutionIndexes;
  return { scopes, indexes, imports, reads: () => reads };
}

interface BarrierCase {
  name: string;
  setup: (f: ReturnType<typeof fixture>, mid: Scope, binding: BindingRef, edge: ImportEdge) => void;
}

const BARRIERS: BarrierCase[] = [
  {
    name: 'lexical name',
    setup: (_f, mid) => Object.assign(mid, { lexicalNames: new Set(['items']) }),
  },
  {
    name: 'type binding',
    setup: (_f, mid) =>
      Object.assign(mid, { typeBindings: new Map([['items', { rawName: 'List' }]]) }),
  },
  {
    name: 'receiver ownership',
    setup: (_f, mid) => Object.assign(mid, { ownsReceivers: new Set(['items']) }),
  },
  {
    name: 'explicit claim',
    setup: (_f, mid) =>
      Object.assign(mid, { nameClaims: [{ name: 'items', kind: 'blocked', range: mid.range }] }),
  },
  {
    name: 'local binding',
    setup: (_f, mid, binding) => Object.assign(mid, { bindings: new Map([['items', [binding]]]) }),
  },
  {
    name: 'scope import',
    setup: (_f, mid, _binding, edge) => Object.assign(mid, { imports: [edge] }),
  },
  { name: 'finalized import', setup: (f, mid, _binding, edge) => f.imports.set(mid.id, [edge]) },
  {
    name: 'finalized binding',
    setup: (f, mid, binding) =>
      Object.assign(f.indexes, { bindings: new Map([[mid.id, new Map([['items', [binding]]])]]) }),
  },
  {
    name: 'augmentation',
    setup: (f, mid, binding) =>
      Object.assign(f.indexes, {
        bindingAugmentations: new Map([[mid.id, new Map([['items', [binding]]])]]),
      }),
  },
  {
    name: 'accessible namespace',
    setup: (f, mid, binding) =>
      Object.assign(f.indexes, {
        accessibleNamespacesByScope: new Map([[mid.id, ['Visible']]]),
        namespaceFqnBindings: new Map([['Visible', new Map([['items', [binding]]])]]),
      }),
  },
  {
    name: 'namespace tiers',
    setup: (f, mid, binding) =>
      Object.assign(f.indexes, {
        namespaceLookupTiersByScope: new Map([[mid.id, [['Visible']]]]),
        namespaceFqnBindings: new Map([['Visible', new Map([['items', [binding]]])]]),
      }),
  },
  {
    name: 'workspace binding',
    setup: (f, _mid, binding) =>
      Object.assign(f.indexes, { workspaceFqnBindings: new Map([['items', [binding]]]) }),
  },
  {
    name: 'skip-from-children policy',
    setup: (_f, mid, binding) =>
      Object.assign(mid, {
        bindings: new Map([['items', [binding]]]),
        lookupPolicy: { skipFromChildren: true },
      }),
  },
  {
    name: 'deferred parent policy',
    setup: (f, mid, binding) => {
      Object.assign(f.scopes[0]!, { bindings: new Map([['items', [binding]]]) });
      Object.assign(mid, { lookupPolicy: { deferParentActivation: true } });
    },
  },
  {
    name: 'object scope',
    setup: (_f, mid, binding) =>
      Object.assign(mid, { kind: 'Object', bindings: new Map([['items', [binding]]]) }),
  },
  {
    name: 'enclosing class',
    setup: (_f, mid, binding) =>
      Object.assign(mid, { kind: 'Class', bindings: new Map([['items', [binding]]]) }),
  },
];

/** Runs a read with or without the lookup cache, so a test body needs no branch. */
type Run = (scopes: Parameters<typeof withCachedNameLookups>[0], read: () => void) => void;
const withoutCache: Run = (_scopes, read) => read();

describe('read-only name lookup navigation', () => {
  it('reuses an identical lookup only in the same read-only pass', () => {
    const f = fixture(4);
    const at = { startLine: 5, startCol: 1 };
    const read = () => lookupNameClaim('scope4', 'items', f.indexes, { position: at });
    withCachedNameLookups(f.indexes, () => {
      const expected = read();
      const before = f.reads();
      expect(read()).toEqual(expected);
      expect(f.reads()).toBe(before);
      at.startCol++;
      read();
      expect(f.reads()).toBeGreaterThan(before);
    });
    const before = f.reads();
    read();
    expect(f.reads()).toBeGreaterThan(before);
  });

  it('shares implicit and explicit defaults but keeps type lookups separate', () => {
    const f = fixture(4);
    withCachedNameLookups(f.indexes, () => {
      const expected = lookupNameClaim('scope4', 'items', f.indexes);
      const reads = f.reads();
      const value = lookupNameClaim('scope4', 'items', f.indexes, {
        purpose: 'value',
        callee: false,
        preservePosition: false,
        skipEnclosingClasses: false,
      });
      expect(value).toEqual(expected);
      expect(f.reads()).toBe(reads);
      lookupNameClaim('scope4', 'items', f.indexes, { purpose: 'type' });
      expect(f.reads()).toBeGreaterThan(reads);
    });
  });

  it('reuses interleaved lookups without mixing callees and values', () => {
    const f = fixture(4);
    const read = (callee: boolean) =>
      lookupNameClaim('scope4', 'items', f.indexes, {
        position: { startLine: 5, startCol: 1 },
        callee,
      });
    withCachedNameLookups(f.indexes, () => {
      const value = read(false);
      const valueReads = f.reads();
      const call = read(true);
      expect(f.reads()).toBeGreaterThan(valueReads);
      lookupNameClaim('scope4', 'another', f.indexes);
      const before = f.reads();
      expect(read(false)).toEqual(value);
      expect(read(true)).toEqual(call);
      expect(f.reads()).toBe(before);
    });
  });

  it('always runs caller-supplied filters even when two lookups share a position', () => {
    const f = fixture(1);
    const def = { nodeId: 'cls', filePath: 'test.dart', type: 'Class' as const };
    Object.assign(f.scopes[0], { bindings: new Map([['items', [{ def, origin: 'local' }]]]) });
    let accept = true;
    const options = { classCandidateFilter: () => accept };
    withCachedNameLookups(f.indexes, () => {
      expect(lookupNameClaim('scope1', 'items', f.indexes).bindings).toHaveLength(1);
      accept = false;
      expect(lookupNameClaim('scope1', 'items', f.indexes, options).bindings).toHaveLength(0);
      accept = true;
      expect(lookupNameClaim('scope1', 'items', f.indexes, options).bindings).toHaveLength(1);
    });
  });

  it('does not rescan every empty sibling closure for each call', () => {
    const measure = (count: number, run: Run) => {
      const f = fixture(count);
      Object.assign(f.scopes[0]!, {
        kind: 'Function',
        ownedDefs: [
          { nodeId: 'def:test.dart#0:0:Function:outer', filePath: 'test.dart', type: 'Function' },
        ],
      });
      const children = f.scopes.slice(1).map((scope) => scope.id);
      Object.assign(f.indexes.scopeTree, {
        getChildren: (id: ScopeId) => (id === 'scope0' ? children : []),
      });
      const read = () => {
        for (let i = 1; i <= count; i++) {
          expect(
            resolveCallerGraphId('scope0', f.indexes, new Map(), { startLine: i, startCol: 0 }),
          ).toBe(undefined);
        }
      };
      run(f.indexes, read);
      return f.reads();
    };
    for (const count of [24, 96]) {
      expect(measure(count, withoutCache)).toBe(count * (count + 1));
      expect(measure(count, withCachedNameLookups)).toBe(3 * count);
    }
  });

  it('keeps caller attribution linear through empty closure scopes', () => {
    const measure = (depth: number) => {
      const f = fixture(depth);
      withCachedNameLookups(f.indexes, () => {
        for (let i = depth; i > 0; i--) {
          expect(resolveCallerGraphId(`scope${i}`, f.indexes, new Map())).toBe('File:test.dart');
        }
      });
      return f.reads();
    };
    for (const depth of [24, 96]) expect(measure(depth)).toBe(3 * depth);
  });

  it('preserves position-dependent child callers and missing graph identities', () => {
    const f = fixture(8);
    Object.assign(f.scopes[5]!, {
      ownedDefs: [
        { nodeId: 'def:test.dart#5:0:Function:child', filePath: 'test.dart', type: 'Function' },
      ],
    });
    const end = { startLine: 11, startCol: 1 };
    const cases: [SourcePosition | Range, string | undefined][] = [
      [{ startLine: 4, startCol: 0 }, 'File:test.dart'],
      [{ startLine: 5, startCol: 0 }, undefined],
      [{ startLine: 5, startCol: 0, endLine: 11, endCol: 1 }, undefined],
      [{ startLine: 5, startCol: 0, endLine: 11, endCol: 2 }, 'File:test.dart'],
      [{ startLine: 5, startCol: 0, endLine: 12, endCol: 0 }, 'File:test.dart'],
      [{ startLine: 6, startCol: 0, endLine: 7, endCol: 6 }, undefined],
      [end, undefined],
      [{ ...end, endLine: 11, endCol: 1 }, undefined],
      [{ ...end, endLine: 11, endCol: 2 }, 'File:test.dart'],
      [{ ...end, endLine: 12, endCol: 0 }, 'File:test.dart'],
    ];
    for (const [at, caller] of cases) {
      const uncached = resolveCallerGraphId('scope4', f.indexes, new Map(), at);
      expect(
        withCachedNameLookups(f.indexes, () =>
          resolveCallerGraphId('scope4', f.indexes, new Map(), at),
        ),
      ).toBe(uncached);
      expect(uncached).toBe(caller);
    }
  });

  it('keeps the real reference pass linear for nested calls and reads', () => {
    const measure = (depth: number) => {
      const f = fixture(depth);
      Object.assign(f.indexes, {
        defs: buildDefIndex([]),
        qualifiedNames: buildQualifiedNameIndex([]),
        moduleScopes: buildModuleScopeIndex([{ filePath: 'test.dart', moduleScopeId: 'scope0' }]),
        methodDispatch: buildMethodDispatchIndex({
          owners: [],
          computeMro: () => [],
          implementsOf: () => [],
        }),
        referenceSites: f.scopes.slice(1).flatMap((scope) =>
          (['call', 'read'] as const).map((kind) => ({
            kind,
            name: 'items',
            inScope: scope.id,
            filePath: scope.filePath,
            atRange: scope.range,
          })),
        ),
      });
      const result = resolveReferenceSites({ scopes: f.indexes, ownedMembersByOwner: () => [] });
      // The outer untyped binder owns the name but cannot supply a target.
      expect(
        isDeepStrictEqual(result.stats, {
          sitesProcessed: depth * 2,
          referencesEmitted: 0,
          unresolved: depth * 2,
        }),
      ).toBe(true);
      return f.reads();
    };
    // Repeated requests for the same claim at a site no longer reread the
    // outer binder. Keep the exact read count pinned at both depths.
    for (const depth of [24, 96]) expect(measure(depth)).toBe(3 * depth + 1);
  });

  it('scales linearly when every nested closure reads an outer binder', () => {
    const measure = (depth: number, run: Run) => {
      const f = fixture(depth);
      const read = () => {
        for (let i = depth; i > 0; i--) {
          expect(lookupNameClaim(`scope${i}`, 'items', f.indexes).scope?.id).toBe('scope0');
        }
      };
      run(f.indexes, read);
      return f.reads();
    };
    for (const depth of [24, 96]) {
      expect(measure(depth, withoutCache)).toBe((depth * (depth + 3)) / 2);
      expect(measure(depth, withCachedNameLookups)).toBe(2 * depth + 1);
    }
  });

  it('walks nested scopes once for an outer name even with unrelated claims and imports', () => {
    for (const depth of [24, 96]) {
      const f = fixture(depth);
      for (const scope of f.scopes.slice(1)) {
        const alias: ImportEdge = {
          kind: 'named',
          localName: 'other',
          targetFile: 'other.dart',
          targetExportedName: 'x',
        };
        Object.assign(scope, {
          nameClaims: [{ name: 'local', kind: 'blocked', range: scope.range }],
          imports: [alias],
        });
        f.imports.set(scope.id, [{ ...alias, localName: 'finalized' }]);
      }
      withCachedNameLookups(f.indexes, () => {
        for (let i = depth; i > 0; i--) {
          expect(lookupNameClaim(`scope${i}`, 'items', f.indexes).scope?.id).toBe('scope0');
        }
      });
      expect(f.reads()).toBeLessThanOrEqual(2 * depth + 1);
    }
  });

  it('leaves the lookup at its original scope when the skipped path contains a cycle', () => {
    const f = fixture(3);
    Object.assign(f.scopes[1], { parent: 'scope2' });
    withCachedNameLookups(f.indexes, () => {
      expect(cachedNameLookupStart('scope3', 'items', f.indexes)).toBe('scope3');
      expect(lookupNameClaim('scope3', 'items', f.indexes).status).toBe('blocked');
    });
  });

  it('preserves names visible in only one of the raw and finalized import lists', () => {
    const f = fixture(8);
    const mid = f.scopes[4]!;
    const raw: ImportEdge = {
      kind: 'namespace',
      localName: 'raw',
      targetFile: 'raw.dart',
      targetExportedName: '*',
    };
    Object.assign(mid, { imports: [raw] });
    f.imports.set(mid.id, [{ ...raw, localName: 'finalized', targetFile: 'final.dart' }]);
    withCachedNameLookups(f.indexes, () => {
      for (const name of ['raw', 'finalized']) {
        const start = cachedNameLookupStart('scope8', name, f.indexes);
        expect(lookupLexicalName(start, name, { scopes: f.indexes.scopeTree }).scope?.id).toBe(
          name === 'raw' ? mid.id : undefined,
        );
        expect(lookupNameClaim('scope8', name, f.indexes).scope?.id).toBe(
          name === 'finalized' ? mid.id : undefined,
        );
      }
    });
  });

  it('stops adding shortcuts at the entry cap and walks the remaining names', () => {
    const depth = 16;
    const f = fixture(depth);
    const names = Array.from({ length: 12 }, (_, i) => `absent${i}`);
    const lookups = () => {
      for (const name of names) lookupNameClaim(`scope${depth}`, name, f.indexes);
    };
    withCachedNameLookups(f.indexes, () => {
      // Each name caches `depth` scopes and the cap is 8 entries per scope, so
      // nine names fit. They restart at the root (one read each); the other
      // three walk every scope without a second, wasted compression walk.
      lookups();
      const filled = f.reads();
      lookups();
      expect(f.reads() - filled).toBe(9 + 3 * (depth + 1));
    });
  });

  it.each(BARRIERS)('preserves $name through cold and warm lookups', ({ setup }) => {
    const f = fixture(8);
    const mid = f.scopes[4]!;
    const binding: BindingRef = {
      def: { nodeId: 'value', filePath: mid.filePath, type: 'Function' as const },
      origin: 'local' as const,
      availableFrom: { startLine: 6, startCol: 0 },
    };
    setup(f, mid, binding, {
      localName: 'items',
      targetFile: 'other.dart',
      targetExportedName: 'items',
      kind: 'named',
    });
    const queries = [false, true].flatMap((skipEnclosingClasses) =>
      [2, 7].map((startLine) => ({ position: { startLine, startCol: 0 }, skipEnclosingClasses })),
    );
    const read = () =>
      queries.map((options) => lookupNameClaim('scope8', 'items', f.indexes, options));
    const expected = read();
    expect(
      isDeepStrictEqual(
        withCachedNameLookups(f.indexes, () => [...read(), ...read()]),
        [...expected, ...expected],
      ),
    ).toBe(true);
  });

  it('keeps the nearest caller definition even when it has no graph identity', () => {
    const f = fixture(8);
    Object.assign(f.scopes[4]!, {
      ownedDefs: [{ nodeId: 'local', filePath: 'test.dart', type: 'Function' }],
    });
    expect(resolveCallerGraphId('scope8', f.indexes, new Map())).toBe(undefined);
    expect(
      withCachedNameLookups(f.indexes, () => resolveCallerGraphId('scope8', f.indexes, new Map())),
    ).toBe(undefined);
  });

  it('does not retain shortcuts between passes or on the mutable original', () => {
    const f = fixture(8);
    expect(
      withCachedNameLookups(f.indexes, () => lookupNameClaim('scope8', 'items', f.indexes)).scope
        ?.id,
    ).toBe('scope0');
    (f.scopes[4]!.lexicalNames as Set<string>).add('items');
    expect(lookupNameClaim('scope8', 'items', f.indexes).scope?.id).toBe('scope4');
    expect(
      withCachedNameLookups(f.indexes, () => lookupNameClaim('scope8', 'items', f.indexes)).scope
        ?.id,
    ).toBe('scope4');
  });

  it('discards shortcuts when a pass throws', () => {
    const f = fixture(8);
    let thrown: unknown;
    try {
      withCachedNameLookups(f.indexes, () => {
        expect(lookupNameClaim('scope8', 'items', f.indexes).scope?.id).toBe('scope0');
        throw new Error('pass failed');
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown instanceof Error).toBe(true);
    expect((thrown as Error).message).toBe('pass failed');
    (f.scopes[4]!.lexicalNames as Set<string>).add('items');
    expect(lookupNameClaim('scope8', 'items', f.indexes).scope?.id).toBe('scope4');
  });
});
