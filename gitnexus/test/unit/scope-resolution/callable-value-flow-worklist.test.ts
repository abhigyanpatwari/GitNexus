import { describe, expect, it } from 'vitest';
import {
  buildDefIndex,
  buildMethodDispatchIndex,
  buildModuleScopeIndex,
  buildQualifiedNameIndex,
  buildScopeTree,
  type BindingRef,
  type CallableFlowOperand,
  type ParsedFile,
  type Range,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { createEagerImportVisibility } from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';
import type { ScopeResolutionIndexes } from '../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { buildGraphNodeLookup } from '../../../src/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import { createCalleeIdAccumulator } from '../../../src/core/ingestion/scope-resolution/graph-bridge/callee-id-sink.js';
import {
  emitCallableValueFlow,
  collectDeferredIndirectCollection,
} from '../../../src/core/ingestion/scope-resolution/passes/callable-value-flow.js';

const FILE = 'chain.ts';
const MODULE = 'scope:module' as ScopeId;
const ENTRY_SCOPE = 'scope:entry' as ScopeId;

const range = (line: number): Range => ({
  startLine: line,
  startCol: 0,
  endLine: line,
  endCol: 8,
});

const targetDef: SymbolDefinition = {
  nodeId: 'def:chain.ts#1:0:Function:target',
  filePath: FILE,
  type: 'Function',
  qualifiedName: 'target',
  parameterCount: 0,
};

const entryDef: SymbolDefinition = {
  nodeId: 'def:chain.ts#2:0:Function:entry',
  filePath: FILE,
  type: 'Function',
  qualifiedName: 'entry',
  parameterCount: 0,
};

function scope(
  id: ScopeId,
  parent: ScopeId | null,
  kind: Scope['kind'],
  ownedDefs: readonly SymbolDefinition[],
  bindings: ReadonlyMap<string, readonly BindingRef[]> = new Map(),
): Scope {
  return {
    id,
    parent,
    kind,
    range: range(1),
    filePath: FILE,
    bindings,
    ownedDefs,
    imports: [],
    typeBindings: new Map(),
  };
}

function indexes(scopes: readonly Scope[]): ScopeResolutionIndexes {
  const defs = [targetDef, entryDef];
  return {
    scopeTree: buildScopeTree([...scopes]),
    defs: buildDefIndex(defs),
    qualifiedNames: buildQualifiedNameIndex(defs),
    moduleScopes: buildModuleScopeIndex([{ filePath: FILE, moduleScopeId: MODULE }]),
    methodDispatch: buildMethodDispatchIndex({
      owners: [],
      computeMro: () => [],
      implementsOf: () => [],
    }),
    imports: createEagerImportVisibility(new Map()),
    bindings: new Map(),
    bindingAugmentations: new Map(),
    workspaceFqnBindings: new Map(),
    workspaceTypeBindings: new Map(),
    namespaceFqnBindings: new Map(),
    namespaceTypeBindings: new Map(),
    accessibleNamespacesByScope: new Map(),
    referenceSites: [],
    sccs: [],
    stats: {
      totalFiles: 1,
      totalEdges: 0,
      linkedEdges: 0,
      unresolvedEdges: 0,
      sccCount: 1,
      largestSccSize: 1,
      ambiguousWildcardExports: [],
    },
  };
}

function operand(name: string, line: number): CallableFlowOperand {
  return {
    name,
    inScope: ENTRY_SCOPE,
    atRange: range(line),
    indirection: 0,
    addressOf: false,
    expressionKind: 'binding',
  };
}

function runReverseChain(length: number) {
  const moduleBindings = new Map<string, readonly BindingRef[]>([
    ['target', [{ def: targetDef, origin: 'local' }]],
    ['entry', [{ def: entryDef, origin: 'local' }]],
  ]);
  const scopes = [
    scope(MODULE, null, 'Module', [targetDef, entryDef], moduleBindings),
    scope(ENTRY_SCOPE, MODULE, 'Function', [entryDef]),
  ];
  const callSite = range(length + 10);
  const copies = Array.from({ length }, (_, index) => index)
    .reverse()
    .map((index) => ({
      kind: 'copy' as const,
      source: operand(`value${index}`, index + 3),
      destination: operand(`value${index + 1}`, index + 3),
    }));
  const parsed: ParsedFile = {
    filePath: FILE,
    moduleScope: MODULE,
    scopes,
    parsedImports: [],
    localDefs: [targetDef, entryDef],
    referenceSites: [
      {
        name: `value${length}`,
        atRange: callSite,
        inScope: ENTRY_SCOPE,
        kind: 'call',
        callForm: 'free',
      },
    ],
    callableFlowSites: [
      {
        kind: 'seed',
        destination: operand('value0', 3),
        targetName: 'target',
        targetRange: range(1),
      },
      ...copies,
      {
        kind: 'invoke',
        callSite,
        inScope: ENTRY_SCOPE,
        callee: operand(`value${length}`, callSite.startLine),
        invocationKind: 'indirect',
        arity: 0,
      },
    ],
  };
  const graph = createKnowledgeGraph();
  graph.addNode({
    id: 'Function:chain.ts:target',
    label: 'Function',
    properties: { name: 'target', qualifiedName: 'target', filePath: FILE },
  });
  graph.addNode({
    id: 'Function:chain.ts:entry',
    label: 'Function',
    properties: { name: 'entry', qualifiedName: 'entry', filePath: FILE },
  });
  const result = emitCallableValueFlow({
    graph,
    scopes: indexes(scopes),
    parsedFiles: [parsed],
    nodeLookup: buildGraphNodeLookup(graph),
    calleeIds: createCalleeIdAccumulator(),
    language: 'typescript',
  });
  return { graph, result };
}

describe('callable-value-flow dependency worklist', () => {
  it.each([
    { references: [9], invokes: [8], linked: true },
    { references: [9, 9], invokes: [8, 8], linked: true },
    { references: [9, 12], invokes: [8], linked: false },
    { references: [9], invokes: [8, 12], linked: false },
    { references: [9, 8], invokes: [8], linked: false },
    { references: [9, 12], invokes: [8, 12], linked: true },
    { references: [12, 9], invokes: [12, 8], linked: true },
  ])('only joins unambiguous wrapper evidence %o', ({ references, invokes, linked }) => {
    const scopes = [scope(MODULE, null, 'Module', [entryDef, targetDef])];
    const handler = { base: 'Handler', cv: 'none', indirection: 'value', pointerDepth: 0 } as const;
    const parsed: ParsedFile = {
      filePath: FILE,
      moduleScope: MODULE,
      scopes,
      parsedImports: [],
      localDefs: [entryDef, targetDef],
      referenceSites: references.map((endCol, index) => ({
        kind: 'call',
        name: 'target',
        atRange: { ...range(1), endCol },
        inScope: MODULE,
        arity: endCol === 9 ? 1 : 2,
        argumentTypes: index === references.lastIndexOf(endCol) ? ['Handler'] : undefined,
        argumentTypeClasses: index === references.lastIndexOf(endCol) ? [handler] : undefined,
      })),
      callableFlowSites: [
        ...invokes.map((endCol) => ({
          kind: 'invoke' as const,
          invocationKind: 'indirect' as const,
          callee: { ...operand('target', 1), inScope: MODULE, indirection: 1 },
          callSite: { ...range(1), endCol },
          inScope: MODULE,
        })),
        { kind: 'argument', callSite: range(1), parameterIndex: 0, source: operand('entry', 1) },
      ],
    };
    const reject = () => false;
    const { invocationFilters, callSignaturesBySite } = collectDeferredIndirectCollection(
      [parsed],
      indexes(scopes),
      (site) => (site.atRange.endCol === 9 ? reject : undefined),
    );
    expect(invocationFilters?.get(`${FILE}:1:0:1:9`)).toBe(reject);
    expect(invocationFilters?.get(`${FILE}:1:0:1:8`)).toBe(linked ? reject : undefined);
    expect(invocationFilters?.has(`${FILE}:1:0:1:12`)).toBe(false);
    const count = references.includes(8) ? 2 : 1;
    const expected =
      linked || references.includes(8)
        ? { parameterCount: count, parameterTypes: ['Handler'], parameterTypeClasses: [handler] }
        : undefined;
    expect(callSignaturesBySite.get(`${FILE}:1:0:1:8`)).toEqual(expected);
    expect(callSignaturesBySite.size).toBe(expected ? 1 : 0);
  });

  it.each([
    { arity: 1, wrapped: false, precomputed: 'all' },
    { arity: 2, wrapped: false, precomputed: 'none' },
    { arity: 2, wrapped: false, precomputed: 'sites' },
    { arity: 1, wrapped: true, precomputed: 'all' },
    { arity: 2, wrapped: true, precomputed: 'none' },
    { arity: 1, wrapped: true, precomputed: 'sites' },
  ])('passes a callback only to the selected overload %o', ({ arity, wrapped, precomputed }) => {
    // Both declarations share a graph id. Only the formal belonging to the
    // overload selected by the reference should receive entry.
    const owners = [1, 2].map((parameterCount) => ({
      ...targetDef,
      nodeId: `def:${FILE}#${parameterCount + 2}:0:Function:target`,
      parameterCount,
      requiredParameterCount: parameterCount,
    }));
    const localDefs = [entryDef, ...owners];
    const bindings = new Map<string, readonly BindingRef[]>([
      ['entry', [{ def: entryDef, origin: 'local' }]],
    ]);
    const scopes = [
      {
        ...scope(MODULE, null, 'Module', localDefs, bindings),
        range: { ...range(1), endLine: 12 },
      },
      ...owners.map((def, i) => ({
        ...scope(`scope:target${i}` as ScopeId, MODULE, 'Function', [def]),
        range: range(i + 3),
      })),
    ];
    const model = {
      ...indexes(scopes),
      defs: buildDefIndex(localDefs),
      qualifiedNames: buildQualifiedNameIndex(localDefs),
    };
    const callSite = range(10);
    const callbacks = scopes
      .slice(1)
      .map((s) => ({ ...operand('callback', s.range.startLine), inScope: s.id }));
    const parsed: ParsedFile = {
      filePath: FILE,
      moduleScope: MODULE,
      scopes,
      localDefs,
      parsedImports: [],
      referenceSites: [
        {
          kind: 'call',
          name: 'dispatch',
          atRange: wrapped ? { ...callSite, endCol: 9 } : callSite,
          inScope: MODULE,
          arity,
        },
        ...callbacks.map((callee) => ({
          kind: 'call' as const,
          name: 'callback',
          atRange: callee.atRange,
          inScope: callee.inScope,
        })),
      ],
      callableFlowSites: [
        {
          kind: 'invoke',
          callSite,
          inScope: MODULE,
          invocationKind: 'indirect',
          callee: { ...operand('dispatch', 10), inScope: MODULE, indirection: 1 },
        },
        {
          kind: 'argument',
          callSite,
          parameterIndex: 0,
          source: { ...operand('entry', 10), inScope: MODULE },
          directCalleeName: 'target',
        },
        ...callbacks.flatMap(
          (binding): NonNullable<ParsedFile['callableFlowSites']> => [
            {
              kind: 'formal',
              binding,
              ownerName: 'target',
              ownerRange: binding.atRange,
              parameterIndex: 0,
              passingMode: 'value',
            },
            {
              kind: 'invoke',
              callSite: binding.atRange,
              inScope: binding.inScope,
              callee: binding,
              invocationKind: 'indirect',
            },
          ],
        ),
      ],
    };
    const graph = createKnowledgeGraph();
    for (const name of ['entry', 'target']) {
      graph.addNode({
        id: `Function:${FILE}:${name}`,
        label: 'Function',
        properties: { filePath: FILE, name, qualifiedName: name },
      });
    }
    const calleeIds = createCalleeIdAccumulator();
    calleeIds.add(FILE, 10, 0, `Function:${FILE}:target`);
    const collected = collectDeferredIndirectCollection([parsed], model);
    emitCallableValueFlow({
      graph,
      scopes: model,
      parsedFiles: [parsed],
      nodeLookup: buildGraphNodeLookup(graph),
      calleeIds,
      language: 'typescript',
      ...(precomputed !== 'none' && { deferredIndirectSites: collected.sites }),
      ...(precomputed === 'all' && { callSignaturesBySite: collected.callSignaturesBySite }),
    });
    const line = arity + 2;
    expect([...graph.iterRelationshipsByType('CALLS')].map((edge) => edge.id)).toEqual([
      expect.stringContaining(`:entry:${line}:0:${line}:8`),
    ]);
  });

  it.each([
    { outerFirst: false, acceptInner: false, direct: false },
    { outerFirst: true, acceptInner: false, direct: true },
    { outerFirst: false, acceptInner: true, direct: false },
    { outerFirst: true, acceptInner: true, direct: false },
    { outerFirst: false, acceptInner: false, direct: true, synthesized: true },
    { outerFirst: true, acceptInner: false, direct: false, synthesized: true },
    { outerFirst: true, acceptInner: true, direct: true, synthesized: true },
  ])(
    'isolates nested invocations and callback arguments %o',
    ({ outerFirst, acceptInner, direct, synthesized }) => {
      const inner = range(10);
      // The wrapper capture includes a closing token outside the synthesized call.
      const wrapper = synthesized ? { ...inner, endCol: inner.endCol + 1 } : inner;
      const outer = { ...inner, endLine: 11 };
      const target = { ...targetDef, parameterCount: 1 };
      const owner = 'scope:target' as ScopeId;
      const bindings = new Map<string, readonly BindingRef[]>([
        ['target', [{ def: target, origin: 'local' }]],
        ['entry', [{ def: entryDef, origin: 'local' }]],
      ]);
      const scopes = [
        {
          ...scope(MODULE, null, 'Module', [target, entryDef], bindings),
          range: { ...range(1), endLine: 12 },
        },
        {
          ...scope(ENTRY_SCOPE, MODULE, 'Function', [entryDef]),
          range: { ...range(2), endLine: 11 },
        },
        scope(owner, MODULE, 'Function', [target]),
      ];
      const localDefs = [target, entryDef];
      const model = {
        ...indexes(scopes),
        defs: buildDefIndex(localDefs),
        qualifiedNames: buildQualifiedNameIndex(localDefs),
      };
      const callback = { ...operand('callback', 1), inScope: owner };
      const parsed: ParsedFile = {
        filePath: FILE,
        moduleScope: MODULE,
        scopes,
        parsedImports: [],
        localDefs,
        referenceSites: [
          ...(outerFirst ? [outer, wrapper] : [wrapper, outer]).map((atRange) => ({
            name: 'dispatch',
            kind: 'call' as const,
            atRange,
            inScope: ENTRY_SCOPE,
            arity: 1,
          })),
          { name: 'callback', kind: 'call', atRange: range(1), inScope: owner },
        ],
        callableFlowSites: [
          {
            kind: 'seed',
            destination: operand('dispatch', 3),
            targetName: 'target',
            targetRange: range(1),
          },
          ...[inner, outer].map((callSite) => ({
            kind: 'invoke' as const,
            callSite,
            inScope: ENTRY_SCOPE,
            callee: operand('dispatch', 10),
            invocationKind: 'indirect' as const,
          })),
          {
            kind: 'formal',
            binding: callback,
            ownerName: 'target',
            ownerRange: range(1),
            parameterIndex: 0,
            passingMode: 'value',
          },
          {
            kind: 'argument',
            callSite: inner,
            parameterIndex: 0,
            source: operand('entry', 10),
            directCalleeName: 'target',
          },
          {
            kind: 'invoke',
            callSite: range(1),
            inScope: owner,
            callee: callback,
            invocationKind: 'indirect',
          },
        ],
      };
      const graph = createKnowledgeGraph();
      for (const name of ['target', 'entry']) {
        graph.addNode({
          id: `Function:${FILE}:${name}`,
          label: 'Function',
          properties: { name, qualifiedName: name, filePath: FILE },
        });
      }
      const collected = collectDeferredIndirectCollection([parsed], model, (site) =>
        site.name === 'dispatch'
          ? () => (site.atRange.endLine === inner.endLine) === acceptInner
          : undefined,
      );
      const calleeIds = createCalleeIdAccumulator();
      if (direct) calleeIds.add(FILE, inner.startLine, inner.startCol, `Function:${FILE}:target`);
      const result = emitCallableValueFlow({
        graph,
        scopes: model,
        parsedFiles: [parsed],
        nodeLookup: buildGraphNodeLookup(graph),
        calleeIds,
        language: 'typescript',
        deferredIndirectSites: collected.sites,
        invocationFilters: collected.invocationFilters,
        callSignaturesBySite: collected.callSignaturesBySite,
      });
      const calls = [...graph.iterRelationshipsByType('CALLS')];
      expect(
        calls.filter((call) => call.sourceId.endsWith(':entry')).map((call) => call.id),
      ).toEqual([expect.stringContaining(`:target:10:0:${acceptInner ? 10 : 11}:8`)]);
      expect(calls.filter((call) => call.targetId.endsWith(':entry'))).toHaveLength(
        acceptInner ? 1 : 0,
      );
      expect(result.resolvedInvokes).toBe(acceptInner ? 2 : 1);
    },
  );

  it('scales linearly for reverse-ordered chains and resolves the terminal call', () => {
    const n = runReverseChain(128);
    const twoN = runReverseChain(256);

    expect(n.result.resolvedInvokes).toBe(1);
    expect(twoN.result.resolvedInvokes).toBe(1);
    expect(n.result.emitted).toBe(1);
    expect(twoN.result.emitted).toBe(1);
    expect(twoN.result.iterations).toBeLessThanOrEqual(n.result.iterations * 2 + 4);
    expect(twoN.result.iterations).toBeLessThan(1_024);
    expect(
      [...twoN.graph.iterRelationshipsByType('CALLS')].map(
        (relationship) => twoN.graph.getNode(relationship.targetId)?.properties.name,
      ),
    ).toEqual(['target']);
  });

  it('uses a unique graph owner when the formal position misses', () => {
    const ownerDefs = ['Unique.apply', 'Shared.apply', 'GraphOnly.run'].map(
      (qualifiedName, index) => ({
        nodeId: `def:${FILE}#${index + 3}:0:Method:${qualifiedName}`,
        filePath: FILE,
        type: 'Method' as const,
        qualifiedName,
        parameterCount: 1,
      }),
    );
    const [unique, shared] = ownerDefs;
    const localDefs = [
      targetDef,
      unique,
      shared,
      // Two scope definitions can collapse to the same graph node.
      { ...shared, nodeId: `def:${FILE}#6:0:Method:Shared.apply` },
    ];
    const graph = createKnowledgeGraph();
    const calleeIds = createCalleeIdAccumulator();
    const ownerScopes = ownerDefs.map((def, index) => ({
      ...scope(`scope:owner${index}` as ScopeId, MODULE, 'Function', [def]),
      range: range(index + 3),
    }));
    const moduleBindings = new Map<string, readonly BindingRef[]>([
      ['target', [{ def: targetDef, origin: 'local' }]],
    ]);
    const scopes = [
      {
        ...scope(MODULE, null, 'Module', localDefs, moduleBindings),
        range: { ...range(1), endLine: 15 },
      },
      ...ownerScopes,
    ];
    const sites = ownerDefs.flatMap((def, index): NonNullable<ParsedFile['callableFlowSites']> => {
      const ownerName = def.qualifiedName.slice(def.qualifiedName.lastIndexOf('.') + 1);
      const id = `Method:${FILE}:${def.qualifiedName}`;
      graph.addNode({
        id,
        label: 'Method',
        properties: { name: ownerName, filePath: FILE, qualifiedName: def.qualifiedName },
      });
      const callSite = range(index + 10);
      calleeIds.add(FILE, callSite.startLine, callSite.startCol, id);
      const inScope = ownerScopes[index].id;
      const binding = { ...operand('callback', index + 3), inScope };
      return [
        {
          kind: 'formal',
          binding,
          ownerName,
          ownerRange: { ...ownerScopes[index].range, startCol: 1 },
          parameterIndex: 0,
          passingMode: 'value',
        },
        {
          kind: 'argument',
          callSite,
          parameterIndex: 0,
          source: { ...operand('target', callSite.startLine), inScope: MODULE },
        },
        {
          kind: 'invoke',
          callSite: binding.atRange,
          inScope,
          callee: binding,
          invocationKind: 'indirect',
        },
      ];
    });
    graph.addNode({
      id: `Function:${FILE}:target`,
      label: 'Function',
      properties: { name: 'target', qualifiedName: 'target', filePath: FILE },
    });
    emitCallableValueFlow({
      graph,
      scopes: {
        ...indexes(scopes),
        defs: buildDefIndex(localDefs),
        qualifiedNames: buildQualifiedNameIndex(localDefs),
      },
      parsedFiles: [
        {
          filePath: FILE,
          moduleScope: MODULE,
          scopes,
          parsedImports: [],
          localDefs,
          referenceSites: [],
          callableFlowSites: sites,
        },
      ],
      nodeLookup: buildGraphNodeLookup(graph),
      calleeIds,
      language: 'typescript',
      deferredIndirectSites: new Set(
        ownerScopes.map(({ range }) => `${FILE}:${range.startLine}:0`),
      ),
    });

    expect([...graph.iterRelationshipsByType('CALLS')].map(({ sourceId }) => sourceId)).toEqual([
      `Method:${FILE}:Unique.apply`,
      `Method:${FILE}:GraphOnly.run`,
    ]);
  });
});

describe('collectDeferredIndirectCollection', () => {
  it('retains no per-call signature index when there are no indirect invocations', () => {
    const parsed: ParsedFile = {
      filePath: FILE,
      moduleScope: MODULE,
      scopes: [],
      parsedImports: [],
      localDefs: [],
      referenceSites: Array.from({ length: 10_000 }, (_, line) => ({
        name: 'target',
        kind: 'call' as const,
        callForm: 'free' as const,
        atRange: range(line + 1),
        inScope: MODULE,
        arity: 0,
      })),
      callableFlowSites: [],
    };
    const collected = collectDeferredIndirectCollection([parsed]);
    expect(collected.sites.size).toBe(0);
    expect(collected.callSignaturesBySite.size).toBe(0);
  });

  it('keeps direct-call argument signatures across files when an indirect invoke needs them', () => {
    const direct: ParsedFile = {
      filePath: 'caller.ts',
      moduleScope: MODULE,
      scopes: [],
      parsedImports: [],
      localDefs: [],
      referenceSites: [
        { name: 'register', kind: 'call', atRange: range(1), inScope: MODULE, arity: 1 },
        { name: 'unrelated', kind: 'call', atRange: range(2), inScope: MODULE, arity: 0 },
        // Multiple captures at one call keep the richest overload evidence.
        {
          name: 'register',
          kind: 'call',
          atRange: range(1),
          inScope: MODULE,
          arity: 1,
          argumentTypes: ['Handler'],
        },
      ],
      callableFlowSites: [
        {
          kind: 'argument',
          callSite: range(1),
          parameterIndex: 0,
          source: operand('handler', 1),
          directCalleeName: 'register',
        },
      ],
    };
    const indirect: ParsedFile = {
      filePath: FILE,
      moduleScope: MODULE,
      scopes: [],
      parsedImports: [],
      localDefs: [],
      referenceSites: [{ name: 'callback', kind: 'call', atRange: range(3), inScope: ENTRY_SCOPE }],
      callableFlowSites: [
        {
          kind: 'invoke',
          callSite: range(3),
          inScope: ENTRY_SCOPE,
          callee: operand('callback', 3),
          invocationKind: 'indirect',
          arity: 0,
        },
      ],
    };
    const collected = collectDeferredIndirectCollection([direct, indirect]);
    expect([...collected.sites]).toEqual([`${FILE}:3:0`]);
    expect([...collected.callSignaturesBySite]).toEqual([
      ['caller.ts:1:0:1:8', { parameterCount: 1, parameterTypes: ['Handler'] }],
    ]);
    const unmatched = collectDeferredIndirectCollection([
      direct,
      { ...indirect, referenceSites: [] },
    ]);
    expect(unmatched.sites.size).toBe(0);
    expect(unmatched.callSignaturesBySite.size).toBe(0);
  });

  it('skips the callable solver for ordinary facts and reports unmatched invokes', () => {
    const graph = createKnowledgeGraph();
    const result = emitCallableValueFlow({
      graph,
      scopes: indexes([]),
      nodeLookup: buildGraphNodeLookup(graph),
      calleeIds: createCalleeIdAccumulator(),
      language: 'typescript',
      parsedFiles: [
        {
          filePath: FILE,
          moduleScope: MODULE,
          scopes: [],
          parsedImports: [],
          localDefs: [],
          referenceSites: [],
          callableFlowSites: [
            {
              kind: 'seed',
              destination: operand('unused', 1),
              targetName: 'target',
              targetRange: range(1),
            },
            {
              kind: 'invoke',
              callSite: range(3),
              inScope: ENTRY_SCOPE,
              callee: operand('stale', 3),
              invocationKind: 'indirect',
              arity: 0,
            },
          ],
        },
      ],
    });
    expect(result).toEqual({
      emitted: 0,
      resolvedInvokes: 0,
      ambiguousInvokes: 0,
      unmatchedInvokes: 1,
      iterations: 0,
    });
    expect(graph.relationshipCount).toBe(0);
  });
});
