import { describe, expect, it } from 'vitest';
import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  lookupLexicalName,
  nameClaimsFor,
  rangesOverlap,
  type BindingRef,
  type ImportEdge,
  type Scope,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import {
  findCallableBindingInScope,
  findClassBindingInScope,
  findReceiverTypeBinding,
  isNamespaceNameShadowed,
  lookupNameClaim,
} from '../../../src/core/ingestion/scope-resolution/scope/walkers.js';
import { findCallableBindingsAndAdlBlocker } from '../../../src/core/ingestion/languages/cpp/callable-bindings.js';
import { followChainPostFinalize } from '../../../src/core/ingestion/scope-resolution/passes/imported-return-types.js';
import type { ScopeResolutionIndexes } from '../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { createEagerImportVisibility } from 'gitnexus-shared';
import { withCachedNameLookups } from '../../../src/core/ingestion/scope-resolution/scope/name-lookup-cache.js';

const range = { startLine: 4, startCol: 0, endLine: 4, endCol: 20 };
const target: SymbolDefinition = { nodeId: 'outer:helper', filePath: 'outer.ts', type: 'Function' };
const binding: BindingRef = { def: target, origin: 'import' };
function scope(id: string, parent: string | null, extra: Partial<Scope> = {}): Scope {
  return {
    id,
    parent,
    kind: parent === null ? 'Module' : 'Function',
    filePath: 'caller.ts',
    range,
    bindings: new Map(),
    imports: [],
    ownedDefs: [],
    typeBindings: new Map(),
    ...extra,
  };
}
function indexes(
  inner: Scope,
  outer = scope('module', null, { bindings: new Map([['helper', [binding]]]) }),
): ScopeResolutionIndexes {
  return {
    scopeTree: {
      getScope: (id: string) => [inner, outer].find((s) => s.id === id),
      getChildren: (id: string) =>
        [inner, outer].filter((entry) => entry.parent === id).map((entry) => entry.id),
      byId: new Map([
        [inner.id, inner],
        [outer.id, outer],
      ]),
    },
    moduleScopes: { byFilePath: new Map([['caller.ts', outer.id]]) },
    bindings: new Map(),
    bindingAugmentations: new Map(),
    imports: createEagerImportVisibility(new Map()),
    defs: { get: () => target },
    qualifiedNames: { get: () => [target.nodeId] },
  } as unknown as ScopeResolutionIndexes;
}

