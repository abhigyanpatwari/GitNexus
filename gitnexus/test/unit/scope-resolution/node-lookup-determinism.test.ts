import { SupportedLanguages } from 'gitnexus-shared';
import type { NodeLabel } from 'gitnexus-shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';
import { createSemanticModel } from '../../../src/core/ingestion/model/semantic-model.js';
import { mergeChunkResults } from '../../../src/core/ingestion/parsing-processor.js';
import {
  buildGraphNodeLookup,
  exactPositionKey,
  qualifiedKey,
  simpleKey,
} from '../../../src/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import { resolveDefGraphId } from '../../../src/core/ingestion/scope-resolution/graph-bridge/ids.js';
import type { ParseWorkerResult } from '../../../src/core/ingestion/workers/parse-worker.js';

const FILE = 'src/service.ts';

describe('graph identifier disambiguator parsing', () => {
  it('admits explicitly selected declaration labels without widening default edge lookup', () => {
    const graph = createKnowledgeGraph();
    const id = `Namespace:${FILE}:Program.Section`;
    graph.addNode({
      id,
      label: 'Namespace',
      properties: { name: 'Section', filePath: FILE, startLine: 3 },
    });
    const key = qualifiedKey(FILE, 'Namespace', 'Program.Section');
    expect(buildGraphNodeLookup(graph).has(key)).toBe(false);
    const selected = buildGraphNodeLookup(graph, new Set(['Namespace']));
    expect(selected.get(key)).toBe(id);
    expect(
      resolveDefGraphId(FILE, { type: 'Namespace', qualifiedName: 'Program.Section' }, selected),
    ).toBe(id);
  });

  it.each([
    ['model.rs', 'Function', 'r#target', 'r#target'],
    ['model.ts', 'Method', 'Owner.#target#0', 'Owner.#target'],
    ['model.ts', 'Method', 'Owner.target#2', 'Owner.target'],
  ] as const)('preserves written name hashes in %s %s %s', (filePath, label, suffix, qualified) => {
    const graph = createKnowledgeGraph();
    const id = `${label}:${filePath}:${suffix}`;
    graph.addNode({ id, label, properties: { name: qualified, filePath, startLine: 0 } });
    expect(buildGraphNodeLookup(graph).get(qualifiedKey(filePath, label, qualified))).toBe(id);
  });
});

describe('ambiguous parameter shapes without a source position', () => {
  it.each(['Method', 'Function'] as const)(
    'refuses the weaker type key for %s overloads',
    (type) => {
      const file = 'overloads.cpp';
      const name = type === 'Method' ? 'Owner.choose' : 'choose';
      const classes = [
        { base: 'T', cv: 'none', indirection: 'lvalue-ref', pointerDepth: 0 },
      ] as const;
      const graph = createKnowledgeGraph();
      for (const [index, suffix] of ['first', 'second'].entries()) {
        graph.addNode({
          id: `${type}:${file}:${name}#1~${suffix}`,
          label: type,
          properties: {
            filePath: file,
            name: 'choose',
            startLine: index,
            parameterTypes: ['T'],
            parameterTypeClasses: classes,
          },
        });
      }
      const lookup = buildGraphNodeLookup(graph);
      expect(lookup.get(qualifiedKey(file, type, name + '~T'))).toBeTruthy();
      expect(
        resolveDefGraphId(
          file,
          {
            type,
            qualifiedName: name,
            parameterTypes: ['T'],
            parameterTypeClasses: classes,
          },
          lookup,
        ),
      ).toBeUndefined();
    },
  );
});

