/**
 * Unit tests for `narrowOverloadCandidates` — the shared overload-
 * narrowing utility used by `receiver-bound-calls.ts::pickOverload`
 * (explicit receiver member call) and
 * `free-call-fallback.ts::pickImplicitThisOverload` (implicit-`this`
 * free call).
 *
 * The utility is pure (data in / data out), so tests build synthetic
 * `SymbolDefinition` stubs — no fixtures, no pipeline.
 */

import { describe, it, expect } from 'vitest';
import type { Callsite, SymbolDefinition } from 'gitnexus-shared';
import { kotlinArityCompatibility } from '../../../src/core/ingestion/languages/kotlin/arity.js';
import {
  narrowOverloadCandidates,
  narrowOverloadCandidatesOrUnknown,
  narrowOverloads,
  suppressionReasonForOverload,
} from '../../../src/core/ingestion/scope-resolution/passes/overload-narrowing.js';

const mkDef = (overrides: Partial<SymbolDefinition> & { nodeId: string }): SymbolDefinition => ({
  nodeId: overrides.nodeId,
  filePath: overrides.filePath ?? 'x.cs',
  type: overrides.type ?? 'Method',
  ...overrides,
});

describe('Kotlin arity evidence', () => {
  const lowerBound = mkDef({ nodeId: 'partial', requiredParameterCount: 1 });
  it('leaves a missing maximum unresolved while retaining definite lower bounds and explicit varargs', () => {
    expect(kotlinArityCompatibility(lowerBound, { arity: 0 })).toBe('incompatible');
    expect(kotlinArityCompatibility(lowerBound, { arity: 3 })).toBe('unknown');
    expect(kotlinArityCompatibility({ ...lowerBound, parameterTypes: ['Int'] }, { arity: 3 })).toBe(
      'unknown',
    );
    expect(
      kotlinArityCompatibility(
        { ...lowerBound, variadicParameter: { index: 1, name: 'xs' } },
        { arity: 3 },
      ),
    ).toBe('compatible');
    expect(
      kotlinArityCompatibility({ ...lowerBound, parameterTypes: ['vararg'] }, { arity: 3 }),
    ).toBe('compatible');
  });

  it('keeps an unresolved tail after a vararg only when its argument slot is available', () => {
    const external = mkDef({
      nodeId: 'external',
      requiredParameterCount: 2,
      parameterNames: ['xs', 'label', 'done'],
      variadicParameter: { index: 0, name: 'xs', requiredAfter: ['label', 'done'] },
    });
    const callsite: Callsite = {
      arity: 3,
      hasTrailingLambda: true,
      namedArguments: ['label'],
      spreadArguments: { count: 1, firstPositional: 0 },
    };
    expect(kotlinArityCompatibility(external, callsite)).toBe('unknown');
    expect(kotlinArityCompatibility(external, { ...callsite, namedArguments: [] })).toBe(
      'incompatible',
    );
    expect(
      kotlinArityCompatibility(external, {
        ...callsite,
        arity: 4,
        namedArguments: ['label', 'done'],
      }),
    ).toBe('incompatible');
  });
});

describe('narrowOverloadCandidates — empty input', () => {
  it('returns empty output for empty overload list', () => {
    expect(narrowOverloadCandidates([], 1, ['int'])).toEqual([]);
    expect(narrowOverloadCandidates([], undefined, undefined)).toEqual([]);
  });
});

