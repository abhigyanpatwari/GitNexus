import type { ParsedFile, Range, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import { EdgeConfidence, SupportedLanguages } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { positionKey } from '../../scope-resolution/graph-bridge/node-lookup.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { emitResourceLifetime } from '../../resource-lifetime.js';
import type { PythonCaptureSideChannel } from './module-accessors.js';
import type { PythonCleanupDeclaration, PythonResourceLifetime } from './resource-lifetime.js';
import { cleanupWriteCalls, cleanupWriteTargets } from './resource-lifetime-mutations.js';

type EmitLifetimes = NonNullable<ScopeResolver['emitPostResolutionEdges']>;
type Graph = Parameters<EmitLifetimes>[0];
type Indexes = Parameters<EmitLifetimes>[3];
type SourceBindings = NonNullable<Parameters<EmitLifetimes>[4]['sourceBindings']>;
type CloseCall = NonNullable<PythonResourceLifetime['closeCall']>;
type Evidence = { reason: string; confidence: number } | { unknown: string } | undefined;

function data(file: ParsedFile) {
  const side = file.captureSideChannel as PythonCaptureSideChannel | undefined;
  return side?.kind === 'python-capture' ? side : undefined;
}
const key = (file: string, span: Range) => file + '\0' + sourceRangeKey(span);

/** Call sites whose bindings identify an explicit cleanup: the acquisition,
 * the cleanup call, factory constructions and receivers of cleanup writes. */
function lifetimeBindingRanges(file: ParsedFile): Set<string> {
  const ranges = new Set<string>();
  const side = data(file);
  if (!side) return ranges;
  for (const fact of side.resourceLifetimes ?? []) {
    const call = fact.closeCall;
    if (!call?.acquisitionRange) continue;
    ranges.add(sourceRangeKey(call.acquisitionRange));
    ranges.add(sourceRangeKey(call.range));
  }
  for (const decl of side.cleanupDeclarations ?? []) {
    if (decl.kind === 'factory') ranges.add(sourceRangeKey(decl.constructs));
  }
  if (side.cleanupWrites) {
    for (const at of cleanupWriteCalls(side.cleanupWrites)) ranges.add(sourceRangeKey(at));
  }
  return ranges;
}

export function* pythonLifetimeBindingSites(files: readonly ParsedFile[]): Iterable<ReferenceSite> {
  // Only explicit close calls need resolved bindings: the acquisition, factory
  // and cleanup method must be traced to a class. A context-manager exit is
  // emitted from its syntax alone, so those lifetimes request no sites.
  if (!files.some((file) => data(file)?.resourceLifetimes?.some((fact) => fact.closeCall))) return;
  for (const file of files) {
    const ranges = lifetimeBindingRanges(file);
    if (!ranges.size) continue;
    for (const site of file.referenceSites) {
      if (site.kind === 'call' && ranges.has(sourceRangeKey(site.atRange))) yield site;
    }
  }
}

/** A binding is eligible only when it names one definition of the kind its
 * basis can construct or call. Conflicting bindings at one position yield null. */
function bindingTargets(
  sourceBindings: SourceBindings | undefined,
  indexes: Indexes,
): Map<string, SymbolDefinition | null> {
  const targets = new Map<string, SymbolDefinition | null>();
  for (const [site, binding] of sourceBindings ?? []) {
    const scope = indexes.scopeTree.getScope(site.inScope);
    if (!scope) continue;
    const definition =
      binding.status === 'resolved' && binding.targetDefIds.length === 1
        ? indexes.defs.get(binding.targetDefIds[0]!)
        : undefined;
    const eligible =
      definition &&
      ((binding.basis === 'construction' && definition.type === 'Class') ||
        (binding.basis === 'free-call' && definition.type === 'Function') ||
        (binding.basis === 'receiver' && definition.type === 'Method'));
    const position = key(scope.filePath, site.atRange);
    const next = eligible ? definition : null;
    targets.set(position, targets.has(position) && targets.get(position) !== next ? null : next);
  }
  return targets;
}

function writeTarget(receiver: SymbolDefinition | undefined): string | undefined {
  return receiver?.type === 'Function' && receiver.declarationRange
    ? `${receiver.filePath}\0${receiver.declarationRange.startLine - 1}`
    : receiver?.nodeId;
}

/** Cleanup methods that indexed code can replace, by owner, plus the method
 * names written through receivers the index cannot identify. */
function cleanupMethodWrites(
  files: readonly ParsedFile[],
  indexes: Indexes,
  targets: ReadonlyMap<string, SymbolDefinition | null>,
  generators: ReadonlySet<string>,
) {
  const changed = new Map<string, Set<string>>();
  const unknownWrites = new Set<string>();
  const workspace = new Map(files.map((file) => [file.filePath, file]));
  for (const file of files) {
    const writes = data(file)?.cleanupWrites;
    if (!writes) continue;
    const found = cleanupWriteTargets(
      file,
      writes,
      indexes,
      (span) => targets.get(key(file.filePath, span)),
      workspace,
    );
    for (const { method, receiver } of found) {
      const target = writeTarget(receiver);
      // next(helper()) may yield somebody else's resource when helper returns
      // an arbitrary iterator. Only an extracted generator identifies its instance.
      if (!target || (receiver?.type === 'Function' && !generators.has(target))) {
        unknownWrites.add(method);
        continue;
      }
      const methods = changed.get(target) ?? new Set<string>();
      methods.add(method);
      changed.set(target, methods);
    }
  }
  return { changed, unknownWrites };
}

function changedMethod(methods: ReadonlySet<string> | undefined, name: string) {
  return methods?.has('*') || methods?.has(name);
}

interface WitnessContext {
  readonly indexes: Indexes;
  readonly targets: ReadonlyMap<string, SymbolDefinition | null>;
  readonly declarations: ReadonlyMap<string, PythonCleanupDeclaration>;
  readonly changed: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unknownWrites: ReadonlySet<string>;
}

function declarationOf(context: WitnessContext, def: SymbolDefinition | null | undefined) {
  return def?.declarationRange && context.declarations.get(key(def.filePath, def.declarationRange));
}

/** The class the acquisition constructs, directly or through a simple factory. */
function acquiredClass(
  context: WitnessContext,
  file: string,
  call: CloseCall,
): SymbolDefinition | undefined {
  if (!call.acquisitionRange) return;
  let acquired = context.targets.get(key(file, call.acquisitionRange));
  if (acquired?.type === 'Function') {
    const factory = declarationOf(context, acquired);
    if (factory?.kind !== 'factory') return;
    acquired = context.targets.get(key(acquired.filePath, factory.constructs));
  }
  return acquired?.type === 'Class' ? acquired : undefined;
}

/** The first class on the chain that declares the method, or undefined when a
 * class on the chain cannot be verified to dispatch as declared. */
function declaringOwner(
  context: WitnessContext,
  chain: readonly string[],
  method: string,
): string | undefined {
  let owner: string | undefined;
  for (const [index, id] of chain.entries()) {
    const cls = declarationOf(context, context.indexes.defs.get(id));
    const hasResolvedBase = index + 1 < chain.length;
    if (cls?.kind !== 'class' || cls.hasBase !== hasResolvedBase) return;
    if (owner === undefined && cls.members.includes(method)) owner = id;
  }
  return owner;
}

function witness(
  context: WitnessContext,
  file: string,
  ownerId: string,
  call: CloseCall,
): Evidence {
  const acquired = acquiredClass(context, file, call);
  if (!acquired) return;
  const method = context.targets.get(key(file, call.range));
  const cleanup = declarationOf(context, method);
  if (
    !method?.ownerId ||
    cleanup?.kind !== 'method' ||
    cleanup.execution !== (call.awaited ? 'coroutine' : 'immediate')
  )
    return;
  // An annotation on the factory can describe a base class while its body
  // constructs an overriding subclass. Consult the actual constructor's MRO.
  const chain = [acquired.nodeId, ...context.indexes.methodDispatch.mroFor(acquired.nodeId)];
  if (changedMethod(context.unknownWrites, call.method))
    return { unknown: 'cleanup method may be replaced through an unresolved receiver' };
  if ([ownerId, ...chain].some((id) => changedMethod(context.changed.get(id), call.method)))
    return { unknown: 'indexed code can replace the cleanup method' };
  if (declaringOwner(context, chain, call.method) === method.ownerId)
    return {
      reason: `indexed declaration ${method.qualifiedName ?? call.method} sets ${cleanup.closedField} to True`,
      confidence: EdgeConfidence.resolvedReference,
    };
}

function emitUnknownCleanup(
  graph: Graph,
  file: string,
  ownerNodeId: string,
  fact: PythonResourceLifetime,
  call: CloseCall,
  evidence: Evidence,
) {
  const callId = `CodeElement:${file}:<cleanup-call@${sourceRangeKey(call.range)}>`;
  graph.addNode({
    id: callId,
    label: 'CodeElement',
    properties: {
      filePath: file,
      language: SupportedLanguages.Python,
      name: `${call.method} call`,
      ...fact.cleanup,
    },
  });
  graph.addRelationship({
    id: `CONTAINS:${ownerNodeId}->${callId}`,
    sourceId: ownerNodeId,
    targetId: callId,
    type: 'CONTAINS',
    confidence: EdgeConfidence.scopeContainment,
    reason:
      evidence && 'unknown' in evidence
        ? `cleanup call site (ownership unknown): ${evidence.unknown}`
        : 'cleanup call site (ownership unknown)',
  });
}

type Lookup = Parameters<EmitLifetimes>[2];

/** The graph node of a lifetime's generator, unless a function and a method
 * share its position. */
function lifetimeOwner(lookup: Lookup, file: string, fact: PythonResourceLifetime) {
  const owner = (label: 'Function' | 'Method') =>
    lookup.get(positionKey(file, label, fact.ownerLine, fact.ownerName));
  const fn = owner('Function');
  const method = owner('Method');
  return fn && method ? undefined : (fn ?? method);
}

function emitLifetime(
  graph: Graph,
  context: WitnessContext,
  file: string,
  id: string,
  fact: PythonResourceLifetime,
) {
  if (fact.cleanupKind === 'context-manager exit') {
    emitResourceLifetime(graph, file, SupportedLanguages.Python, id, fact);
    return;
  }
  const call = fact.closeCall;
  if (!call) return;
  const evidence = witness(context, file, `${file}\0${fact.ownerLine}`, call);
  if (evidence && 'reason' in evidence)
    emitResourceLifetime(graph, file, SupportedLanguages.Python, id, fact, evidence);
  else emitUnknownCleanup(graph, file, id, fact, call, evidence);
}

/** Cleanup declarations by source identity, and the generators that own a lifetime. */
function lifetimeSources(files: readonly ParsedFile[]) {
  const declarations = new Map<string, PythonCleanupDeclaration>();
  const generators = new Set<string>();
  for (const file of files) {
    const side = data(file);
    for (const decl of side?.cleanupDeclarations ?? [])
      declarations.set(key(file.filePath, decl.range), decl);
    for (const lifetime of side?.resourceLifetimes ?? [])
      generators.add(`${file.filePath}\0${lifetime.ownerLine}`);
  }
  return { declarations, generators };
}

export const emitPythonLifetimes: EmitLifetimes = (
  graph,
  files,
  lookup,
  indexes,
  { sourceBindings },
) => {
  if (!files.some((file) => data(file)?.resourceLifetimes?.length)) return;
  const { declarations, generators } = lifetimeSources(files);
  const targets = bindingTargets(sourceBindings, indexes);
  const context: WitnessContext = {
    indexes,
    targets,
    declarations,
    ...cleanupMethodWrites(files, indexes, targets, generators),
  };
  for (const file of files) {
    for (const fact of data(file)?.resourceLifetimes ?? []) {
      const id = lifetimeOwner(lookup, file.filePath, fact);
      if (id) emitLifetime(graph, context, file.filePath, id, fact);
    }
  }
};