describe('overloads that share their constraints', () => {
  const file = 'overloads.cpp';
  const templateConstraints = [{ kind: 'trait', name: 'is_integral_v', args: ['T'] }];
  const lookup = (names: readonly string[]) => {
    const graph = createKnowledgeGraph();
    for (const [index, suffix] of names.entries())
      graph.addNode({
        id: `Function:${file}:choose#1~${suffix}`,
        label: 'Function',
        properties: {
          filePath: file,
          name: 'choose',
          startLine: index,
          parameterTypes: [suffix],
          templateConstraints,
        },
      });
    return buildGraphNodeLookup(graph);
  };
  const def = {
    type: 'Function',
    qualifiedName: 'choose',
    parameterCount: 1,
    templateConstraints,
  } as const;

  it('does not take the first one for a definition without a position', () => {
    expect(resolveDefGraphId(file, def, lookup(['T', 'U']))).toBeUndefined();
  });

  it('tells them apart by their parameter types', () => {
    for (const type of ['T', 'U'])
      expect(resolveDefGraphId(file, { ...def, parameterTypes: [type] }, lookup(['T', 'U']))).toBe(
        `Function:${file}:choose#1~${type}`,
      );
  });

  it('tells them apart by their parameter count', () => {
    const graph = createKnowledgeGraph();
    for (const parameterCount of [1, 0])
      graph.addNode({
        id: `Function:${file}:choose#${parameterCount}`,
        label: 'Function',
        properties: { filePath: file, name: 'choose', parameterCount, templateConstraints },
      });
    const nodes = buildGraphNodeLookup(graph);
    for (const parameterCount of [0, 1])
      expect(resolveDefGraphId(file, { ...def, parameterCount }, nodes)).toBe(
        `Function:${file}:choose#${parameterCount}`,
      );
  });

  it('does not match unknown parameter counts', () => {
    const graph = createKnowledgeGraph();
    for (const [parameterCount, type] of [
      [undefined, 'T'],
      [1, 'U'],
    ] as const)
      graph.addNode({
        id: `Function:${file}:choose#1~${type}`,
        label: 'Function',
        properties: {
          filePath: file,
          name: 'choose',
          parameterCount,
          parameterTypes: [type],
          templateConstraints,
        },
      });
    const unknown = { ...def, parameterCount: undefined };
    expect(resolveDefGraphId(file, unknown, buildGraphNodeLookup(graph))).toBeUndefined();
  });

  it('still finds the only overload with the constraints', () => {
    expect(resolveDefGraphId(file, def, lookup(['T']))).toBe(`Function:${file}:choose#1~T`);
  });
});

interface Candidate {
  id: string;
  label?: NodeLabel;
  name?: string;
  qualifiedName?: string;
  startLine?: number;
  startColumn?: number;
}

function buildLookup(candidates: readonly Candidate[]) {
  const graph = createKnowledgeGraph();
  const nodes = candidates.map((candidate) => {
    const node = {
      id: candidate.id,
      label: candidate.label ?? ('Method' as NodeLabel),
      properties: {
        name: candidate.name ?? 'save',
        qualifiedName: candidate.qualifiedName ?? 'Service.save',
        filePath: FILE,
        startLine: candidate.startLine,
        endLine: candidate.startLine,
        language: SupportedLanguages.TypeScript,
        isExported: false,
        ...(candidate.startColumn !== undefined ? { startColumn: candidate.startColumn } : {}),
      },
    } satisfies ParseWorkerResult['nodes'][number];
    // Missing positions deliberately exercise legacy worker-result tolerance.
    if (candidate.startLine === undefined) {
      Reflect.deleteProperty(node.properties, 'startLine');
      Reflect.deleteProperty(node.properties, 'endLine');
    }
    return node;
  });
  const result: ParseWorkerResult = {
    nodes,
    relationships: [],
    symbols: [],
    calls: [],
    assignments: [],
    routes: [],
    fetchCalls: [],
    fetchWrapperDefs: [],
    decoratorRoutes: [],
    routerIncludes: [],
    routerImports: [],
    toolDefs: [],
    ormQueries: [],
    constructorBindings: [],
    fileScopeBindings: [],
    parsedFiles: [],
    skippedLanguages: {},
    fileCount: 1,
  };

  mergeChunkResults(graph, createSemanticModel().symbols, [result]);
  return buildGraphNodeLookup(graph);
}