describe('pairwise conversion target preferences', () => {
  const candidates = ['A', 'B', 'C'].map((name) =>
    mkDef({ nodeId: name, parameterCount: 1, parameterTypes: [name] }),
  );
  const narrow = (order: string[], definitions = candidates) => {
    const conversionRankFn = Object.assign(() => 1, {
      compareConversionTargets(left: string, right: string) {
        if (order.includes(left + right)) return -1;
        return order.includes(right + left) ? 1 : 0;
      },
    });
    return narrowOverloadCandidates(definitions, 1, ['Input'], { conversionRankFn }).map(
      (d) => d.nodeId,
    );
  };

  it('drops a dominated alternative from an otherwise ambiguous set', () => {
    expect(narrow(['AB'])).toEqual(['A', 'C']);
    expect(narrow(['AB'], [...candidates].reverse())).toEqual(['C', 'A']);
    expect(narrow(['AB', 'AC'])).toEqual(['A']);
  });

  it('requires a sole survivor to beat every rival, even with non-transitive preferences', () => {
    expect(narrow(['AB', 'BC'])).toHaveLength(3);
    expect(narrow(['AB', 'BC', 'CA'])).toHaveLength(3);
  });
});

describe('the best of many ranked overloads', () => {
  const ranks: Record<string, number> = { Exact: 0, Near: 1, Far: 2 };
  const conversionRankFn = (_argument: string, parameter: string) => ranks[parameter];
  const overload = (...parameterTypes: string[]) =>
    mkDef({ nodeId: parameterTypes.join(), parameterCount: 2, parameterTypes });
  const narrow = (...definitions: SymbolDefinition[]) =>
    narrowOverloadCandidates(definitions, 2, ['A', 'B'], { conversionRankFn }).map(
      (def) => def.nodeId,
    );
  const best = overload('Exact', 'Near');
  const others = [
    overload('Near', 'Near'),
    overload('Exact', 'Far'),
    overload('Far', 'Near'),
    overload('Far', 'Far'),
  ];

  it('is found at every position', () => {
    for (let i = 0; i <= others.length; i++)
      expect(narrow(...others.slice(0, i), best, ...others.slice(i))).toEqual(['Exact,Near']);
  });

  it('does not exist if another overload is better for one argument', () => {
    const rival = overload('Near', 'Exact');
    expect(narrow(rival, ...others, best)).toEqual(['Near,Exact', 'Exact,Near']);
    expect(narrow(best, ...others, rival)).toEqual(['Exact,Near', 'Near,Exact']);
  });
});

