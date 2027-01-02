/**
 * Flow-insensitive, inclusion-based resolution for calls through callable
 * values. Providers own syntax recognition; this pass consumes only the
 * JSON-safe facts carried by ParsedFile.
 */

import type {
  CallableFlowExpectedSignature,
  CallableFlowFormalSite,
  CallableFlowInvokeSite,
  CallableFlowOperand,
  CallableFlowSite,
  ImportEdge,
  NodeLabel,
  ParameterTypeClass,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  ScopeLookupPolicy,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import { EdgeConfidence, makeScopeId, nameClaimsFor, selectClaimsAtScope } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { CalleeIdAccumulator } from '../graph-bridge/callee-id-sink.js';
import { tryEmitEdgeWithExplicitTargetId } from '../graph-bridge/edges.js';
import {
  resolveCallerGraphId,
  resolveDefGraphId,
  simpleQualifiedName,
} from '../graph-bridge/ids.js';
import {
  claimedClassValue,
  resolveInheritanceBaseInScope,
  lookupNameClaim,
  findReceiverTypeBinding,
} from '../scope/walkers.js';
import {
  declaredNamespaceValue,
  publishedImportMember,
} from '../scope/published-namespace-member.js';
import { definitionIdPosition } from '../utils/definition-id.js';
import { narrowOverloadCandidates } from './overload-narrowing.js';
import { selectedCallKey } from './provider-call-outcome.js';
import { classOfQualifiedTypeSpelling } from './compound-receiver.js';
import type { ScopeResolver } from '../contract/scope-resolver.js';

/**
 * Per-site dispatch-target cap. Above it the site is treated as overflowed and
 * its edges are dropped — a cliff, so a repo with a legitimately wide dispatch
 * table (33+ candidates on one callable site) loses the whole call chain.
 *
 * Override via `GITNEXUS_MAX_CALLABLE_VALUE_TARGETS` for such repos.
 */
export const MAX_CALLABLE_VALUE_TARGETS = (() => {
  const env = Number(process.env.GITNEXUS_MAX_CALLABLE_VALUE_TARGETS);
  return Number.isInteger(env) && env >= 1 ? env : 32;
})();

interface Target {
  readonly id: string;
  readonly def: SymbolDefinition;
}

interface FileFact {
  readonly filePath: string;
  readonly site: CallableFlowSite;
}

interface FileInvoke {
  readonly filePath: string;
  readonly site: CallableFlowInvokeSite;
}

export interface CallableValueFlowWarning {
  readonly language: string;
  readonly context: string;
  readonly candidateCount: number;
  readonly cap: number;
}

export interface CallableValueFlowResult {
  readonly emitted: number;
  readonly resolvedInvokes: number;
  readonly ambiguousInvokes: number;
  readonly unmatchedInvokes: number;
  readonly iterations: number;
}

export interface EmitCallableValueFlowInput {
  readonly graph: KnowledgeGraph;
  readonly scopes: ScopeResolutionIndexes;
  readonly parsedFiles: readonly ParsedFile[];
  readonly nodeLookup: GraphNodeLookup;
  readonly calleeIds: CalleeIdAccumulator;
  readonly language: string;
  readonly collapseByCallerTarget?: boolean;
  readonly isCallableValueTarget?: (def: SymbolDefinition) => boolean;
  readonly hasFileLocalCallableLinkage?: (def: SymbolDefinition) => boolean;
  readonly onWarn?: (warning: CallableValueFlowWarning) => void;
  /** When set, skip a second `collectDeferredIndirectSites` walk. */
  readonly deferredIndirectSites?: ReadonlySet<string>;
  readonly invocationFilters?: DeferredIndirectCollection['invocationFilters'];
  /** Member invokes whose direct registrations are owned by property dispatch.
   * If the fan-out cap allows emission, calleeIds already carries those targets into actual→formal flow. */
  readonly handledPropertyCalls?: ReadonlySet<string>;
  /** When set, skip a second `referenceSites` signature walk. */
  readonly callSignaturesBySite?: ReadonlyMap<string, CallableFlowExpectedSignature>;
  /** `ScopeResolver.qualifiedTypeLookupSpelling` and its visibility filter, so a
   *  bound member (`f := p.Save`) types `p` the way receiver-bound calls do. */
  readonly qualifiedTypeLookupSpelling?: ScopeResolver['qualifiedTypeLookupSpelling'];
  readonly isNamespaceMemberVisible?: ScopeResolver['isNamespaceMemberVisible'];
  readonly separateStaticAndInstanceMethods?: boolean;
}

type InvocationFilter = (definition: SymbolDefinition) => boolean;

function onlyUnmatchedRange(ranges: ReadonlySet<string>, matched: ReadonlySet<string>) {
  let unmatched: string | undefined;
  for (const key of ranges) {
    if (matched.has(key)) continue;
    if (unmatched !== undefined) return;
    unmatched = key;
  }
  return unmatched;
}

// Full range sets are only needed at starts with a mismatched call.
// Pair exact spans first, then allow a single unambiguous wrapper.
function matchCallRanges(parsed: ParsedFile, starts: ReadonlySet<string>) {
  const wrappers = new Map<string, string>();
  if (starts.size === 0) return wrappers;
  const ranges = new Map<string, { references: Set<string>; invokes: Set<string> }>();
  for (const start of starts) ranges.set(start, { references: new Set(), invokes: new Set() });
  for (const site of parsed.callableFlowSites ?? []) {
    if (site.kind !== 'invoke') continue;
    const start = callableFlowSiteKey(parsed.filePath, site.callSite);
    ranges.get(start)?.invokes.add(selectedCallKey(parsed.filePath, site.callSite));
  }
  for (const site of parsed.referenceSites) {
    if (site.kind !== 'call') continue;
    const start = callableFlowSiteKey(parsed.filePath, site.atRange);
    ranges.get(start)?.references.add(selectedCallKey(parsed.filePath, site.atRange));
  }
  for (const { references, invokes } of ranges.values()) {
    const reference = onlyUnmatchedRange(references, invokes);
    if (!reference) continue;
    const invoke = onlyUnmatchedRange(invokes, references);
    if (invoke) wrappers.set(reference, invoke);
  }
  return wrappers;
}

function callFlowRanges(parsed: ParsedFile) {
  const invokeStarts = new Set<string>();
  const invokeKeys = new Set<string>();
  const argumentKeys = new Set<string>();
  for (const site of parsed.callableFlowSites ?? []) {
    if (site.kind === 'argument') argumentKeys.add(selectedCallKey(parsed.filePath, site.callSite));
    if (site.kind !== 'invoke') continue;
    invokeStarts.add(callableFlowSiteKey(parsed.filePath, site.callSite));
    invokeKeys.add(selectedCallKey(parsed.filePath, site.callSite));
  }
  const canonical = new Set<string>();
  const mismatches = new Set<string>();
  if (invokeStarts.size === 0)
    return { canonical, argumentKeys, wrappers: new Map<string, string>() };
  for (const site of parsed.referenceSites) {
    if (site.kind !== 'call') continue;
    const start = callableFlowSiteKey(parsed.filePath, site.atRange);
    if (!invokeStarts.has(start)) continue;
    canonical.add(start);
    if (!invokeKeys.has(selectedCallKey(parsed.filePath, site.atRange))) mismatches.add(start);
  }
  return { canonical, argumentKeys, wrappers: matchCallRanges(parsed, mismatches) };
}

function recordCallSignature(
  signatures: Map<string, CallableFlowExpectedSignature>,
  key: string,
  site: ReferenceSite,
) {
  const signature: CallableFlowExpectedSignature = {
    ...(site.arity !== undefined ? { parameterCount: site.arity } : {}),
    ...(site.argumentTypes !== undefined ? { parameterTypes: site.argumentTypes } : {}),
    ...(site.argumentTypeClasses !== undefined
      ? { parameterTypeClasses: site.argumentTypeClasses }
      : {}),
  };
  const previous = signatures.get(key);
  if (previous === undefined || signatureEvidence(signature) > signatureEvidence(previous)) {
    signatures.set(key, signature);
  }
}

// Use the same reference-to-invoke match for filtering and overload selection,
// including when the solver has to build its own signature index.
function collectInvocationEvidence(
  parsed: ParsedFile,
  signatures: Map<string, CallableFlowExpectedSignature>,
  recordFilter?: (site: ReferenceSite, key: string, invoke?: string) => void,
) {
  if (!parsed.callableFlowSites?.length) return;
  const { canonical, argumentKeys, wrappers } = callFlowRanges(parsed);
  if (canonical.size === 0 && argumentKeys.size === 0) return;
  for (const site of parsed.referenceSites) {
    if (site.kind !== 'call') continue;
    const key = selectedCallKey(parsed.filePath, site.atRange);
    const argument = argumentKeys.has(key);
    // Direct calls can pass callbacks without an indirect invoke.
    if (!argument && !canonical.has(callableFlowSiteKey(parsed.filePath, site.atRange))) continue;
    const invoke = wrappers.get(key);
    recordFilter?.(site, key, invoke);
    if (argument) recordCallSignature(signatures, key, site);
    if (invoke && argumentKeys.has(invoke)) recordCallSignature(signatures, invoke, site);
  }
  return canonical;
}

export interface DeferredIndirectCollection {
  /** The free/reference skip set uses start positions. Call evidence below
   * belongs to a single expression, including its end position. */
  readonly sites: ReadonlySet<string>;
  readonly invocationFilters?: ReadonlyMap<string, InvocationFilter>;
  readonly callSignaturesBySite: ReadonlyMap<string, CallableFlowExpectedSignature>;
}

/** Position key shared with the existing free/reference skip-set contract. */
export function callableFlowSiteKey(
  filePath: string,
  range: { readonly startLine: number; readonly startCol: number },
): string {
  return `${filePath}:${range.startLine}:${range.startCol}`;
}

/**
 * Return only invoke sites that join to a canonical call ReferenceSite.
 * Malformed/stale facts never suppress ordinary resolution.
 */
export function collectDeferredIndirectSites(
  parsedFiles: readonly ParsedFile[],
  scopes?: ScopeResolutionIndexes,
): ReadonlySet<string> {
  return collectDeferredIndirectCollection(parsedFiles, scopes).sites;
}

/** Collect signatures only for argument facts consumed by indirect-call flow. */
export function collectDeferredIndirectCollection(
  parsedFiles: readonly ParsedFile[],
  scopes?: ScopeResolutionIndexes,
  filter?: ScopeResolver['callableValueFilter'],
): DeferredIndirectCollection {
  let invocationFilters: Map<string, InvocationFilter> | undefined;
  const out = new Set<string>();
  const callSignaturesBySite = new Map<string, CallableFlowExpectedSignature>();
  // Ordinary methods also produce formal/argument facts. Without an invoke
  // there is no indirect edge to resolve; indexing every direct call here kept
  // an otherwise unused signature object and position string per call (#3695).
  if (
    !parsedFiles.some((parsed) => parsed.callableFlowSites?.some((site) => site.kind === 'invoke'))
  ) {
    return { sites: out, callSignaturesBySite };
  }
  const flowCells = collectFlowCells(parsedFiles, scopes);
  for (const parsed of parsedFiles) {
    const canonical = collectInvocationEvidence(
      parsed,
      callSignaturesBySite,
      (site, key, invoke) => {
        const accepts = scopes && filter?.(site, parsed.filePath, scopes);
        if (!accepts) return;
        invocationFilters ??= new Map();
        invocationFilters.set(key, accepts);
        if (invoke) invocationFilters.set(invoke, accepts);
      },
    );
    if (!canonical?.size) continue;
    for (const site of parsed.callableFlowSites ?? []) {
      if (site.kind !== 'invoke') continue;
      const key = callableFlowSiteKey(parsed.filePath, site.callSite);
      if (canonical.has(key) && shouldDeferInvoke(parsed.filePath, site, flowCells, scopes)) {
        out.add(key);
      }
    }
  }
  if (out.size === 0) callSignaturesBySite.clear();
  return { sites: out, callSignaturesBySite, ...(invocationFilters && { invocationFilters }) };
}

function collectFlowCells(parsedFiles: readonly ParsedFile[], scopes?: ScopeResolutionIndexes) {
  const flowCells = new Set<string>();
  if (scopes !== undefined) {
    for (const parsed of parsedFiles) {
      for (const site of parsed.callableFlowSites ?? []) {
        const operand = flowCellOperand(site);
        if (operand !== undefined) {
          flowCells.add(
            canonicalBindingKey(parsed.filePath, operand, scopes, site.kind !== 'store'),
          );
        }
      }
    }
  }
  return flowCells;
}

function shouldDeferInvoke(
  filePath: string,
  site: CallableFlowInvokeSite,
  flowCells: ReadonlySet<string>,
  scopes?: ScopeResolutionIndexes,
) {
  if (!scopes) return true;
  // Published members have an owner. A write to some other receiver's
  // same-named field cannot redefine this namespace's member.
  if (
    site.receiver &&
    site.invocationKind === 'indirect' &&
    declaredNamespaceValue(
      site.receiver.qualifiedName ?? site.receiver.name,
      site.callee.name,
      site.inScope,
      scopes,
      site.callSite,
    ) !== undefined
  )
    return false;
  return (
    site.invocationKind === 'member-pointer' ||
    site.callee.indirection > 0 ||
    flowCells.has(canonicalBindingKey(filePath, site.callee, scopes))
  );
}

function flowCellOperand(site: CallableFlowSite): CallableFlowOperand | undefined {
  switch (site.kind) {
    case 'seed':
    case 'copy':
    case 'alias':
    case 'address':
    case 'load':
      return site.destination;
    case 'store':
      return site.pointer;
    case 'formal':
      return site.binding;
    case 'argument':
    case 'invoke':
      return undefined;
  }
}

// A captured member store can be in a different lexical region from a
// later copy. Only reclassify a declaration reference when the receiver's
// write history proves the value was replaced at this source position.
function copyWrittenMember(
  site: CallableFlowSite,
  scopes: ScopeResolutionIndexes,
): CallableFlowSite {
  if (
    site.kind !== 'seed' ||
    !site.targetQualifiedName ||
    site.expectedSignature ||
    site.destination.qualifiedName === site.targetQualifiedName
  )
    return site;
  const { destination, targetRange, targetQualifiedName, targetName } = site;
  if (!assignedMember(destination.inScope, targetQualifiedName, scopes, targetRange)) return site;
  return {
    kind: 'copy',
    destination,
    source: {
      name: targetName,
      qualifiedName: targetQualifiedName,
      inScope: destination.inScope,
      atRange: targetRange,
      indirection: 0,
      addressOf: false,
      expressionKind: 'bound-member',
    },
  };
}

export function emitCallableValueFlow(input: EmitCallableValueFlowInput): CallableValueFlowResult {
  const facts: FileFact[] = [];
  const invokes: FileInvoke[] = [];
  const canonicalInvokeKeys =
    input.deferredIndirectSites ?? collectDeferredIndirectSites(input.parsedFiles, input.scopes);
  let unmatchedInvokes = 0;
  for (const parsed of input.parsedFiles) {
    for (const site of parsed.callableFlowSites ?? []) {
      if (site.kind === 'invoke') {
        const key = callableFlowSiteKey(parsed.filePath, site.callSite);
        if (input.handledPropertyCalls?.has(selectedCallKey(parsed.filePath, site.callSite)))
          continue;
        if (canonicalInvokeKeys.has(key)) invokes.push({ filePath: parsed.filePath, site });
        else unmatchedInvokes++;
      } else {
        facts.push({ filePath: parsed.filePath, site: copyWrittenMember(site, input.scopes) });
      }
    }
  }
  // Facts propagate values only to the fixed set of canonical invokes. If it
  // is empty, building whole-workspace callable indexes cannot emit an edge.
  if (invokes.length === 0) {
    return { emitted: 0, resolvedInvokes: 0, ambiguousInvokes: 0, unmatchedInvokes, iterations: 0 };
  }

  const targetsByBinding = new Map<string, Map<string, Target>>();
  const addressesByBinding = new Map<string, Set<string>>();
  const overflowedTargets = new Set<string>();
  const overflowedAddresses = new Set<string>();
  const overflowWarnings = new Map<string, CallableValueFlowWarning>();
  const rawGraphTargets = buildGraphTargetIndex(
    input.scopes,
    input.nodeLookup,
    input.isCallableValueTarget,
    input.graph,
  );
  const rawTargetIndexes = buildCallableTargetIndexes(rawGraphTargets.values(), input.scopes);
  const { targets: graphTargets, aliasesByTargetId } = canonicalizeCallableDeclarations(
    rawGraphTargets,
    rawTargetIndexes,
    input.scopes,
    input.graph,
    input.hasFileLocalCallableLinkage,
  );
  const uniqueGraphTargets = dedupeTargets([...graphTargets.values()]);
  const globalBySimpleName = buildGlobalCallableIndex(uniqueGraphTargets);
  const targetIndexes: CallableTargetIndexes = {
    ...buildCallableTargetIndexes(uniqueGraphTargets, input.scopes),
    classOfQualifiedReceiver: qualifiedReceiverLookup(input),
    isStatic: input.separateStaticAndInstanceMethods
      ? (target) => input.graph.getNode(target.id)?.properties.isStatic === true
      : undefined,
  };

  // A definite write starts a separate value. Each bucket still has the full
  // dispatch cap for alternatives that can reach the same invocation.
  const bindingKey = (filePath: string, operand: CallableFlowOperand): string =>
    canonicalBindingKey(filePath, operand, input.scopes);
  const destinationKey = (filePath: string, operand: CallableFlowOperand): string =>
    canonicalBindingKey(filePath, operand, input.scopes, true);
  // Lexical binding lookup is suppressed ONLY for cells bound by formal
  // facts: a parameter whose grammar emits no declaration binding must not
  // adopt a same-named outer function. Value cells (copy/alias/store/load
  // destinations) keep their declaration in the inclusion union — reassigning
  // a declared function through its own name (`greet = other; greet()`) must
  // still count the declaration as a target, or an unresolvable RHS yields
  // zero CALLS for a call that resolved pre-flow (#2522 review finding 8).
  const formalConstrainedBindings = new Set<string>();
  for (const fact of facts) {
    if (fact.site.kind === 'formal') {
      formalConstrainedBindings.add(destinationKey(fact.filePath, fact.site.binding));
    }
  }

  const warnOverflow = (
    key: string,
    count: number,
    context: string,
    cap = MAX_CALLABLE_VALUE_TARGETS,
  ): void => {
    if (overflowWarnings.has(key)) return;
    overflowWarnings.set(key, {
      language: input.language,
      context,
      candidateCount: count,
      cap,
    });
  };

  // Dependency-indexed worklist. Each constraint records the target/address
  // cells it reads; only consumers of a changed cell are re-enqueued. This is
  // the finite inclusion worklist promised by the plan and avoids rescanning
  // every fact for every hop in a reverse-ordered copy chain.
  const workItems: Array<() => void> = [];
  const watchers = new Map<string, Set<number>>();
  const queue: number[] = [];
  const queued = new Set<number>();
  let activeWorkItem: number | undefined;
  const dependencyKey = (kind: 'target' | 'address' | 'call', key: string): string =>
    `${kind}\0${key}`;
  const watch = (kind: 'target' | 'address' | 'call', key: string): void => {
    if (activeWorkItem === undefined) return;
    const dependency = dependencyKey(kind, key);
    let bucket = watchers.get(dependency);
    if (bucket === undefined) {
      bucket = new Set();
      watchers.set(dependency, bucket);
    }
    bucket.add(activeWorkItem);
  };
  const schedule = (id: number): void => {
    if (queued.has(id)) return;
    queued.add(id);
    queue.push(id);
  };
  const notify = (kind: 'target' | 'address' | 'call', key: string): void => {
    for (const id of watchers.get(dependencyKey(kind, key)) ?? []) schedule(id);
  };
  const addWorkItem = (run: () => void): void => {
    const id = workItems.length;
    workItems.push(run);
    schedule(id);
  };

  const addTarget = (key: string, target: Target, context: string): boolean => {
    if (overflowedTargets.has(key)) return false;
    let bucket = targetsByBinding.get(key);
    if (bucket === undefined) {
      bucket = new Map();
      targetsByBinding.set(key, bucket);
    }
    if (bucket.has(target.id)) return false;
    if (bucket.size + 1 > MAX_CALLABLE_VALUE_TARGETS) {
      const count = bucket.size + 1;
      bucket.clear();
      overflowedTargets.add(key);
      warnOverflow(`target:${key}`, count, context);
      notify('target', key);
      return true;
    }
    bucket.set(target.id, target);
    notify('target', key);
    return true;
  };

  const addAddress = (key: string, cell: string, context: string): boolean => {
    if (overflowedAddresses.has(key)) return false;
    let bucket = addressesByBinding.get(key);
    if (bucket === undefined) {
      bucket = new Set();
      addressesByBinding.set(key, bucket);
    }
    if (bucket.has(cell)) return false;
    if (bucket.size + 1 > MAX_CALLABLE_VALUE_TARGETS) {
      const count = bucket.size + 1;
      bucket.clear();
      overflowedAddresses.add(key);
      warnOverflow(`address:${key}`, count, context);
      notify('address', key);
      return true;
    }
    bucket.add(cell);
    notify('address', key);
    return true;
  };

  const markTargetOverflow = (key: string, context: string): boolean => {
    if (overflowedTargets.has(key)) return false;
    targetsByBinding.get(key)?.clear();
    overflowedTargets.add(key);
    warnOverflow(`target:${key}`, MAX_CALLABLE_VALUE_TARGETS + 1, context);
    notify('target', key);
    return true;
  };

  const markAddressOverflow = (key: string, context: string): boolean => {
    if (overflowedAddresses.has(key)) return false;
    addressesByBinding.get(key)?.clear();
    overflowedAddresses.add(key);
    warnOverflow(`address:${key}`, MAX_CALLABLE_VALUE_TARGETS + 1, context);
    notify('address', key);
    return true;
  };

  const readTargets = (
    key: string,
  ): { readonly targets: ReadonlyMap<string, Target>; readonly overflow: boolean } => {
    watch('target', key);
    return {
      targets: targetsByBinding.get(key) ?? new Map(),
      overflow: overflowedTargets.has(key),
    };
  };

  const readAddresses = (
    key: string,
  ): { readonly cells: ReadonlySet<string>; readonly overflow: boolean } => {
    watch('address', key);
    return {
      cells: addressesByBinding.get(key) ?? new Set(),
      overflow: overflowedAddresses.has(key),
    };
  };

  const transferTargets = (source: string, destination: string, context: string): boolean => {
    const sourceTargets = readTargets(source);
    if (sourceTargets.overflow) return markTargetOverflow(destination, context);
    let changed = false;
    for (const target of sourceTargets.targets.values()) {
      if (addTarget(destination, target, context)) changed = true;
    }
    return changed;
  };

  const transferAddresses = (source: string, destination: string, context: string): boolean => {
    const sourceAddresses = readAddresses(source);
    if (sourceAddresses.overflow) return markAddressOverflow(destination, context);
    let changed = false;
    for (const cell of sourceAddresses.cells) {
      if (addAddress(destination, cell, context)) changed = true;
    }
    return changed;
  };

  const reachedCells = (
    filePath: string,
    operand: CallableFlowOperand,
  ): { readonly layers: readonly ReadonlySet<string>[]; readonly overflow: boolean } => {
    const layers: ReadonlySet<string>[] = [new Set([bindingKey(filePath, operand)])];
    let current = layers[0]!;
    for (let depth = 0; depth < operand.indirection; depth++) {
      const next = new Set<string>();
      for (const cell of current) {
        const addresses = readAddresses(cell);
        if (addresses.overflow) return { layers, overflow: true };
        for (const reached of addresses.cells) next.add(reached);
      }
      layers.push(next);
      current = next;
      if (current.size === 0) break;
    }
    return { layers, overflow: false };
  };

  const operandTargets = (
    filePath: string,
    operand: CallableFlowOperand,
  ): { readonly targets: Map<string, Target>; readonly overflow: boolean } => {
    const reached = reachedCells(filePath, operand);
    if (reached.overflow) return { targets: new Map(), overflow: true };
    const out = new Map<string, Target>();
    // A function-pointer binding already denotes its pointee. Explicit `*`
    // may therefore terminate at any prefix, while pointer-to-pointer cells
    // continue through address edges. This models fp(), (*fp)(), and (**pp)
    // without treating the final function-designator dereference as a cell hop.
    for (const layer of reached.layers) {
      for (const cell of layer) {
        const candidates = readTargets(cell);
        if (candidates.overflow) return { targets: new Map(), overflow: true };
        for (const target of candidates.targets.values()) {
          out.set(target.id, target);
          if (out.size > MAX_CALLABLE_VALUE_TARGETS) {
            return { targets: new Map(), overflow: true };
          }
        }
      }
    }
    return { targets: out, overflow: false };
  };

  // Explicit seeds use lexical/qualified registries and contextual signature
  // narrowing. No arbitrary first-overload choice is permitted.
  const anchoredSeeds = new Map<readonly Target[], FormalOwnerIndex>();
  let anchoredFile: string | undefined;
  for (const fact of facts) {
    if (fact.site.kind !== 'seed') continue;
    const destination = destinationKey(fact.filePath, fact.site.destination);
    if (fact.site.targetQualifiedName) {
      const local = targetIndexes.byFileAndName.get(fact.filePath + '\0' + fact.site.targetName);
      if (local) {
        if (anchoredFile !== fact.filePath) {
          anchoredSeeds.clear();
          anchoredFile = fact.filePath;
        }
        const exact = declarationTargets(
          local,
          fact.filePath,
          fact.site.targetRange,
          anchoredSeeds,
        );
        if (exact.length) {
          if (exact.length === 1) addTarget(destination, exact[0], `binding:${destination}`);
          continue;
        }
      }
    }
    const candidates = resolveSeedCandidates(
      fact.filePath,
      fact.site.destination.inScope,
      fact.site.targetName,
      fact.site.targetQualifiedName,
      fact.site.expectedSignature,
      input.scopes,
      graphTargets,
      globalBySimpleName,
      targetIndexes,
      input.graph,
      fact.site.targetRange,
    );
    for (const target of candidates) addTarget(destination, target, `binding:${destination}`);
  }

  // Direct callable references used as argument/copy sources acquire lexical
  // targets. A nearest non-callable binding is a hard shadowing boundary.
  for (const fact of facts) {
    const source = sourceOperand(fact.site);
    if (source === undefined) continue;
    const key = bindingKey(fact.filePath, source);
    for (const target of resolveOperandCandidates(
      fact.filePath,
      source,
      undefined,
      input.scopes,
      graphTargets,
      globalBySimpleName,
      targetIndexes,
      input.graph,
      !formalConstrainedBindings.has(key),
    )) {
      addTarget(key, target, `binding:${key}`);
    }
  }

  // Explicitly dereferenced named functions (`(*target)()`) have no source
  // fact of their own; seed their canonical binding from lexical lookup.
  for (const invoke of invokes) {
    const key = bindingKey(invoke.filePath, invoke.site.callee);
    for (const target of resolveOperandCandidates(
      invoke.filePath,
      invoke.site.callee,
      undefined,
      input.scopes,
      graphTargets,
      globalBySimpleName,
      targetIndexes,
      input.graph,
      !formalConstrainedBindings.has(key),
    )) {
      addTarget(key, target, `binding:${key}`);
    }
  }

  // Address-of constraints are static and seed the abstract-cell graph.
  for (const fact of facts) {
    if (fact.site.kind !== 'address') continue;
    addAddress(
      destinationKey(fact.filePath, fact.site.destination),
      bindingKey(fact.filePath, fact.site.source),
      `address:${fact.filePath}:${fact.site.source.name}`,
    );
  }

  const formalsByGraphId = indexFormalsByGraphId(
    input.parsedFiles,
    input.scopes,
    input.nodeLookup,
    targetIndexes,
    aliasesByTargetId,
  );
  const callSignaturesBySite = input.callSignaturesBySite ?? indexCallSignatures(input.parsedFiles);

  const dynamicCallees = new Map<string, Map<string, Target>>();
  const dynamicOverflow = new Set<string>();
  const dynamicTargetHistory = new Map<string, Set<string>>();

  for (const fact of facts) {
    const site = fact.site;
    const context = `${fact.site.kind}:${fact.filePath}`;
    switch (site.kind) {
      case 'copy':
      case 'alias': {
        const source = bindingKey(fact.filePath, site.source);
        const destination = destinationKey(fact.filePath, site.destination);
        addWorkItem(() => {
          transferTargets(source, destination, context);
          transferAddresses(source, destination, context);
          if (site.kind === 'alias') {
            transferTargets(destination, source, context);
            transferAddresses(destination, source, context);
          }
        });
        break;
      }
      case 'load': {
        const destination = destinationKey(fact.filePath, site.destination);
        addWorkItem(() => {
          const reached = reachedCells(fact.filePath, site.pointer);
          if (reached.overflow) {
            markTargetOverflow(destination, context);
            markAddressOverflow(destination, context);
            return;
          }
          for (const cell of reached.layers.at(-1) ?? []) {
            transferTargets(cell, destination, context);
            transferAddresses(cell, destination, context);
          }
        });
        break;
      }
      case 'store': {
        addWorkItem(() => {
          const sourceTargets = operandTargets(fact.filePath, site.source);
          const reached = reachedCells(fact.filePath, site.pointer);
          if (reached.overflow) return;
          for (const cell of reached.layers.at(-1) ?? []) {
            if (sourceTargets.overflow) {
              markTargetOverflow(cell, context);
              continue;
            }
            for (const target of sourceTargets.targets.values()) addTarget(cell, target, context);
          }
        });
        break;
      }
      case 'seed':
      case 'address':
      case 'formal':
      case 'argument':
      case 'invoke':
        break;
    }
  }

  for (const invoke of invokes) {
    const callKey = selectedCallKey(invoke.filePath, invoke.site.callSite);
    const accepts = input.invocationFilters?.get(callKey);
    addWorkItem(() => {
      const targets = operandTargets(invoke.filePath, invoke.site.callee);
      if (targets.overflow || targets.targets.size > MAX_CALLABLE_VALUE_TARGETS) {
        if (!dynamicOverflow.has(callKey)) {
          dynamicOverflow.add(callKey);
          dynamicCallees.delete(callKey);
          warnOverflow(
            `invoke:${callKey}`,
            Math.max(targets.targets.size, MAX_CALLABLE_VALUE_TARGETS + 1),
            `site:${callKey}`,
          );
          notify('call', callKey);
        }
        return;
      }
      const expanded = expandMemberTargets(
        invoke,
        targets.targets,
        input.scopes,
        graphTargets,
        targetIndexes,
        input.graph,
      );
      if (accepts) {
        for (const [id, target] of expanded) if (!accepts(target.def)) expanded.delete(id);
      }
      const history = dynamicTargetHistory.get(callKey) ?? new Set<string>();
      for (const id of expanded.keys()) history.add(id);
      dynamicTargetHistory.set(callKey, history);
      const previous = dynamicCallees.get(callKey);
      if (!sameTargetSet(previous, expanded)) {
        dynamicCallees.set(callKey, expanded);
        notify('call', callKey);
      }
    });
  }

  for (const fact of facts) {
    if (fact.site.kind !== 'argument') continue;
    const site = fact.site;
    const callKey = selectedCallKey(fact.filePath, site.callSite);
    const accepts = input.invocationFilters?.get(callKey);
    const deferred = canonicalInvokeKeys.has(callableFlowSiteKey(fact.filePath, site.callSite));
    addWorkItem(() => {
      const callSignature = callSignaturesBySite.get(callKey);
      const indexedFormals = (targetId: string): readonly IndexedFormal[] => {
        const formals = formalsByGraphId.get(targetId)?.get(site.parameterIndex) ?? [];
        // The direct-callee accumulator is position-only. Recheck its owners
        // against this expression before propagating an argument to them.
        const allowed = accepts
          ? formals.filter(({ ownerDef }) => ownerDef === undefined || accepts(ownerDef))
          : formals;
        return narrowIndexedFormals(allowed, callSignature);
      };
      if (deferred) watch('call', callKey);
      const targetIds = new Set<string>();
      for (const id of input.calleeIds.get(fact.filePath)?.get(posKey(site.callSite)) ?? []) {
        targetIds.add(id);
      }
      for (const id of dynamicCallees.get(callKey)?.keys() ?? []) targetIds.add(id);
      let hasIndexedFormal = [...targetIds].some((id) => indexedFormals(id).length > 0);
      if (!hasIndexedFormal && site.directCalleeName !== undefined) {
        for (const target of resolveSeedCandidates(
          fact.filePath,
          site.source.inScope,
          site.directCalleeName,
          undefined,
          callSignature,
          input.scopes,
          graphTargets,
          globalBySimpleName,
          targetIndexes,
          input.graph,
        )) {
          if (!accepts || accepts(target.def)) targetIds.add(target.id);
        }
        hasIndexedFormal = [...targetIds].some((id) => indexedFormals(id).length > 0);
      }
      const history = dynamicTargetHistory.get(callKey);
      const callOverflow =
        dynamicOverflow.has(callKey) || targetIds.size > MAX_CALLABLE_VALUE_TARGETS;
      if (callOverflow) {
        for (const targetId of history ?? targetIds) {
          for (const formal of indexedFormals(targetId)) {
            const formalKey = destinationKey(formal.filePath, formal.site.binding);
            markTargetOverflow(formalKey, `actual-formal-overflow:${callKey}`);
            markAddressOverflow(formalKey, `actual-formal-overflow:${callKey}`);
          }
        }
        return;
      }
      if (targetIds.size === 0 || !hasIndexedFormal) return;

      const sourceKey = bindingKey(fact.filePath, site.source);
      const sourceTargets = operandTargets(fact.filePath, site.source);
      for (const targetId of targetIds) {
        for (const formal of indexedFormals(targetId)) {
          const formalKey = destinationKey(formal.filePath, formal.site.binding);
          const context = `actual-formal:${callKey}:${site.parameterIndex}`;
          const contextualTargets = new Map(sourceTargets.targets);
          for (const target of resolveOperandCandidates(
            fact.filePath,
            site.source,
            formal.site.expectedSignature,
            input.scopes,
            graphTargets,
            globalBySimpleName,
            targetIndexes,
            input.graph,
            !formalConstrainedBindings.has(sourceKey),
          )) {
            contextualTargets.set(target.id, target);
          }
          const narrowed = narrowTargetMap(
            contextualTargets,
            formal.site.expectedSignature,
            input.graph,
          );
          if (sourceTargets.overflow || narrowed.size > MAX_CALLABLE_VALUE_TARGETS) {
            markTargetOverflow(formalKey, context);
          } else {
            for (const target of narrowed.values()) addTarget(formalKey, target, context);
          }
          transferAddresses(sourceKey, formalKey, context);
          if (site.source.addressOf) addAddress(formalKey, sourceKey, context);
          if (formal.site.passingMode === 'reference') {
            transferTargets(formalKey, sourceKey, context);
            transferAddresses(formalKey, sourceKey, context);
          }
        }
      }
    });
  }

  let iterations = 0;
  const workBudget = Math.max(2_048, workItems.length * 128);
  let queueHead = 0;
  while (queueHead < queue.length && iterations < workBudget) {
    const id = queue[queueHead++]!;
    queued.delete(id);
    activeWorkItem = id;
    workItems[id]!();
    activeWorkItem = undefined;
    iterations++;
  }
  const workBudgetExceeded = queueHead < queue.length;
  if (workBudgetExceeded) {
    // `invokes` are exactly the deferred sites the ordinary passes already
    // skipped (`collectDeferredIndirectSites` feeds both) — every one of them
    // ends this run with zero CALLS, so the count goes in the warning context
    // rather than being lost (#2522 review finding: budget-bailout honesty).
    warnOverflow(
      'work-budget',
      iterations + queue.length - queueHead,
      `analysis-work-budget:${invokes.length}-deferred-sites-unresolved`,
      workBudget,
    );
  }

  for (const warning of overflowWarnings.values()) input.onWarn?.(warning);

  // No partial graph output when a hostile/corrupt fact graph exhausts the
  // bounded work budget. The caller receives a warning; NOTE this is not
  // free for callers — the deferred invoke sites were already excluded from
  // free-call fallback and reference emission, so they get no edges at all
  // this run. Non-deferred sites keep their ordinary resolution.
  if (workBudgetExceeded) {
    return {
      emitted: 0,
      resolvedInvokes: 0,
      ambiguousInvokes: invokes.length,
      unmatchedInvokes,
      iterations,
    };
  }

  let emitted = 0;
  let resolvedInvokes = 0;
  let ambiguousInvokes = 0;
  const seen = new Set<string>();
  for (const invoke of invokes) {
    const key = selectedCallKey(invoke.filePath, invoke.site.callSite);
    if (dynamicOverflow.has(key)) {
      ambiguousInvokes++;
      continue;
    }
    const targets = dynamicCallees.get(key);
    if (targets === undefined || targets.size === 0) continue;
    resolvedInvokes++;
    const confidence =
      targets.size === 1
        ? EdgeConfidence.singleCallableValueTarget
        : EdgeConfidence.multipleCallableValueTargets;
    for (const target of targets.values()) {
      if (
        tryEmitEdgeWithExplicitTargetId(
          input.graph,
          input.scopes,
          input.nodeLookup,
          { inScope: invoke.site.inScope, atRange: invoke.site.callSite, kind: 'call' },
          target.id,
          'callable-value-flow',
          seen,
          confidence,
          input.collapseByCallerTarget === true,
          { sink: input.calleeIds, filePath: invoke.filePath },
        )
      ) {
        emitted++;
      }
    }
  }

  return { emitted, resolvedInvokes, ambiguousInvokes, unmatchedInvokes, iterations };
}

/**
 * Pure — exported for `bench/callable-value-flow/measure.mjs`, which guards its
 * scaling ratio and result fingerprint. Not part of the pass's public contract.
 */
export function buildGraphTargetIndex(
  scopes: ScopeResolutionIndexes,
  nodeLookup: GraphNodeLookup,
  providerTarget: ((def: SymbolDefinition) => boolean) | undefined,
  graph: KnowledgeGraph,
): ReadonlyMap<string, Target> {
  const out = new Map<string, Target>();
  const { byAnchor, callableByPosition, callableNames } = buildGraphCallableIndexes(graph);
  for (const def of scopes.defs.byId.values()) {
    const callableDef = isCallable(def) || providerTarget?.(def) === true;
    if (!callableDef) {
      // #2693: a closure bound to a name (`val f = { }`) is a callable the def
      // type cannot see — the scope layer declares it with its VALUE label
      // (Kotlin/Swift `Property`, Dart `Variable`) while #2687 makes the graph
      // emit a single callable node for it. Only the graph knows.
      //
      // The join MUST be positional. Resolving such a def through
      // `resolveDefGraphId` is unsafe: every qualified key it builds embeds
      // `def.type`, so for a value def they can only ever hit a value-labelled
      // node — and when the def's own node is absent (Rust `let`) or carries a
      // DIFFERENT label than the def's type (TypeScript declares `const` as
      // `Variable` but emits a `Const` node), the chain falls through to the
      // label-agnostic, first-write-wins `simpleKey(filePath, simpleName)`.
      // That aliases the binding onto ANY same-named callable in the file —
      // `const save = cb` next to an unrelated `Svc.save` mints a CALLS edge to
      // the method, and the result depends on declaration order.
      //
      // A closure binding IS its callable node: same file, same line, same
      // name. An aliasing local is not. So look the node up by position and
      // admit only an exact hit.
      const positionalKey = valueBindingPositionKey(def, callableNames);
      const positionalId = positionalKey && callableByPosition.get(positionalKey);
      // `''` marks an ambiguous position (two callables claiming one
      // file/line/name) — undecidable, so admit neither.
      if (
        !positionalId ||
        (def.declarationRange && outsideValueDeclaration(def.declarationRange, graph, positionalId))
      )
        continue;
      out.set(def.nodeId, { id: positionalId, def });
      continue;
    }
    const anchorKey = definitionAnchorKey(def);
    const anchored = anchorKey === undefined ? undefined : byAnchor.get(anchorKey);
    const id =
      anchored?.length === 1 ? anchored[0] : resolveDefGraphId(def.filePath, def, nodeLookup);
    if (id === undefined) continue;
    // Overloads can intentionally share one graph node ID. Index by the
    // definition identity so contextual signature narrowing still sees the
    // complete overload set before a selected target collapses to graph ID.
    out.set(def.nodeId, { id, def });
  }
  return out;
}

/** A closure may start inside its declaration (after a name or type).
 * Reject a same-line namesake only when both anchors prove it lies outside. */
function outsideValueDeclaration(range: Range, graph: KnowledgeGraph, id: string): boolean {
  const position = graph.getNode(id)?.properties;
  if (typeof position?.startColumn !== 'number' || position.startLine === undefined) return false;
  const line = position.startLine + 1;
  return (
    line < range.startLine ||
    line > range.endLine ||
    (line === range.startLine && position.startColumn < range.startCol) ||
    (line === range.endLine && position.startColumn >= range.endCol)
  );
}

/**
 * Leading sigils are part of a name in some grammars and stripped in others:
 * PHP keeps `$` on a variable_name node (deliberately — it is what separates
 * PHP's variable and function namespaces, so `$save` does not collide with
 * `save()`), while the scope layer and the callable-flow synthesizer both
 * normalise it away. The positional join has to see both sides the same way.
 */
const withoutSigil = (name: string): string => name.replace(/^[$@]+/, '');

/**
 * `file\0line\0name` for a value binding, matching the callable-node key built
 * in `buildGraphCallableIndexes`. Definition lines come from the def id and are
 * 1-based; graph `startLine` is 0-based, which is the `+ 1` there.
 */
function valueBindingPositionKey(
  def: SymbolDefinition,
  callableNames: ReadonlySet<string>,
): string | undefined {
  if (!VALUE_BINDING_DEF_TYPES.has(def.type)) return undefined;
  const name = simpleQualifiedName(def);
  if (name === undefined) return undefined;
  const normalizedName = withoutSigil(name);
  // Reject ordinary values before parsing IDs or allocating positional keys.
  // A name hit still requires the exact file/line/name join.
  if (!callableNames.has(normalizedName)) return undefined;
  const line = definitionIdPosition(def.nodeId, def.filePath)?.line;
  if (line === undefined) return undefined;
  return `${def.filePath}\0${line}\0${normalizedName}`;
}

/**
 * Value-binding labels whose initializer can be a callable. Admitted ONLY on
 * positional graph-node evidence (see `buildGraphTargetIndex`), never on the def
 * type alone.
 *
 * Deliberately NOT `isOwnableValueLabel` (scope/walkers.ts), which lists the
 * same labels for the value-receiver bridge: that predicate is contracted to
 * `reconcileOwnership`, and coupling the two would let a label added for
 * ownership silently widen call-target admission. Two lists, two reasons —
 * changing either means checking the other.
 *
 * `Static` is excluded: `normalizeNodeLabel` (scope-extractor.ts) has no
 * `static` case, so no scope-resolution def can carry that type. Including it
 * added an entry no fixture could ever exercise.
 */
const VALUE_BINDING_DEF_TYPES: ReadonlySet<NodeLabel> = new Set<NodeLabel>([
  'Const',
  'Property',
  'Variable',
]);

interface CanonicalCallableTargets {
  /** Definition identity remains the key; declaration keys may point at the definition target. */
  readonly targets: ReadonlyMap<string, Target>;
  /** Prototype/declaration graph ids grouped by their canonical definition graph id. */
  readonly aliasesByTargetId: ReadonlyMap<string, readonly string[]>;
}

/** Reuse the flow pass's proven prototype/definition identities for source edits. */
export function callableDeclarationFamilies(
  scopes: ScopeResolutionIndexes,
  graph: KnowledgeGraph,
  nodeLookup: GraphNodeLookup,
  hasFileLocalCallableLinkage: (def: SymbolDefinition) => boolean,
  sourceQualifiedNames?: ReadonlyMap<string, string>,
): ReadonlyMap<string, readonly SymbolDefinition[]> {
  const original = buildGraphTargetIndex(scopes, nodeLookup, undefined, graph);
  // A provider may retain a written declarator qualifier absent from the
  // legacy graph identity. Keep that source fact local to this identity join.
  const raw = sourceQualifiedNames
    ? new Map(
        [...original].map(([id, target]) => {
          const qualifiedName = sourceQualifiedNames.get(id);
          return [
            id,
            qualifiedName ? { ...target, def: { ...target.def, qualifiedName } } : target,
          ];
        }),
      )
    : original;
  const canonical = canonicalizeCallableDeclarations(
    raw,
    buildCallableTargetIndexes(raw.values(), scopes),
    scopes,
    graph,
    hasFileLocalCallableLinkage,
  );
  const groups = new Map<string, SymbolDefinition[]>();
  for (const [id, target] of canonical.targets) {
    const definition = original.get(id)?.def;
    if (!definition) continue;
    const group = groups.get(target.def.nodeId) ?? [];
    group.push(definition);
    groups.set(target.def.nodeId, group);
  }
  const families = new Map<string, readonly SymbolDefinition[]>();
  for (const group of groups.values())
    for (const definition of group) families.set(definition.nodeId, group);
  return families;
}

/**
 * Associate declaration-only callable nodes with their unique out-of-file
 * definition. Function scopes are the body/definition signal; prototypes do
 * not create one. The optional provider predicate is deliberately linkage-
 * only, keeping language rules out of this shared pass and preventing `static`
 * symbols from leaking across translation units.
 */
function canonicalizeCallableDeclarations(
  rawTargets: ReadonlyMap<string, Target>,
  rawIndexes: CallableTargetIndexes,
  scopes: ScopeResolutionIndexes,
  graph: KnowledgeGraph,
  hasFileLocalCallableLinkage: ((def: SymbolDefinition) => boolean) | undefined,
): CanonicalCallableTargets {
  if (hasFileLocalCallableLinkage === undefined) {
    return { targets: rawTargets, aliasesByTargetId: new Map() };
  }

  const definitionAnchors = new Set<string>();
  for (const scope of scopes.scopeTree.byId.values()) {
    if (scope.kind !== 'Function') continue;
    definitionAnchors.add(`${scope.filePath}\0${scope.range.startLine}\0${scope.range.startCol}`);
  }
  const isDefinition = (target: Target): boolean => {
    const position = definitionPosition(target.def);
    return position !== undefined && definitionAnchors.has(position);
  };

  const targets = new Map(rawTargets);
  for (const [defId, declaration] of rawTargets) {
    if (isDefinition(declaration)) continue;
    const qualifiedName = effectiveQualifiedName(declaration.def, scopes);
    if (qualifiedName === undefined) continue;
    const candidates = dedupeTargets(
      (rawIndexes.byQualifiedName.get(qualifiedName) ?? []).filter((candidate) => {
        if (!isDefinition(candidate)) return false;
        if (candidate.def.filePath === declaration.def.filePath) return true;
        if (
          hasFileLocalCallableLinkage(declaration.def) ||
          hasFileLocalCallableLinkage(candidate.def)
        ) {
          return false;
        }
        return declarationSignatureCompatible(declaration, candidate, graph);
      }),
    );
    const byGraphId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    if (byGraphId.size === 1) {
      targets.set(defId, byGraphId.values().next().value as Target);
    }
  }

  const aliases = new Map<string, Set<string>>();
  for (const [defId, raw] of rawTargets) {
    const canonical = targets.get(defId);
    if (canonical === undefined || canonical.id === raw.id) continue;
    let bucket = aliases.get(canonical.id);
    if (bucket === undefined) {
      bucket = new Set();
      aliases.set(canonical.id, bucket);
    }
    bucket.add(raw.id);
  }
  return {
    targets,
    aliasesByTargetId: new Map(
      [...aliases].map(([targetId, graphIds]) => [targetId, [...graphIds]]),
    ),
  };
}

function definitionPosition(def: SymbolDefinition): string | undefined {
  const position = definitionIdPosition(def.nodeId, def.filePath);
  return position === undefined
    ? undefined
    : `${def.filePath}\0${position.line}\0${position.column}`;
}

function declarationSignatureCompatible(
  declaration: Target,
  definition: Target,
  graph: KnowledgeGraph,
): boolean {
  const left = declaration.def;
  const right = definition.def;
  if (
    left.parameterCount !== undefined &&
    right.parameterCount !== undefined &&
    left.parameterCount !== right.parameterCount
  ) {
    return false;
  }
  if (
    left.parameterTypes !== undefined &&
    !sameOptionalArray(left.parameterTypes, right.parameterTypes)
  ) {
    return false;
  }
  if (
    left.parameterTypeClasses !== undefined &&
    !sameOptionalArray(
      left.parameterTypeClasses,
      right.parameterTypeClasses,
      sameParameterTypeClass,
    )
  ) {
    return false;
  }
  const declarationConst = graph.getNode(declaration.id)?.properties.isConst;
  const definitionConst = graph.getNode(definition.id)?.properties.isConst;
  return typeof declarationConst !== 'boolean' || declarationConst === definitionConst;
}

interface GraphCallableIndexes {
  /** Callable graph nodes by `file\0label\0line\0name` — the definition anchor. */
  readonly byAnchor: ReadonlyMap<string, readonly string[]>;
  readonly callableNames: ReadonlySet<string>;
  /**
   * Callable graph nodes by `file\0line\0name` — the same anchor WITHOUT the
   * label, because a value binding's def type never matches its callable node's
   * label (that is the whole point of #2693). Value = the node id, or `''` when
   * two callables claim one position and the join is undecidable.
   *
   * Derived in the same walk as `byAnchor`: a second pass over the graph for
   * the same nodes would double the cost of the largest loop in this pass.
   */
  readonly callableByPosition: ReadonlyMap<string, string>;
}

function buildGraphCallableIndexes(graph: KnowledgeGraph): GraphCallableIndexes {
  const byAnchor = new Map<string, string[]>();
  const callableByPosition = new Map<string, string>();
  const callableNames = new Set<string>();
  for (const node of graph.iterNodes()) {
    if (node.label !== 'Function' && node.label !== 'Method' && node.label !== 'Constructor') {
      continue;
    }
    const filePath = node.properties.filePath;
    const name = node.properties.name;
    const zeroBasedLine = node.properties.startLine;
    if (
      typeof filePath !== 'string' ||
      typeof name !== 'string' ||
      typeof zeroBasedLine !== 'number'
    ) {
      continue;
    }
    const oneBasedLine = zeroBasedLine + 1;
    const normalizedName = withoutSigil(name);
    callableNames.add(normalizedName);
    const positionKey = `${filePath}\0${oneBasedLine}\0${normalizedName}`;
    const existing = callableByPosition.get(positionKey);
    // First wins would be order-dependent; mark the collision instead so an
    // ambiguous position admits nothing rather than something arbitrary.
    callableByPosition.set(positionKey, existing === undefined ? node.id : '');
    const key = `${filePath}\0${node.label}\0${oneBasedLine}\0${name}`;
    const bucket = byAnchor.get(key);
    if (bucket === undefined) byAnchor.set(key, [node.id]);
    else bucket.push(node.id);
  }
  return { byAnchor, callableByPosition, callableNames };
}

function definitionAnchorKey(def: SymbolDefinition): string | undefined {
  const line = definitionIdPosition(def.nodeId, def.filePath)?.line;
  const name = simpleName(def.qualifiedName);
  if (line === undefined || name === undefined) return undefined;
  return `${def.filePath}\0${def.type}\0${line}\0${name}`;
}

function buildGlobalCallableIndex(
  targets: Iterable<Target>,
): ReadonlyMap<string, readonly Target[]> {
  const out = new Map<string, Target[]>();
  for (const target of targets) {
    const name = simpleName(target.def.qualifiedName);
    if (name === undefined) continue;
    const bucket = out.get(name);
    if (bucket === undefined) out.set(name, [target]);
    else bucket.push(target);
  }
  return out;
}

interface CallableTargetIndexes {
  readonly byQualifiedName: ReadonlyMap<string, readonly Target[]>;
  readonly byOwnerAndName: ReadonlyMap<string, readonly Target[]>;
  readonly byFileAndName: ReadonlyMap<string, readonly Target[]>;
  /** The class a receiver's QUALIFIED declared type names, when the provider
   *  recovers one; null refuses a qualified miss, undefined permits bare lookup. */
  readonly classOfQualifiedReceiver?: (typeRef: TypeRef) => SymbolDefinition | null | undefined;
  readonly isStatic?: (target: Target) => boolean;
}

function buildCallableTargetIndexes(
  targets: Iterable<Target>,
  scopes: ScopeResolutionIndexes,
): CallableTargetIndexes {
  const byQualifiedName = new Map<string, Target[]>();
  const byOwnerAndName = new Map<string, Target[]>();
  const byFileAndName = new Map<string, Target[]>();
  const add = (index: Map<string, Target[]>, key: string | undefined, target: Target): void => {
    if (key === undefined) return;
    const bucket = index.get(key);
    if (bucket === undefined) index.set(key, [target]);
    else bucket.push(target);
  };
  for (const target of targets) {
    const name = simpleName(target.def.qualifiedName);
    add(byQualifiedName, effectiveQualifiedName(target.def, scopes), target);
    add(
      byOwnerAndName,
      target.def.ownerId === undefined || name === undefined
        ? undefined
        : `${target.def.ownerId}\0${name}`,
      target,
    );
    add(byFileAndName, name === undefined ? undefined : `${target.def.filePath}\0${name}`, target);
  }
  return { byQualifiedName, byOwnerAndName, byFileAndName };
}

/** Namespace members have a binding in their declaring body. A local
 * variable with the same last component belongs to a separate binding. */
function publishedOperand(
  qualified: string,
  name: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
  position?: Range,
) {
  const dot = qualified.lastIndexOf('.');
  if (dot <= 0 || qualified.slice(dot + 1) !== name) return;
  const members = declaredNamespaceValue(qualified.slice(0, dot), name, scope, scopes, position);
  if (members !== undefined) return members?.size === 1 ? members.values().next().value : null;
}

/** Bind a value receiver before looking up a matching qualified name.
 * An imported class may have a different local name. A blocked receiver
 * cannot fall through to an unrelated declaration with that spelling. */
function callableReceiver(
  qualified: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  position?: Range,
): SymbolDefinition | 'instance' | null | undefined {
  const split = qualified.indexOf('.');
  if (split <= 0 || split !== qualified.lastIndexOf('.')) return;
  const owner = qualified.slice(0, split);
  const claim = lookupNameClaim(inScope, owner, scopes, { purpose: 'value', position });
  // A script class can be visible without a local declaration. An absent
  // value cannot justify a project-wide match on qualified spelling alone.
  if (claim.status === 'absent' && !claim.typeBinding) return null;
  const member = publishedImportMember(claim, qualified.slice(split + 1), scopes, 'value');
  if (member !== undefined)
    return member?.type === 'Function' && !member.isOverloadSignature ? member : null;
  const selected = claimedClassValue(claim, owner, scopes);
  // A constructor-side assignment has its own value cell. Adding the old
  // declaration here would merge the values before and after a write.
  if (selected)
    return hasMemberAssignment(selected.nodeId + qualified.slice(split), scopes, inScope, position)
      ? null
      : selected;
  // A typed parameter can own the name without a callable value definition.
  if (claim.typeBinding) return 'instance';
  if (
    claim.status === 'blocked' ||
    claim.claims.some((entry) => entry.kind === 'import') ||
    claim.bindings.some(({ def }) => VALUE_BINDING_DEF_TYPES.has(def.type))
  )
    return null;
}

function qualifiedSeedTargets(
  qualified: string,
  name: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
  targetIndexes: CallableTargetIndexes,
  position?: Range,
): readonly Target[] {
  const member = publishedOperand(qualified, name, inScope, scopes, position);
  if (member !== undefined) {
    const target = member && targetForDef(member.def, graphTargets);
    return target ? [target] : [];
  }
  const receiver = targetIndexes.isStatic
    ? callableReceiver(qualified, inScope, scopes, position)
    : undefined;
  if (receiver === null) return [];
  if (receiver && receiver !== 'instance' && receiver.type === 'Function') {
    const target = targetForDef(receiver, graphTargets);
    return target ? [target] : [];
  }
  if (receiver === undefined) {
    const exact = directCallableTargets(qualified, scopes, graphTargets, targetIndexes);
    if (exact?.length) return exact;
  }
  return resolveBoundMemberCandidates(
    qualified,
    name,
    inScope,
    scopes,
    graphTargets,
    targetIndexes,
    { lexicalClass: receiver === 'instance' ? undefined : receiver, position },
  );
}

function directCallableTargets(
  qualified: string,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
  targetIndexes: CallableTargetIndexes,
) {
  const targets: Target[] = [];
  for (const id of scopes.qualifiedNames.get(qualified)) {
    const def = scopes.defs.get(id);
    const target = def && targetForDef(def, graphTargets);
    if (target) targets.push(target);
  }
  return targets.length
    ? targets
    : targetIndexes.byQualifiedName.get(normalizeSymbolName(qualified));
}

function resolveSeedCandidates(
  filePath: string,
  inScope: ScopeId,
  targetName: string,
  targetQualifiedName: string | undefined,
  expected:
    | {
        readonly parameterCount?: number;
        readonly parameterTypes?: readonly string[];
        readonly parameterTypeClasses?: readonly import('gitnexus-shared').ParameterTypeClass[];
        readonly isConst?: boolean;
      }
    | undefined,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
  globalBySimpleName: ReadonlyMap<string, readonly Target[]>,
  targetIndexes: CallableTargetIndexes,
  graph: KnowledgeGraph,
  position?: Range,
): readonly Target[] {
  let candidates: readonly Target[];
  if (targetQualifiedName !== undefined) {
    candidates = qualifiedSeedTargets(
      targetQualifiedName,
      targetName,
      inScope,
      scopes,
      graphTargets,
      targetIndexes,
      position,
    );
    // HARD INVARIANT — a qualified/bound reference that resolves to nothing
    // must return NOTHING, never degrade to a workspace-wide same-simple-name
    // lookup. Language layers depend on this as their over-capture backstop:
    // Rust's `scoped_identifier` seeds cover non-callables (`Shape::Square`
    // unit variants) and Go emits nothing useful for mis-shaped multi-value
    // forms — both stay edge-free only because this guard holds (#2522
    // review). Relaxing it converts benign over-capture into wrong CALLS.
    if (candidates.length === 0) return [];
  } else {
    const lexical = lexicalCallableLookup(
      { name: targetName, inScope, atRange: zeroRange(), indirection: 0, addressOf: false },
      scopes,
      graphTargets,
    );
    candidates =
      lexical.targets.length || lexical.shadowed
        ? lexical.targets
        : (globalBySimpleName.get(targetName) ?? []);
  }
  candidates = narrowTargetCandidates(dedupeTargets(candidates), expected, graph);
  if (isUnresolvedOverloadSet(candidates)) return [];
  // File-local qualified lookup should not accidentally fan out to same-name
  // defs in unrelated files when the source explicitly names a local target.
  const sameFile = candidates.filter((candidate) => candidate.def.filePath === filePath);
  return sameFile.length > 0 ? sameFile : candidates;
}

function resolveOperandCandidates(
  filePath: string,
  operand: CallableFlowOperand,
  expected: CallableFlowFormalSite['expectedSignature'] | undefined,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
  globalBySimpleName: ReadonlyMap<string, readonly Target[]>,
  targetIndexes: CallableTargetIndexes,
  graph: KnowledgeGraph,
  allowBindingLookup = true,
): readonly Target[] {
  // Plain bindings may resolve through an exact lexical/import binding (needed
  // for cross-file `const assigned = importedTarget`) but never through the
  // workspace-wide simple-name fallback. The latter can attach an unrelated
  // same-named function to a parameter or pointer variable.
  if (operand.expressionKind === undefined || operand.expressionKind === 'anonymous-callable') {
    return [];
  }
  if (operand.expressionKind === 'binding') {
    // Qualified cells get their targets from the owner's assignments.
    // A lexical lookup here would seed them from a same-named local.
    if (!allowBindingLookup || operand.qualifiedName !== undefined) return [];
    const lexical = lexicalCallableLookup(operand, scopes, graphTargets);
    const candidates = narrowTargetCandidates(lexical.targets, expected, graph);
    return isUnresolvedOverloadSet(candidates) ? [] : candidates;
  }
  if (
    operand.expressionKind === 'bound-member' &&
    operand.qualifiedName &&
    assignedMember(operand.inScope, operand.qualifiedName, scopes, operand.atRange)
  )
    return [];
  return resolveSeedCandidates(
    filePath,
    operand.inScope,
    operand.name,
    operand.qualifiedName,
    expected,
    scopes,
    graphTargets,
    globalBySimpleName,
    targetIndexes,
    graph,
    operand.atRange,
  );
}

type ClassWriteCell = { owner: ScopeId; members: Map<string, CallableWrite[]> };
const classWrites = new WeakMap<ScopeResolutionIndexes, Map<ScopeId, ClassWriteCell>>();
const LITERAL_MEMBER = 'literal.';

function memberKey(qualified: string, scopes: ScopeResolutionIndexes, scope: ScopeId, at?: Range) {
  const dot = qualified.indexOf('.');
  if (dot <= 0 || dot !== qualified.lastIndexOf('.')) return;
  const name = qualified.slice(0, dot);
  const claim = lookupNameClaim(scope, name, scopes, { purpose: 'value', position: at });
  const slot = instanceMemberKey(claim.scope, name, qualified.slice(dot), at);
  if (slot) return slot;
  const def = claimedClassValue(claim, name, scopes);
  if (def) return def.nodeId + qualified.slice(dot);
  if (claim.status !== 'resolved' || claim.bindings.length !== 1) return;
  const origin = claim.bindings[0].def.propertyOwnerOrigin;
  if (origin) return writeKey(LITERAL_MEMBER + qualified.slice(dot + 1), origin);
}

function collectClassWrites(scopes: ScopeResolutionIndexes, scope: Scope, cell: ClassWriteCell) {
  const writes = scope.lookupPolicy?.callableWrites;
  if (!writes) return;
  for (const [name, ranges] of Object.entries(writes)) {
    for (const range of ranges) {
      const slot = memberKey(name, scopes, scope.id, range);
      if (!slot) continue;
      const write = repeatedMemberWrite(scopes, scope.id, name, slot, ranges, range);
      // Match before grouping by slot, while both the spelling and the
      // declaring scope of this particular write are still available.
      const definite =
        slot.startsWith(LITERAL_MEMBER) &&
        definiteMemberWrites(scopes).has(memberWriteId(scope.id, name, range));
      const update = definite ? { ...write, definite } : write;
      const updates = cell.members.get(slot);
      if (updates) updates.push(update);
      else cell.members.set(slot, [update]);
    }
  }
}

// Follow the first activation in the original binding's history, even
// when a saved alias and a replacement now refer to different instances.
// Do not rely on object identity surviving serialization of the scopes.
function repeatedMemberWrite(
  scopes: ScopeResolutionIndexes,
  scope: ScopeId,
  name: string,
  slot: string,
  history: readonly Range[],
  range: CallableWrite,
): CallableWrite {
  const at = range.sameValueAs;
  if (!at) return range;
  const first = memberKey(name, scopes, scope, at);
  if (!first || first === slot) return range;
  const write = assignedAt(history, at, true);
  return write && posKey(write) === posKey(at)
    ? { ...range, original: { slot: first, write } }
    : range;
}

// An object literal owns its properties, but its initializers evaluate
// in the same order as expressions in the enclosing block. A method or
// another deferred scope starts an independent sequence.
function sharesMemberWrites(scope: Scope) {
  return scope.kind === 'Block' || scope.kind === 'Object';
}

const literalWrites = new WeakMap<ScopeResolutionIndexes, ReadonlySet<string>>();

// Evicting a scope shard recreates its ranges. Equal coordinates alone
// can also describe different members or the same code in another file.
function memberWriteId(scope: ScopeId, name: string, range: Range) {
  return JSON.stringify([
    scope,
    name,
    range.startLine,
    range.startCol,
    range.endLine,
    range.endCol,
  ]);
}

// A write range includes the destination. The value reference ends at the
// same position for a direct store. Other writes cannot prove a new value.
function definiteMemberWrites(scopes: ScopeResolutionIndexes) {
  const cached = literalWrites.get(scopes);
  if (cached) return cached;
  const confirmed = new Set<string>();
  for (const site of scopes.referenceSites) {
    if (site.kind !== 'value-ref' || !site.propertyKey || !site.propertyOwner?.straightLine)
      continue;
    const writes = scopes.scopeTree.getScope(site.inScope)?.lookupPolicy?.callableWrites;
    const name = site.propertyOwner.name + '.' + site.propertyKey;
    if (!writes || !Object.hasOwn(writes, name)) continue;
    // Resolving a computed key can append an earlier store. Search the
    // completion order so that the matching value still identifies its write.
    const { endLine, endCol } = site.atRange;
    const write = assignedAt(writes[name], {
      startLine: endLine,
      startCol: endCol,
      endLine,
      endCol,
    });
    if (write?.endLine === endLine && write.endCol === endCol)
      confirmed.add(memberWriteId(site.inScope, name, write));
  }
  literalWrites.set(scopes, confirmed);
  return confirmed;
}

// Keep the original binding histories through the last uncertain assignment.
// A later definite assignment starts a new sequence shared by all aliases.
function orderMemberWrites(cell: ClassWriteCell) {
  for (const [key, updates] of cell.members) {
    updates.sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol);
    if (!key.startsWith(LITERAL_MEMBER)) continue;
    let start = updates.length;
    while (start && updates[start - 1].definite) start--;
    if (start) updates.splice(0, start);
  }
}

