/**
 * A free call whose overloads were all rejected by narrowing is recorded as a
 * blocked source binding, not an ambiguous one: no overload is a candidate for
 * the call, so the rejected set must not read as a family of equal candidates.
 */
import { describe, it, expect } from 'vitest';
import {
  buildDefIndex,
  buildMethodDispatchIndex,
  buildModuleScopeIndex,
  buildQualifiedNameIndex,
  buildScopeTree,
  createEagerImportVisibility,
  type NodeLabel,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';
import type { ScopeResolutionIndexes } from '../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { buildGraphNodeLookup } from '../../../src/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import { emitFreeCallFallback } from '../../../src/core/ingestion/scope-resolution/passes/free-call-fallback.js';
import { buildWorkspaceResolutionIndex } from '../../../src/core/ingestion/scope-resolution/workspace-index.js';
import { createSemanticModel } from '../../../src/core/ingestion/model/semantic-model.js';
import type { SourceBindingResolution } from '../../../src/core/ingestion/scope-resolution/source-binding-resolution.js';
import type { ResolutionOutcome } from '../../../src/core/ingestion/scope-resolution/resolution-outcome.js';

const CALLER_FILE = 'main.cpp';
const LIBRARY_FILE = 'lib.cpp';

const range = (sl: number, sc: number, el = sl, ec = sc + 6): Range => ({
  startLine: sl,
  startCol: sc,
  endLine: el,
  endCol: ec,
});

const callerDef: SymbolDefinition = {
  nodeId: 'def:caller',
  filePath: CALLER_FILE,
  type: 'Function',
  qualifiedName: 'caller',
};

/** An overload `f(int, int)` or `f(int)`, told apart by `line`. */
const overload = (line: number, parameterCount: number): SymbolDefinition => ({
  nodeId: `def:f@${line}`,
  filePath: LIBRARY_FILE,
  type: 'Function',
  qualifiedName: 'f',
  parameterCount,
  requiredParameterCount: parameterCount,
  parameterTypes: Array.from({ length: parameterCount }, () => 'int'),
});

/** `f(1)`: one argument. */
const site: ReferenceSite = {
  name: 'f',
  atRange: range(3, 11),
  inScope: 'scope:caller-mod',
  kind: 'call',
  callForm: 'free',
  arity: 1,
  argumentTypes: ['int'],
};

function mkScope(id: ScopeId, filePath: string, ownedDefs: SymbolDefinition[]): Scope {
  return {
    id,
    parent: null,
    kind: 'Module',
    range: range(1, 0, 100, 0),
    filePath,
    bindings: new Map(),
    ownedDefs,
    imports: [],
    typeBindings: new Map(),
  };
}

function run(overloads: readonly SymbolDefinition[]) {
  const callerScope: Scope = {
    ...mkScope('scope:caller-mod', CALLER_FILE, [callerDef]),
    bindings: new Map([['f', overloads.map((def) => ({ def, origin: 'import' as const }))]]),
  };
  const libraryScope = mkScope('scope:lib', LIBRARY_FILE, [...overloads]);
  const parsedOf = (scope: Scope, sites: readonly ReferenceSite[]): ParsedFile => ({
    filePath: scope.filePath,
    moduleScope: scope.id,
    scopes: [scope],
    parsedImports: [],
    localDefs: scope.ownedDefs,
    referenceSites: sites,
  });
  const parsedFiles = [parsedOf(callerScope, [site]), parsedOf(libraryScope, [])];
  const scopes = [callerScope, libraryScope];
  const allDefs = [callerDef, ...overloads];
  const indexes = {
    scopeTree: buildScopeTree(scopes),
    defs: buildDefIndex(allDefs),
    qualifiedNames: buildQualifiedNameIndex(allDefs),
    moduleScopes: buildModuleScopeIndex(
      scopes.map((s) => ({ filePath: s.filePath, moduleScopeId: s.id })),
    ),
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
      totalFiles: parsedFiles.length,
      totalEdges: 0,
      linkedEdges: 0,
      unresolvedEdges: 0,
      sccCount: 0,
      largestSccSize: 0,
      ambiguousWildcardExports: [],
    },
  } as unknown as ScopeResolutionIndexes;
  const graph = createKnowledgeGraph();
  graph.addNode({
    id: 'fn:caller',
    label: 'Function' as NodeLabel,
    properties: { name: 'caller', filePath: CALLER_FILE, qualifiedName: 'caller' },
  });
  for (const def of overloads) {
    graph.addNode({
      id: `fn:${def.nodeId}`,
      label: 'Function' as NodeLabel,
      properties: { name: 'f', filePath: LIBRARY_FILE, qualifiedName: 'f' },
    });
  }
  const bindings: SourceBindingResolution[] = [];
  const outcomes: ResolutionOutcome[] = [];
  emitFreeCallFallback(
    graph,
    indexes,
    parsedFiles,
    buildGraphNodeLookup(graph),
    { bySourceScope: new Map() },
    new Set<string>(),
    createSemanticModel(),
    buildWorkspaceResolutionIndex(parsedFiles),
    {
      // Every viable overload converts identically, so two of equal arity tie.
      conversionRankFn: () => 0,
      // The provider's ordinary lookup tier; no argument-dependent candidates.
      resolveOrdinaryCallables: () => ({
        callables: overloads,
        nonCallableFound: false,
        blockScopeDeclFound: false,
      }),
      resolveAdlCandidates: () => [],
      recordSourceBinding: (_site, binding) => bindings.push(binding),
      recordResolutionOutcome: (outcome) => outcomes.push(outcome),
    },
  );
  const calls = graph.relationships.filter((r) => r.type === 'CALLS');
  return { calls, bindings, outcomes };
}

describe('source binding recorded for a free call that narrowing refuses', () => {
  it('blocks the call when every overload needs another argument count', () => {
    const { calls, bindings, outcomes } = run([overload(10, 2), overload(20, 3)]);
    expect(calls).toHaveLength(0);
    expect(outcomes).toEqual([
      expect.objectContaining({ kind: 'suppressed', reason: 'overload-inapplicable' }),
    ]);
    // The pass first records the site as unresolved, then the verdict of narrowing.
    expect(bindings.slice(1)).toEqual([
      expect.objectContaining({
        status: 'blocked',
        basis: 'overload-inapplicable',
        targetDefIds: ['def:f@10', 'def:f@20'],
      }),
    ]);
  });

  it('keeps a tie between applicable overloads ambiguous', () => {
    const { calls, bindings, outcomes } = run([overload(10, 1), overload(20, 1)]);
    expect(calls).toHaveLength(0);
    expect(outcomes).toEqual([expect.objectContaining({ kind: 'suppressed' })]);
    expect(bindings.slice(1)).toEqual([
      expect.objectContaining({
        status: 'ambiguous',
        targetDefIds: ['def:f@10', 'def:f@20'],
      }),
    ]);
  });
});