describe('lexical name ownership', () => {
  it('resolves a parameter bound at its declaration and a local name at its use', () => {
    const base = { ...target, type: 'Class' as const, nodeId: 'outer:Base' };
    const local = { ...base, filePath: 'caller.ts', nodeId: 'inner:Base' };
    const inner = scope('fn', 'owner', {
      bindings: new Map([['Base', [{ def: local, origin: 'local' }]]]),
    });
    const owner = scope('owner', null, {
      kind: 'Class',
      typeParameters: [{ name: 'T', bound: 'Base' }],
      bindings: new Map([['Base', [{ def: base, origin: 'import' }]]]),
    });
    const state = indexes(inner, owner);
    expect(findClassBindingInScope('fn', 'Base', state)?.nodeId).toBe(local.nodeId);
    expect(findClassBindingInScope('fn', 'T', state)?.nodeId).toBe(base.nodeId);
  });
  it('accepts duplicate paths to one declaration and rejects mixed or absent targets', () => {
    const reexport: BindingRef = { origin: 'reexport', def: { ...target } };
    const decoy: BindingRef = { origin: 'local', def: { ...target, nodeId: 'inner:helper' } };
    expect(soleBindingDefinition([])).toBeUndefined();
    expect(soleBindingDefinition([binding])).toBe(target);
    expect(soleBindingDefinition([binding, reexport])).toBe(target);
    expect(soleBindingDefinition([binding, reexport, decoy])).toBeUndefined();
    expect(soleBindingDefinition([decoy, binding])).toBeUndefined();
  });
  it.each(['Function', 'Class'] as const)(
    'keeps %s lookup snapshots after source bindings change',
    (kind) => {
      const bindings = new Map<string, BindingRef[]>();
      const inner = scope('fn', 'module', { bindings, kind });
      const outer = scope('module', null);
      const state = { ...indexes(inner, outer), bindings: new Map([[inner.id, bindings]]) };
      const missing = lookupNameClaim(inner.id, 'helper', state);
      expect(missing.status).toBe('absent');
      const local: BindingRef[] = [binding];
      bindings.set('helper', local);
      const found = lookupNameClaim(inner.id, 'helper', state);
      expect(found.bindings).toEqual([binding]);
      local.push({ def: { ...target, nodeId: 'second:helper' }, origin: 'local' });
      expect(found.bindings).toEqual([binding]);
      expect(missing.bindings).toEqual([]);
      expect(lookupNameClaim(inner.id, 'helper', state).bindings).toHaveLength(2);
    },
  );

  it('clears deferred activation without mutating reused caller options', () => {
    const late: BindingRef = { ...binding, availableFrom: { startLine: 8, startCol: 0 } };
    const outer = scope('module', null, { bindings: new Map([['helper', [late]]]) });
    const inner = scope('fn', outer.id, { lookupPolicy: { deferParentActivation: true } });
    const options = Object.freeze({ position: Object.freeze({ startLine: 1, startCol: 0 }) });
    const state = indexes(inner, outer);
    expect(lookupNameClaim(inner.id, 'helper', state, options).bindings).toEqual([late]);
    expect(lookupNameClaim(outer.id, 'helper', state, options).status).toBe('absent');
    expect(
      lookupNameClaim(inner.id, 'helper', state, { ...options, preservePosition: true }).status,
    ).toBe('absent');
    expect(options.position).toEqual({ startLine: 1, startCol: 0 });
  });

  it('keeps touching half-open import ranges separate', () => {
    const earlier = { startLine: 1, startCol: 0, endLine: 1, endCol: 10 };
    const later = { startLine: 1, startCol: 10, endLine: 1, endCol: 20 };
    expect(rangesOverlap(earlier, later)).toBe(false);
    expect(rangesOverlap(later, earlier)).toBe(false);
    expect(rangesOverlap(earlier, { ...earlier, startCol: 9 })).toBe(true);
    const edge = (atRange: typeof earlier, targetFile: string): ImportEdge => ({
      localName: 'helper',
      kind: 'namespace',
      targetFile,
      targetExportedName: '',
      atRange,
    });
    const first = edge(earlier, 'earlier.ts');
    const second = edge(later, 'later.ts');
    const module = scope('module', null, {
      nameClaims: [{ name: 'helper', kind: 'import', range: later }],
      imports: [first, second],
    });
    expect(
      lookupLexicalName(module.id, 'helper', { scopes: { getScope: () => module } }).imports,
    ).toEqual([second]);
  });

  it('indexes each immutable snapshot without retaining replaced claims or import edges', () => {
    const first: ImportEdge = {
      localName: 'helper',
      kind: 'namespace',
      targetFile: 'first.ts',
      targetExportedName: '',
    };
    const second: ImportEdge = { ...first, targetFile: 'second.ts' };
    const original = scope('module', null, { imports: Object.freeze([first]) });
    const replaced = {
      ...original,
      imports: Object.freeze([second]),
      nameClaims: Object.freeze([{ name: 'helper', kind: 'blocked' as const, range }]),
    };
    const lookup = (owner: Scope) =>
      lookupLexicalName(owner.id, 'helper', { scopes: { getScope: () => owner } });
    expect(lookup(original).imports).toEqual([first]);
    expect(lookup({ ...original, imports: replaced.imports }).imports).toEqual([second]);
    expect(lookup(replaced).status).toBe('blocked');
    expect(nameClaimsFor(original, 'helper')).toEqual([]);
    expect(nameClaimsFor(replaced, 'helper')).toHaveLength(1);
    expect(lookup(original).imports).toEqual([first]);
  });
  const at = (line: number) => ({ startLine: line, startCol: 0, endLine: line, endCol: 20 });
  const lexical = (inner: Scope, outer: Scope, line: number, purpose: 'value' | 'type' = 'value') =>
    lookupLexicalName(
      inner.id,
      'helper',
      { scopes: { getScope: (id) => [inner, outer].find((s) => s.id === id) } },
      { position: at(line), purpose },
    );
  it.each([false, true])(
    'walks past an import confined to another namespace (claimed %s)',
    (claimed) => {
      const edge: ImportEdge = {
        kind: 'namespace',
        localName: 'helper',
        targetFile: 'inner',
        targetExportedName: '',
        bindingNamespaces: ['value'],
        atRange: range,
      };
      const inner = scope('inner', 'outer', {
        imports: [edge],
        bindings: new Map([['helper', [{ ...binding, via: edge }]]]),
        nameClaims: claimed ? [{ name: 'helper', kind: 'import', range }] : [],
      });
      const outer = scope('outer', null, { bindings: new Map([['helper', [binding]]]) });
      const found = lexical(inner, outer, 6, 'type');
      expect([found.scope?.id, found.bindings, found.imports]).toEqual([outer.id, [binding], []]);
      expect(lexical(inner, outer, 6).imports).toEqual([edge]);
      const collision = { ...edge, ambiguousNamespaces: ['type'] };
      const refused = { ...inner, imports: [collision] };
      expect(lexical(refused, outer, 6, 'type').status).toBe('blocked');
    },
  );

  it('permits the outer callable only when the local name is absent', () => {
    expect(findCallableBindingInScope('fn', 'helper', indexes(scope('fn', 'module')))).toBe(target);
  });
  it('stops at an untyped parameter without a symbol definition', () => {
    const inner = scope('fn', 'module', { lexicalNames: new Set(['helper']) });
    expect(findCallableBindingInScope('fn', 'helper', indexes(inner))).toBeUndefined();
  });
  it.each([
    ['assignment-inferred', undefined],
    ['constructor-inferred', 'other'],
  ] as const)(
    'treats %s reassignment as a read of the outer binding only with complete claims',
    (source, carried) => {
      const outer = scope('module', null, { bindings: new Map([['helper', [binding]]]) });
      const inner = scope('fn', outer.id, {
        nameClaims: [],
        typeBindings: new Map([['helper', { rawName: 'other', source, declaredAtScope: 'fn' }]]),
      });
      expect(lexical(inner, outer, 5).scope?.id).toBe(inner.id);
      const complete = { ...inner, lookupPolicy: { nameClaimsComplete: true } };
      expect(lexical(complete, outer, 5).bindings).toEqual([binding]);
      // Only a constructor fact describes the value the write stores.
      expect(lexical(complete, outer, 5).typeBinding?.rawName).toBe(carried);
      const parameter = {
        ...complete,
        typeBindings: new Map<string, TypeRef>([
          [
            'helper',
            { rawName: 'Callback', source: 'parameter-annotation', declaredAtScope: 'fn' },
          ],
        ]),
      };
      expect(lexical(parameter, outer, 5).scope?.id).toBe(inner.id);
      expect(lexical(parameter, outer, 5).typeBinding?.rawName).toBe('Callback');
    },
  );
  it.each([
    'annotation',
    'parameter-annotation',
    'return-annotation',
    'self',
    'decorator-unknown',
  ] as const)('preserves the complete owner %s over a nested constructor fact', (source) => {
    const declared: TypeRef = {
      rawName: 'Declared',
      source,
      declaredAtScope: 'type-producer',
      lookupPurpose: 'type',
      lookupPosition: at(2),
      bindingRange: at(4),
    };
    const outer = scope('module', null, {
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(4) }],
      typeBindings: new Map([['helper', declared]]),
    });
    const inner = scope('fn', outer.id, {
      lookupPolicy: { nameClaimsComplete: true },
      typeBindings: new Map([
        [
          'helper',
          {
            rawName: 'Inferred',
            source: 'constructor-inferred',
            declaredAtScope: 'fn',
            lookupPurpose: 'value',
            lookupPosition: at(5),
            bindingRange: at(5),
          },
        ],
      ]),
    });
    const selected = lexical(inner, outer, 6);
    expect(selected.scope).toBe(outer);
    expect(selected.typeBinding).toBe(declared);
  });
  it.each([
    undefined,
    'assignment-inferred',
    'constructor-inferred',
    'receiver-propagated',
  ] as const)('carries the complete constructor fact when the owner fact is %s', (source) => {
    const carried: TypeRef = {
      rawName: 'User',
      source: 'constructor-inferred',
      declaredAtScope: 'constructor-producer',
      lookupPurpose: 'value',
      lookupPosition: at(7),
      bindingRange: at(5),
    };
    const outer = scope('module', null, {
      bindings: new Map([['helper', [binding]]]),
      typeBindings: new Map(
        source === undefined
          ? []
          : [['helper', { rawName: 'Other', source, declaredAtScope: 'module' }]],
      ),
    });
    const inner = scope('fn', outer.id, {
      lookupPolicy: { nameClaimsComplete: true },
      typeBindings: new Map([['helper', carried]]),
    });
    const selected = lexical(inner, outer, 8);
    expect(selected.scope).toBe(outer);
    expect(selected.bindings).toEqual([binding]);
    expect(selected.typeBinding).toBe(carried);
  });
  it.each([
    { innerLine: 5, outerLine: 9 },
    { innerLine: 9, outerLine: 5 },
  ])('carries the nearest skipped fact regardless of positions: %j', ({ innerLine, outerLine }) => {
    const fact = (name: string, line: number): TypeRef => ({
      rawName: name,
      source: 'constructor-inferred',
      declaredAtScope: name,
      bindingRange: at(line),
    });
    const nearest = fact('Nearest', innerLine);
    const owner = scope('module', null, { bindings: new Map([['helper', [binding]]]) });
    const middle = scope('middle', owner.id, {
      lookupPolicy: { nameClaimsComplete: true },
      typeBindings: new Map([['helper', fact('Farther', outerLine)]]),
    });
    const inner = scope('fn', middle.id, {
      lookupPolicy: { nameClaimsComplete: true },
      typeBindings: new Map([['helper', nearest]]),
    });
    const selected = lookupLexicalName(inner.id, 'helper', {
      scopes: { getScope: (id) => [inner, middle, owner].find((entry) => entry.id === id) },
    });
    expect(selected.scope).toBe(owner);
    expect(selected.typeBinding).toBe(nearest);
  });
  it('keeps a genuinely declared constructor binding local with complete claims', () => {
    const typeRef: TypeRef = {
      rawName: 'Local',
      source: 'constructor-inferred',
      declaredAtScope: 'fn',
      bindingRange: at(4),
    };
    const inner = scope('fn', 'module', {
      lookupPolicy: { nameClaimsComplete: true },
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(4) }],
      typeBindings: new Map([['helper', typeRef]]),
    });
    const selected = lexical(inner, scope('module', null), 5);
    expect(selected.scope).toBe(inner);
    expect(selected.typeBinding).toBe(typeRef);
  });
  it('filters a mismatched owner fact before choosing a carried constructor fact', () => {
    const carried: TypeRef = {
      rawName: 'User',
      source: 'constructor-inferred',
      declaredAtScope: 'fn',
      bindingRange: at(6),
    };
    const outer = scope('module', null, {
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(4) }],
      typeBindings: new Map([
        [
          'helper',
          {
            rawName: 'Other',
            source: 'annotation',
            declaredAtScope: 'module',
            bindingRange: at(8),
          },
        ],
      ]),
    });
    const inner = scope('fn', outer.id, {
      lookupPolicy: { nameClaimsComplete: true },
      typeBindings: new Map([['helper', carried]]),
    });
    expect(lexical(inner, outer, 7).typeBinding).toBe(carried);
  });
  it.each(['assignment-inferred', 'constructor-inferred'] as const)(
    'keeps the %s value separate from the type declaration of the same name',
    (source) => {
      const fact: TypeRef = {
        rawName: 'Value',
        source,
        declaredAtScope: 'fn',
        bindingRange: at(3),
      };
      const outer = scope('module', null);
      const inner = scope('fn', outer.id, {
        lookupPolicy: { nameClaimsComplete: true },
        nameClaims: [
          { name: 'helper', kind: 'binding', purpose: 'value', range: at(3) },
          { name: 'helper', kind: 'binding', purpose: 'type', range: at(4) },
        ],
        typeBindings: new Map([['helper', fact]]),
      });
      expect(lexical(inner, outer, 5, 'value').typeBinding).toBe(fact);
      const type = lexical(inner, outer, 5, 'type');
      expect(type.scope).toBe(inner);
      expect(type.typeBinding).toBeUndefined();
    },
  );
  it('does not carry a declaration fact from another namespace', () => {
    const outer = scope('module', null, { bindings: new Map([['helper', [binding]]]) });
    const inner = scope('fn', outer.id, {
      lookupPolicy: { nameClaimsComplete: true },
      nameClaims: [{ name: 'helper', kind: 'binding', purpose: 'type', range: at(4) }],
      typeBindings: new Map([
        ['helper', { rawName: 'Other', source: 'constructor-inferred', declaredAtScope: 'fn' }],
      ]),
    });
    const selected = lexical(inner, outer, 6);
    expect(selected.bindings).toEqual([binding]);
    expect(selected.typeBinding).toBeUndefined();
  });
  it('does not invent a binding for a write to an absent name, but keeps its type', () => {
    const inner = scope('fn', 'module', {
      lookupPolicy: { nameClaimsComplete: true },
      typeBindings: new Map([
        ['helper', { rawName: 'User', source: 'constructor-inferred', declaredAtScope: 'fn' }],
      ]),
    });
    const outer = scope('module', null);
    const selected = lexical(inner, outer, 6);
    expect(selected.status).toBe('absent');
    expect(selected.bindings).toEqual([]);
    expect(selected.typeBinding?.rawName).toBe('User');
    // `function init() { client = new ApiClient(); client.connect(); }` keeps
    // its receiver type although no scope declares `client`.
    expect(findReceiverTypeBinding(inner.id, 'helper', indexes(inner, outer))?.rawName).toBe(
      'User',
    );
  });
  it('preserves source-position write identity only when explicitly requested', () => {
    const imported: ImportEdge = {
      localName: 'helper',
      kind: 'named',
      targetFile: 'outer.ts',
      targetExportedName: 'helper',
      atRange: at(1),
    };
    const importedBinding = { ...binding, via: imported };
    const outer = scope('module', null, {
      imports: [imported],
      bindings: new Map([['helper', [importedBinding]]]),
      nameClaims: [
        { name: 'helper', kind: 'import', range: at(1), hoisted: true },
        { name: 'helper', kind: 'blocked', range: at(5), availableFrom: at(6) },
      ],
    });
    const inner = scope('fn', outer.id, {
      lookupPolicy: { nameClaimsComplete: true, deferParentActivation: true },
      typeBindings: new Map([
        ['helper', { rawName: 'User', source: 'constructor-inferred', declaredAtScope: 'fn' }],
      ]),
    });
    const sources = {
      scopes: { getScope: (id: string) => [inner, outer].find((entry) => entry.id === id) },
    };
    const ordinary = lookupLexicalName(inner.id, 'helper', sources, { position: at(5) });
    expect(ordinary.status).toBe('blocked');
    expect(ordinary.bindings).toEqual([]);
    const write = lookupLexicalName(inner.id, 'helper', sources, {
      position: at(5),
      preservePosition: true,
    });
    expect(write.scope).toBe(outer);
    expect(write.bindings).toEqual([importedBinding]);
  });
  it('keeps a copied annotation for receiver lookups without moving the declaration', () => {
    const type: TypeRef = {
      rawName: 'Item',
      source: 'parameter-annotation',
      declaredAtScope: 'fn',
    };
    const inner = scope('fn', 'module', {
      nameClaims: [],
      lookupPolicy: { nameClaimsComplete: true },
      typeBindings: new Map([['helper', type]]),
    });
    const state = indexes(inner);
    const read = { position: at(5), declarationOnly: true };
    withCachedNameLookups(state, () => {
      expect(lookupNameClaim('fn', 'helper', state, read).bindings).toEqual([binding]);
      expect(lookupNameClaim('fn', 'helper', state, { ...read, callee: true }).scope).toBe(inner);
      expect(lookupNameClaim('fn', 'helper', state, { position: at(5) }).typeBinding).toBe(type);
      expect(lookupNameClaim('fn', 'helper', state, read).bindings).toEqual([binding]);
    });
    const incomplete = scope('fn', 'module', { typeBindings: inner.typeBindings });
    expect(lookupNameClaim('fn', 'helper', indexes(incomplete), read).scope).toBe(incomplete);
  });
  it('keeps declaration reads separate from invalidated values in the same lookup cache', () => {
    const local: BindingRef = {
      def: { ...target, nodeId: 'inner:helper' },
      origin: 'local',
      declarationRange: at(1),
    };
    const inner = scope('fn', 'module', {
      bindings: new Map([['helper', [local]]]),
      nameClaims: [
        { name: 'helper', kind: 'binding', range: at(1) },
        {
          name: 'helper',
          kind: 'blocked',
          range: at(3),
          availableFrom: at(4),
          invalidatesValue: true,
        },
        { name: 'helper', kind: 'blocked', range: at(7), availableFrom: at(8) },
      ],
    });
    const state = indexes(inner);
    withCachedNameLookups(state, () => {
      const position = at(5);
      const declaration = { position, declarationOnly: true };
      expect(lookupNameClaim('fn', 'helper', state, { position: at(2) }).bindings).toEqual([local]);
      expect(lookupNameClaim('fn', 'helper', state, { position }).status).toBe('blocked');
      expect(lookupNameClaim('fn', 'helper', state, declaration).bindings).toEqual([local]);
      expect(lookupNameClaim('fn', 'helper', state, { ...declaration, callee: true }).status).toBe(
        'blocked',
      );
      expect(lookupNameClaim('fn', 'helper', state, { position }).status).toBe('blocked');
      expect(
        lookupNameClaim('fn', 'helper', state, { ...declaration, position: at(8) }).status,
      ).toBe('blocked');
    });
  });
  it('keeps the write position across a module redirect only when requested', () => {
    const declared: BindingRef = { def: target, origin: 'local', declarationRange: at(6) };
    const outer = scope('module', null, {
      bindings: new Map([['helper', [declared]]]),
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(6), availableFrom: at(7) }],
    });
    const inner = scope('fn', outer.id, {
      lookupPolicy: { deferParentActivation: true },
      nameClaims: [
        { name: 'helper', kind: 'binding', range: at(8), availableFrom: at(9), inactive: 'module' },
      ],
    });
    const sources = {
      scopes: { getScope: (id: string) => [inner, outer].find((entry) => entry.id === id) },
    };
    const deferred = lookupLexicalName(inner.id, 'helper', sources, { position: at(5) });
    expect(deferred.status).toBe('resolved');
    expect(deferred.bindings).toEqual([declared]);
    const write = lookupLexicalName(inner.id, 'helper', sources, {
      position: at(5),
      preservePosition: true,
    });
    expect(write.status).toBe('blocked');
  });
  it('reads an annotation without an explicit purpose in the type namespace', () => {
    const inner = scope('fn', 'module');
    const returned: TypeRef = {
      rawName: 'Other',
      declaredAtScope: 'module',
      source: 'return-annotation',
    };
    const outer = scope('module', null, {
      bindings: new Map([
        [
          'Pick',
          [
            { origin: 'local', def: { ...target, nodeId: 'type:Pick', type: 'Struct' } },
            { origin: 'local', def: { ...target, nodeId: 'fn:Pick' } },
          ],
        ],
      ]),
      typeBindings: new Map([['Pick', returned]]),
    });
    const read: TypeRef = {
      rawName: 'Pick',
      declaredAtScope: 'module',
      source: 'parameter-annotation',
    };
    const state = indexes(inner, outer);
    expect(followChainPostFinalize(read, inner.id, state)).toBe(read);
    expect(followChainPostFinalize({ ...read, lookupPurpose: 'value' }, inner.id, state)).toEqual(
      returned,
    );
  });
  it('joins a hoisted return annotation to the selected declaration anchor', () => {
    const method: SymbolDefinition = {
      nodeId: 'def:caller.ts#4:0:Method:helper',
      filePath: 'caller.ts',
      type: 'Method',
    };
    const outer = scope('module', null, {
      typeBindings: new Map([
        [
          'helper',
          {
            rawName: 'User',
            source: 'return-annotation',
            declaredAtScope: 'module',
            bindingRange: range,
          },
        ],
      ]),
    });
    const inner = scope('class', outer.id, {
      kind: 'Class',
      bindings: new Map([['helper', [{ def: method, origin: 'local' }]]]),
    });
    const start: TypeRef = {
      rawName: 'helper',
      source: 'assignment-inferred',
      declaredAtScope: inner.id,
    };
    expect(followChainPostFinalize(start, inner.id, indexes(inner, outer)).rawName).toBe('User');
    const differentDeclaration = {
      ...inner,
      bindings: new Map<string, readonly BindingRef[]>([
        [
          'helper',
          [{ def: { ...method, nodeId: 'def:caller.ts#5:0:Method:helper' }, origin: 'local' }],
        ],
      ]),
    };
    expect(
      followChainPostFinalize(start, inner.id, indexes(differentDeclaration, outer)).rawName,
    ).toBe('helper');
  });
  it('stops at a nearer noncallable binding before kind filtering', () => {
    const local: BindingRef = {
      def: { ...target, nodeId: 'local:helper', type: 'Variable' },
      origin: 'local',
    };
    const inner = scope('fn', 'module', {
      bindings: new Map([['helper', [local]]]),
      nameClaims: [{ name: 'helper', kind: 'binding', range }],
    });
    expect(findCallableBindingInScope('fn', 'helper', indexes(inner))).toBeUndefined();
  });
  it('preserves separate legacy value and callable namespaces without provider claims', () => {
    const local: BindingRef = {
      def: { ...target, nodeId: 'local:helper', type: 'Variable' },
      origin: 'local',
    };
    const inner = scope('fn', 'module', { bindings: new Map([['helper', [local]]]) });
    expect(findCallableBindingInScope('fn', 'helper', indexes(inner))).toBe(target);
  });
  it('preserves local-over-include precedence despite an unrelated claim', () => {
    const local = { ...target, nodeId: 'local:helper' };
    const inner = scope('fn', 'module', {
      bindings: new Map([['helper', [{ def: local, origin: 'local' }]]]),
      nameClaims: [{ name: 'other', kind: 'blocked', range }],
    });
    const state = {
      ...indexes(inner),
      bindings: new Map([[inner.id, new Map([['helper', [binding]]])]]),
    };
    expect(findCallableBindingsAndAdlBlocker(inner.id, 'helper', state).callables).toEqual([local]);
  });
  it('retains directive augmentations beside a local callable at the same tier', () => {
    const local = { ...target, nodeId: 'local:helper' };
    const inner = scope('fn', 'module', {
      bindings: new Map([['helper', [{ def: local, origin: 'local' }]]]),
    });
    const augmented: BindingRef = {
      ...binding,
      origin: 'namespace',
      declarationRange: at(2),
      availableFrom: at(3),
    };
    const state = {
      ...indexes(inner),
      bindingAugmentations: new Map([[inner.id, new Map([['helper', [augmented]]])]]),
    };
    expect(
      findCallableBindingsAndAdlBlocker(inner.id, 'helper', state, { position: at(5) }).callables,
    ).toEqual([local, target]);
  });
  it('does not let a future directive reintroduce a weaker include beside a local callable', () => {
    const local = {
      ...target,
      nodeId: 'def:caller.ts#2:0:Function:helper',
      filePath: 'caller.ts',
      qualifiedName: 'helper',
      parameterCount: 0,
      parameterTypes: [],
    };
    const included = {
      ...local,
      nodeId: 'def:header.hpp#1:0:Function:helper',
      filePath: 'header.hpp',
    };
    const future = { ...local, nodeId: 'using:helper', namespacePrefix: 'future' };
    const edge: ImportEdge = {
      localName: 'helper',
      targetFile: 'header.hpp',
      targetExportedName: 'helper',
      kind: 'wildcard-expanded',
      targetDefId: included.nodeId,
    };
    const inner = scope('module', null, {
      bindings: new Map([['helper', [{ def: local, origin: 'local' }]]]),
      imports: [edge],
    });
    const header = scope('header', null, { filePath: 'header.hpp' });
    const body = scope('body', inner.id, { range: at(2), ownedDefs: [local] });
    const base = indexes(inner, header);
    const scopeById = new Map([
      [inner.id, inner],
      [header.id, header],
      [body.id, body],
    ]);
    const augmented: BindingRef = {
      def: future,
      origin: 'namespace',
      declarationRange: at(8),
      availableFrom: at(9),
    };
    const state = {
      ...base,
      scopeTree: {
        ...base.scopeTree,
        byId: scopeById,
        getScope: (id: string) => scopeById.get(id),
      },
      bindings: new Map([
        [
          inner.id,
          new Map<string, readonly BindingRef[]>([
            ['helper', [{ def: included, origin: 'wildcard', via: edge }]],
          ]),
        ],
      ]),
      bindingAugmentations: new Map([[inner.id, new Map([['helper', [augmented]]])]]),
    };
    expect(
      findCallableBindingsAndAdlBlocker(inner.id, 'helper', state, { position: at(5) }).callables,
    ).toEqual([local]);
    expect(
      findCallableBindingsAndAdlBlocker(inner.id, 'helper', state, { position: at(10) }).callables,
    ).toEqual([local, future]);
  });
  it('retains an unresolved import as a claim on its spelling', () => {
    const inner = scope('fn', 'module', {
      imports: [
        {
          localName: 'helper',
          targetFile: null,
          targetExportedName: 'helper',
          kind: 'named',
          linkStatus: 'unresolved',
        },
      ],
    });
    expect(findCallableBindingInScope('fn', 'helper', indexes(inner))).toBeUndefined();
  });
  it('does not use the global class fallback through a nonclass local', () => {
    const classDef = { ...target, type: 'Class' as const };
    const inner = scope('fn', 'module', { lexicalNames: new Set(['helper']) });
    const state = indexes(
      inner,
      scope('module', null, {
        bindings: new Map([['helper', [{ def: classDef, origin: 'import' }]]]),
      }),
    );
    expect(findClassBindingInScope('fn', 'helper', state)).toBeUndefined();
  });
  it('keeps a local namespace loader visible after activation without shadowing itself', () => {
    const edge: ImportEdge = {
      localName: 'helper',
      kind: 'namespace',
      targetFile: 'helpers.ts',
      targetExportedName: '*',
      atRange: at(4),
    };
    const inner = scope('fn', 'module', {
      bindings: new Map([
        [
          'helper',
          [{ def: { ...target, type: 'Variable' }, origin: 'local', declarationRange: at(4) }],
        ],
      ]),
      imports: [edge],
      nameClaims: [{ name: 'helper', kind: 'import', range: at(4), availableFrom: at(5) }],
    });
    expect(isNamespaceNameShadowed('helper', inner.id, indexes(inner), false, at(3))).toBe(true);
    expect(isNamespaceNameShadowed('helper', inner.id, indexes(inner), false, at(6))).toBe(false);
  });
  it('does not reuse an earlier import target for a later ordinary binding', () => {
    const edge: ImportEdge = {
      localName: 'helper',
      kind: 'named',
      targetFile: 'helpers.ts',
      targetExportedName: 'helper',
      atRange: at(2),
    };
    const inner = scope('fn', 'module', {
      imports: [edge],
      bindings: new Map([['helper', [{ ...binding, via: edge }]]]),
      nameClaims: [
        { name: 'helper', kind: 'import', range: at(2) },
        { name: 'helper', kind: 'binding', range: at(4) },
      ],
    });
    expect(
      findCallableBindingInScope(inner.id, 'helper', indexes(inner), { position: at(6) }),
    ).toBeUndefined();
  });
  it('allows an ordered initializer to see an outer name until its local binder activates', () => {
    const outer = scope('module', null, { bindings: new Map([['helper', [binding]]]) });
    const inner = scope('fn', outer.id, {
      nameClaims: [
        { name: 'helper', kind: 'binding', range: at(4), availableFrom: at(5), inactive: 'outer' },
      ],
    });
    expect(lexical(inner, outer, 4).bindings).toEqual([binding]);
    expect(lexical(inner, outer, 6).status).toBe('blocked');
  });
  it('separates type-space ownership from runtime lookup', () => {
    const outer = scope('module', null, { bindings: new Map([['helper', [binding]]]) });
    const inner = scope('fn', outer.id, {
      nameClaims: [{ name: 'helper', kind: 'blocked', purpose: 'type', range }],
    });
    expect(lexical(inner, outer, 6, 'value').bindings).toEqual([binding]);
    expect(lexical(inner, outer, 6, 'type').status).toBe('blocked');
  });
  it('keeps a local receiver type whose producer lookup is in another file', () => {
    const typeRef: TypeRef = {
      rawName: 'User',
      declaredAtScope: 'producer',
      lookupPosition: at(100),
      bindingRange: at(4),
      source: 'return-annotation',
    };
    const inner = scope('fn', 'module', {
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(4) }],
      typeBindings: new Map([['helper', typeRef]]),
    });
    expect(lexical(inner, scope('module', null), 6).typeBinding).toBe(typeRef);
  });
  it.each(['constructor-inferred', 'assignment-inferred'] as const)(
    'retains a %s fact assigned to the same lexical binding',
    (source) => {
      const typeRef: TypeRef = {
        rawName: 'User',
        declaredAtScope: 'fn',
        bindingRange: at(8),
        lookupPosition: at(8),
        source,
      };
      const inner = scope('fn', 'module', {
        nameClaims: [{ name: 'helper', kind: 'binding', range: at(4), availableFrom: at(5) }],
        typeBindings: new Map([['helper', typeRef]]),
      });
      expect(lexical(inner, scope('module', null), 10).typeBinding).toBe(typeRef);
    },
  );
  it.each(['constructor-inferred', 'assignment-inferred'] as const)(
    'does not attach a later %s binder to an earlier binding during its initializer',
    (source) => {
      const typeRef: TypeRef = {
        rawName: 'LaterUser',
        declaredAtScope: 'producer',
        bindingRange: at(8),
        // Producer lookup happens before the later binder becomes active.
        lookupPosition: at(8),
        source,
      };
      const inner = scope('fn', 'module', {
        nameClaims: [
          { name: 'helper', kind: 'binding', range: at(4), availableFrom: at(5) },
          {
            name: 'helper',
            kind: 'binding',
            range: at(8),
            availableFrom: { startLine: 8, startCol: 20 },
          },
        ],
        typeBindings: new Map([['helper', typeRef]]),
      });
      expect(lexical(inner, scope('module', null), 8).typeBinding).toBeUndefined();
      expect(lexical(inner, scope('module', null), 10).typeBinding).toBe(typeRef);
    },
  );
  it('preserves the initializer lookup position while following an alias', () => {
    const inner = scope('fn', 'module', {
      nameClaims: [{ name: 'first', kind: 'binding', range: at(3) }],
      typeBindings: new Map([
        [
          'first',
          {
            rawName: 'User',
            declaredAtScope: 'module',
            lookupPosition: at(3),
            bindingRange: at(3),
            source: 'assignment-inferred',
          },
        ],
      ]),
    });
    const alias: TypeRef = {
      rawName: 'first',
      declaredAtScope: inner.id,
      lookupPosition: at(12),
      bindingRange: at(12),
      source: 'assignment-inferred',
    };
    expect(followChainPostFinalize(alias, inner.id, indexes(inner))).toEqual({
      rawName: 'User',
      declaredAtScope: 'module',
      lookupPosition: at(3),
      bindingRange: at(12),
      source: 'assignment-inferred',
    });
  });
  it('relaxes parent activation only after crossing a deferred function environment', () => {
    const outer = scope('module', null, {
      bindings: new Map([['helper', [{ ...binding, origin: 'local', declarationRange: at(10) }]]]),
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(10), availableFrom: at(11) }],
    });
    const inner = scope('fn', outer.id, { lookupPolicy: { deferParentActivation: true } });
    expect(lexical(inner, outer, 5).bindings).toHaveLength(1);
    expect(lexical(scope('block', outer.id, { kind: 'Block' }), outer, 5).status).toBe('blocked');
  });
  it('fails closed on a cyclic lexical parent chain', () => {
    const inner = scope('fn', 'fn');
    expect(lexical(inner, scope('module', null), 5).status).toBe('blocked');
  });
  it('keeps ADL ordinary lookup aligned with an ordered namespace augmentation', () => {
    const imported = { ...target, nodeId: 'using:helper' };
    const inner = scope('fn', 'module');
    const state = indexes(inner);
    (state.bindingAugmentations as Map<string, Map<string, readonly BindingRef[]>>).set(
      inner.id,
      new Map([
        [
          'helper',
          [{ def: imported, origin: 'import', declarationRange: at(4), availableFrom: at(5) }],
        ],
      ]),
    );
    expect(
      findCallableBindingsAndAdlBlocker(inner.id, 'helper', state, { position: at(3) }).callables,
    ).toEqual([target]);
    expect(
      findCallableBindingsAndAdlBlocker(inner.id, 'helper', state, { position: at(6) }),
    ).toEqual({ callables: [imported], nonCallableFound: false, blockScopeDeclFound: false });
  });
  it('does not reuse an enclosing function definition for a redirected assignment', () => {
    const enclosing = { startLine: 1, startCol: 0, endLine: 8, endCol: 20 };
    const outer = scope('module', null, {
      bindings: new Map([
        ['helper', [{ def: target, origin: 'local', declarationRange: enclosing }]],
      ]),
      nameClaims: [{ name: 'helper', kind: 'blocked', range: at(4) }],
    });
    const inner = scope('fn', outer.id, {
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(4), redirect: 'module' }],
    });
    expect(
      findCallableBindingInScope(inner.id, 'helper', indexes(inner, outer), { position: at(6) }),
    ).toBeUndefined();
  });
  it('retains a callable expression contained inside its assignment claim', () => {
    const inner = scope('fn', 'module', {
      bindings: new Map([
        [
          'helper',
          [{ def: target, origin: 'local', declarationRange: { ...at(4), startCol: 10 } }],
        ],
      ]),
      nameClaims: [{ name: 'helper', kind: 'binding', range: at(4) }],
    });
    expect(
      findCallableBindingInScope(inner.id, 'helper', indexes(inner), { position: at(6) }),
    ).toBe(target);
  });
  it('retains only explicit lexical self names in a skipped class environment', () => {
    const local: BindingRef = { ...binding, origin: 'local' };
    const klass = scope('class', 'module', {
      kind: 'Class',
      lookupPolicy: { skipFromChildren: true, visibleNamesFromChildren: ['Self'] },
      bindings: new Map([
        ['Self', [local]],
        ['helper', [local]],
      ]),
      nameClaims: [{ name: 'Self', kind: 'binding', range }],
    });
    const method = scope('method', klass.id);
    const outer = scope('module', null);
    const sources = {
      scopes: { getScope: (id: string) => [method, klass, outer].find((s) => s.id === id) },
    };
    expect(lookupLexicalName(method.id, 'Self', sources).bindings).toEqual([local]);
    expect(lookupLexicalName(method.id, 'helper', sources).status).toBe('absent');
  });
  it('does not recover a skipped class type binding while keeping the explicit receiver typed', () => {
    const fieldType: TypeRef = {
      rawName: 'User',
      declaredAtScope: 'class',
      source: 'constructor-inferred',
    };
    const selfType: TypeRef = {
      rawName: 'Container',
      declaredAtScope: 'class',
      source: 'parameter-annotation',
    };
    const klass = scope('class', null, {
      kind: 'Class',
      lookupPolicy: { skipFromChildren: true },
      typeBindings: new Map([['value', fieldType]]),
    });
    const method = scope('method', klass.id, {
      nameClaims: [{ name: 'self', kind: 'binding', range }],
      typeBindings: new Map([['self', selfType]]),
    });
    const state = indexes(method, klass);
    expect(findReceiverTypeBinding(method.id, 'value', state)).toBeUndefined();
    expect(findReceiverTypeBinding(method.id, 'self', state)).toBe(selfType);
  });
  it('keeps an owned but unbound receiver from borrowing an enclosing receiver type', () => {
    const outer = scope('module', null, {
      typeBindings: new Map([
        [
          'this',
          { rawName: 'Container', declaredAtScope: 'module', source: 'parameter-annotation' },
        ],
      ]),
    });
    const inner = scope('fn', outer.id, { nameClaims: [], ownsReceivers: new Set(['this']) });
    expect(findReceiverTypeBinding(inner.id, 'this', indexes(inner, outer))).toBeUndefined();
  });
});