function classWriteCell(scopes: ScopeResolutionIndexes, scope: ScopeId) {
  const tree = scopes.scopeTree;
  let cache = classWrites.get(scopes);
  const known = cache?.get(scope);
  if (known) return known;
  let owner = tree.getScope(scope);
  while (owner?.parent && sharesMemberWrites(owner) && !owner.lookupPolicy?.deferParentActivation)
    owner = tree.getScope(owner.parent);
  if (!owner || (!owner.lookupPolicy?.callableWrites && !tree.getChildren(owner.id).length)) return;
  cache ??= new Map();
  const cell: ClassWriteCell = { owner: owner.id, members: new Map() };
  const blocks = [owner];
  for (const block of blocks) {
    cache.set(block.id, cell);
    collectClassWrites(scopes, block, cell);
    for (const id of tree.getChildren(block.id)) {
      const child = tree.getScope(id);
      if (child && sharesMemberWrites(child) && !child.lookupPolicy?.deferParentActivation)
        blocks.push(child);
    }
  }
  orderMemberWrites(cell);
  classWrites.set(scopes, cache);
  return cell;
}

function hasMemberAssignment(
  qualified: string,
  scopes: ScopeResolutionIndexes,
  inScope: ScopeId,
  at?: Range,
) {
  if (!at) return false;
  const history = classWriteCell(scopes, inScope)?.members.get(qualified);
  const first = history && completedWrites(history)[0];
  return (
    first &&
    (first.endLine < at.startLine ||
      (first.endLine === at.startLine && first.endCol <= at.startCol))
  );
}

