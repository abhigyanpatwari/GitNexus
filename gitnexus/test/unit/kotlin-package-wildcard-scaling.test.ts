import type { BindingRef, ParsedFile, Scope, SymbolDefinition } from 'gitnexus-shared';
import { describe, expect, it, vi } from 'vitest';
import type { ScopeResolutionIndexes } from '../../src/core/ingestion/model/scope-resolution-indexes.js';
import { setKotlinPackageFunctions } from '../../src/core/ingestion/languages/kotlin/capture-side-channel.js';
import { setKotlinPackageFact } from '../../src/core/ingestion/languages/kotlin/package-facts.js';
import { applicableFunctionFallback } from '../../src/core/ingestion/scope-resolution/passes/free-call-fallback.js';
import { populateKotlinPackageSiblings } from '../../src/core/ingestion/languages/kotlin/package-siblings.js';

interface Target {
  id: string;
  names: string[];
}

interface Caller {
  id: string;
  targets: string[];
  calls: string[];
}

const fileOf = (id: string) => `src/main/kotlin/${id}/Package.kt`;

function indexTarget(target: Target): Map<string, BindingRef[]> {
  const filePath = fileOf(target.id);
  setKotlinPackageFact(filePath, { status: 'known', packageName: target.id });
  setKotlinPackageFunctions(
    filePath,
    Object.fromEntries(target.names.map((_, line) => [`${line}:0`, 'public'] as const)),
  );
  const bindings = new Map<string, BindingRef[]>();
  target.names.forEach((name, line) => {
    const def = {
      type: 'Function',
      filePath,
      qualifiedName: name,
      nodeId: `${target.id}/${name}/${line}`,
      nameRange: { startLine: line, startCol: 0, endLine: line, endCol: name.length },
    } as SymbolDefinition;
    const refs = bindings.get(name) ?? [];
    refs.push({ def, origin: 'local' });
    bindings.set(name, refs);
  });
  return bindings;
}

function importer(caller: Caller): ParsedFile {
  const filePath = fileOf(caller.id);
  setKotlinPackageFact(filePath, { status: 'known', packageName: caller.id });
  return {
    filePath,
    moduleScope: caller.id,
    scopes: [
      {
        kind: 'Module',
        id: caller.id,
        bindings: new Map(),
        typeBindings: new Map(),
        ownedDefs: [],
      },
    ],
    parsedImports: caller.targets.map((target) => ({ kind: 'wildcard', targetRaw: `${target}.*` })),
    referenceSites: caller.calls.map((name) => ({ kind: 'call', callForm: 'free', name })),
  } as unknown as ParsedFile;
}

function resolve(
  targets: Target[],
  callers: Caller[],
  augmented = new Map<string, Map<string, BindingRef[]>>(),
) {
  const bindings = new Map(targets.map((target) => [target.id, indexTarget(target)]));
  const files = callers.map(importer);
  const edges = new Map(
    callers.map((caller) => [
      caller.id,
      caller.targets.map((target) => ({
        kind: 'wildcard-expanded',
        targetFile: fileOf(target),
        targetModuleScope: target,
      })),
    ]),
  );
  const indexes = {
    bindingAugmentations: augmented,
    bindings,
    imports: { edgesAt: (scope: string) => edges.get(scope) },
  };
  const fileContents = new Map(files.map((file) => [file.filePath, '']));
  let lookups = 0;
  const get = Map.prototype.get;
  const spy = vi.spyOn(Map.prototype, 'get').mockImplementation(function (
    this: Map<unknown, unknown>,
    key: unknown,
  ) {
    if (typeof key === 'string' && key.startsWith('lookup')) lookups++;
    return get.call(this, key);
  });
  try {
    populateKotlinPackageSiblings(files, indexes as unknown as ScopeResolutionIndexes, {
      fileContents,
    });
  } finally {
    spy.mockRestore();
  }
  return { augmented, lookups };
}