describe('parse-result graph insertion determinism', () => {
  it('selects the earliest source definition regardless of worker result order', () => {
    const early = { id: `Method:${FILE}:Service.save#1`, startLine: 10 };
    const late = { id: `Method:${FILE}:Service.save#2`, startLine: 20 };

    const lateFirst = buildLookup([late, early]);
    const earlyFirst = buildLookup([early, late]);

    for (const key of [simpleKey(FILE, 'save'), qualifiedKey(FILE, 'Method', 'Service.save')]) {
      expect(lateFirst.get(key)).toBe(early.id);
      expect(earlyFirst.get(key)).toBe(early.id);
    }
  });

  it('uses the stable node id when source positions are identical', () => {
    const first = { id: `Method:${FILE}:Service.save#1`, startLine: 10 };
    const second = { id: `Method:${FILE}:Service.save#2`, startLine: 10 };

    const firstLookup = buildLookup([second, first]);
    const secondLookup = buildLookup([first, second]);

    expect(firstLookup.get(simpleKey(FILE, 'save'))).toBe(first.id);
    expect(secondLookup.get(simpleKey(FILE, 'save'))).toBe(first.id);
  });

  it('uses the stable node id when source positions are unavailable', () => {
    const first = { id: `Method:${FILE}:Service.save#1` };
    const second = { id: `Method:${FILE}:Service.save#2` };

    const lookup = buildLookup([second, first]);

    expect(lookup.get(simpleKey(FILE, 'save'))).toBe(first.id);
  });

  it('uses exact columns to distinguish same-line owner-qualified callables', () => {
    const first = {
      id: `Function:${FILE}:first.handler`,
      label: 'Function' as const,
      name: 'handler',
      qualifiedName: 'first.handler',
      startLine: 4,
      startColumn: 24,
    };
    const second = {
      id: `Function:${FILE}:second.handler`,
      label: 'Function' as const,
      name: 'handler',
      qualifiedName: 'second.handler',
      startLine: 4,
      startColumn: 73,
    };
    const lookup = buildLookup([second, first]);

    expect(
      resolveDefGraphId(
        FILE,
        {
          nodeId: `def:${FILE}#5:24:Function:handler`,
          type: 'Function',
          qualifiedName: 'handler',
        },
        lookup,
      ),
    ).toBe(first.id);
    expect(
      resolveDefGraphId(
        FILE,
        {
          nodeId: `def:${FILE}#5:73:Function:handler`,
          type: 'Function',
          qualifiedName: 'handler',
        },
        lookup,
      ),
    ).toBe(second.id);
  });

  it('uses exact position before parsing dotted member names as qualifiers', () => {
    const dotted = {
      id: `Function:${FILE}:service.q.r`,
      label: 'Function' as const,
      name: 'q.r',
      qualifiedName: 'service.q.r',
      startLine: 8,
      startColumn: 31,
    };
    const lookup = buildLookup([dotted]);

    expect(
      resolveDefGraphId(
        FILE,
        {
          nodeId: `def:${FILE}#9:31:Function:q.r`,
          type: 'Function',
          qualifiedName: 'q.r',
        },
        lookup,
      ),
    ).toBe(dotted.id);
  });

  it('resolves a Record definition to its Record node instead of a same-named fallback', () => {
    const record = {
      id: `Record:${FILE}:Person`,
      label: 'Record' as const,
      name: 'Person',
      qualifiedName: 'Person',
      startLine: 10,
    };
    const sameNamedMethod = {
      id: `Method:${FILE}:Factory.Person#0`,
      label: 'Method' as const,
      name: 'Person',
      qualifiedName: 'Factory.Person',
      startLine: 20,
    };

    const lookup = buildLookup([sameNamedMethod, record]);

    expect(lookup.get(qualifiedKey(FILE, 'Record', 'Person'))).toBe(record.id);
    expect(
      resolveDefGraphId(
        FILE,
        {
          type: 'Record',
          qualifiedName: 'Person',
        },
        lookup,
      ),
    ).toBe(record.id);
  });
});

function countingLookup(inner: ReturnType<typeof buildLookup>): {
  lookup: ReturnType<typeof buildLookup>;
  gets: () => number;
} {
  let n = 0;
  const lookup = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return (key: string) => {
          n += 1;
          return target.get(key);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function'
        ? (value as (...args: never[]) => unknown).bind(target)
        : value;
    },
  });
  return { lookup, gets: () => n };
}