function resolveBoundMemberCandidates(
  qualifiedName: string,
  memberName: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
  targetIndexes: CallableTargetIndexes,
  { lexicalClass, position }: { lexicalClass?: SymbolDefinition; position?: Range },
): readonly Target[] {
  const normalized = normalizeSymbolName(qualifiedName);
  const lastDot = normalized.lastIndexOf('.');
  if (lastDot <= 0) return [];
  const receiverRaw = normalized.slice(0, lastDot);
  const receiverName = receiverRaw.slice(receiverRaw.lastIndexOf('.') + 1);
  const receiverOperand: CallableFlowOperand = {
    name: receiverName,
    inScope,
    atRange: position ?? zeroRange(),
    indirection: 0,
    addressOf: false,
  };
  const typeRef = lexicalClass ? undefined : receiverType(receiverOperand, scopes);
  const receiverClass =
    lexicalClass ??
    (typeRef === undefined
      ? resolveInheritanceBaseInScope(inScope, receiverName, scopes)
      : classOfReceiverType(typeRef, inScope, scopes, targetIndexes));
  if (receiverClass === undefined) {
    if (typeRef !== undefined) return [];
    return namespaceCallableTargets(normalized, memberName, inScope, scopes, graphTargets);
  }
  const owners = [receiverClass.nodeId, ...scopes.methodDispatch.mroFor(receiverClass.nodeId)];
  const out: Target[] = [];
  for (const owner of owners) {
    for (const target of targetIndexes.byOwnerAndName.get(`${owner}\0${memberName}`) ?? []) {
      const canonical = targetForDef(target.def, graphTargets);
      if (
        canonical &&
        (!targetIndexes.isStatic || targetIndexes.isStatic(canonical) === !!lexicalClass)
      )
        out.push(canonical);
    }
    if (out.length > 0) break;
  }
  return dedupeTargets(out);
}