function workloadSize(targets: Target[], callers: Caller[]) {
  return (
    targets.reduce((total, target) => total + target.names.length, 0) +
    callers.reduce((total, caller) => total + caller.targets.length + caller.calls.length, 0)
  );
}

function names(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => prefix + index);
}

/** Each caller imports a different half of its own side's targets. Their
 * declarations are requested only on the opposite side. Shared helpers make the
 * import graph connected, while the expected bindings still come only from them. */
function sparsePackages(
  size: number,
  sharedHelpers: number,
  helperNames: number,
  requestersPerName: number,
) {
  const targets: Target[] = [];
  const callers: Caller[] = [];
  const helpers = names('shared', sharedHelpers);
  for (const id of helpers) targets.push({ id, names: names(`lookup${id}_`, helperNames) });
  for (const side of [0, 1]) {
    const sideTargets = names(`target${side}_`, size);
    for (const id of sideTargets) targets.push({ id, names: names(`lookup${1 - side}_`, size) });
    for (let index = 0; index < size; index++) {
      const visible = Array.from(
        { length: size / 2 },
        (_, offset) => sideTargets[(index + offset) % size],
      );
      const helperCalls =
        index < 4 ? helpers.flatMap((id) => names(`lookup${id}_`, helperNames)) : [];
      callers.push({
        id: `call${side}_${index}`,
        calls: [
          ...Array.from(
            { length: requestersPerName },
            (_, offset) => `lookup${side}_${(index + offset) % size}`,
          ),
          ...helperCalls,
        ],
        targets: [...visible, ...helpers],
      });
    }
  }
  return { targets, callers };
}

/** Different bit patterns select different overlapping subsets of targets and
 * names, including many sets that share neither a prefix nor a spelling. */
function overlaps(left: number, right: number): boolean {
  let bits = left & right;
  let odd = false;
  while (bits) {
    bits &= bits - 1;
    odd = !odd;
  }
  return odd;
}

