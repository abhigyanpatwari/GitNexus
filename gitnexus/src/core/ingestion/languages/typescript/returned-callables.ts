import type { ParsedFile, Range, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { tryEmitEdge } from '../../scope-resolution/graph-bridge/edges.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { directFactoryReturn } from './default-factory.js';
import { declarationScope } from './module-kind.js';

/** Store source spans only. The inner call and the returned closure can live in different files. */
export interface ReturnedCallables {
  /** Returned expression to its immutable factory. */
  factories?: Record<string, string>;
  /** Inner call to the full invocation, e.g. create<T>()(init). */
  calls?: Record<string, Range>;
}

export function captureFactoryReturn(facts: ReturnedCallables, value: SyntaxNode, at: Range) {
  const statement = value.parent;
  if (statement?.type !== 'return_statement') return;
  const factory = statement.parent?.parent;
  if (factory?.type !== 'arrow_function' && factory?.type !== 'function_expression') return;
  const binding = factory.parent;
  if (
    binding?.type !== 'variable_declarator' ||
    binding.parent?.childForFieldName('kind')?.type !== 'const' ||
    binding.childForFieldName('name')?.type !== 'identifier' ||
    directFactoryReturn(factory)?.id !== value.id
  )
    return;
  const owner = syntheticCapture('@declaration.function', factory, '').range;
  facts.factories ??= {};
  facts.factories[sourceRangeKey(at)] = sourceRangeKey(owner);
}

export function captureResultCall(facts: ReturnedCallables, inner: SyntaxNode, at: Range) {
  const outer = inner.parent;
  if (
    outer?.type !== 'call_expression' ||
    outer.childForFieldName('function')?.id !== inner.id ||
    outer.childForFieldName('arguments')?.type !== 'arguments'
  )
    return;
  facts.calls ??= {};
  facts.calls[sourceRangeKey(at)] = syntheticCapture('@reference.call.free', outer, '').range;
}

/** Request the resolver's exact binding only for a call whose result is itself invoked. */
export function* returnedCallBindingSites(files: readonly ParsedFile[]): Iterable<ReferenceSite> {
  for (const file of files) {
    const calls = declarationScope(file.captureSideChannel)?.returnedCallables?.calls;
    if (!calls) continue;
    for (const site of file.referenceSites) {
      if (site.kind === 'call' && site.callForm === 'free' && calls[sourceRangeKey(site.atRange)])
        yield site;
    }
  }
}

function indexReturnedCallables(files: readonly ParsedFile[]) {
  const calls = new Map<string, Record<string, Range>>();
  const targets = new Map<string, SymbolDefinition>();
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel)?.returnedCallables;
    if (facts?.calls) calls.set(file.filePath, facts.calls);
    if (!facts?.factories) continue;
    for (const def of file.localDefs) {
      if (def.type !== 'Function' || !def.declarationRange) continue;
      const owner = facts.factories[sourceRangeKey(def.declarationRange)];
      if (owner) targets.set(file.filePath + '\0' + owner, def);
    }
  }
  return { calls, targets };
}

/** Preserve the inner callee's lexical binding. The outer call has no second identifier token. */
export const emitReturnedCalls: NonNullable<ScopeResolver['emitPostResolutionEdges']> = (
  graph,
  files,
  lookup,
  indexes,
  { sourceBindings },
) => {
  if (!sourceBindings?.size) return;
  const { calls, targets } = indexReturnedCallables(files);
  const seen = new Set<string>();
  for (const [site, binding] of sourceBindings) {
    if (binding.status !== 'resolved' || binding.targetDefIds.length !== 1) continue;
    const factory = indexes.defs.get(binding.targetDefIds[0]);
    if (factory?.type !== 'Function' || !factory.declarationRange) continue;
    const target = targets.get(factory.filePath + '\0' + sourceRangeKey(factory.declarationRange));
    if (!target) continue;
    const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
    const atRange = file && calls.get(file)?.[sourceRangeKey(site.atRange)];
    if (atRange)
      tryEmitEdge(graph, indexes, lookup, { ...site, atRange }, target, 'returned-callable', seen);
  }
};
