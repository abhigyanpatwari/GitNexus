/**
 * `export *` collision detection honours EXPORT EVIDENCE (`SymbolDefinition.
 * isExported`, tri-state) — review findings on #3182 (finalize-algorithm.ts:1026
 * and typescript/scope-resolver.ts:138).
 *
 * Two defects, one mechanism:
 *
 *  1. `Variable` was excluded from the collision candidates while the closure
 *     path (`indexTopLevelExportsByName`) retained it, so two sources each
 *     exporting `const alpha` were BOTH published and first-wins silently bound
 *     one of them despite `exclusiveWildcardReexports`.
 *  2. A module-PRIVATE `function foo` in one source counted as a provider, so a
 *     genuinely exported `foo` in the other source was refused as a collision —
 *     and, without the refusal, the private one could have been the closure's
 *     first-listed winner.
 *
 * With evidence: an exported `Variable` collides; a private `function` neither
 * collides nor binds. Without evidence the prior behaviour is unchanged.
 */
import { describe, it, expect } from 'vitest';
import type { ParsedImport, ParsedFile, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { finalizeScopeModel } from '../../../src/core/ingestion/finalize-orchestrator.js';

import { lookupNameClaim } from '../../../src/core/ingestion/scope-resolution/scope/walkers.js';

const mkScope = (id: ScopeId, filePath: string): Scope => ({
  id,
  parent: null,
  kind: 'Module',
  range: { startLine: 1, startCol: 0, endLine: 100, endCol: 0 },
  filePath,
  bindings: new Map(),
  ownedDefs: [],
  imports: [],
  typeBindings: new Map(),
});

describe('exclusive wildcard order independence', () => {
  const stars = (name: string, ...sources: string[]) =>
    mkFile(name, {
      parsedImports: sources.map((targetRaw) => ({ kind: 'wildcard', targetRaw })),
    });
  const copied = (file: string, targetRaw: string, localName = 'x') =>
    mkFile(file, {
      parsedImports: [
        {
          kind: 'reexport',
          targetRaw,
          importedName: 'x',
          localName,
          createsExportBinding: true,
          exportsOnly: true,
        },
      ],
    });

  it.each([
    ['a', 'b', 'opaque'],
    ['a', 'opaque', 'b'],
    ['b', 'a', 'opaque'],
    ['b', 'opaque', 'a'],
    ['opaque', 'a', 'b'],
    ['opaque', 'b', 'a'],
  ])('retains the proven conflict through %s, %s and %s', (first, second, third) => {
    const sources = ['a', 'b'].map((name) =>
      mkFile(name, { localDefs: [def(name + ':x', name, 'Function', 'x', true)] }),
    );
    const barrels = [
      mkFile('opaque', {
        parsedImports: [
          {
            kind: 'reexport',
            targetRaw: 'expression',
            importedName: 'default',
            localName: 'x',
            exportsOnly: true,
          },
        ],
      }),
      stars('barrel', first, second, third),
      stars('downstream', 'barrel', 'back'),
      stars('back', 'downstream'),
      stars('partial', 'a', 'opaque'),
      stars('duplicate', 'a', 'partial'),
      stars('joined', 'partial', 'b'),
      stars('delayed', 'a', 'b', 'late'),
      // Let a copy reach its reader before the opaque path arrives.
      // Its provisional binding must not count as an independent witness.
      stars('only', 'a', 'late'),
      copied('copy', 'only'),
      stars('afterCopy', 'copy'),
      stars('late', 'step1'),
      stars('step1', 'step2'),
      stars('step2', 'opaque'),
    ];
    const result = finalizeScopeModel([...sources, mkFile('expression'), ...barrels], {
      hooks: {
        resolveImportTarget: (name) => name,
        namedImportsBindTopLevelOnly: true,
        wildcardCollisionIsAmbiguous: true,
        wildcardReexportExcludedNames: new Set(['default']),
      },
    });
    for (const { filePath } of barrels) {
      expect(result.moduleExports?.get(filePath, 'x')).toBeUndefined();
      expect(result.moduleExports?.values(filePath).has('x')).toBe(false);
    }
    expect(result.stats.ambiguousWildcardExports).toEqual(
      ['back', 'barrel', 'delayed', 'downstream', 'joined'].map((filePath) => ({
        filePath,
        name: 'x',
        candidateDefIds: ['a:x', 'b:x'],
      })),
    );
  });

  it.each([
    ['b-source', 'b', ['b:x']],
    ['b-source', 'c', ['b:x', 'c:x']],
    ['weak', 'b', ['b:x']],
    ['z-source', 'c', ['b:x', 'c:x']],
    ['z-source', 'b', ['b:x', 'z:x']],
  ] as const)(
    'keeps both final declarations after copying %s and receiving %s later',
    (first, second, ids) => {
      for (const reverse of [false, true]) {
        const sources = [first, 'long', 'cycle'];
        const files = [
          mkFile('b', { localDefs: [def('b:x', 'b', 'Function', 'x', true)] }),
          mkFile('c', { localDefs: [def('c:x', 'c', 'Function', 'x', true)] }),
          mkFile('z', { localDefs: [def('z:x', 'z', 'Function', 'x', true)] }),
          mkFile('weak', { localDefs: [def('weak:x', 'weak', 'Variable', 'x')] }),
          copied('b-source', 'b'),
          copied('c-source', second),
          copied('z-source', 'z'),
          stars('long', 'middle'),
          stars('middle', 'short'),
          stars('short', 'b-source', 'c-source'),
          stars('barrel', ...(reverse ? sources.reverse() : sources)),
          stars('cycle', 'barrel'),
          copied('a-copy', 'barrel'),
          stars('out', 'a-copy', 'back'),
          stars('back', 'out'),
        ];
        const result = finalizeScopeModel(reverse ? files.reverse() : files, {
          hooks: {
            resolveImportTarget: (name) => name,
            namedImportsBindTopLevelOnly: true,
            wildcardCollisionIsAmbiguous: true,
          },
        });
        const conflicts = result.stats.ambiguousWildcardExports;
        const terminal = second === 'b' ? ['b:x'] : ['b:x', 'c:x'];
        expect(conflicts).toEqual(
          ['back', 'barrel', 'cycle', 'long', 'middle', 'out', 'short'].map((filePath) => ({
            filePath,
            name: 'x',
            candidateDefIds: ['long', 'middle', 'short'].includes(filePath) ? terminal : ids,
          })),
        );
        expect(result.moduleExports?.get('b-source', 'x')?.def.nodeId).toBe('b:x');
        expect(result.moduleExports?.get('a-copy', 'x')).toBeUndefined();
      }
    },
  );

  it.each([
    ['Function', true],
    ['Variable', undefined],
  ] as const)('updates a copied export after a later %s wins through a cycle', (kind, marked) => {
    const initial = mkFile('z', { localDefs: [def('z:x', 'z', 'Variable', 'x')] });
    const later = mkFile('a', { localDefs: [def('a:x', 'a', kind, 'x', marked)] });
    const barrel = stars('barrel', 'z', 'long', 'back');
    const copy = copied('copy', 'barrel', 'value');
    const files = [
      barrel,
      initial,
      later,
      copy,
      stars('long', 'middle'),
      stars('middle', 'short'),
      stars('short', 'a'),
      stars('back', 'barrel'),
      stars('repeat', 'copy', 'diamond'),
      stars('diamond', 'copy', 'repeat'),
      mkFile('other', { parsedImports: copy.parsedImports }),
      stars('conflict', 'other', 'diamond'),
      stars('forwarded', 'conflict'),
    ];
    const reader = mkFile('reader', {
      parsedImports: ['copy', 'diamond'].map((targetRaw) => ({
        kind: 'named',
        targetRaw,
        importedName: 'value',
        localName: targetRaw,
      })),
    });
    for (const ordering of [files, [...files].reverse()]) {
      const hooks = {
        resolveImportTarget: (name: string) => name,
        namedImportsBindTopLevelOnly: true,
        wildcardCollisionIsAmbiguous: true,
      };
      const result = finalizeScopeModel([...ordering, reader], { hooks });
      // Two distinct copies still conflict, even with one final declaration.
      expect(result.stats.ambiguousWildcardExports).toEqual([
        { filePath: 'conflict', name: 'value', candidateDefIds: ['a:x'] },
        { filePath: 'forwarded', name: 'value', candidateDefIds: ['a:x'] },
      ]);
      expect(result.imports.edgesAt(reader.moduleScope)?.map((edge) => edge.targetDefId)).toEqual([
        'a:x',
        'a:x',
      ]);
      if (!marked) continue;
      // The same source can instead turn out to have conflicting owners.
      const clash = ordering.map((file) =>
        file.filePath === 'short' ? stars('short', 'a', 'b') : file,
      );
      clash.push(mkFile('b', { localDefs: [def('b:x', 'b', 'Function', 'x', true)] }));
      const refused = finalizeScopeModel([...clash, reader], { hooks });
      expect(refused.imports.edgesAt(reader.moduleScope)?.map((edge) => edge.linkStatus)).toEqual([
        'unresolved',
        'unresolved',
      ]);
      for (const witness of refused.stats.ambiguousWildcardExports)
        expect(witness.candidateDefIds).toEqual(['a:x', 'b:x']);
    }
  });

  it.each([
    ['Variable', undefined, 'a:x', []],
    ['Function', true, undefined, ['a:x', 'b:x']],
  ] as const)('selects stable %s evidence with three owners', (kind, marked, owner, witnesses) => {
    const sources = ['c', 'b', 'a'].map((file) =>
      mkFile(file, {
        localDefs: [def(file + ':x', file, kind, 'x', marked)],
      }),
    );
    const barrel = mkFile('barrel', {
      parsedImports: sources.map((file) => ({ kind: 'wildcard', targetRaw: file.filePath })),
    });
    const other = mkFile('other', { parsedImports: [{ kind: 'wildcard', targetRaw: 'a' }] });
    const consumer = mkFile('consumer', {
      parsedImports: [{ kind: 'named', localName: 'x', importedName: 'x', targetRaw: 'barrel' }],
    });
    for (const ordering of [
      [barrel, other],
      [other, barrel],
    ]) {
      const result = finalizeScopeModel([...ordering, ...sources, consumer], {
        hooks: {
          resolveImportTarget: (name) => name,
          namedImportsBindTopLevelOnly: true,
          wildcardCollisionIsAmbiguous: true,
        },
      });
      expect(result.imports.edgesAt(consumer.moduleScope)?.[0].targetDefId).toBe(owner);
      expect(
        result.stats.ambiguousWildcardExports.flatMap((conflict) => conflict.candidateDefIds),
      ).toEqual(witnesses);
    }
  });
});

const mkFile = (filePath: string, overrides: Partial<ParsedFile> = {}): ParsedFile => ({
  filePath,
  moduleScope: `scope:${filePath}#module`,
  scopes: [mkScope(`scope:${filePath}#module`, filePath)],
  parsedImports: overrides.parsedImports ?? [],
  localDefs: overrides.localDefs ?? [],
  referenceSites: [],
});

const def = (
  nodeId: string,
  filePath: string,
  type: SymbolDefinition['type'],
  name: string,
  isExported?: boolean,
): SymbolDefinition => ({
  nodeId,
  filePath,
  type,
  qualifiedName: name,
  ...(isExported !== undefined ? { isExported } : {}),
});

/** barrel.ts: `export * from './a'; export * from './b'`; c.ts imports `name` from it. */
function run(aDefs: SymbolDefinition[], bDefs: SymbolDefinition[], name: string) {
  const a = mkFile('a.ts', { localDefs: aDefs });
  const b = mkFile('b.ts', { localDefs: bDefs });
  const barrel = mkFile('barrel.ts', {
    parsedImports: [
      { kind: 'wildcard', targetRaw: 'a.ts' },
      { kind: 'wildcard', targetRaw: 'b.ts' },
    ],
  });
  const c = mkFile('c.ts', {
    parsedImports: [{ kind: 'named', localName: name, importedName: name, targetRaw: 'barrel.ts' }],
  });
  const out = finalizeScopeModel([a, b, barrel, c], {
    hooks: {
      resolveImportTarget: (targetRaw) => targetRaw,
      namedImportsBindTopLevelOnly: true,
      wildcardCollisionIsAmbiguous: true,
    },
  });
  return {
    edge: out.imports.edgesAt(c.moduleScope)?.[0],
    ambiguous: out.stats.ambiguousWildcardExports,
  };
}

describe('export * collisions with export evidence', () => {
  it('preserves the declaration on an exports-only edge without exclusive wildcard linking', () => {
    const leaf = mkFile('leaf', {
      localDefs: [def('leaf:helper', 'leaf', 'Function', 'helper', true)],
    });
    const barrel = mkFile('barrel', {
      parsedImports: [
        {
          kind: 'reexport',
          localName: 'publicHelper',
          importedName: 'helper',
          targetRaw: 'leaf',
          exportsOnly: true,
        },
      ],
    });
    const out = finalizeScopeModel([leaf, barrel], {
      hooks: { resolveImportTarget: (name) => name },
    });
    const edge = out.imports.edgesAt(barrel.moduleScope)?.[0];
    expect(edge?.targetDefId).toBe('leaf:helper');
    expect(edge?.linkStatus).toBeUndefined();
  });

  it('refuses conflicting named re-exports without reporting an export-star collision', () => {
    const a = mkFile('a.ts', { localDefs: [def('a:alpha', 'a.ts', 'Function', 'alpha', true)] });
    const b = mkFile('b.ts', { localDefs: [def('b:alpha', 'b.ts', 'Function', 'alpha', true)] });
    const barrel = mkFile('barrel.ts', {
      parsedImports: [
        {
          kind: 'named',
          targetRaw: 'a.ts',
          localName: 'alpha',
          importedName: 'alpha',
          reexportsName: true,
        },
        {
          kind: 'named',
          targetRaw: 'b.ts',
          localName: 'alpha',
          importedName: 'alpha',
          reexportsName: true,
        },
      ],
    });
    const caller = mkFile('caller.ts', {
      parsedImports: [
        { kind: 'named', targetRaw: 'barrel.ts', localName: 'alpha', importedName: 'alpha' },
      ],
    });
    const out = finalizeScopeModel([a, b, barrel, caller], {
      hooks: {
        resolveImportTarget: (targetRaw) => targetRaw,
        namedImportsBindTopLevelOnly: true,
        wildcardCollisionIsAmbiguous: true,
      },
    });
    expect(out.imports.edgesAt(caller.moduleScope)?.[0]?.linkStatus).toBe('unresolved');
    expect(out.stats.ambiguousWildcardExports).toEqual([]);
  });

  it('two sources each EXPORTING `const alpha` collide — refused, not first-wins', () => {
    const { edge, ambiguous } = run(
      [def('def:a.alpha', 'a.ts', 'Variable', 'alpha', true)],
      [def('def:b.alpha', 'b.ts', 'Variable', 'alpha', true)],
      'alpha',
    );
    expect(edge?.linkStatus).toBe('unresolved');
    expect(edge?.targetDefId).toBeUndefined();
    expect(ambiguous.map((x) => x.name)).toEqual(['alpha']);
    expect([...(ambiguous[0]?.candidateDefIds ?? [])].sort()).toEqual([
      'def:a.alpha',
      'def:b.alpha',
    ]);
  });

  it('a module-PRIVATE `function foo` beside an exported one is not a provider: the export binds', () => {
    const { edge, ambiguous } = run(
      [def('def:a.foo', 'a.ts', 'Function', 'foo', true)],
      [def('def:b.foo', 'b.ts', 'Function', 'foo', false)],
      'foo',
    );
    expect(ambiguous).toEqual([]);
    expect(edge?.linkStatus).toBeUndefined();
    expect(edge?.targetDefId).toBe('def:a.foo');
  });

  it('the private one is never the closure winner either, whichever source is listed first', () => {
    // b (private) is listed AFTER a here, but a is the one that exports — swap
    // the roles so the private def sits in the FIRST wildcard source.
    const { edge } = run(
      [def('def:a.foo', 'a.ts', 'Function', 'foo', false)],
      [def('def:b.foo', 'b.ts', 'Function', 'foo', true)],
      'foo',
    );
    expect(edge?.targetDefId).toBe('def:b.foo');
  });

  it('a private def alone behind the barrel is NOT published through `export *`', () => {
    const { edge } = run([def('def:a.foo', 'a.ts', 'Function', 'foo', false)], [], 'foo');
    expect(edge?.linkStatus).toBe('unresolved');
  });

  it('a class MEMBER of the barrel named like the collision does not shadow it (magyargergo)', () => {
    // `export class Unrelated { clash() {} }` in the barrel made `clash` a local
    // name, switched the collision check off, and a confident edge to a.ts went out.
    const a = mkFile('a.ts', {
      localDefs: [def('def:a.clash', 'a.ts', 'Function', 'clash', true)],
    });
    const b = mkFile('b.ts', {
      localDefs: [def('def:b.clash', 'b.ts', 'Function', 'clash', true)],
    });
    const unrelated = def('def:Unrelated', 'barrel.ts', 'Class', 'Unrelated', true);
    const member: SymbolDefinition = {
      nodeId: 'def:Unrelated.clash',
      filePath: 'barrel.ts',
      type: 'Method',
      qualifiedName: 'Unrelated.clash',
      ownerId: 'def:Unrelated',
      isExported: false,
    };
    const barrel = mkFile('barrel.ts', {
      localDefs: [unrelated, member],
      parsedImports: [
        { kind: 'wildcard', targetRaw: 'a.ts' },
        { kind: 'wildcard', targetRaw: 'b.ts' },
      ],
    });
    const c = mkFile('c.ts', {
      parsedImports: [
        { kind: 'named', localName: 'clash', importedName: 'clash', targetRaw: 'barrel.ts' },
      ],
    });
    for (const memberEvidence of [member, { ...member, isExported: undefined }]) {
      const out = finalizeScopeModel(
        [a, b, { ...barrel, localDefs: [unrelated, memberEvidence] }, c],
        {
          hooks: {
            resolveImportTarget: (targetRaw) => targetRaw,
            namedImportsBindTopLevelOnly: true,
            wildcardCollisionIsAmbiguous: true,
          },
        },
      );
      const edge = out.imports.edgesAt(c.moduleScope)?.[0];
      expect(edge?.linkStatus).toBe('unresolved');
      expect(out.stats.ambiguousWildcardExports.map((x) => x.name)).toEqual(['clash']);
    }
  });

  it('without evidence, behaviour is unchanged: functions collide, Variables do not', () => {
    const fns = run(
      [def('def:a.foo', 'a.ts', 'Function', 'foo')],
      [def('def:b.foo', 'b.ts', 'Function', 'foo')],
      'foo',
    );
    expect(fns.edge?.linkStatus).toBe('unresolved');
    expect(fns.ambiguous.map((x) => x.name)).toEqual(['foo']);
    const vars = run(
      [def('def:a.alpha', 'a.ts', 'Variable', 'alpha')],
      [def('def:b.alpha', 'b.ts', 'Variable', 'alpha')],
      'alpha',
    );
    expect(vars.ambiguous).toEqual([]);
    expect(vars.edge?.targetDefId).toBe('def:a.alpha');
  });
});

/**
 * A provider that keeps namespaces apart (`wildcardCollisionNamespaces`) refuses
 * a wildcard collision only in the namespace it happens in: `x` collides as a
 * value (v1, v2) but stays an unambiguous type (t), and the barrel's re-export
 * closure must still carry that type to a wildcard importer.
 */
describe('wildcard collisions confined to their namespace', () => {
  const byKind = (d: SymbolDefinition): readonly string[] =>
    d.type === 'Class' ? ['type'] : ['value'];

  it('audits only the namespaces still ambiguous after an inherited explicit export', () => {
    const sources = ['left', 'right', 'chosen'].map((name) =>
      mkFile(name, {
        localDefs: [
          def(name + ':value', name, 'Function', 'x'),
          ...(name === 'chosen' ? [] : [def(name + ':type', name, 'Class', 'x')]),
        ],
      }),
    );
    const publish = (targetRaw: string): ParsedImport => ({
      kind: 'reexport',
      importedName: 'x',
      localName: 'x',
      targetRaw,
    });
    const middle = mkFile('middle', { parsedImports: [publish('chosen')] });
    const barrel = mkFile('barrel', {
      parsedImports: [
        publish('middle'),
        { kind: 'wildcard', targetRaw: 'left' },
        { kind: 'wildcard', targetRaw: 'right' },
      ],
    });
    const result = finalizeScopeModel([...sources, middle, barrel], {
      hooks: {
        resolveImportTarget: (name) => name,
        wildcardCollisionIsAmbiguous: true,
        wildcardCollisionNamespaces: byKind,
        filterWildcardNames: (_scope, names) => names,
      },
    });
    expect(
      result.imports.edgesAt(barrel.moduleScope)?.find((edge) => edge.kind === 'reexport')
        ?.targetDefId,
    ).toBe('chosen:value');
    expect(result.stats.ambiguousWildcardExports).toEqual([
      { filePath: 'barrel', name: 'x', candidateDefIds: ['left:type', 'right:type'] },
    ]);
  });

  function throughBarrel(namespaces?: (d: SymbolDefinition) => readonly string[]) {
    const sources = [
      mkFile('v1', { localDefs: [def('v1:x', 'v1', 'Function', 'x')] }),
      mkFile('v2', { localDefs: [def('v2:x', 'v2', 'Function', 'x')] }),
      mkFile('t', { localDefs: [def('t:x', 't', 'Class', 'x')] }),
    ];
    const barrel = mkFile('barrel', {
      parsedImports: sources.map((file) => ({ kind: 'wildcard', targetRaw: file.filePath })),
    });
    const consumer = mkFile('consumer', {
      parsedImports: [{ kind: 'wildcard', targetRaw: 'barrel' }],
    });
    const out = finalizeScopeModel([...sources, barrel, consumer], {
      hooks: {
        resolveImportTarget: (targetRaw) => targetRaw,
        wildcardCollisionIsAmbiguous: true,
        filterWildcardNames: (_scope, names) => names,
        wildcardCollisionNamespaces: namespaces,
      },
    });
    return {
      bound: (out.imports.edgesAt(consumer.moduleScope) ?? []).map((edge) => edge.targetDefId),
      refused: out.stats.ambiguousWildcardExports.map((x) => [x.name, [...x.candidateDefIds]]),
    };
  }

  it('republishes the unambiguous type while refusing the colliding values', () => {
    const { bound, refused } = throughBarrel(byKind);
    expect(bound).toEqual(['t:x']);
    expect(refused).toEqual([['x', ['v1:x', 'v2:x']]]);
  });

  it('without namespaces, refuses the name whole, as before', () => {
    const { bound, refused } = throughBarrel();
    expect(bound).toEqual([undefined]);
    expect(refused).toEqual([['x', ['v1:x', 'v2:x', 't:x']]]);
  });

  it('retains unambiguous type half when multi-namespace tuple struct collides in value namespace', () => {
    const withTuple = (d: SymbolDefinition): readonly string[] =>
      d.type === 'Struct' ? ['type', 'value'] : ['value'];
    const s = mkFile('s', { localDefs: [def('s:M', 's', 'Struct', 'Meters')] });
    const f = mkFile('f', { localDefs: [def('f:M', 'f', 'Function', 'Meters')] });
    const directConsumer = mkFile('direct', {
      parsedImports: [
        { kind: 'wildcard', targetRaw: 's' },
        { kind: 'wildcard', targetRaw: 'f' },
      ],
    });
    const barrel = mkFile('barrel', {
      parsedImports: [
        { kind: 'wildcard', targetRaw: 's' },
        { kind: 'wildcard', targetRaw: 'f' },
      ],
    });
    const barrelConsumer = mkFile('barrel_consumer', {
      parsedImports: [{ kind: 'wildcard', targetRaw: 'barrel' }],
    });
    const out = finalizeScopeModel([s, f, directConsumer, barrel, barrelConsumer], {
      hooks: {
        resolveImportTarget: (targetRaw) => targetRaw,
        wildcardCollisionIsAmbiguous: true,
        filterWildcardNames: (_scope, names) => names,
        wildcardCollisionNamespaces: withTuple,
      },
    });
    for (const consumer of [directConsumer, barrelConsumer]) {
      const lookup = (purpose: 'type' | 'value') =>
        lookupNameClaim(consumer.moduleScope, 'Meters', out, { purpose }).bindings.map(
          (b) => b.def.nodeId,
        );
      expect(lookup('type')).toEqual(['s:M']);
      expect(lookup('value')).toEqual([]);
      expect(
        lookupNameClaim(consumer.moduleScope, 'Meters', out, { purpose: 'value' }).imports,
      ).toEqual([]);
      expect(
        (out.imports.edgesAt(consumer.moduleScope) ?? []).find((edge) => edge.targetDefId === 's:M')
          ?.bindingNamespaces,
      ).toEqual(['type']);
    }
    const directEdges = out.imports.edgesAt(directConsumer.moduleScope) ?? [];
    expect(
      directEdges.filter((e) => e.targetDefId !== undefined).map((e) => e.targetDefId),
    ).toEqual(['s:M']);
    expect(directEdges.filter((e) => e.targetDefId === undefined).map((e) => e.targetFile)).toEqual(
      ['f'],
    );
    expect(
      (out.imports.edgesAt(barrelConsumer.moduleScope) ?? []).map((e) => e.targetDefId),
    ).toEqual(['s:M']);
    expect(out.stats.ambiguousWildcardExports.map((x) => [x.name, [...x.candidateDefIds]])).toEqual(
      [
        ['Meters', ['s:M', 'f:M']],
        ['Meters', ['s:M', 'f:M']],
      ],
    );
  });

  it('keeps the file-level wildcard edge when visibility filters every offered name', () => {
    const hidden = mkFile('hidden', {
      localDefs: [def('hidden:secret', 'hidden', 'Function', 'secret')],
    });
    const consumer = mkFile('consumer', {
      parsedImports: [{ kind: 'wildcard', targetRaw: 'hidden', reexportsName: false }],
    });
    const checked: [string, string][] = [];
    const out = finalizeScopeModel([hidden, consumer], {
      hooks: {
        resolveImportTarget: (targetRaw) => targetRaw,
        wildcardCollisionIsAmbiguous: true,
        filterWildcardNames: (_scope, names) => names,
        wildcardCollisionNamespaces: (definition, importingFile) => {
          checked.push([definition.nodeId, importingFile]);
          return [];
        },
      },
    });
    expect(checked).toContainEqual(['hidden:secret', consumer.filePath]);
    const edges = out.imports.edgesAt(consumer.moduleScope) ?? [];
    expect(
      edges.map((e) => ({ kind: e.kind, targetFile: e.targetFile, targetDefId: e.targetDefId })),
    ).toEqual([{ kind: 'wildcard-expanded', targetFile: 'hidden', targetDefId: undefined }]);
  });
});