describe('narrowOverloadCandidates — definitive block declaration conversions', () => {
  const prototype = mkDef({
    nodeId: 'record:int',
    type: 'Function',
    parameterCount: 1,
    requiredParameterCount: 1,
    parameterTypes: ['int'],
  });
  const conversionRankFn = (argument: string, parameter: string) =>
    argument === parameter ? 0 : Number.POSITIVE_INFINITY;

  it('does not resolve a single arity match with an unproven conversion', () => {
    const unresolved = { ...prototype, parameterTypes: ['Opaque'] };
    const rank = Object.assign(() => undefined, { unknownArgumentsAreOpaque: true });
    const extra = { ...prototype, parameterCount: 2, requiredParameterCount: 2 };
    for (const overloads of [[unresolved], [extra, unresolved]]) {
      const hooks = { conversionRankFn: rank };
      const result = narrowOverloads(overloads, 1, ['Input'], hooks);
      expect(result).toEqual({ candidates: [unresolved], unresolved: true });
      expect(narrowOverloadCandidatesOrUnknown(overloads, 1, ['Input'], hooks)).toBeUndefined();
      expect(suppressionReasonForOverload(result.candidates, 1, result)).toBe('overload-unknown');
    }
  });

  it.each(['int', 'short'])('keeps a missing argument unresolved after matching %s', (known) => {
    const rank = Object.assign((arg: string, param: string) => (arg === param ? 0 : 1), {
      unknownArgumentsAreOpaque: true,
      ranksDeclaredParameterTypes: true,
    });
    const candidate = {
      ...prototype,
      parameterCount: 2,
      requiredParameterCount: 2,
      parameterTypes: ['int', 'Text'],
    };
    const hooks = { conversionRankFn: rank };
    const args = [known, ''];
    expect(narrowOverloads([candidate], 2, args, hooks)).toEqual({
      candidates: [candidate],
      unresolved: true,
    });
    expect(narrowOverloadCandidatesOrUnknown([candidate], 2, args, hooks)).toBeUndefined();
    expect(narrowOverloadCandidatesOrUnknown([candidate], 2, [known, 'Text'], hooks)).toEqual([
      candidate,
    ]);
    expect(narrowOverloadCandidatesOrUnknown([candidate], 2, args)).toEqual([candidate]);
  });

  it('drops every incompatible overload even when another argument is opaque', () => {
    const rank = Object.assign((a: string, b: string) => conversionRankFn(a, b), {
      unknownArgumentsAreOpaque: true,
    });
    const defs = ['A', 'B'].map((type) => ({
      ...prototype,
      nodeId: type,
      parameterCount: 2,
      requiredParameterCount: 2,
      parameterTypes: ['int', type],
    }));
    expect(narrowOverloadCandidates(defs, 2, ['Event', ''], { conversionRankFn: rank })).toEqual(
      [],
    );
    expect(narrowOverloadCandidates(defs, 2, ['int', ''], { conversionRankFn: rank })).toEqual(
      defs,
    );
  });

  it('does not select a sole survivor with a divergent opaque argument', () => {
    const rank = Object.assign((a: string, b: string) => conversionRankFn(a, b), {
      unknownArgumentsAreOpaque: true,
    });
    const possible = {
      ...prototype,
      parameterCount: 2,
      requiredParameterCount: 2,
      parameterTypes: ['int', 'A'],
    };
    const rejected = { ...possible, nodeId: 'other', parameterTypes: ['Event', 'B'] };
    const hooks = { conversionRankFn: rank };
    for (const defs of [
      [possible, rejected],
      [rejected, possible],
    ]) {
      expect(narrowOverloadCandidates(defs, 2, ['int', ''], hooks)).toEqual([possible]);
      expect(narrowOverloadCandidatesOrUnknown(defs, 2, ['int', ''], hooks)).toBeUndefined();
      expect(narrowOverloadCandidatesOrUnknown(defs, 2, ['int', 'A'], hooks)).toEqual([possible]);
    }
  });

  it('keeps only the unresolved survivor when a known argument rules out the other conversion', () => {
    const possible = { ...prototype, nodeId: 'opaque', parameterTypes: ['Opaque'] };
    const rank = Object.assign(
      (_arg: string, param: string) => (param === 'int' ? Infinity : undefined),
      { unknownArgumentsAreOpaque: true },
    );
    for (const defs of [
      [possible, prototype],
      [prototype, possible],
    ]) {
      const hooks = { conversionRankFn: rank };
      expect(narrowOverloadCandidates(defs, 1, ['Input'], hooks)).toEqual([possible]);
      expect(narrowOverloadCandidatesOrUnknown(defs, 1, ['Input'], hooks)).toBeUndefined();
    }
  });

  it('reports opaque competing slots as unknown and keeps proved ties distinct', () => {
    const rank = Object.assign(() => undefined, { unknownArgumentsAreOpaque: true });
    const other = { ...prototype, nodeId: 'record:long', parameterTypes: ['long'] };
    const ctx = { conversionRankFn: rank, argumentTypes: [''] };
    expect(suppressionReasonForOverload([prototype, other], 1, ctx)).toBe('overload-unknown');
    expect(suppressionReasonForOverload([{ ...prototype, parameterTypes: [] }], 1, ctx)).toBe(
      'overload-unknown',
    );
    expect(
      suppressionReasonForOverload([prototype, { ...other, parameterTypes: ['int'] }], 1, ctx),
    ).toBe('overload-ambiguous-normalization');
    expect(
      suppressionReasonForOverload([prototype, other], 1, { ...ctx, argumentTypes: ['short'] }),
    ).toBe('conversion-rank-tied');
  });

  it.each([Number.NaN, undefined])(
    'keeps an unresolved conversion (%s) without selecting it',
    (unknown) => {
      const rank = Object.assign(
        (_arg: string, param: string) => (param === 'T' ? unknown : Number.POSITIVE_INFINITY),
        { unknownArgumentsAreOpaque: true },
      );
      const possible = {
        ...prototype,
        parameterCount: 2,
        requiredParameterCount: 2,
        parameterTypes: ['T', 'A'],
      };
      const rejected = { ...possible, nodeId: 'other', parameterTypes: ['int', 'B'] };
      const defs = [possible, rejected];
      const hooks = { conversionRankFn: rank };
      expect(narrowOverloadCandidates(defs, 2, ['Input', ''], hooks)).toEqual([possible]);
      expect(narrowOverloadCandidatesOrUnknown(defs, 2, ['Input', ''], hooks)).toBeUndefined();
    },
  );

  it('keeps a missing formal unresolved after eliminating incompatible overloads', () => {
    const rank = Object.assign((a: string, b: string) => conversionRankFn(a, b), {
      unknownArgumentsAreOpaque: true,
    });
    const rejected = {
      ...prototype,
      parameterCount: 2,
      requiredParameterCount: 2,
      parameterTypes: ['int', 'B'],
    };
    for (const parameterTypes of [undefined, ['Input'], ['Input', ''], ['', 'A']]) {
      const possible = { ...rejected, nodeId: 'possible', parameterTypes };
      const defs = [possible, rejected];
      const hooks = { conversionRankFn: rank };
      expect(narrowOverloadCandidates(defs, 2, ['Input', ''], hooks)).toEqual([possible]);
      expect(narrowOverloadCandidatesOrUnknown(defs, 2, ['Input', ''], hooks)).toBeUndefined();
    }
  });

  it('keeps a truncated formal list unresolved even for a sole arity match', () => {
    const rank = Object.assign((a: string, b: string) => conversionRankFn(a, b), {
      unknownArgumentsAreOpaque: true,
    });
    const partial = {
      ...prototype,
      nodeId: 'partial',
      parameterCount: 2,
      requiredParameterCount: 2,
    };
    const hooks = { conversionRankFn: rank };
    const args = ['int', 'Text'];
    for (const defs of [[partial], [prototype, partial]]) {
      expect(narrowOverloads(defs, 2, args, hooks)).toEqual({
        candidates: [partial],
        unresolved: true,
      });
      expect(narrowOverloadCandidatesOrUnknown(defs, 2, args, hooks)).toBeUndefined();
    }
    const complete = { ...partial, parameterTypes: args };
    expect(narrowOverloadCandidatesOrUnknown([prototype, complete], 2, args, hooks)).toEqual([
      complete,
    ]);
  });

  it('rejects a known incompatible local prototype only when requested', () => {
    expect(narrowOverloadCandidates([prototype], 1, ['Event'], { conversionRankFn })).toEqual([
      prototype,
    ]);
    expect(
      narrowOverloadCandidates([prototype], 1, ['Event'], {
        conversionRankFn,
        incompatibleConversionsAreFinal: true,
      }),
    ).toEqual([]);
  });

  it('preserves candidates when argument or parameter metadata is unknown', () => {
    const unknown = { ...prototype, parameterTypes: undefined };
    const hooks = { conversionRankFn, incompatibleConversionsAreFinal: true };
    expect(narrowOverloadCandidates([prototype], 1, [''], hooks)).toEqual([prototype]);
    expect(narrowOverloadCandidates([unknown], 1, ['Event'], hooks)).toEqual([unknown]);
  });
});