// A provider can prove an import still denotes the declaration but no longer
// supplies its original callable. Keep that evidence local to this resolution.
const changedImports = new WeakMap<ScopeResolutionIndexes, Set<ImportEdge>>();

export function invalidateCallableImport(scopes: ScopeResolutionIndexes, edge: ImportEdge) {
  let imports = changedImports.get(scopes);
  if (!imports) {
    imports = new Set();
    changedImports.set(scopes, imports);
  }
  imports.add(edge);
}

function lexicalCallableLookup(
  operand: CallableFlowOperand,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
): { readonly targets: Target[]; readonly shadowed: boolean } {
  const claim = lookupNameClaim(operand.inScope, operand.name, scopes, {
    position: operand.atRange.startLine > 0 ? operand.atRange : undefined,
    purpose: 'value',
  });
  const targets = claim.bindings
    .map(({ def, via }) =>
      via && changedImports.get(scopes)?.has(via) ? undefined : targetForDef(def, graphTargets),
    )
    .filter((target): target is Target => target !== undefined);
  return { targets: dedupeTargets(targets), shadowed: claim.status !== 'absent' };
}

function writeKey(key: string, { startLine, startCol }: Range) {
  return `${key}\0${startLine}:${startCol}`;
}

// Return the first deferred scope, undefined for a direct read, or null
// when an incomplete or cyclic path cannot prove either case.
function deferredRead(
  scopes: ScopeResolutionIndexes,
  from: ScopeId,
  owner: ScopeId,
): Scope | undefined | null {
  if (from === owner) return;
  let id: ScopeId | null = from;
  const seen = new Set<ScopeId>();
  while (id !== null && id !== owner && !seen.has(id)) {
    seen.add(id);
    const scope = scopes.scopeTree.getScope(id);
    if (!scope) return null;
    if (scope.lookupPolicy?.deferParentActivation) return scope;
    id = scope.lookupPolicy?.parentScope ?? scope.parent;
  }
  return id === owner ? undefined : null;
}

