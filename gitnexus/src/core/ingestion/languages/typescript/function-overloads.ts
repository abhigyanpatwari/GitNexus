import type { ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  findAllCallableBindingsInScope,
  findClassBindingInScope,
} from '../../scope-resolution/scope/walkers.js';
import {
  isTypedNamespaceFunction,
  publishedMutator,
  mayCallTsFunctionOverload,
  resolveTsOverloadSet,
} from './call-arguments.js';
import { functionFamily } from './projection-declarations.js';
import { isChangedModuleValue, wrappedCallTargets } from './module-exports.js';

/** The public name can be an alias. Only the selected declaration's siblings
 * are eligible, and argument evidence belongs to the original consumer. */
export function resolveTsNamespaceCall(
  published: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const calls = wrappedCallTargets.get(scopes);
  const result = calls?.exports.get(published);
  if (result === null || isChangedModuleValue(published) || publishedMutator(published, scopes))
    return { kind: 'unknown', candidateIds: [published.nodeId] };
  if (result) {
    if (result.annotation) calls?.direct.set(site, result);
    return { kind: 'resolved', definition: result.definition };
  }
  if (site.callForm !== 'member' || !isTypedNamespaceFunction(published)) return;
  const family = functionFamily(published, scopes);
  if (family) return resolveTsOverloadSet(family.signatures, site, scopes);
}

export const resolveTsFunctionOverload: ScopeResolver['resolveUnqualifiedCall'] = (
  site,
  scopes,
) => {
  const wrapped = wrappedCallTargets.get(scopes)?.direct.get(site)?.definition;
  if (wrapped) return { kind: 'resolved', definition: wrapped };
  if (!mayCallTsFunctionOverload(site.name, scopes)) return undefined;
  // Resolve the lexical/imported name first. An overload in a different module
  // or an outer scope cannot contribute a signature to that declaration.
  const visible = findAllCallableBindingsInScope(site.inScope, site.name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
  });
  const def = visible[0];
  const declarations = def && functionFamily(def, scopes);
  if (!declarations) return undefined;
  const { scope, siblings, signatures } = declarations;
  if (visible.length > 1) {
    const family = new Set(siblings.map((binding) => binding.def.nodeId));
    if (!visible.every((candidate) => family.has(candidate.nodeId))) return undefined;
  }
  const result = resolveTsOverloadSet(signatures, site, scopes);
  if (result.kind !== 'unknown') return result;
  const bodies = siblings.filter(({ def }) => def.type === 'Function' && !def.isOverloadSignature);
  if (bodies.length !== 1) return result;
  const candidates = new Set(result.candidateIds);
  const viable = signatures.filter((signature) => candidates.has(signature.nodeId));
  const first = viable[0];
  const returned = first?.returnType;
  const commonReturnSource =
    returned &&
    viable.every(
      (signature) => signature.returnType === returned && !signature.typeParameters?.length,
    ) &&
    findClassBindingInScope(scope, returned, scopes, undefined, {
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    })
      ? first
      : undefined;
  return {
    kind: 'implementation',
    definition: bodies[0].def,
    candidateIds: result.candidateIds,
    commonReturnSource,
  };
};
