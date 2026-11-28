import type { ParsedFile, Range, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { positionKey } from '../../scope-resolution/graph-bridge/node-lookup.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { emitResourceLifetime } from '../../resource-lifetime.js';
import type { PythonCaptureSideChannel } from './module-accessors.js';
import type { PythonCleanupDeclaration, PythonResourceLifetime } from './resource-lifetime.js';
import { cleanupWriteCalls, cleanupWriteTargets } from './resource-lifetime-mutations.js';

function data(file: ParsedFile) {
  const side = file.captureSideChannel as PythonCaptureSideChannel | undefined;
  return side?.kind === 'python-capture' ? side : undefined;
}
const key = (file: string, span: Range) => file + '\0' + sourceRangeKey(span);

export function* pythonLifetimeBindingSites(files: readonly ParsedFile[]): Iterable<ReferenceSite> {
  // Only explicit close calls need resolved bindings: the acquisition, factory
  // and cleanup method must be traced to a class. A context-manager exit is
  // emitted from its syntax alone, so those lifetimes request no sites.
  if (!files.some((file) => data(file)?.resourceLifetimes?.some((fact) => fact.closeCall))) return;
  for (const file of files) {
    const ranges = new Set<string>();
    for (const fact of data(file)?.resourceLifetimes ?? []) {
      if (fact.closeCall?.acquisitionRange) {
        ranges.add(sourceRangeKey(fact.closeCall.acquisitionRange));
        ranges.add(sourceRangeKey(fact.closeCall.range));
      }
    }
    for (const decl of data(file)?.cleanupDeclarations ?? []) {
      if (decl.kind === 'factory') ranges.add(sourceRangeKey(decl.constructs));
    }
    const writes = data(file)?.cleanupWrites;
    if (writes) for (const at of cleanupWriteCalls(writes)) ranges.add(sourceRangeKey(at));
    if (ranges.size) {
      for (const site of file.referenceSites) {
        if (site.kind === 'call' && ranges.has(sourceRangeKey(site.atRange))) yield site;
      }
    }
  }
}

export const emitPythonLifetimes: NonNullable<ScopeResolver['emitPostResolutionEdges']> = (
  graph,
  files,
  lookup,
  indexes,
  { sourceBindings },
) => {
  if (!files.some((file) => data(file)?.resourceLifetimes?.length)) return;
  const declarations = new Map<string, PythonCleanupDeclaration>();
  const generators = new Set<string>();
  for (const file of files) {
    for (const decl of data(file)?.cleanupDeclarations ?? [])
      declarations.set(key(file.filePath, decl.range), decl);
    for (const lifetime of data(file)?.resourceLifetimes ?? [])
      generators.add(`${file.filePath}\0${lifetime.ownerLine}`);
  }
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
  function declaration(def: SymbolDefinition | null | undefined) {
    return def?.declarationRange && declarations.get(key(def.filePath, def.declarationRange));
  }
  const changed = new Map<string, Set<string>>();
  const unknownWrites = new Set<string>();
  for (const file of files) {
    const writes = data(file)?.cleanupWrites;
    if (!writes) continue;
    for (const { method, receiver } of cleanupWriteTargets(file, writes, indexes, (span) =>
      targets.get(key(file.filePath, span)),
    )) {
      const target =
        receiver?.type === 'Function' && receiver.declarationRange
          ? `${receiver.filePath}\0${receiver.declarationRange.startLine - 1}`
          : receiver?.nodeId;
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
  function changedMethod(methods: ReadonlySet<string> | undefined, name: string) {
    return methods?.has('*') || methods?.has(name);
  }
  function witness(
    file: string,
    ownerId: string,
    call: NonNullable<PythonResourceLifetime['closeCall']>,
  ): { reason: string; confidence: number } | { unknown: string } | undefined {
    if (!call.acquisitionRange) return;
    let acquired = targets.get(key(file, call.acquisitionRange));
    if (acquired?.type === 'Function') {
      const factory = declaration(acquired);
      if (factory?.kind !== 'factory') return;
      acquired = targets.get(key(acquired.filePath, factory.constructs));
    }
    if (acquired?.type !== 'Class') return;
    const method = targets.get(key(file, call.range));
    const cleanup = declaration(method);
    if (
      !method?.ownerId ||
      cleanup?.kind !== 'method' ||
      cleanup.execution !== (call.awaited ? 'coroutine' : 'immediate')
    )
      return;
    // An annotation on the factory can describe a base class while its body
    // constructs an overriding subclass. Consult the actual constructor's MRO.
    const chain = [acquired.nodeId, ...indexes.methodDispatch.mroFor(acquired.nodeId)];
    if (changedMethod(unknownWrites, call.method))
      return { unknown: 'cleanup method may be replaced through an unresolved receiver' };
    if ([ownerId, ...chain].some((id) => changedMethod(changed.get(id), call.method)))
      return { unknown: 'indexed code can replace the cleanup method' };
    let owner: string | undefined;
    for (const [index, id] of chain.entries()) {
      const cls = declaration(indexes.defs.get(id));
      const hasResolvedBase = index + 1 < chain.length;
      if (cls?.kind !== 'class' || cls.hasBase !== hasResolvedBase) return;
      if (owner === undefined && cls.members.includes(call.method)) owner = id;
    }
    if (owner === method.ownerId)
      return {
        reason: `indexed declaration ${method.qualifiedName ?? call.method} sets ${cleanup.closedField} to True`,
        confidence: 0.85,
      };
  }

  for (const file of files) {
    for (const fact of data(file)?.resourceLifetimes ?? []) {
      const owner = (label: 'Function' | 'Method') =>
        lookup.get(positionKey(file.filePath, label, fact.ownerLine, fact.ownerName));
      const fn = owner('Function'),
        method = owner('Method');
      if (fn && method) continue;
      const id = fn ?? method;
      if (!id) continue;
      if (fact.cleanupKind === 'context-manager exit') {
        emitResourceLifetime(graph, file.filePath, SupportedLanguages.Python, id, fact);
        continue;
      }
      const call = fact.closeCall;
      if (!call) continue;
      const evidence = witness(file.filePath, `${file.filePath}\0${fact.ownerLine}`, call);
      if (evidence && 'reason' in evidence) {
        emitResourceLifetime(graph, file.filePath, SupportedLanguages.Python, id, fact, evidence);
        continue;
      }
      const callId = `CodeElement:${file.filePath}:<cleanup-call@${sourceRangeKey(call.range)}>`;
      graph.addNode({
        id: callId,
        label: 'CodeElement',
        properties: {
          filePath: file.filePath,
          language: SupportedLanguages.Python,
          name: `${call.method} call`,
          ...fact.cleanup,
        },
      });
      graph.addRelationship({
        id: `CONTAINS:${id}->${callId}`,
        sourceId: id,
        targetId: callId,
        type: 'CONTAINS',
        confidence: 1,
        reason:
          evidence && 'unknown' in evidence
            ? `cleanup call site (ownership unknown): ${evidence.unknown}`
            : 'cleanup call site (ownership unknown)',
      });
    }
  }
};