type CallableWrite = NonNullable<ScopeLookupPolicy['callableWrites']>[string][number] & {
  /** A straight-line literal member store confirmed before grouping aliases. */
  readonly definite?: boolean;
  /** An earlier invocation installed this value on a different instance. */
  readonly original?: { slot: string; write: Range };
};

// A nested write completes before its containing assignment. Keep source order
// for destinations and materialize a second order only for overlapping writes.
const completions = new WeakMap<readonly CallableWrite[], readonly CallableWrite[]>();

function compareWriteEnd(a: Range, b: Range) {
  return a.endLine - b.endLine || a.endCol - b.endCol;
}

function completedWrites(writes: readonly CallableWrite[]) {
  if (writes.length < 2) return writes;
  const cached = completions.get(writes);
  if (cached) return cached;
  const nested = writes.some((item, i) => i > 0 && compareWriteEnd(item, writes[i - 1]) < 0);
  const ordered = nested ? [...writes].sort(compareWriteEnd) : writes;
  completions.set(writes, ordered);
  return ordered;
}

// A destination belongs to its own write. Its initializer still reads
// the preceding value, including when the next statement is adjacent.
function assignedAt(history: readonly CallableWrite[], at: Range, destination = false) {
  const writes = destination ? history : completedWrites(history);
  let low = 0;
  let high = writes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const write = writes[mid];
    const line = destination ? write.startLine : write.endLine;
    const col = destination ? write.startCol : write.endCol;
    if (line < at.startLine || (line === at.startLine && col <= at.startCol)) low = mid + 1;
    else high = mid;
  }
  return low === 0 ? undefined : writes[low - 1];
}