describe('narrowOverloadCandidates — arity filtering', () => {
  const add1 = mkDef({ nodeId: 'add:1', parameterCount: 1, requiredParameterCount: 1 });
  const add2 = mkDef({ nodeId: 'add:2', parameterCount: 2, requiredParameterCount: 2 });
  const add3 = mkDef({ nodeId: 'add:3', parameterCount: 3, requiredParameterCount: 3 });

  it('passes all overloads through when argCount is undefined', () => {
    const result = narrowOverloadCandidates([add1, add2, add3], undefined, undefined);
    expect(result.map((d) => d.nodeId)).toEqual(['add:1', 'add:2', 'add:3']);
  });

  it('filters out overloads whose max is below argCount (non-variadic)', () => {
    const result = narrowOverloadCandidates([add1, add2, add3], 2, undefined);
    expect(result.map((d) => d.nodeId)).toEqual(['add:2']);
  });

  it('filters out overloads whose required-count exceeds argCount', () => {
    const result = narrowOverloadCandidates([add1, add2, add3], 1, undefined);
    expect(result.map((d) => d.nodeId)).toEqual(['add:1']);
  });

  it('selects the same-file Kotlin overload whose required named parameters bind', () => {
    const common = {
      filePath: 'Overloads.kt',
      type: 'Function' as const,
      requiredParameterCount: 1,
    };
    const ordinary = mkDef({
      ...common,
      nodeId: 'choose-fixed',
      parameterCount: 1,
      parameterNames: ['value'],
    });
    const variadic = mkDef({
      ...common,
      nodeId: 'choose-vararg',
      parameterNames: ['xs', 'label'],
      parameterTypes: ['Int', 'String', 'vararg'],
      variadicParameter: { index: 0, name: 'xs', requiredAfter: ['label'] },
    });
    const both = [variadic, ordinary];
    const selected = (arity: number, namedArguments?: string[]) =>
      narrowOverloadCandidates(both, arity, undefined, {
        providerArity: (def) => kotlinArityCompatibility(def, { arity, namedArguments }),
      });
    expect(selected(1)).toEqual([ordinary]);
    expect(selected(1, ['label'])).toEqual([variadic]);
    expect(selected(1, ['value'])).toEqual([ordinary]);
    expect(selected(1, ['other'])).toEqual([]);
    expect(selected(2, ['label'])).toEqual([variadic]);
    expect(selected(2)).toEqual([]);
  });

  it('does not restore a provider-rejected candidate with unknown count bounds', () => {
    const unknown = mkDef({ nodeId: 'unknown', parameterNames: ['value'] });
    const fixed = mkDef({
      nodeId: 'fixed',
      parameterCount: 1,
      requiredParameterCount: 1,
    });
    const result = narrowOverloadCandidates([unknown, fixed], 2, undefined, {
      providerArity: (def) => (def === unknown ? 'incompatible' : 'unknown'),
    });
    expect(result).toEqual([]);
  });

  it('accepts argCount above max when `params` variadic marker is present', () => {
    const writeLine = mkDef({
      nodeId: 'wl:1',
      parameterCount: 2,
      requiredParameterCount: 1,
      parameterTypes: ['string', 'params object[]'],
    });
    const result = narrowOverloadCandidates([writeLine], 5, undefined);
    expect(result.map((d) => d.nodeId)).toEqual(['wl:1']);
  });

  it('accepts argCount above max when bare `params` marker is present', () => {
    const variadic = mkDef({
      nodeId: 'v:1',
      parameterCount: 1,
      requiredParameterCount: 0,
      parameterTypes: ['params'],
    });
    const result = narrowOverloadCandidates([variadic], 4, undefined);
    expect(result.map((d) => d.nodeId)).toEqual(['v:1']);
  });

  it('returns empty when arity filter empties the set AND every candidate had definite bounds', () => {
    // argCount=5 doesn't match any overload (none variadic, all have max < 5).
    // Post-commit af9af4a9 (PR #1497 / U1): the empty result is now authoritative
    // because every rejected candidate had defined `parameterCount` /
    // `requiredParameterCount`. The old "always fall back to full list" rescue
    // was deliberately removed so resolvers actually drop calls that are
    // definitively arity-incompatible (e.g., PHP `f(int $req, ...$rest)`
    // called with zero args).
    const result = narrowOverloadCandidates([add1, add2, add3], 5, undefined);
    expect(result.map((d) => d.nodeId)).toEqual([]);
  });

  // Provider-specific applicability can reject an unknown-bounds candidate,
  // making the conservative fallback reachable. Such a rejection is final.
});

