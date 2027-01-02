/**
 * MRO (Method Resolution Order) Processor
 *
 * Walks the inheritance graph (EXTENDS/IMPLEMENTS edges), collects methods from
 * each ancestor via HAS_METHOD edges, detects method-name collisions across
 * parents, and applies language-specific resolution rules to emit METHOD_OVERRIDES edges.
 *
 * Language-specific rules:
 * - C++:       leftmost base class in declaration order wins
 * - C#/Java:   class method wins over interface default; multiple interface
 *              methods with same name are ambiguous (null resolution)
 * - Python:    C3 linearization determines MRO; first in linearized order wins
 * - Rust:      no auto-resolution — requires qualified syntax, resolvedTo = null
 * - Default:   single inheritance — first definition wins
 *
 * METHOD_OVERRIDES edge direction: Class → Method (not Method → Method).
 * The source is the child class that inherits conflicting methods,
 * the target is the winning ancestor method node.
 * Cypher: MATCH (c:Class)-[r:CodeRelation {type: 'METHOD_OVERRIDES'}]->(m:Method)
 */

import {
  methodContractSignatures,
  methodLookupKeys,
  nonInheritableMethods,
  type HeritageSubstitutions,
  type MethodContract,
  type SpecializedMethodContract,
} from './heritage-substitutions.js';
import { KnowledgeGraph } from '../graph/types.js';
import { generateId } from '../../lib/utils.js';
import {
  EdgeConfidence,
  SupportedLanguages,
  type GraphNode,
  type MroStrategy,
} from 'gitnexus-shared';
import type { LanguageProvider } from './language-provider.js';
import { getProvider } from './languages/index.js';
import { c3Linearize, depthFirstAncestors, gatherAncestors } from './model/resolve.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface MROEntry {
  classId: string;
  className: string;
  language: SupportedLanguages;
  mro: string[]; // linearized parent names
  ambiguities: MethodAmbiguity[];
}

export interface MethodAmbiguity {
  methodName: string;
  definedIn: Array<{ classId: string; className: string; methodId: string }>;
  resolvedTo: string | null; // winning methodId or null if truly ambiguous
  reason: string;
}