describe('Kotlin package-star request scaling', () => {
  it('does not offer a requested name from a package the caller did not import', () => {
    const { augmented } = resolve(
      [
        { id: 'alpha', names: ['lookupAlpha'] },
        { id: 'beta', names: ['lookupBeta'] },
      ],
      [
        { id: 'callerA', targets: ['alpha'], calls: ['lookupBeta'] },
        { id: 'callerB', targets: ['beta'], calls: ['lookupAlpha'] },
      ],
    );
    expect(augmented.size).toBe(0);
  });

  it('appends imported functions to the existing same-package bindings', () => {
    const sibling = indexTarget({ id: 'sibling', names: ['lookupLocal'] }).get('lookupLocal')![0];
    const local: BindingRef[] = [{ def: sibling.def, origin: 'namespace' }];
    const existing = new Map([['lookupLocal', local]]);
    const { augmented } = resolve(
      [{ id: 'imported', names: ['lookupLocal', 'lookupRemote'] }],
      [{ id: 'caller', targets: ['imported'], calls: ['lookupLocal', 'lookupRemote'] }],
      new Map([['caller', existing]]),
    );
    expect(augmented.get('caller')).toBe(existing);
    expect(existing.get('lookupLocal')).toBe(local);
    expect(existing.get('lookupRemote')?.map(({ def, origin }) => [def.nodeId, origin])).toEqual([
      ['imported/lookupRemote/1', 'wildcard'],
    ]);
  });

  it('preserves import order and overloads when callers share the same set of targets', () => {
    const targets = ['alpha', 'beta'].map((id) => ({ id, names: ['lookupName', 'lookupName'] }));
    const callers = [
      { id: 'forward', targets: ['alpha', 'beta', 'alpha'], calls: ['lookupName'] },
      { id: 'reverse', targets: ['beta', 'alpha'], calls: ['lookupName'] },
    ];
    const { augmented } = resolve(targets, callers);
    for (const caller of callers) {
      const expected = [...new Set(caller.targets)].flatMap((id) => [
        `${id}/lookupName/0`,
        `${id}/lookupName/1`,
      ]);
      expect(
        augmented
          .get(caller.id)
          ?.get('lookupName')
          ?.map(({ def }) => def.nodeId),
      ).toEqual(expected);
    }
  });

  it('preserves two common function spellings without searching unrelated packages per caller', () => {
    const count = 32;
    const targets: Target[] = [];
    const callers: Caller[] = [];
    const ids = Array.from({ length: count }, (_, i) => i);
    for (const family of [0, 1, 2]) {
      for (const id of ids) {
        const localNames = ids
          .filter((n) => id === n || overlaps(id, n))
          .map((n) => `lookup${family}_${n}`);
        const commonName = id % 2 === 0 ? 'lookupExecute' : 'lookupFlush';
        targets.push({ id: `lib${family}_${id}`, names: [...localNames, commonName] });
        const targetsOfCaller = [0, 1, 2]
          .filter((other) => other !== family)
          .flatMap((other) =>
            ids.filter((n) => overlaps(id + 1, n)).map((n) => `lib${other}_${n}`),
          );
        if (id % 2) targetsOfCaller.reverse();
        callers.push({
          id: `caller${family}_${id}`,
          targets: targetsOfCaller,
          calls: [...localNames, 'lookupFlush', 'lookupExecute'],
        });
      }
    }
    const { augmented, lookups } = resolve(targets, callers);
    const declarations = new Map(targets.map((target) => [target.id, target.names]));
    for (const caller of callers) {
      const expected = new Map<string, string[]>();
      for (const id of caller.targets) {
        const declared = declarations.get(id)!;
        const name = declared[declared.length - 1];
        const refs = expected.get(name) ?? [];
        refs.push(`${id}/${name}/${declared.length - 1}`);
        expected.set(name, refs);
      }
      const actual = augmented.get(caller.id) ?? new Map<string, BindingRef[]>();
      expect([...actual].map(([name, refs]) => [name, refs.map(({ def }) => def.nodeId)])).toEqual([
        ...expected,
      ]);
    }
    expect(lookups).toBeLessThan(4 * workloadSize(targets, callers));
  });

  it.each([
    ['independent packages', 0, 0, 1],
    ['a single shared declaration', 1, 1, 1],
    ['a pair of shared declarations', 1, 2, 1],
    ['a wide shared helper', 1, 8, 1],
    ['two overlapping wide shared helpers', 2, 8, 1],
    ['two shared helpers and three requesters per missing name', 2, 4, 3],
  ] as const)(
    'bounds unsuccessful name lookups with %s',
    (_label, helpers, helperNames, requestersPerName) => {
      let previousLookupsPerItem = Infinity;
      for (const size of [16, 32, 64, 128]) {
        const { targets, callers } = sparsePackages(size, helpers, helperNames, requestersPerName);
        const { augmented, lookups } = resolve(targets, callers);
        for (const caller of callers) {
          const refs = augmented.get(caller.id) ?? new Map<string, BindingRef[]>();
          const expected = caller.calls.filter((name) => name.startsWith('lookupshared'));
          expect([...refs.keys()]).toEqual(expected);
          for (const [name, bindings] of refs) {
            const [id, line] = name.slice('lookup'.length).split('_');
            expect(bindings.map(({ def }) => def.nodeId)).toEqual([`${id}/${name}/${line}`]);
          }
        }
        // There are O(size²) declarations and import edges in this fixture.
        expect(lookups).toBeLessThanOrEqual(6 * size * size);
        const lookupsPerItem = lookups / workloadSize(targets, callers);
        expect(lookupsPerItem).toBeGreaterThan(0);
        expect(lookupsPerItem).toBeLessThanOrEqual(previousLookupsPerItem);
        previousLookupsPerItem = lookupsPerItem;
      }
    },
  );
});