describe('narrowOverloadCandidates — type narrowing', () => {
  const byInt = mkDef({
    nodeId: 'm:int',
    parameterCount: 1,
    requiredParameterCount: 1,
    parameterTypes: ['int'],
  });
  const byString = mkDef({
    nodeId: 'm:string',
    parameterCount: 1,
    requiredParameterCount: 1,
    parameterTypes: ['string'],
  });

  it('picks the overload whose parameterTypes[i] equals argTypes[i]', () => {
    const result = narrowOverloadCandidates([byInt, byString], 1, ['string']);
    expect(result.map((d) => d.nodeId)).toEqual(['m:string']);
  });

  it('treats empty-string argTypes slot as "unknown" and matches every candidate', () => {
    const result = narrowOverloadCandidates([byInt, byString], 1, ['']);
    // Both candidates survive because "" is an unknown slot.
    expect(result.map((d) => d.nodeId).sort()).toEqual(['m:int', 'm:string']);
  });

  it('distinguishes unresolved survivors from a proven conversion tie', () => {
    const candidates = [byInt, byString];
    const rank = (scores: readonly number[]) =>
      narrowOverloadCandidatesOrUnknown(candidates, 1, ['input'], {
        conversionRankFn: (_, param) => scores[param === 'int' ? 0 : 1],
      });
    expect(rank([Number.NaN, Number.NaN])).toBeUndefined();
    expect(rank([2, Number.NaN])).toBeUndefined();
    expect(rank([Infinity, Number.NaN])).toBeUndefined();
    expect(rank([2, 2])).toEqual(candidates);
  });

  it('retains an unresolved candidate without authorizing a selection', () => {
    const hooks = {
      conversionRankFn: (_: string, param: string) => (param === 'int' ? Infinity : Number.NaN),
    };
    for (const defs of [[byString], [byInt, byString], [byString, byInt]]) {
      expect(narrowOverloadCandidates(defs, 1, ['input'], hooks)).toEqual([byString]);
      expect(narrowOverloadCandidatesOrUnknown(defs, 1, ['input'], hooks)).toBeUndefined();
    }
  });

  it('retains an unknown parameter slot alongside an exact typed match', () => {
    const unknown = { ...byInt, nodeId: 'm:unknown', parameterTypes: [''] };
    const result = narrowOverloadCandidates([byInt, unknown, byString], 1, ['int']);
    expect(result.map((d) => d.nodeId)).toEqual(['m:int', 'm:unknown']);
  });

  it.each([Infinity, 1])('keeps a missing parameter unresolved with hook rank %s', (rank) => {
    const partial = { ...byInt, parameterTypes: [''] };
    const hooks = { conversionRankFn: () => rank };
    expect(narrowOverloadCandidates([partial], 1, ['int'], hooks)).toEqual([partial]);
    expect(narrowOverloadCandidatesOrUnknown([partial], 1, ['int'], hooks)).toBeUndefined();
    expect(narrowOverloadCandidatesOrUnknown([byInt], 1, ['int'], hooks)).toEqual([byInt]);
  });

  it('tracks opaque conversions per survivor through constraint filtering', () => {
    const ranked = { ...byInt, templateConstraints: { enabled: false } };
    const opaque = { ...ranked, nodeId: 'm:opaque', parameterTypes: ['T'] };
    const conversionRankFn = Object.assign(
      (_: string, parameter: string) => (parameter === 'T' ? undefined : 1),
      { unknownArgumentsAreOpaque: true },
    );
    for (const defs of [
      [ranked, opaque],
      [opaque, ranked],
    ]) {
      const hooks = {
        conversionRankFn,
        constraintCompatibility: (_: unknown, def: SymbolDefinition) =>
          def === ranked ? ('incompatible' as const) : ('compatible' as const),
      };
      expect(narrowOverloadCandidates(defs, 1, ['input'], hooks)).toEqual([opaque]);
      expect(narrowOverloadCandidatesOrUnknown(defs, 1, ['input'], hooks)).toBeUndefined();
      expect(
        narrowOverloadCandidatesOrUnknown(defs, 1, ['input'], {
          conversionRankFn,
          constraintCompatibility: (_, def) => (def === opaque ? 'incompatible' : 'compatible'),
        }),
      ).toEqual([ranked]);
    }
  });

  it('keeps an unresolved known slot when constraints leave only the partial candidate', () => {
    const ranked = mkDef({
      nodeId: 'm:ranked',
      parameterCount: 2,
      requiredParameterCount: 2,
      parameterTypes: ['long', 'long'],
      templateConstraints: { enabled: false },
    });
    const partial = { ...ranked, nodeId: 'm:partial', parameterTypes: ['', 'T'] };
    const args = ['int', 'int'];
    const hooks = {
      conversionRankFn: (_: string, parameter: string) => {
        if (!parameter) return Infinity;
        return parameter === 'T' ? Number.NaN : 1;
      },
      constraintCompatibility: (_: unknown, def: SymbolDefinition) =>
        def === ranked ? ('incompatible' as const) : ('compatible' as const),
    };
    for (const defs of [[ranked, partial], [partial, ranked], [partial]]) {
      expect(narrowOverloadCandidates(defs, 2, args, hooks)).toEqual([partial]);
      expect(narrowOverloadCandidatesOrUnknown(defs, 2, args, hooks)).toBeUndefined();
    }
    expect(
      narrowOverloadCandidatesOrUnknown([partial, ranked], 2, args, {
        ...hooks,
        constraintCompatibility: (_, def) => (def === partial ? 'incompatible' : 'compatible'),
      }),
    ).toEqual([ranked]);
  });

  it('does not let an unknown parameter slot hide a viable conversion overload', () => {
    const unknown = { ...byInt, nodeId: 'm:unknown', parameterTypes: [''] };
    const byLong = { ...byInt, nodeId: 'm:long', parameterTypes: ['long'] };
    const result = narrowOverloadCandidates([unknown, byLong], 1, ['int'], {
      conversionRankFn: (argument, parameter) =>
        argument === parameter ? 0 : argument === 'int' && parameter === 'long' ? 1 : Infinity,
    });
    expect(result.map((d) => d.nodeId)).toEqual(['m:unknown', 'm:long']);
  });

  it('keeps exact known-slot requirements when an exact overload exists', () => {
    const exact = mkDef({
      nodeId: 'm:exact',
      parameterCount: 2,
      requiredParameterCount: 2,
      parameterTypes: ['int', 'long'],
    });
    const partial = { ...exact, nodeId: 'm:partial', parameterTypes: ['', 'double'] };
    const result = narrowOverloadCandidates([exact, partial], 2, ['int', 'long'], {
      conversionRankFn: (argument, parameter) =>
        argument === parameter ? 0 : argument === 'long' && parameter === 'double' ? 1 : Infinity,
    });
    expect(result.map((d) => d.nodeId)).toEqual(['m:exact']);
  });

  it.each([
    { parameterTypes: ['', 'bool'], expected: ['m:exact', 'm:partial'] },
    { parameterTypes: ['', 'string'], expected: ['m:exact'] },
    { parameterTypes: ['string', ''], expected: ['m:exact'] },
  ])(
    'keeps positional unknown slots without ignoring known mismatches: $parameterTypes',
    ({ parameterTypes, expected }) => {
      const exact = mkDef({
        nodeId: 'm:exact',
        parameterCount: 2,
        requiredParameterCount: 2,
        parameterTypes: ['int', 'bool'],
      });
      const partial = { ...exact, nodeId: 'm:partial', parameterTypes };
      const result = narrowOverloadCandidates([exact, partial], 2, ['int', 'bool']);
      expect(result.map((d) => d.nodeId)).toEqual(expected);
    },
  );

  it('falls through to arity-filtered candidates when type filter matches nothing', () => {
    const result = narrowOverloadCandidates([byInt, byString], 1, ['bool']);
    // Type mismatch against both — falls back to arity candidates.
    expect(result.map((d) => d.nodeId).sort()).toEqual(['m:int', 'm:string']);
  });

  it('skips the type filter entirely when argTypes is undefined', () => {
    const result = narrowOverloadCandidates([byInt, byString], 1, undefined);
    expect(result.map((d) => d.nodeId).sort()).toEqual(['m:int', 'm:string']);
  });

  it('skips the type filter entirely when argTypes is empty', () => {
    const result = narrowOverloadCandidates([byInt, byString], 1, []);
    expect(result.map((d) => d.nodeId).sort()).toEqual(['m:int', 'm:string']);
  });

  it('disqualifies an overload with missing parameterTypes under type filter', () => {
    const noTypes = mkDef({
      nodeId: 'm:notypes',
      parameterCount: 1,
      requiredParameterCount: 1,
    });
    const result = narrowOverloadCandidates([byInt, noTypes], 1, ['int']);
    expect(result.map((d) => d.nodeId)).toEqual(['m:int']);
  });
});