describe('parameter takeovers in lexical lookup (#4483)', () => {
  const at = (line: number) => ({ startLine: line, startCol: 0, endLine: line, endCol: 20 });
  const parameter: TypeRef = {
    rawName: 'Address',
    declaredAtScope: 'fn',
    source: 'parameter-annotation',
    bindingRange: at(2),
  };
  const user: TypeRef = {
    rawName: 'User',
    declaredAtScope: 'fn',
    source: 'constructor-inferred',
    bindingRange: at(5),
  };
  // `def f(l: Address): ...` then `l = User()` on line 5.
  const takeover = { from: { startLine: 5, startCol: 20 }, declaration: at(5), type: user };
  const lookup = (inner: Scope, position?: ReturnType<typeof at>) => {
    const outer = scope('module', null);
    return lookupLexicalName(
      inner.id,
      'l',
      { scopes: { getScope: (id) => [inner, outer].find((s) => s.id === id) } },
      position === undefined ? {} : { position },
    );
  };
  const fn = (extra: Partial<Scope> = {}) =>
    scope('fn', 'module', {
      typeBindings: new Map([['l', parameter]]),
      typeBindingTakeovers: new Map([['l', [takeover]]]),
      ...extra,
    });

  it('reads the takeover only at positions inside it, in a scope without claims', () => {
    const inner = fn();
    expect(lookup(inner).typeBinding).toBe(parameter);
    expect(lookup(inner, at(4)).typeBinding).toBe(parameter);
    expect(lookup(inner, at(6)).typeBinding).toBe(user);
  });

  it('keeps the takeover when the assignment claim it came from is selected', () => {
    const local = (line: number): BindingRef => ({
      def: { nodeId: `fn:l@${line}`, filePath: 'caller.ts', type: 'Variable' },
      origin: 'local',
      declarationRange: at(line),
    });
    const claim = (line: number) => ({
      name: 'l',
      kind: 'binding' as const,
      range: at(line),
      availableFrom: { startLine: line, startCol: 20 },
    });
    const inner = fn({
      lookupPolicy: { nameClaimsComplete: true },
      bindings: new Map([['l', [local(2), local(5)]]]),
      nameClaims: [claim(2), claim(5)],
    });
    expect(lookup(inner, at(4)).typeBinding).toBe(parameter);
    expect(lookup(inner, at(6)).typeBinding).toBe(user);

    // A later untyped rebinding still drops the takeover's type.
    const rebound = fn({
      lookupPolicy: { nameClaimsComplete: true },
      bindings: new Map([['l', [local(2), local(5), local(8)]]]),
      nameClaims: [claim(2), claim(5), claim(8)],
    });
    expect(lookup(rebound, at(6)).typeBinding).toBe(user);
    expect(lookup(rebound, at(9)).typeBinding).toBeUndefined();
  });
  it('reads the scope fact once a deferred child has cleared the position', () => {
    // A closure body runs later, so its lookup drops the position when it
    // crosses into `fn`; the takeover must not be picked by the stale one.
    const outer = scope('module', null);
    const inner = fn();
    const closure = scope('closure', inner.id, { lookupPolicy: { deferParentActivation: true } });
    const all = [closure, inner, outer];
    const sources = { scopes: { getScope: (id: string) => all.find((s) => s.id === id) } };
    expect(lookupLexicalName(closure.id, 'l', sources, { position: at(6) }).typeBinding).toBe(
      parameter,
    );
    expect(
      lookupLexicalName(closure.id, 'l', sources, { position: at(6), preservePosition: true })
        .typeBinding,
    ).toBe(user);
  });
  it('lets an untyped takeover own the name over its span, hiding an enclosing fact', () => {
    // `$l = new GlobalCls();` at file level, then `function f(Address $l)` whose
    // later `$l` has no known type from line 5 to line 8.
    const global: TypeRef = {
      rawName: 'GlobalCls',
      declaredAtScope: 'module',
      source: 'constructor-inferred',
      bindingRange: at(1),
    };
    const untyped = { from: { startLine: 5, startCol: 20 }, until: at(8), declaration: at(5) };
    const withOuter = (extra: Partial<Scope> = {}) => {
      const outer = scope('module', null, { typeBindings: new Map([['l', global]]) });
      const inner = fn({ typeBindingTakeovers: new Map([['l', [untyped]]]), ...extra });
      const all = [inner, outer];
      return (position?: ReturnType<typeof at>) =>
        lookupLexicalName(
          inner.id,
          'l',
          { scopes: { getScope: (id) => all.find((s) => s.id === id) } },
          position === undefined ? {} : { position },
        );
    };
    const read = withOuter();
    expect(read(at(6))).toMatchObject({ status: 'blocked', scope: { id: 'fn' } });
    expect(read(at(6)).typeBinding).toBeUndefined();
    expect(read(at(4)).typeBinding).toBe(parameter);
    expect(read(at(9)).typeBinding).toBe(parameter);
    // Under complete claims an unclaimed fact is a write; an untyped write
    // declares nothing, so the lookup continues outward as before.
    const complete = withOuter({ lookupPolicy: { nameClaimsComplete: true } });
    expect(complete(at(6)).typeBinding).toBe(global);
  });
});