/** An initial value cannot be assumed after a write. A deferred read may
 * follow even a later write, and an empty list marks an unsequenced write. */
export function initialValueReplaced(
  owner: Scope,
  writes: readonly Range[],
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  return (
    !writes.length ||
    !!assignedAt(writes, site.atRange) ||
    deferredRead(scopes, site.inScope, owner.id) !== undefined
  );
}

function assignedValueKey(
  key: string,
  writes: readonly Range[],
  operand: CallableFlowOperand,
  destination: boolean,
) {
  const write = assignedAt(writes, operand.atRange, destination);
  return write ? writeKey(key, write.sameValueAs ?? write) : key;
}

function memberWriteScope(
  scope: ScopeId,
  qualified: string,
  scopes: ScopeResolutionIndexes,
  position?: Range,
) {
  const owner = scopes.scopeTree.getScope(scope);
  if (!owner) return;
  const root = qualified.slice(0, qualified.indexOf('.'));
  if (
    !sharesMemberWrites(owner) &&
    (owner.typeBindings.has(root) || !owner.lookupPolicy?.callableWrites)
  )
    return owner;
  const claim = lookupNameClaim(scope, root, scopes, { purpose: 'value', position });
  const aliases = claim.scope?.lookupPolicy?.callableReceiverAliases;
  if (
    claim.scope &&
    ((aliases && Object.hasOwn(aliases, root)) ||
      deferredRead(scopes, scope, claim.scope.id) === undefined)
  )
    return claim.scope;
  return owner;
}

// An alias can live in a nested block. Its lexical declaration supplies the
// identity but the enclosing execution scope owns the shared sequence of writes.
function instanceMemberKey(owner: Scope | undefined, name: string, suffix: string, at?: Range) {
  const aliases = owner?.lookupPolicy?.callableReceiverAliases;
  if (!aliases || !at || !Object.hasOwn(aliases, name)) return;
  const creation = aliases[name];
  if (
    creation.endLine > at.startLine ||
    (creation.endLine === at.startLine && creation.endCol > at.startCol)
  )
    return;
  return writeKey(suffix, receiverReset(owner, name, at) ?? creation);
}

function receiverReset(owner: Scope | undefined, name: string, at: Range) {
  const writes = owner?.lookupPolicy?.callableWrites;
  return writes && Object.hasOwn(writes, name) ? assignedAt(writes[name], at) : undefined;
}

function memberAtInvocation(
  scopes: ScopeResolutionIndexes,
  from: ScopeId,
  qualified: string,
  at: Range,
) {
  const scope = scopes.scopeTree.getScope(from);
  const calls = scope?.lookupPolicy?.callableMemberInvocation?.[qualified];
  if (!calls || !scope?.parent) return;
  // Only the assignment visible when control returns to the caller
  // contributes a value. Later writes may follow a suspension.
  const local = scope.lookupPolicy?.callableWrites?.[qualified];
  const source = local?.length && assignedAt(local, at, true);
  for (const call of calls) {
    if (local?.length && source !== assignedAt(local, call.source, true)) continue;
    return { inScope: scope.parent, atRange: call.at, qualifiedName: call.qualifiedName };
  }
}

// A closure can write and call a captured receiver before returning.
// The declaration supplies its type while the local writes supply its value.
function memberReceiverSource(
  owner: Scope | undefined,
  name: string,
  scope: ScopeId,
  at: Range,
  scopes: ScopeResolutionIndexes,
) {
  const local = owner?.typeBindings.get(name)?.source;
  if (local || !owner?.lookupPolicy?.deferParentActivation) return local;
  const claim = lookupNameClaim(scope, name, scopes, { purpose: 'value', position: at });
  return claim.scope?.typeBindings.get(name)?.source;
}

// A declared parameter or constructed instance describes the signature.
// A definite write supplies the callable value currently held by its member.
export function assignedMember(
  inScope: ScopeId,
  qualified: string,
  scopes: ScopeResolutionIndexes,
  at: Range,
  destination = false,
) {
  const call = memberAtInvocation(scopes, inScope, qualified, at);
  if (call) {
    inScope = call.inScope;
    at = call.atRange;
    qualified = call.qualifiedName;
  }
  const owner = memberWriteScope(inScope, qualified, scopes, at);
  const dot = qualified.indexOf('.');
  const name = qualified.slice(0, dot);
  const slot = instanceMemberKey(owner, name, qualified.slice(dot), at);
  const writes = owner?.lookupPolicy?.callableWrites;
  const local = writes && Object.hasOwn(writes, qualified) ? writes[qualified] : undefined;
  const updates = slot ? classWriteCell(scopes, inScope)?.members.get(slot) : local;
  if (!updates) return;
  const source = memberReceiverSource(owner, name, inScope, at, scopes);
  if (source !== 'parameter-annotation' && source !== 'constructor-inferred') return;
  const value = assignedAt(updates, at, destination);
  if (!value) return;
  // An untracked conditional assignment cannot give a previous write
  // its own source. Require the destination to fall inside this write.
  if (
    destination &&
    (value.endLine < at.endLine || (value.endLine === at.endLine && value.endCol < at.endCol))
  )
    return;
  const reset = receiverReset(owner, name, at);
  if (
    !reset ||
    reset.endLine < value.startLine ||
    (reset.endLine === value.startLine && reset.endCol <= value.startCol)
  )
    return (
      value.original?.write ??
      (value.sameValueAs ? assignedAt(updates, value.sameValueAs, true) : value)
    );
}

function sharedMemberBinding(
  filePath: string,
  cell: ClassWriteCell,
  slot: string,
  at: Range,
  destination: boolean,
) {
  const updates = cell.members.get(slot);
  if (!updates) return;
  const write = assignedAt(updates, at, destination);
  if (!write && slot.startsWith(LITERAL_MEMBER)) return;
  const key = `${filePath}\0${cell.owner}\0${write?.original?.slot ?? slot}`;
  return write ? writeKey(key, write.sameValueAs ?? write) : key;
}