describe('narrowOverloadCandidates — constraint filter monotonicity (issue #1579)', () => {
  // Language-agnostic contract: when `constraintCompatibility` returns
  // 'unknown' for every candidate, the filter must keep every candidate.
  // Adding a predicate to the registry can only narrow correctly, never
  // produce a wrong edge — this guarantees the worst-case behavior is
  // today's "degrade not lie" suppression, not a regression.
  const a = mkDef({
    nodeId: 'a',
    parameterCount: 1,
    requiredParameterCount: 1,
    parameterTypes: ['T'],
    templateConstraints: { dummy: true },
  });
  const b = mkDef({
    nodeId: 'b',
    parameterCount: 1,
    requiredParameterCount: 1,
    parameterTypes: ['T'],
    templateConstraints: { dummy: true },
  });

  it('keeps every candidate when constraintCompatibility returns unknown for all', () => {
    const result = narrowOverloadCandidates([a, b], 1, ['int'], {
      constraintCompatibility: () => 'unknown',
    });
    expect(result.map((d) => d.nodeId).sort()).toEqual(['a', 'b']);
  });

  it('drops only candidates the hook explicitly marks incompatible', () => {
    const result = narrowOverloadCandidates([a, b], 1, ['int'], {
      constraintCompatibility: (_callsite, def) =>
        def.nodeId === 'a' ? 'incompatible' : 'compatible',
    });
    expect(result.map((d) => d.nodeId)).toEqual(['b']);
  });

  it('skips the constraint filter when hookCtx is omitted (pre-#1579 behavior preserved)', () => {
    const result = narrowOverloadCandidates([a, b], 1, ['int']);
    expect(result.map((d) => d.nodeId).sort()).toEqual(['a', 'b']);
  });

  it('skips the constraint filter for candidates without templateConstraints', () => {
    const plain = mkDef({
      nodeId: 'plain',
      parameterCount: 1,
      requiredParameterCount: 1,
      parameterTypes: ['T'],
    });
    // Even though the hook would return 'incompatible' for everything, the
    // candidate has no templateConstraints so the filter doesn't consult it.
    const result = narrowOverloadCandidates([plain], 1, ['int'], {
      constraintCompatibility: () => 'incompatible',
    });
    expect(result.map((d) => d.nodeId)).toEqual(['plain']);
  });
});
