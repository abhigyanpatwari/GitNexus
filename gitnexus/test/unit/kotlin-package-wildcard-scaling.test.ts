import type { BindingRef, ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { describe, expect, it, vi } from 'vitest';
import type { ScopeResolutionIndexes } from '../../src/core/ingestion/model/scope-resolution-indexes.js';
import { setKotlinPackageFunctions } from '../../src/core/ingestion/languages/kotlin/capture-side-channel.js';
import { setKotlinPackageFact } from '../../src/core/ingestion/languages/kotlin/package-facts.js';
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
    target.names.map((_, line) => [`${line}:0`, 'public']),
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

function resolve(targets: Target[], callers: Caller[]) {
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
  const augmented = new Map<string, Map<string, BindingRef[]>>();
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

function names(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => prefix + index);
}

/** Each caller imports a different half of its own side's targets. Their
 * declarations are requested only on the opposite side. Shared helpers make the
 * import graph connected, while the expected bindings still come only from them. */
function sparsePackages(size: number, sharedHelpers: number, helperNames: number) {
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
        calls: [`lookup${side}_${index}`, ...helperCalls],
        targets: [...visible, ...helpers],
      });
    }
  }
  return { targets, callers };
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

  it.each([
    ['independent packages', 0, 0],
    ['a single shared declaration', 1, 1],
    ['a pair of shared declarations', 1, 2],
    ['a wide shared helper', 1, 8],
    ['two overlapping wide shared helpers', 2, 8],
  ] as const)('bounds unsuccessful name lookups with %s', (_label, helpers, helperNames) => {
    const size = 32;
    const { targets, callers } = sparsePackages(size, helpers, helperNames);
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
  });
});