function qualifiedBindingKey(
  filePath: string,
  operand: CallableFlowOperand,
  qualified: string,
  scopes: ScopeResolutionIndexes,
  destination: boolean,
  position?: Range,
) {
  const member = publishedOperand(qualified, operand.name, operand.inScope, scopes, position);
  if (member) return `${member.def.filePath}\0${member.scope}\0${member.local}`;
  if (operand.expressionKind === 'binding' && member === undefined) {
    const owner = qualifiedBindingScope(filePath, operand, qualified, scopes);
    return owner === undefined
      ? `${filePath}\0${operand.inScope}\0${qualified}`
      : `${filePath}\0${owner}\0${operand.name}`;
  }
  // A qualified expression can identify a storage binding inside it, as
  // in tbl[i]. Only a named member requires a separate receiver identity.
  if (
    member !== null &&
    (operand.expressionKind !== 'bound-member' || !qualified.endsWith('.' + operand.name))
  )
    return;
  const call = memberAtInvocation(scopes, operand.inScope, qualified, operand.atRange);
  if (call) {
    operand = { ...operand, ...call };
    position = call.atRange;
    qualified = call.qualifiedName;
  }
  const cell = classWriteCell(scopes, operand.inScope);
  const slot = cell?.members.size && memberKey(qualified, scopes, operand.inScope, position);
  const shared = slot && sharedMemberBinding(filePath, cell, slot, operand.atRange, destination);
  if (shared) return shared;
  const owner = memberWriteScope(operand.inScope, qualified, scopes, position);
  const key = `${filePath}\0${owner?.id ?? operand.inScope}\0${qualified}`;
  const writes = owner?.lookupPolicy?.callableWrites;
  if (!writes || !Object.hasOwn(writes, qualified)) return key;
  // Replacing the receiver also starts a new member value.
  const receiver = qualified.slice(0, qualified.indexOf('.'));
  const current = Object.hasOwn(writes, receiver)
    ? assignedValueKey(key, writes[receiver], operand, false)
    : key;
  return assignedValueKey(current, writes[qualified], operand, destination);
}

/** A pointer initializer may itself name a namespace function. Require
 * an exact member, even when an enclosing scope has the same name. */
function namespaceCallableTargets(
  qualified: string,
  name: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
): Target[] {
  const filePath = scopes.scopeTree.getScope(inScope)?.filePath;
  if (!filePath) return [];
  const owner = qualifiedBindingScope(filePath, { name, inScope }, qualified, scopes);
  if (!owner) return [];
  const claim = lookupNameClaim(owner, name, scopes, { purpose: 'value' });
  if (claim.scope?.id !== owner) return [];
  return claim.bindings
    .map(({ def }) => targetForDef(def, graphTargets))
    .filter((target): target is Target => target !== undefined);
}

/** A namespace can have several declaration blocks in the same file.
 * Keep all of them until a later component identifies the owning block. */
function matchingNamespaces(
  scopes: ScopeResolutionIndexes,
  filePath: string,
  owners: readonly ScopeId[],
  name: string,
  lexical: boolean,
  position: CallableFlowOperand['atRange'] | undefined,
): ScopeId[] {
  const next = new Set<ScopeId>();
  for (const owner of owners) {
    const claim = lookupNameClaim(owner, name, scopes, { purpose: 'type', position });
    if (!lexical && claim.scope?.id !== owner) continue;
    if (claim.status !== 'resolved') return [];
    for (const { def } of claim.bindings) {
      if (def.type !== 'Namespace' || def.filePath !== filePath || !def.declarationRange) return [];
      next.add(makeScopeId({ filePath, range: def.declarationRange, kind: 'Namespace' }));
      if (next.size > MAX_CALLABLE_VALUE_TARGETS) return [];
    }
  }
  return [...next];
}

/** Match a qualified value to the exact declaring scope. Only the first
 * component can be looked up lexically. A leading separator starts at the
 * file root. A missing or ambiguous scope never selects a local binding. */