describe('inapplicable local overload fallback', () => {
  it('checks enclosing conversions before accepting a lone package overload', () => {
    const parsed = importer({ id: 'client', calls: ['pick'], targets: [] });
    const selected: SymbolDefinition = {
      filePath: parsed.filePath,
      nodeId: 'local',
      type: 'Function',
      parameterCount: 0,
    };
    const candidate: SymbolDefinition = {
      filePath: 'Api.kt',
      nodeId: 'outer',
      type: 'Function',
      parameterCount: 1,
      parameterTypes: ['Long'],
    };
    const indexes = {
      bindingAugmentations: new Map([
        [parsed.moduleScope, new Map([['pick', [{ origin: 'namespace', def: candidate }]]])],
      ]),
    } as unknown as ScopeResolutionIndexes;
    const match = (argument: string) =>
      applicableFunctionFallback(
        selected,
        { ...parsed.referenceSites[0], arity: 1, argumentTypes: [argument] },
        parsed,
        { status: 'resolved', bindings: [], claims: [], imports: [], scope: parsed.scopes[0] },
        indexes,
        {
          providerArity: (def) => (def.parameterCount === 1 ? 'compatible' : 'incompatible'),
          conversionRankFn: (arg, param) => (arg === 'literal' && param === 'Long' ? 2 : Infinity),
        },
      );
    expect(match('literal')?.candidates).toEqual([candidate]);
    expect(match('Int')).toBeNull();
  });

  it.each([
    [4, 8, 0],
    [4, 8, 1000],
    [32, 8, 0],
    [4, 128, 0],
    [32, 128, 0],
  ])(
    'bounds lookups at depth %i with %i overloads and %i unrelated names per scope',
    (depth, width, unrelated) => {
      const filePath = 'Calls.kt';
      const range = { startLine: 0, startCol: 0, endLine: 0, endCol: 4 };
      let idReads = 0;
      function overload(id: string): SymbolDefinition {
        return {
          type: 'Function',
          filePath,
          parameterCount: 1,
          get nodeId() {
            idReads++;
            return id;
          },
        };
      }
      const target = overload('target');
      const scopes = new Map<string, Scope>();
      for (let level = 0; level <= depth; level++) {
        const refs = Array.from(
          { length: width },
          (_, index): BindingRef => ({
            origin: 'local',
            def: level === 0 && index === 0 ? target : overload(`${level}-${index}`),
          }),
        );
        const bindings = new Map([['pick', refs]]);
        for (let i = 0; i < unrelated; i++) bindings.set(`unrelated${i}`, refs);
        const id = `scope${level}`;
        scopes.set(id, {
          id,
          parent: level ? `scope${level - 1}` : null,
          kind: level ? 'Function' : 'Module',
          bindings,
          filePath,
          range,
          imports: [],
          typeBindings: new Map(),
          ownedDefs: [],
        });
      }
      const getScope = vi.fn((id: string) => scopes.get(id));
      const indexes = {
        scopeTree: { getScope },
        bindings: new Map(),
        bindingAugmentations: new Map(),
      } as unknown as ScopeResolutionIndexes;
      const arity = vi.fn((def: SymbolDefinition) =>
        def === target ? ('compatible' as const) : ('incompatible' as const),
      );
      const inner = 'scope' + depth;
      const parsed: ParsedFile = {
        filePath,
        moduleScope: 'scope0',
        scopes: [...scopes.values()],
        localDefs: [],
        parsedImports: [],
        referenceSites: [],
      };
      const result = applicableFunctionFallback(
        overload('selected'),
        { name: 'pick', kind: 'call', callForm: 'free', inScope: inner, atRange: range, arity: 1 },
        parsed,
        { status: 'resolved', bindings: [], claims: [], imports: [], scope: scopes.get(inner) },
        indexes,
        { providerArity: arity },
      );
      expect(result?.candidates[0]).toBe(target);
      expect(getScope).toHaveBeenCalledTimes(depth);
      expect(arity).toHaveBeenCalledTimes(1 + depth * width);
      // A linear membership check per level. Scanning the local list once per
      // candidate would grow quadratically with overload width.
      expect(idReads).toBeLessThanOrEqual(5 * depth * width);
    },
  );
});