describe('resolveDefGraphId memo', () => {
  const MEMO_ENV = 'GITNEXUS_RESOLVE_DEF_GRAPH_ID_MEMO';
  let previousMemoEnv: string | undefined;

  beforeEach(() => {
    previousMemoEnv = process.env[MEMO_ENV];
    delete process.env[MEMO_ENV];
  });

  afterEach(() => {
    if (previousMemoEnv === undefined) delete process.env[MEMO_ENV];
    else process.env[MEMO_ENV] = previousMemoEnv;
  });

  it('keeps overloads with the same parameter types and different reference shapes distinct', () => {
    const filePath = 'overloads.hpp';
    const def = { type: 'Function', qualifiedName: 'pick', parameterTypes: ['T'] } as const;
    const lvalue = { base: 'T', cv: 'none', indirection: 'lvalue-ref', pointerDepth: 0 } as const;
    const rvalue = { ...lvalue, indirection: 'rvalue-ref' } as const;
    const lookup = new Map([
      [qualifiedKey(filePath, 'Function', 'pick~shape:T:none:lvalue-ref:0'), 'lvalue-overload'],
      [qualifiedKey(filePath, 'Function', 'pick~shape:T:none:rvalue-ref:0'), 'rvalue-overload'],
    ]);

    expect(resolveDefGraphId(filePath, { ...def, parameterTypeClasses: [lvalue] }, lookup)).toBe(
      'lvalue-overload',
    );
    expect(resolveDefGraphId(filePath, { ...def, parameterTypeClasses: [rvalue] }, lookup)).toBe(
      'rvalue-overload',
    );
  });

  it('rechecks structural namespace changes that leave the lookup name unchanged', () => {
    const def = {
      type: 'Class' as const,
      qualifiedName: 'Item',
      namespacePrefix: 'outer',
      graphNamespacePrefix: 'outer.first',
    };
    const lookup = new Map([
      [qualifiedKey(FILE, 'Class', 'outer.Item'), 'outer'],
      [qualifiedKey(FILE, 'Class', 'outer.first.Item'), 'first'],
      [qualifiedKey(FILE, 'Class', 'outer.second.Item'), 'second'],
    ]);

    expect(resolveDefGraphId(FILE, def, lookup)).toBe('first');
    def.graphNamespacePrefix = 'outer.second';
    expect(resolveDefGraphId(FILE, def, lookup)).toBe('second');
  });

  it('rechecks the file and overload when a definition is reused', () => {
    const def = { type: 'Function' as const, qualifiedName: 'pick', parameterTypes: ['int'] };
    const lookup = new Map([
      [qualifiedKey(FILE, 'Function', 'pick~int'), 'first'],
      [qualifiedKey(FILE, 'Function', 'pick~string'), 'second'],
      [qualifiedKey('other.ts', 'Function', 'pick~string'), 'other'],
    ]);

    expect(resolveDefGraphId(FILE, def, lookup)).toBe('first');
    def.parameterTypes[0] = 'string';
    expect(resolveDefGraphId(FILE, def, lookup)).toBe('second');
    expect(resolveDefGraphId('other.ts', def, lookup)).toBe('other');
  });

  it.each([
    ['Function', 'parameterTypes'],
    ['Class', 'templateArguments'],
  ] as const)(
    'distinguishes an empty %s argument list from one unnamed argument',
    (type, field) => {
      const args: string[] = [];
      const def = { type, qualifiedName: 'pick', [field]: args };
      const lookup = new Map([
        [qualifiedKey(FILE, type, 'pick'), 'plain'],
        [qualifiedKey(FILE, type, 'pick~'), 'tagged'],
      ]);

      expect(resolveDefGraphId(FILE, def, lookup)).toBe('plain');
      args.push('');
      expect(resolveDefGraphId(FILE, def, lookup)).toBe('tagged');
    },
  );

  it('rechecks overload priority when a constraint is explicitly set to null', () => {
    const def = { type: 'Function' as const, qualifiedName: 'pick', parameterTypes: ['T'] };
    const lookup = new Map([
      [qualifiedKey(FILE, 'Function', 'pick'), 'plain'],
      [qualifiedKey(FILE, 'Function', 'pick~T'), 'typed'],
    ]);

    expect(resolveDefGraphId(FILE, def, lookup)).toBe('typed');
    Object.assign(def, { templateConstraints: null });
    const cached = resolveDefGraphId(FILE, def, lookup);
    process.env[MEMO_ENV] = '0';
    expect(cached).toBe(resolveDefGraphId(FILE, def, new Map(lookup)));
  });

  it('searches every time for a lookup first used while the memo is off', () => {
    const def = { type: 'Function' as const, qualifiedName: 'pick' };
    const counted = countingLookup(new Map([[qualifiedKey(FILE, 'Function', 'pick'), 'plain']]));
    process.env[MEMO_ENV] = '0';

    expect(resolveDefGraphId(FILE, def, counted.lookup)).toBe('plain');
    const once = counted.gets();
    expect(resolveDefGraphId(FILE, def, counted.lookup)).toBe('plain');
    expect(counted.gets()).toBe(once * 2);
  });

  it('caches a miss until the declaration position changes in place', () => {
    const def = {
      type: 'Method' as const,
      qualifiedName: 'Service.save',
      graphPosition: { startLine: 11, startCol: 0 },
    };
    const counted = countingLookup(new Map([[exactPositionKey(FILE, 'Method', 10, 4), 'save']]));

    expect(resolveDefGraphId(FILE, def, counted.lookup)).toBeUndefined();
    const getsAfterMiss = counted.gets();
    expect(getsAfterMiss).toBeGreaterThan(0);
    expect(resolveDefGraphId(FILE, def, counted.lookup)).toBeUndefined();
    expect(counted.gets()).toBe(getsAfterMiss);
    def.graphPosition.startCol = 4;
    expect(resolveDefGraphId(FILE, def, counted.lookup)).toBe('save');
  });

  it('returns the same id on a repeated lookup and does not leak across rebuilt lookups', () => {
    const method = {
      id: `Method:${FILE}:Service.save#1`,
      label: 'Method' as const,
      name: 'save',
      qualifiedName: 'Service.save',
      startLine: 10,
    };
    const countedA = countingLookup(buildLookup([method]));
    const countedB = countingLookup(buildLookup([method]));
    const def = {
      type: 'Method' as const,
      qualifiedName: 'Service.save',
      nodeId: 'def:src/service.ts#11:0:Method:Service.save',
    };
    const first = resolveDefGraphId(FILE, def, countedA.lookup);
    const getsAfterFirst = countedA.gets();
    const second = resolveDefGraphId(FILE, def, countedA.lookup);
    expect(first).toBe(method.id);
    expect(second).toBe(first);
    expect(getsAfterFirst).toBeGreaterThan(0);
    expect(countedA.gets()).toBe(getsAfterFirst);
    const otherLookup = resolveDefGraphId(FILE, def, countedB.lookup);
    expect(otherLookup).toBe(method.id);
    expect(countedB.gets()).toBeGreaterThan(0);
    expect(countedA.lookup).not.toBe(countedB.lookup);
  });

  it('walks the lookup again when the memo env opt-out is set', () => {
    process.env[MEMO_ENV] = '0';
    const method = {
      id: `Method:${FILE}:Service.save#1`,
      label: 'Method' as const,
      name: 'save',
      qualifiedName: 'Service.save',
      startLine: 10,
    };
    const counted = countingLookup(buildLookup([method]));
    const def = {
      type: 'Method' as const,
      qualifiedName: 'Service.save',
      nodeId: 'def:src/service.ts#11:0:Method:Service.save',
    };
    expect(resolveDefGraphId(FILE, def, counted.lookup)).toBe(method.id);
    const getsAfterFirst = counted.gets();
    expect(resolveDefGraphId(FILE, def, counted.lookup)).toBe(method.id);
    expect(counted.gets()).toBeGreaterThan(getsAfterFirst);
  });
});