function qualifiedBindingScope(
  filePath: string,
  operand: { name: string; inScope: ScopeId; atRange?: CallableFlowOperand['atRange'] },
  qualified: string,
  scopes: ScopeResolutionIndexes,
): ScopeId | undefined {
  const parts = qualified.split('.').map((part) => part.trim());
  if (parts.pop() !== operand.name || !parts.length) return;
  let owners = [operand.inScope];
  for (const [index, name] of parts.entries()) {
    if (index === 0 && !name) {
      const root = scopes.moduleScopes.get(filePath);
      if (!root) return;
      owners = [root];
      continue;
    }
    owners = matchingNamespaces(scopes, filePath, owners, name, index === 0, operand.atRange);
    if (!owners.length) return;
  }
  if (owners.length === 1) return owners[0];
  const matches = owners.filter(
    (owner) =>
      lookupNameClaim(owner, operand.name, scopes, { purpose: 'value' }).scope?.id === owner,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function bindingLookupPosition(
  operand: CallableFlowOperand,
  scopes: ScopeResolutionIndexes,
  destination: boolean,
): CallableFlowOperand['atRange'] | undefined {
  const position = operand.atRange.startLine > 0 ? operand.atRange : undefined;
  if (destination && position !== undefined) {
    const destinationPosition = position;
    // A declaration writes its own cell even before its initializer finishes.
    // Only activate the declaration that contains this destination; an earlier
    // assignment must not be redirected to an unrelated later declaration.
    let owner: ScopeId | null = operand.inScope;
    const seen = new Set<ScopeId>();
    while (owner !== null && !seen.has(owner)) {
      seen.add(owner);
      const scope = scopes.scopeTree.getScope(owner);
      if (scope === undefined) break;
      const declaration = nameClaimsFor(scope, operand.name).find(
        (claim) =>
          (claim.range.startLine < destinationPosition.startLine ||
            (claim.range.startLine === destinationPosition.startLine &&
              claim.range.startCol <= destinationPosition.startCol)) &&
          (claim.range.endLine > destinationPosition.startLine ||
            (claim.range.endLine === destinationPosition.startLine &&
              claim.range.endCol > destinationPosition.startCol)),
      );
      if (declaration) return { ...position, ...declaration.availableFrom };
      owner = scope.lookupPolicy?.parentScope ?? scope.parent;
    }
  }
  return position;
}

function lexicalBindingScope(
  filePath: string,
  operand: CallableFlowOperand,
  scopes: ScopeResolutionIndexes,
  destination: boolean,
) {
  const lookup = {
    position: bindingLookupPosition(operand, scopes, destination),
    purpose: 'value' as const,
  };
  const claim = lookupNameClaim(operand.inScope, operand.name, scopes, lookup);
  // An inactive declaration still owns the name, but its initializer
  // cannot supply an earlier read in the same execution.
  if (
    !destination &&
    lookup.position &&
    claim.status === 'blocked' &&
    claim.scope &&
    claim.claims.some((c) => c.kind === 'binding' && c.availableFrom) &&
    selectClaimsAtScope(claim.scope, operand.name, lookup).status === 'blocked' &&
    deferredRead(scopes, operand.inScope, claim.scope.id) === undefined
  )
    return null;
  if (claim.scope?.kind !== 'Module' || claim.bindings.length !== 1) return claim.scope;
  // A reopened namespace can see a sibling's variable through a module
  // augmentation. Match its declaration, keeping ordinary locals lexical.
  const def = claim.bindings[0]?.def;
  if (def?.type !== 'Variable' || def.filePath !== filePath || !def.namespacePrefix)
    return claim.scope;
  const qualified = `.${def.namespacePrefix}.${operand.name}`;
  const owner = qualifiedBindingScope(filePath, operand, qualified, scopes);
  return owner === undefined ? claim.scope : (scopes.scopeTree.getScope(owner) ?? claim.scope);
}

function canonicalBindingKey(
  filePath: string,
  operand: CallableFlowOperand,
  scopes: ScopeResolutionIndexes,
  destination = false,
): string {
  if (operand.qualifiedName !== undefined) {
    const position = operand.atRange.startLine > 0 ? operand.atRange : undefined;
    const member = qualifiedBindingKey(
      filePath,
      operand,
      operand.qualifiedName,
      scopes,
      destination,
      position,
    );
    if (member !== undefined) return member;
  }
  const lexical = lexicalBindingScope(filePath, operand, scopes, destination);
  if (lexical === null) return `${filePath}\0${operand.inScope}\0${operand.name}\0?`;
  if (lexical === undefined) return unresolvedBindingKey(filePath, operand, scopes);
  const key = `${filePath}\0${lexical.id}\0${operand.name}`;
  const byName = lexical.lookupPolicy?.callableWrites;
  if (!byName || !Object.hasOwn(byName, operand.name)) return key;
  const writes = byName[operand.name];
  const deferred = deferredRead(scopes, operand.inScope, lexical.id);
  if (deferred === undefined) return assignedValueKey(key, writes, operand, destination);
  // A closure can order its own writes, but its destinations must not
  // contaminate a captured initializer or a sibling closure's reads.
  const own = deferred?.lookupPolicy?.callableWrites;
  if (own && Object.hasOwn(own, operand.name)) {
    const assigned = assignedValueKey(key, own[operand.name], operand, destination);
    if (assigned !== key) return assigned;
  }
  if (destination) return writeKey(key, operand.atRange);
  // A closure's source position cannot order its execution. Only a write
  // proven to reach every later invocation can supply a unique value.
  const last = writes.at(-1);
  return last?.reachesDeferredReads ? writeKey(key, last) : key + '\0?';
}

function unresolvedBindingKey(
  filePath: string,
  operand: CallableFlowOperand,
  scopes: ScopeResolutionIndexes,
): string {
  let current: ScopeId | null = operand.inScope;
  const visited = new Set<ScopeId>();
  let enclosingFunction: ScopeId | undefined;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (scope === undefined) break;
    if (enclosingFunction === undefined && scope.kind === 'Function') enclosingFunction = current;
    current = scope.parent;
  }
  // Some grammars emit parameter type-bindings but no declaration binding.
  // Canonicalize unresolved names to the enclosing function (not the nested
  // block occurrence) so a formal and its body uses still share one cell.
  return `${filePath}\0${enclosingFunction ?? operand.inScope}\0${operand.name}`;
}

function sourceOperand(site: CallableFlowSite): CallableFlowOperand | undefined {
  switch (site.kind) {
    case 'copy':
    case 'alias':
    case 'address':
    case 'store':
    case 'argument':
      return site.source;
    case 'load':
      return site.pointer;
    default:
      return undefined;
  }
}

interface IndexedFormal {
  readonly filePath: string;
  readonly site: CallableFlowFormalSite;
  /** Exact definition owning this formal, even when overloads share a graph id. */
  readonly ownerDef?: SymbolDefinition;
}

interface FormalOwnerIndex {
  readonly byPosition: ReadonlyMap<string, readonly Target[]>;
  /** A null entry means multiple definitions share the graph id. */
  readonly uniqueByGraphId: ReadonlyMap<string, Target | null>;
}

function indexFormalOwners(targets: readonly Target[]): FormalOwnerIndex {
  const byPosition = new Map<string, Target[]>();
  const uniqueByGraphId = new Map<string, Target | null>();
  for (const target of targets) {
    const position = definitionPosition(target.def);
    if (position !== undefined) {
      const bucket = byPosition.get(position);
      if (bucket === undefined) byPosition.set(position, [target]);
      else bucket.push(target);
    }
    uniqueByGraphId.set(target.id, uniqueByGraphId.has(target.id) ? null : target);
  }
  return { byPosition, uniqueByGraphId };
}

/** Join a provider's declaration range before considering a graph-id fallback.
 * Only colliding names need an index, built once per bucket. */
function declarationTargets(
  targets: readonly Target[],
  filePath: string,
  { startLine, startCol }: Range,
  cache: Map<readonly Target[], FormalOwnerIndex>,
  caller?: string,
): readonly Target[] {
  if (targets.length === 0) return targets;
  if (targets.length === 1) {
    const [target] = targets;
    return target.id === caller ||
      (target.def.filePath === filePath && definitionStartsAt(target.def, startLine, startCol))
      ? targets
      : [];
  }
  let index = cache.get(targets);
  if (!index) {
    index = indexFormalOwners(targets);
    cache.set(targets, index);
  }
  const exact = index.byPosition.get(`${filePath}\0${startLine}\0${startCol}`);
  if (exact) return exact;
  const resolved = caller && index.uniqueByGraphId.get(caller);
  return resolved ? [resolved] : [];
}

function indexFormalsByGraphId(
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  nodeLookup: GraphNodeLookup,
  targetIndexes: CallableTargetIndexes,
  aliasesByTargetId: ReadonlyMap<string, readonly string[]>,
): ReadonlyMap<string, ReadonlyMap<number, readonly IndexedFormal[]>> {
  const building = new Map<string, Map<number, IndexedFormal[]>>();
  const ownerIndexes = new Map<readonly Target[], FormalOwnerIndex>();
  for (const parsed of parsedFiles) {
    if (ownerIndexes.size) ownerIndexes.clear();
    for (const site of parsed.callableFlowSites ?? []) {
      if (site.kind !== 'formal') continue;
      const resolvedCaller = resolveCallerGraphId(
        site.binding.inScope,
        scopes,
        nodeLookup,
        site.ownerRange,
      );
      // Signature-bearing graph ids can be more precise than a scope-only
      // caller lookup. Join the provider-supplied owner identity to canonical
      // defs as a fallback (important for function-reference parameters).
      const fallbackTargets =
        targetIndexes.byFileAndName.get(`${parsed.filePath}\0${site.ownerName}`) ?? [];
      const ownerTargets = declarationTargets(
        fallbackTargets,
        parsed.filePath,
        site.ownerRange,
        ownerIndexes,
        resolvedCaller,
      );
      const indexFormal = (graphId: string, ownerDef?: SymbolDefinition): void => {
        let byIndex = building.get(graphId);
        if (byIndex === undefined) {
          byIndex = new Map();
          building.set(graphId, byIndex);
        }
        const bucket = byIndex.get(site.parameterIndex);
        const indexed = { filePath: parsed.filePath, site, ownerDef };
        if (bucket === undefined) byIndex.set(site.parameterIndex, [indexed]);
        else if (
          !bucket.some(
            (entry) =>
              entry.site.binding.inScope === site.binding.inScope &&
              entry.ownerDef?.nodeId === ownerDef?.nodeId,
          )
        ) {
          bucket.push(indexed);
        }
      };
      for (const target of ownerTargets) {
        if (target.def.filePath !== parsed.filePath) continue;
        if (
          target.def.parameterCount !== undefined &&
          site.parameterIndex >= target.def.parameterCount
        ) {
          continue;
        }
        indexFormal(target.id, target.def);
        for (const aliasId of aliasesByTargetId.get(target.id) ?? []) {
          indexFormal(aliasId, target.def);
        }
      }
      // Some providers can resolve an owner graph node without retaining a
      // callable SymbolDefinition. Preserve that established fallback; it
      // simply cannot participate in overload-owner narrowing.
      if (
        ownerTargets.length === 0 &&
        fallbackTargets.length === 0 &&
        resolvedCaller !== undefined
      ) {
        indexFormal(resolvedCaller);
      }
    }
  }
  return building;
}

function indexCallSignatures(
  parsedFiles: readonly ParsedFile[],
): ReadonlyMap<string, CallableFlowExpectedSignature> {
  const out = new Map<string, CallableFlowExpectedSignature>();
  for (const parsed of parsedFiles) collectInvocationEvidence(parsed, out);
  return out;
}

function signatureEvidence(signature: CallableFlowExpectedSignature): number {
  return (
    (signature.parameterCount === undefined ? 0 : 1) +
    (signature.parameterTypes?.filter((type) => type.length > 0).length ?? 0) +
    (signature.parameterTypeClasses?.length ?? 0)
  );
}

function narrowIndexedFormals(
  formals: readonly IndexedFormal[],
  callSignature: CallableFlowExpectedSignature | undefined,
): readonly IndexedFormal[] {
  if (formals.length < 2 || callSignature === undefined) return formals;
  const owners = dedupeDefinitions(formals.flatMap((formal) => formal.ownerDef ?? []));
  if (owners.length < 2) return formals;
  const narrowed = narrowOverloadCandidates(
    owners,
    callSignature.parameterCount,
    callSignature.parameterTypes,
    { argumentTypeClasses: callSignature.parameterTypeClasses },
  );
  const allowed = new Set(narrowed.map((owner) => owner.nodeId));
  return formals.filter(
    (formal) => formal.ownerDef === undefined || allowed.has(formal.ownerDef.nodeId),
  );
}

function dedupeDefinitions(defs: readonly SymbolDefinition[]): SymbolDefinition[] {
  return [...new Map(defs.map((def) => [def.nodeId, def])).values()];
}

function definitionStartsAt(def: SymbolDefinition, line: number, column: number): boolean {
  const position = definitionIdPosition(def.nodeId, def.filePath);
  return position !== undefined && position.line === line && position.column === column;
}

function expandMemberTargets(
  invoke: FileInvoke,
  targets: ReadonlyMap<string, Target>,
  scopes: ScopeResolutionIndexes,
  graphTargets: ReadonlyMap<string, Target>,
  targetIndexes: CallableTargetIndexes,
  graph: KnowledgeGraph,
): Map<string, Target> {
  if (invoke.site.invocationKind !== 'member-pointer' || invoke.site.receiver === undefined) {
    return new Map(targets);
  }
  const typeRef = receiverType(invoke.site.receiver, scopes);
  if (typeRef === undefined) return new Map(targets);
  const receiverClass = classOfReceiverType(
    typeRef,
    invoke.site.receiver.inScope,
    scopes,
    targetIndexes,
  );
  if (receiverClass === undefined) return new Map(targets);
  const ownerChain = [receiverClass.nodeId, ...scopes.methodDispatch.mroFor(receiverClass.nodeId)];
  const out = new Map<string, Target>();
  for (const target of targets.values()) {
    const name = simpleName(target.def.qualifiedName);
    if (name === undefined || target.def.ownerId === undefined) {
      out.set(target.id, target);
      continue;
    }
    // A C++ pointer to a non-virtual member names that exact implementation.
    // Dynamic replacement is legal only when the pointed-to base method is
    // virtual; treating every member pointer as virtual invents derived calls.
    if (graph.getNode(target.id)?.properties.isVirtual !== true) {
      out.set(target.id, target);
      continue;
    }
    let replacement: Target | undefined;
    for (const ownerId of ownerChain) {
      const compatible = (targetIndexes.byOwnerAndName.get(`${ownerId}\0${name}`) ?? []).filter(
        (candidate) => sameCallableSignature(target, candidate, graph),
      );
      const distinct = new Map(compatible.map((candidate) => [candidate.id, candidate]));
      if (distinct.size !== 1) continue;
      const candidate = distinct.values().next().value as Target;
      replacement = targetForDef(candidate.def, graphTargets);
      if (replacement !== undefined) break;
    }
    out.set((replacement ?? target).id, replacement ?? target);
  }
  return out;
}

function receiverType(
  operand: CallableFlowOperand,
  scopes: ScopeResolutionIndexes,
): TypeRef | undefined {
  return findReceiverTypeBinding(operand.inScope, operand.name, scopes, {
    position: operand.atRange.startLine > 0 ? operand.atRange : undefined,
    purpose: 'value',
  });
}

function classOfReceiverType(
  typeRef: TypeRef,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  targetIndexes: CallableTargetIndexes,
): SymbolDefinition | undefined {
  const qualified = targetIndexes.classOfQualifiedReceiver?.(typeRef);
  return qualified === undefined
    ? resolveInheritanceBaseInScope(inScope, typeRef.rawName, scopes)
    : (qualified ?? undefined);
}

function qualifiedReceiverLookup(
  input: EmitCallableValueFlowInput,
): CallableTargetIndexes['classOfQualifiedReceiver'] {
  const spelling = input.qualifiedTypeLookupSpelling;
  if (spelling === undefined) return undefined;
  const memberVisible = input.isNamespaceMemberVisible;
  const namespaceMemberVisible =
    memberVisible === undefined
      ? undefined
      : (member: SymbolDefinition): boolean => memberVisible({ member });
  return (typeRef) =>
    classOfQualifiedTypeSpelling(
      typeRef,
      input.scopes,
      spelling,
      { position: typeRef.lookupPosition, purpose: typeRef.lookupPurpose ?? 'type' },
      namespaceMemberVisible,
    );
}

function targetForDef(
  def: SymbolDefinition,
  targets: ReadonlyMap<string, Target>,
): Target | undefined {
  return targets.get(def.nodeId);
}

function isCallable(def: SymbolDefinition): boolean {
  return def.type === 'Function' || def.type === 'Method' || def.type === 'Constructor';
}

function simpleName(qualifiedName: string | undefined): string | undefined {
  if (qualifiedName === undefined || qualifiedName.length === 0) return undefined;
  const normalized = qualifiedName.replaceAll('::', '.').replaceAll('\\', '.');
  return normalized.slice(normalized.lastIndexOf('.') + 1);
}

function effectiveQualifiedName(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  const ownName = simpleName(def.qualifiedName);
  if (ownName === undefined) return undefined;
  if (def.ownerId === undefined) return normalizeSymbolName(def.qualifiedName!);
  const owner = scopes.defs.get(def.ownerId);
  const ownerName = owner === undefined ? undefined : effectiveQualifiedName(owner, scopes);
  return ownerName === undefined ? ownName : `${ownerName}.${ownName}`;
}

function normalizeSymbolName(name: string): string {
  return name.replaceAll('::', '.').replaceAll('\\', '.');
}

function dedupeTargets(targets: readonly Target[]): Target[] {
  return [...new Map(targets.map((target) => [target.def.nodeId, target])).values()];
}

function narrowTargetCandidates(
  candidates: readonly Target[],
  expected: CallableFlowExpectedSignature | undefined,
  graph: KnowledgeGraph,
): Target[] {
  if (candidates.length === 0) return [];
  const narrowedDefs = narrowOverloadCandidates(
    candidates.map((candidate) => candidate.def),
    expected?.parameterCount,
    expected?.parameterTypes,
  );
  const allowedDefs = new Set(narrowedDefs.map((def) => def.nodeId));
  return candidates.filter((candidate) => {
    if (!allowedDefs.has(candidate.def.nodeId)) return false;
    if (expected?.isConst === undefined) return true;
    const candidateIsConst = graph.getNode(candidate.id)?.properties.isConst === true;
    return candidateIsConst === expected.isConst;
  });
}

function narrowTargetMap(
  targets: ReadonlyMap<string, Target>,
  expected: CallableFlowExpectedSignature | undefined,
  graph: KnowledgeGraph,
): Map<string, Target> {
  return new Map(
    narrowTargetCandidates([...targets.values()], expected, graph).map((target) => [
      target.id,
      target,
    ]),
  );
}

function sameTargetSet(
  left: ReadonlyMap<string, Target> | undefined,
  right: ReadonlyMap<string, Target>,
): boolean {
  if (left === undefined || left.size !== right.size) return false;
  for (const id of left.keys()) if (!right.has(id)) return false;
  return true;
}

function sameCallableSignature(base: Target, candidate: Target, graph: KnowledgeGraph): boolean {
  const left = base.def;
  const right = candidate.def;
  if (
    left.parameterCount !== undefined &&
    right.parameterCount !== undefined &&
    left.parameterCount !== right.parameterCount
  ) {
    return false;
  }
  if (!sameOptionalArray(left.parameterTypes, right.parameterTypes)) return false;
  if (
    !sameOptionalArray(
      left.parameterTypeClasses,
      right.parameterTypeClasses,
      sameParameterTypeClass,
    )
  )
    return false;
  const leftConst = graph.getNode(base.id)?.properties.isConst === true;
  const rightConst = graph.getNode(candidate.id)?.properties.isConst === true;
  return leftConst === rightConst;
}

function sameOptionalArray<T>(
  left: readonly T[] | undefined,
  right: readonly T[] | undefined,
  same: (a: T, b: T) => boolean = (a, b) => a === b,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length && left.every((item, index) => same(item, right[index]));
}

/** The aggregate cv cannot locate qualifiers on a multilevel pointer or on
 * a reference to a qualified pointer. Require level evidence for those types. */
function sameParameterTypeClass(left: ParameterTypeClass, right: ParameterTypeClass): boolean {
  const qualifiedPointerReference =
    left.referenceKind !== undefined && (left.pointerCv ?? 'none') !== 'none';
  const needsLevels = (left.pointerDepth > 1 && left.cv !== 'none') || qualifiedPointerReference;
  if (needsLevels && (left.cvLevels === undefined || right.cvLevels === undefined)) return false;
  return (
    left.base === right.base &&
    left.cv === right.cv &&
    left.indirection === right.indirection &&
    left.pointerDepth === right.pointerDepth &&
    (left.typeIdentity ?? left.base) === (right.typeIdentity ?? right.base) &&
    left.referenceKind === right.referenceKind &&
    left.forwardingReference === right.forwardingReference &&
    left.singleArgumentDeduction === right.singleArgumentDeduction &&
    (left.pointerCv ?? 'none') === (right.pointerCv ?? 'none') &&
    left.pointeeKind === right.pointeeKind &&
    sameOptionalArray(left.templateArguments, right.templateArguments) &&
    (left.cvLevels === undefined ||
      right.cvLevels === undefined ||
      sameOptionalArray(left.cvLevels, right.cvLevels))
  );
}

function isUnresolvedOverloadSet(targets: readonly Target[]): boolean {
  if (targets.length <= 1) return false;
  const first = targets[0]!.def;
  return targets.every(
    (target) =>
      target.def.filePath === first.filePath &&
      target.def.qualifiedName === first.qualifiedName &&
      target.def.type === first.type,
  );
}

function posKey(range: { readonly startLine: number; readonly startCol: number }): string {
  return `${range.startLine}:${range.startCol}`;
}

function zeroRange() {
  return { startLine: 0, startCol: 0, endLine: 0, endCol: 0 } as const;
}