export interface MROResult {
  entries: MROEntry[];
  overrideEdges: number;
  ambiguityCount: number;
  methodImplementsEdges: number;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function appendAdjacent(index: Map<string, string[]>, source: string, target: string) {
  const entries = index.get(source);
  if (entries) entries.push(target);
  else index.set(source, [target]);
}

/** Collect EXTENDS, IMPLEMENTS, and HAS_METHOD adjacency from the graph. */
function buildAdjacency(graph: KnowledgeGraph) {
  // parentMap: childId → parentIds[] (in insertion / declaration order)
  const parentMap = new Map<string, string[]>();
  // methodMap: classId → methodIds[]
  const methodMap = new Map<string, string[]>();
  // Track which edge type each parent link came from
  const parentEdgeType = new Map<string, EdgeTypes>();

  // Three typed iterations replace one full-relationship-map scan
  // with per-edge type checks. Each consumes only the edges of the
  // type it cares about — see plan
  // docs/plans/2026-04-20-002-perf-parse-heritage-mro-plan.md (Unit 2).
  for (const rel of graph.iterRelationshipsByType('EXTENDS')) {
    appendAdjacent(parentMap, rel.sourceId, rel.targetId);

    let edgeTypes = parentEdgeType.get(rel.sourceId);
    if (!edgeTypes) {
      edgeTypes = new Map();
      parentEdgeType.set(rel.sourceId, edgeTypes);
    }
    edgeTypes.set(rel.targetId, 'EXTENDS');
  }
  for (const rel of graph.iterRelationshipsByType('IMPLEMENTS')) {
    let edgeTypes = parentEdgeType.get(rel.sourceId);
    if (!edgeTypes) {
      edgeTypes = new Map();
      parentEdgeType.set(rel.sourceId, edgeTypes);
    }
    if (edgeTypes.get(rel.targetId) === 'EXTENDS') {
      edgeTypes.set(rel.targetId, 'BOTH');
      continue;
    }
    appendAdjacent(parentMap, rel.sourceId, rel.targetId);
    edgeTypes.set(rel.targetId, 'IMPLEMENTS');
  }
  // No inheritance pass consumes the method index in a flat graph.
  if (!parentMap.size) return { parentMap, methodMap, parentEdgeType };
  const excluded = nonInheritableMethods.get(graph);
  for (const rel of graph.iterRelationshipsByType('HAS_METHOD')) {
    if (excluded?.has(rel.targetId)) continue;
    appendAdjacent(methodMap, rel.sourceId, rel.targetId);
  }

  return { parentMap, methodMap, parentEdgeType };
}

// `gatherAncestors` and `c3Linearize` live in `./model/resolve.ts` and
// are imported at the top of this file for internal use by `computeMRO`
// and the method-override edge emitter.

// ---------------------------------------------------------------------------
// Language-specific resolution
// ---------------------------------------------------------------------------

type MethodDef = { classId: string; className: string; methodId: string };
type Resolution = { resolvedTo: string | null; reason: string; confidence: number };

/** Confidence for a single-ancestor override edge (a subclass overriding one parent
 *  method via class inheritance) — same tier as MRO-ordered resolution. */
const SINGLE_ANCESTOR_OVERRIDE_CONFIDENCE = EdgeConfidence.singleAncestorOverride;

/** Resolve by MRO order — first ancestor in linearized order wins. */
function resolveByMroOrder(
  methodName: string,
  defs: MethodDef[],
  mroOrder: string[],
  reasonPrefix: string,
): Resolution {
  for (const ancestorId of mroOrder) {
    const match = defs.find((d) => d.classId === ancestorId);
    if (match) {
      return {
        resolvedTo: match.methodId,
        reason: `${reasonPrefix}: ${match.className}::${methodName}`,
        confidence: EdgeConfidence.mroOrderedMethod, // MRO-ordered resolution
      };
    }
  }
  return {
    resolvedTo: defs[0].methodId,
    reason: `${reasonPrefix} fallback: first definition`,
    confidence: EdgeConfidence.mroFirstDefinition,
  };
}

function resolveCsharpJava(
  methodName: string,
  defs: MethodDef[],
  parentEdgeTypes: EdgeTypes | undefined,
): Resolution {
  const classDefs: MethodDef[] = [];
  const interfaceDefs: MethodDef[] = [];

  for (const def of defs) {
    const edgeType = parentEdgeTypes?.get(def.classId);
    if (edgeType === 'IMPLEMENTS') {
      interfaceDefs.push(def);
    } else {
      classDefs.push(def);
    }
  }

  if (classDefs.length > 0) {
    return {
      resolvedTo: classDefs[0].methodId,
      reason: `class method wins: ${classDefs[0].className}::${methodName}`,
      confidence: EdgeConfidence.mroClassMethod, // Class method is authoritative
    };
  }

  if (interfaceDefs.length > 1) {
    return {
      resolvedTo: null,
      reason: `ambiguous: ${methodName} defined in multiple interfaces: ${interfaceDefs.map((d) => d.className).join(', ')}`,
      confidence: EdgeConfidence.mroAmbiguousInterface,
    };
  }

  if (interfaceDefs.length === 1) {
    return {
      resolvedTo: interfaceDefs[0].methodId,
      reason: `single interface default: ${interfaceDefs[0].className}::${methodName}`,
      confidence: EdgeConfidence.mroSingleInterfaceDefault, // Single interface, unambiguous
    };
  }

  return {
    resolvedTo: null,
    reason: 'no resolution found',
    confidence: EdgeConfidence.mroUnresolved,
  };
}

type Adjacency = ReturnType<typeof buildAdjacency>;
type ParentRelation = 'EXTENDS' | 'IMPLEMENTS' | 'BOTH';
type EdgeTypes = Map<string, ParentRelation>;

function extendsParent(edge?: ParentRelation) {
  return edge === 'EXTENDS' || edge === 'BOTH';
}
type SpecializeMethod = ReturnType<HeritageSubstitutions['forClass']>;

function methodLookupName(method: GraphNode) {
  return methodLookupKeys.get(method) ?? method.properties.name;
}

function inheritedMethodKey(method: GraphNode, separate: boolean | undefined): string {
  const name = methodLookupName(method);
  const { isStatic } = method.properties;
  if (!separate) return name;
  return (isStatic ? 'S' : 'I') + name;
}

/** Group inherited declarations by lookup key, retaining the first visit to each method. */
function inheritedMethodDefinitions(
  graph: KnowledgeGraph,
  mroOrder: string[],
  methodMap: Adjacency['methodMap'],
  separate: boolean | undefined,
): Map<string, MethodDef[]> {
  const methodsByName = new Map<string, MethodDef[]>();
  for (const ancestorId of mroOrder) {
    const ancestor = graph.getNode(ancestorId);
    if (!ancestor) continue;
    for (const methodId of methodMap.get(ancestorId) ?? []) {
      const method = graph.getNode(methodId);
      if (!method || method.label === 'Property') continue;
      const key = inheritedMethodKey(method, separate);
      const defs = methodsByName.get(key);
      if (defs?.some((d) => d.methodId === methodId)) continue;
      const def = { classId: ancestorId, className: ancestor.properties.name, methodId };
      if (defs) defs.push(def);
      else methodsByName.set(key, [def]);
    }
  }
  return methodsByName;
}

function resolveMethodCollision(
  methodName: string,
  defs: MethodDef[],
  mroOrder: string[],
  strategy: MroStrategy | undefined,
  edgeTypes: EdgeTypes,
): Resolution {
  switch (strategy) {
    case 'leftmost-base':
      return resolveByMroOrder(methodName, defs, mroOrder, 'leftmost base');
    case 'implements-split':
      return resolveCsharpJava(methodName, defs, edgeTypes);
    case 'c3':
      return resolveByMroOrder(methodName, defs, mroOrder, 'C3 MRO');
    case 'qualified-syntax':
      return {
        resolvedTo: null,
        reason: `requires qualified syntax: <Type as Trait>::${methodName}()`,
        confidence: EdgeConfidence.mroRequiresQualification,
      };
    default:
      return resolveByMroOrder(methodName, defs, mroOrder, 'first definition');
  }
}

function addOverrideEdge(
  graph: KnowledgeGraph,
  classId: string,
  methodId: string,
  confidence: number,
  reason: string,
  emitted?: Set<string>,
): number {
  const id = generateId('METHOD_OVERRIDES', `${classId}->${methodId}`);
  if (emitted?.has(id)) return 0;
  emitted?.add(id);
  graph.addRelationship({
    id,
    sourceId: classId,
    targetId: methodId,
    type: 'METHOD_OVERRIDES',
    confidence,
    reason,
  });
  return 1;
}

function collectMroAmbiguities(
  graph: KnowledgeGraph,
  classId: string,
  mroOrder: string[],
  methodMap: Adjacency['methodMap'],
  provider: LanguageProvider,
  edgeTypes: EdgeTypes,
) {
  const ambiguities: MethodAmbiguity[] = [];
  let overrideEdges = 0;
  let ambiguityCount = 0;
  const ownMethods = methodMap.get(classId);
  const separate = provider.separateStaticAndInstanceMethods;
  const bases = provider.implementsIsContractOnly
    ? mroOrder.filter((id) => edgeTypes.get(id) !== 'IMPLEMENTS')
    : mroOrder;
  if (bases.length < 2) return { ambiguities, overrideEdges, ambiguityCount };
  for (const defs of inheritedMethodDefinitions(graph, bases, methodMap, separate).values()) {
    // Overloads in one ancestor do not compete in the inheritance order.
    if (defs.length < 2 || defs.every((def) => def.classId === defs[0].classId)) continue;
    const inherited = graph.getNode(defs[0].methodId);
    if (!inherited) continue;
    const methodName = inherited.properties.name;
    const key = methodLookupName(inherited);
    if (
      ownMethods?.some((mid) => {
        const own = graph.getNode(mid);
        return (
          own &&
          methodLookupName(own) === key &&
          compatibleMethodReceivers(
            separate,
            own.properties.isStatic,
            inherited.properties.isStatic,
          )
        );
      })
    )
      continue;
    const { resolvedTo, reason, confidence } = resolveMethodCollision(
      methodName,
      defs,
      mroOrder,
      provider.mroStrategy,
      edgeTypes,
    );
    ambiguities.push({ methodName, definedIn: defs, resolvedTo, reason });
    if (resolvedTo === null) ambiguityCount++;
    else overrideEdges += addOverrideEdge(graph, classId, resolvedTo, confidence, reason);
  }
  return { ambiguities, overrideEdges, ambiguityCount };
}

// Single-ancestor overrides follow class inheritance. Interface and trait defaults
// are handled separately when emitting METHOD_IMPLEMENTS edges.
function extendsClassParents(
  graph: KnowledgeGraph,
  adjacency: Adjacency,
  ownerId: string,
): string[] {
  const edgeTypes = adjacency.parentEdgeType.get(ownerId);
  return (adjacency.parentMap.get(ownerId) ?? []).filter((parentId) => {
    if (!extendsParent(edgeTypes?.get(parentId))) return false;
    const parent = graph.getNode(parentId);
    return parent && parent.label !== 'Interface' && parent.label !== 'Trait';
  });
}

interface OverrideContext {
  graph: KnowledgeGraph;
  classId: string;
  provider: LanguageProvider;
  substitutions?: HeritageSubstitutions;
  specialize?: SpecializeMethod;
}

interface AncestorMethod {
  methodId: string;
  paramTypes: string[];
  paramCount?: number;
  isStatic?: boolean;
  overrideSignature?: GraphNode['properties'];
}

interface AncestorMethods {
  ownerId: string;
  className: string;
  methodsByName: Map<string, AncestorMethod[]>;
}

function getOverrideMethod(graph: KnowledgeGraph, id: string): GraphNode | undefined {
  const node = graph.getNode(id);
  if (!node || node.label === 'Property' || typeof node.properties.name !== 'string')
    return undefined;
  return node;
}

function indexAncestorMethods(
  context: OverrideContext,
  ownerId: string,
  methodIds: string[],
): Map<string, AncestorMethod[]> {
  const { graph, specialize, provider } = context;
  const methodsByName = new Map<string, AncestorMethod[]>();
  for (const methodId of methodIds) {
    const method = getOverrideMethod(graph, methodId);
    if (!method) continue;
    const props = method.properties;
    const declared = (props.parameterTypes as string[] | undefined) ?? [];
    const paramTypes = specialize ? specialize(ownerId, methodId, declared) : declared;
    if (paramTypes === null) continue;
    const entry: AncestorMethod = {
      methodId,
      isStatic: props.isStatic,
      paramTypes,
      paramCount: props.parameterCount,
    };
    if (provider.overrideSignature?.applies(paramTypes, props.returnType))
      entry.overrideSignature = props;
    const key = methodLookupName(method);
    const bucket = methodsByName.get(key);
    if (bucket) bucket.push(entry);
    else methodsByName.set(key, [entry]);
  }
  return methodsByName;
}

/** Walk the EXTENDS chain once per class, in nearest-ancestor order. */
function orderedAncestorMethods(
  context: OverrideContext,
  adjacency: Adjacency,
  parents: string[],
): AncestorMethods[] {
  const ancestors: AncestorMethods[] = [];
  // Set iteration visits each newly added parent in breadth-first order.
  const pending = new Set(parents);
  for (const ownerId of pending) {
    const name = context.graph.getNode(ownerId)?.properties.name;
    ancestors.push({
      ownerId,
      className: typeof name === 'string' ? name : '<anonymous>',
      methodsByName: indexAncestorMethods(context, ownerId, adjacency.methodMap.get(ownerId) ?? []),
    });
    for (const parentId of extendsClassParents(context.graph, adjacency, ownerId)) {
      pending.add(parentId);
    }
  }
  return ancestors;
}

function specializeReturn(
  specialize: SpecializeMethod | undefined,
  owner: string,
  methodId: string,
  returnType: string | undefined,
  contract: string,
  scopedContract = false,
): string | undefined {
  if (!specialize || !returnType) return returnType;
  return specialize(owner, methodId, [returnType], contract, false, scopedContract)?.[0];
}

function compareOverrideCandidate(
  context: OverrideContext,
  own: GraphNode,
  ownParamTypes: string[],
  ownSignature: boolean | undefined,
  ownerId: string,
  inherited: AncestorMethod,
): 'match' | 'different' | 'blocked' {
  const { graph, classId, provider, specialize, substitutions } = context;
  if (
    !compatibleMethodReceivers(
      provider.separateStaticAndInstanceMethods,
      own.properties.isStatic,
      inherited.isStatic,
    )
  )
    return 'different';
  const signature = provider.overrideSignature;
  if (signature && (ownSignature || inherited.overrideSignature)) {
    const baseMethod = inherited.overrideSignature ?? graph.getNode(inherited.methodId)?.properties;
    if (!baseMethod) return 'different';
    const ownReturn = own.properties.returnType;
    const baseReturn = baseMethod.returnType;
    const verdict = signature.compare({
      overriding: ownParamTypes,
      inherited: inherited.paramTypes,
      ownMethod: own.properties,
      baseMethod,
      ownFormals: substitutions?.methodTypeParameters(own.id),
      baseFormals: substitutions?.methodTypeParameters(inherited.methodId),
      specializeReturns: () => [
        specializeReturn(specialize, classId, own.id, ownReturn, ownerId),
        specializeReturn(specialize, ownerId, inherited.methodId, baseReturn, ownerId),
      ],
    });
    if (verdict !== undefined) return verdict;
  }
  return parameterTypesMatch(
    ownParamTypes,
    inherited.paramTypes,
    own.properties.parameterCount,
    inherited.paramCount,
  ).match
    ? 'match'
    : 'different';
}

/** Undefined continues the walk. Null means a nearer declaration shadows deeper ones. */
function matchOverrideAtAncestor(
  context: OverrideContext,
  own: GraphNode,
  declared: string[],
  ownerId: string,
  candidates: AncestorMethod[],
): string | null | undefined {
  const { classId, specialize, provider } = context;
  const paramTypes = specialize ? specialize(classId, own.id, declared, ownerId) : declared;
  if (paramTypes === null) return undefined;
  const ownSignature = provider.overrideSignature?.applies(paramTypes, own.properties.returnType);
  let matchCount = 0;
  let methodId: string;
  let blocked = false;
  for (const candidate of candidates) {
    const verdict = compareOverrideCandidate(
      context,
      own,
      paramTypes,
      ownSignature,
      ownerId,
      candidate,
    );
    if (verdict === 'match') {
      matchCount++;
      methodId = candidate.methodId;
    } else if (verdict === 'blocked') blocked = true;
  }
  if (matchCount === 1) return methodId;
  if (blocked || matchCount > 1) return null;
  return undefined;
}

function emitNearestOverride(
  context: OverrideContext,
  own: GraphNode,
  ancestors: AncestorMethods[],
  emitted: Set<string>,
): number {
  const key = methodLookupName(own);
  const declared = (own.properties.parameterTypes as string[] | undefined) ?? [];
  for (const { ownerId, className, methodsByName } of ancestors) {
    const sameName = methodsByName.get(key);
    if (!sameName) continue;
    const match = matchOverrideAtAncestor(context, own, declared, ownerId, sameName);
    if (match === undefined) continue;
    if (match === null) return 0;
    return addOverrideEdge(
      context.graph,
      context.classId,
      match,
      SINGLE_ANCESTOR_OVERRIDE_CONFIDENCE,
      `single-ancestor override: ${className}::${own.properties.name}()`,
      emitted,
    );
  }
  return 0;
}

function emitSingleAncestorOverrides(
  graph: KnowledgeGraph,
  adjacency: Adjacency,
  substitutions?: HeritageSubstitutions,
): number {
  const emitted = new Set<string>();
  let count = 0;
  for (const classId of adjacency.parentMap.keys()) {
    const language = graph.getNode(classId)?.properties.language as SupportedLanguages | undefined;
    if (!language) continue;
    const provider = getProvider(language);
    if (provider.mroStrategy === 'qualified-syntax') continue;
    const ownMethods = adjacency.methodMap.get(classId);
    if (!ownMethods?.length) continue;
    const parents = extendsClassParents(graph, adjacency, classId);
    if (!parents.length) continue;
    const context = {
      graph,
      classId,
      provider,
      substitutions,
      specialize: substitutions?.forClass(classId, adjacency.parentMap),
    };
    const ancestors = orderedAncestorMethods(context, adjacency, parents);
    for (const methodId of ownMethods) {
      const own = getOverrideMethod(graph, methodId);
      if (own) count += emitNearestOverride(context, own, ancestors, emitted);
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function computeMRO(
  graph: KnowledgeGraph,
  substitutions?: HeritageSubstitutions,
): MROResult {
  const adjacency = buildAdjacency(graph);
  const { parentMap, methodMap, parentEdgeType } = adjacency;
  const c3Cache = new Map<string, string[] | null>();
  const entries: MROEntry[] = [];
  let overrideEdges = 0;
  let ambiguityCount = 0;

  // Reuse the ancestor walks during interface method matching.
  const ancestorsMap = new Map<string, string[]>();
  const edgeTypesMap = new Map<string, EdgeTypes>();
  for (const [classId, directParents] of parentMap) {
    if (!directParents.length) continue;
    const classNode = graph.getNode(classId);
    const language = classNode?.properties.language as SupportedLanguages | undefined;
    if (!language) continue;
    const provider = getProvider(language);
    const strategy = provider.mroStrategy;
    const ancestors =
      strategy === 'depth-first'
        ? depthFirstAncestors(classId, directParents, parentMap)
        : gatherAncestors(classId, parentMap);
    const edgeTypes = buildTransitiveEdgeTypes(
      classId,
      parentMap,
      parentEdgeType,
      provider.implementsIsContractOnly,
    );
    ancestorsMap.set(classId, ancestors);
    edgeTypesMap.set(classId, edgeTypes);

    const order =
      strategy === 'c3' ? (c3Linearize(classId, parentMap, c3Cache) ?? ancestors) : ancestors;
    const mro = order
      .map((id) => graph.getNode(id)?.properties.name)
      .filter((name): name is string => name !== undefined);
    const collisions = collectMroAmbiguities(graph, classId, order, methodMap, provider, edgeTypes);
    entries.push({
      classId,
      className: classNode.properties.name,
      language,
      mro,
      ambiguities: collisions.ambiguities,
    });
    overrideEdges += collisions.overrideEdges;
    ambiguityCount += collisions.ambiguityCount;
  }

  overrideEdges += emitSingleAncestorOverrides(graph, adjacency, substitutions);
  const methodImplementsEdges = emitMethodImplementsEdges(
    graph,
    parentMap,
    methodMap,
    parentEdgeType,
    ancestorsMap,
    edgeTypesMap,
    substitutions,
  );
  return { entries, overrideEdges, ambiguityCount, methodImplementsEdges };
}

// ---------------------------------------------------------------------------
// METHOD_IMPLEMENTS edge emission
// ---------------------------------------------------------------------------

/**
 * Check if two parameter type arrays match.
 * When either side has no type info, fall back to parameterCount comparison
 * (arity-compatible matching). If both have parameterCount and they differ,
 * return no match. If counts match, return confident match. If either count
 * is undefined, return lenient (non-confident) match.
 *
 * Returns `{ match, confident }`:
 * - Exact type match → `{ match: true, confident: true }`
 * - Arity match (both have parameterCount, counts equal) → `{ match: true, confident: true }`
 * - Lenient (either side lacks types AND lacks parameterCount) → `{ match: true, confident: false }`
 * - No match → `{ match: false, confident: false }`
 */
function parameterTypesMatch(
  a: string[] | null,
  b: string[],
  aParamCount?: number,
  bParamCount?: number,
): { match: boolean; confident: boolean } {
  if (a === null) return { match: false, confident: false };
  // If one side is variadic and the other isn't, types may match superficially
  // but the methods aren't guaranteed to be interchangeable
  if ((aParamCount === undefined) !== (bParamCount === undefined)) {
    return { match: true, confident: false };
  }

  if (a.length === 0 || b.length === 0) {
    // Fall back to arity check when type info is missing
    if (aParamCount !== undefined && bParamCount !== undefined) {
      return { match: aParamCount === bParamCount, confident: aParamCount === bParamCount };
    }
    return { match: true, confident: false }; // lenient when either count is unknown
  }
  if (a.length !== b.length) return { match: false, confident: false };
  const exact = a.every((t, i) => t === b[i]);
  return { match: exact, confident: exact };
}

function implementationKeys(
  node: GraphNode,
  owner: string,
  contract: string,
  signatures: readonly MethodContract[] | undefined,
  specialize: SpecializeMethod | undefined,
) {
  const keys: (SpecializedMethodContract & { key: string })[] = [];
  const single = signatures ? undefined : methodContractSignatures.get(node)?.single;
  for (const signature of signatures ?? [single ?? (node.properties as MethodContract)]) {
    const params = signature.parameterTypes ?? [];
    if (signature.variadic ? !params.length : params.length !== signature.parameterCount) return;
    if (!params.every(Boolean)) return;
    const receiver = specializeReturn(
      specialize,
      owner,
      node.id,
      signature.receiverType,
      contract,
      true,
    );
    if (signature.receiverType !== undefined && !receiver) return;
    const types = specialize ? specialize(owner, node.id, params, contract, true, true) : params;
    const result = specializeReturn(
      specialize,
      owner,
      node.id,
      signature.returnType,
      contract,
      true,
    );
    const minimum = signature.requiredParameterCount ?? signature.parameterCount;
    if (!types?.every(Boolean) || minimum === undefined) return;
    keys.push({
      key: JSON.stringify([types, result, !!signature.variadic, receiver]),
      receiver,
      minimum,
      variadic: !!signature.variadic,
      types,
      result,
    });
  }
  return keys;
}

/** A shared method node satisfies an overloaded contract only when every
 * public signature is present. The implementation can have a broader,
 * non-callable signature, so never use it to fill a missing public overload. */
function matchesMethodContract(
  method: GraphNode,
  owner: string,
  contract: GraphNode,
  contractOwner: string,
  expected: string[],
  specialize?: ReturnType<HeritageSubstitutions['forClass']>,
): { match: boolean; confident: boolean } {
  const declared = (method.properties.parameterTypes as string[] | undefined) ?? [];
  const implementation = methodContractSignatures.get(method);
  const supplied = implementation?.signatures;
  const required = methodContractSignatures.get(contract)?.signatures;
  if (!supplied && !required)
    return parameterTypesMatch(
      specialize ? specialize(owner, method.id, declared, contractOwner) : declared,
      expected,
      method.properties.parameterCount as number | undefined,
      contract.properties.parameterCount as number | undefined,
    );
  const visibility = method.properties.visibility;
  if (
    contract.properties.visibility === 'public' &&
    (visibility === 'private' || visibility === 'protected')
  )
    return { match: false, confident: false };
  const keys = implementationKeys(method, owner, contractOwner, supplied, specialize);
  const target = implementationKeys(contract, contractOwner, contractOwner, required, specialize);
  if (!keys?.length || !target?.length) return { match: false, confident: false };
  // Equal types can have different required prefixes. An implementation
  // can accept fewer arguments than the contract requires, never more.
  const exact = new Map<string, number>();
  for (const { key, minimum } of keys)
    exact.set(key, Math.min(minimum, exact.get(key) ?? Infinity));
  const covers = implementation?.coversOverload;
  const match = target.every(
    (required) =>
      !!required.result &&
      ((exact.get(required.key) ?? Infinity) <= required.minimum ||
        (!!covers && keys.some((candidate) => covers(candidate, required)))),
  );
  return { match, confident: match };
}

// A missing flag means the provider did not classify the receiver.
function compatibleMethodReceivers(
  separate: boolean | undefined,
  left: boolean | undefined,
  right: boolean | undefined,
): boolean {
  return !separate || left === undefined || right === undefined || left === right;
}

type MethodImplementation = { methodId: string; confident: boolean };

/** Only an absent declaration (undefined) permits inherited lookup.
 * A same-side declaration that is incompatible or ambiguous blocks it. */
function matchOwnImplementation(
  candidates: readonly GraphNode[] | undefined,
  classId: string,
  contract: GraphNode,
  contractOwner: string,
  expected: string[],
  specialize: SpecializeMethod | undefined,
  separate: boolean | undefined,
): MethodImplementation | null | undefined {
  if (!candidates) return undefined;
  let winner: MethodImplementation | undefined;
  let declared = false;
  for (const candidate of candidates) {
    if (
      !compatibleMethodReceivers(
        separate,
        candidate.properties.isStatic,
        contract.properties.isStatic,
      )
    )
      continue;
    declared = true;
    const result = matchesMethodContract(
      candidate,
      classId,
      contract,
      contractOwner,
      expected,
      specialize,
    );
    if (!result.match) continue;
    if (winner) return null;
    winner = { methodId: candidate.id, confident: result.confident };
  }
  return declared ? (winner ?? null) : undefined;
}

/**
 * For each concrete class that implements/extends an interface or trait,
 * find methods in the class that implement methods defined in the interface
 * and emit METHOD_IMPLEMENTS edges: ConcreteMethod → InterfaceMethod.
 *
 * Method node IDs include a `#<paramCount>` arity suffix, so overloaded
 * methods with different parameter counts are distinct nodes in the graph.
 * For same-arity overloads with different parameter types, a `~type1,type2`
 * suffix is appended when type info is available (issue #651), producing
 * distinct nodes that `parameterTypesMatch` can resolve to correct edges.
 */
function emitMethodImplementsEdges(
  graph: KnowledgeGraph,
  parentMap: Map<string, string[]>,
  methodMap: Map<string, string[]>,
  parentEdgeType: Map<string, EdgeTypes>,
  ancestorsMap: Map<string, string[]>,
  edgeTypesMap: Map<string, EdgeTypes>,
  substitutions?: HeritageSubstitutions,
): number {
  let edgeCount = 0;

  for (const classId of parentMap.keys()) {
    const classNode = graph.getNode(classId);
    if (!classNode || classNode.label === 'Interface' || classNode.label === 'Trait') continue;
    const language = classNode.properties.language as SupportedLanguages | undefined;
    const provider = language && getProvider(language);
    if (provider?.providesStructuralMethodImplementations) continue;
    const separate = provider?.separateStaticAndInstanceMethods;

    // Get this class's own methods
    const ownMethodIds = methodMap.get(classId) ?? [];
    let specialize: ReturnType<HeritageSubstitutions['forClass']> | undefined;

    const ownMethodsByName = new Map<string, GraphNode[]>();
    for (const methodId of ownMethodIds) {
      const methodNode = graph.getNode(methodId);
      if (!methodNode || methodNode.label === 'Property') continue;
      // Abstract methods don't satisfy interface contracts
      if (methodNode.properties.isAbstract === true) continue;
      const name = methodLookupName(methodNode);
      let bucket = ownMethodsByName.get(name);
      if (!bucket) {
        bucket = [];
        ownMethodsByName.set(name, bucket);
      }
      bucket.push(methodNode);
    }

    // Use pre-computed ancestors and edge types; fall back to computing if missing (safety)
    const allAncestors = ancestorsMap.get(classId) ?? gatherAncestors(classId, parentMap);
    const ancestorEdgeTypes =
      edgeTypesMap.get(classId) ?? buildTransitiveEdgeTypes(classId, parentMap, parentEdgeType);

    // Dedup set: avoid duplicate edges from diamond paths
    const emitted = new Set<string>();

    // For each ancestor, check if it's an interface/trait or classified as IMPLEMENTS
    for (const ancestorId of allAncestors) {
      const ancestorNode = graph.getNode(ancestorId);
      if (!ancestorNode) continue;

      const isInterfaceLike = ancestorNode.label === 'Interface' || ancestorNode.label === 'Trait';
      const classifiedEdgeType = ancestorEdgeTypes.get(ancestorId);
      if (!isInterfaceLike && (!classifiedEdgeType || classifiedEdgeType === 'EXTENDS')) continue;

      // Get ancestor's methods
      const ancestorMethodIds = methodMap.get(ancestorId) ?? [];

      for (const ancestorMethodId of ancestorMethodIds) {
        const ancestorMethodNode = graph.getNode(ancestorMethodId);
        if (!ancestorMethodNode || ancestorMethodNode.label === 'Property') continue;
        if (methodContractSignatures.get(ancestorMethodNode)?.signatures?.length === 0) continue;

        specialize ??= substitutions?.forClass(classId, parentMap);
        const ancestorName = methodLookupName(ancestorMethodNode);
        const declaredTypes =
          (ancestorMethodNode.properties.parameterTypes as string[] | undefined) ?? [];
        const ancestorParamTypes = specialize
          ? specialize(ancestorId, ancestorMethodId, declaredTypes)
          : declaredTypes;
        if (ancestorParamTypes === null) continue;

        let winner = matchOwnImplementation(
          ownMethodsByName.get(ancestorName),
          classId,
          ancestorMethodNode,
          ancestorId,
          ancestorParamTypes,
          specialize,
          separate,
        );
        // A declaration without a unique match blocks inherited implementations.
        if (winner === null) continue;
        winner ??= findInheritedMethod(
          classId,
          ancestorName,
          ancestorParamTypes,
          graph,
          parentMap,
          methodMap,
          parentEdgeType,
          ancestorMethodNode,
          ancestorId,
          specialize,
          separate,
        );
        if (!winner || winner.methodId === ancestorMethodId) continue;
        const edgeKey = `${winner.methodId}->${ancestorMethodId}`;
        if (emitted.has(edgeKey)) continue;
        emitted.add(edgeKey);

        graph.addRelationship({
          id: generateId('METHOD_IMPLEMENTS', edgeKey),
          sourceId: winner.methodId,
          targetId: ancestorMethodId,
          type: 'METHOD_IMPLEMENTS',
          confidence: winner.confident
            ? EdgeConfidence.methodImplementationMatch
            : EdgeConfidence.methodImplementationLenientMatch,
          reason: '',
        });
        edgeCount++;
      }
    }
  }

  return edgeCount;
}

/**
 * Walk the class's EXTENDS chain to find the nearest concrete method matching
 * the given name and parameter signature. If the EXTENDS chain yields no match,
 * fall back to IMPLEMENTS parents and check for non-abstract default methods
 * (e.g. Java default interface methods, Kotlin interface defaults).
 * Returns the first matching method found in BFS order, or null.
 */
function findInheritedMethod(
  classId: string,
  methodName: string,
  targetParamTypes: string[],
  graph: KnowledgeGraph,
  parentMap: Map<string, string[]>,
  methodMap: Map<string, string[]>,
  parentEdgeType: Map<string, EdgeTypes>,
  /** Method to exclude from results (prevents self-edges when the ancestor
   *  method being matched lives on an IMPLEMENTS parent). */
  contract: GraphNode,
  contractOwner: string,
  specialize?: ReturnType<HeritageSubstitutions['forClass']>,
  separate?: boolean,
): MethodImplementation | null {
  const targetStatic = contract.properties.isStatic;
  const visited = new Set<string>();
  const queue: string[] = [];

  // Seed with direct EXTENDS parents only
  const directParents = parentMap.get(classId) ?? [];
  const directEdges = parentEdgeType.get(classId);
  for (const pid of directParents) {
    const et = directEdges?.get(pid);
    if (extendsParent(et)) {
      // Also check that the parent is not an Interface/Trait
      const parentNode = graph.getNode(pid);
      if (parentNode && parentNode.label !== 'Interface' && parentNode.label !== 'Trait') {
        queue.push(pid);
      }
    }
  }

  // Level-order BFS: process all ancestors at the current depth before
  // advancing. Once any match is found at depth D, finish that depth and stop.
  // Diamond dedup: same methodId via two paths at the same depth = 1 match.
  let currentLevel = [...queue];

  while (currentLevel.length > 0) {
    const matches = new Map<string, MethodImplementation>();
    const nextLevel: string[] = [];

    for (const ancestorId of currentLevel) {
      if (visited.has(ancestorId)) continue;
      visited.add(ancestorId);

      // Check this ancestor's methods
      const methods = methodMap.get(ancestorId) ?? [];
      for (const mid of methods) {
        const mNode = graph.getNode(mid);
        if (!mNode || mNode.label === 'Property') continue;
        // Abstract inherited methods don't count as concrete implementations
        if (mNode.properties.isAbstract === true) continue;
        if (
          methodLookupName(mNode) !== methodName ||
          !compatibleMethodReceivers(separate, mNode.properties.isStatic, targetStatic)
        )
          continue;

        const ptResult = matchesMethodContract(
          mNode,
          ancestorId,
          contract,
          contractOwner,
          targetParamTypes,
          specialize,
        );
        if (ptResult.match) {
          matches.set(mid, { methodId: mid, confident: ptResult.confident });
        }
      }

      // Collect EXTENDS parents for the next depth level
      const grandparents = parentMap.get(ancestorId) ?? [];
      const ancestorEdges = parentEdgeType.get(ancestorId);
      for (const gp of grandparents) {
        if (visited.has(gp)) continue;
        const gpEdge = ancestorEdges?.get(gp);
        if (extendsParent(gpEdge)) {
          const gpNode = graph.getNode(gp);
          if (gpNode && gpNode.label !== 'Interface' && gpNode.label !== 'Trait') {
            nextLevel.push(gp);
          }
        }
      }
    }

    // If any matches found at this depth, decide and stop
    if (matches.size === 1) return matches.values().next().value!;
    if (matches.size > 1) return null; // ambiguous at same depth

    currentLevel = nextLevel;
  }

  // ── Second pass: walk IMPLEMENTS parents AND their interface ancestry ──
  // Only reached when the EXTENDS chain yielded no match.
  // BFS through interface/trait hierarchy to find default (non-abstract) methods.
  const implBfsQueue: string[] = [];
  for (const pid of directParents) {
    const et = directEdges?.get(pid);
    if (et === 'IMPLEMENTS') {
      implBfsQueue.push(pid);
    }
  }

  // Collect all matches from the IMPLEMENTS BFS — return null if ambiguous (>1 match)
  const implMatches: MethodImplementation[] = [];
  const implVisited = new Set<string>();
  while (implBfsQueue.length > 0) {
    const ifaceId = implBfsQueue.shift()!;
    if (implVisited.has(ifaceId)) continue;
    implVisited.add(ifaceId);

    // Only process Interface/Trait nodes — Dart `implements Class` does not
    // inherit method bodies, so Class/Struct/Enum parents must be skipped.
    const ifaceNode = graph.getNode(ifaceId);
    if (!ifaceNode || (ifaceNode.label !== 'Interface' && ifaceNode.label !== 'Trait')) continue;

    // Check this interface/trait's methods for a non-abstract default
    const methods = methodMap.get(ifaceId) ?? [];
    for (const mid of methods) {
      if (mid === contract.id) continue; // prevent self-edges
      const mNode = graph.getNode(mid);
      if (!mNode || mNode.label === 'Property') continue;
      if (mNode.properties.isAbstract === true) continue;
      if (
        methodLookupName(mNode) !== methodName ||
        !compatibleMethodReceivers(separate, mNode.properties.isStatic, targetStatic)
      )
        continue;

      const ptResult = matchesMethodContract(
        mNode,
        ifaceId,
        contract,
        contractOwner,
        targetParamTypes,
        specialize,
      );
      if (ptResult.match) {
        implMatches.push({ methodId: mid, confident: ptResult.confident });
      }
    }

    // Walk this interface's parents (interface-extends-interface chains)
    const ifaceParents = parentMap.get(ifaceId) ?? [];
    for (const gp of ifaceParents) {
      if (!implVisited.has(gp)) implBfsQueue.push(gp);
    }
  }

  // Ambiguous: multiple interfaces provide the same default method
  if (implMatches.length === 1) return implMatches[0];
  return null; // 0 matches or ambiguous (>1)
}

/**
 * Build transitive edge types for a class using BFS from the class to all ancestors.
 *
 * Known limitation: BFS first-reach heuristic can misclassify an interface as
 * EXTENDS if it's reachable via a class chain before being seen via IMPLEMENTS.
 * E.g. if BaseClass also implements IFoo, IFoo may be classified as EXTENDS.
 * This affects C#/Java/Kotlin conflict resolution in rare diamond hierarchies.
 */
function buildTransitiveEdgeTypes(
  classId: string,
  parentMap: Map<string, string[]>,
  parentEdgeType: Map<string, EdgeTypes>,
  contractOnly = false,
): EdgeTypes {
  const result: EdgeTypes = new Map();
  const directEdges = parentEdgeType.get(classId);
  if (!directEdges) return result;

  // When contracts do not supply methods, preserve both paths to a base
  // that is also implemented. Each ancestor enters the queue at most twice.
  const queue: Array<{ id: string; relation: ParentRelation }> = [];
  function enqueue(id: string, relation: ParentRelation) {
    const seen = result.get(id);
    if (seen && (!contractOnly || seen === relation || seen === 'BOTH')) return;
    const next = seen ? 'BOTH' : relation;
    result.set(id, next);
    queue.push({ id, relation: next });
  }

  for (const [id, relation] of directEdges) enqueue(id, relation);
  for (const { id, relation } of queue) {
    for (const parent of parentMap.get(id) ?? []) {
      const link = contractOnly ? parentEdgeType.get(id)?.get(parent) : undefined;
      enqueue(parent, inheritedRelation(relation, link));
    }
  }

  return result;
}

function inheritedRelation(relation: ParentRelation, link?: ParentRelation): ParentRelation {
  if (relation === 'IMPLEMENTS' || link === 'IMPLEMENTS') return 'IMPLEMENTS';
  if (link === 'BOTH') return 'BOTH';
  return relation;
}
