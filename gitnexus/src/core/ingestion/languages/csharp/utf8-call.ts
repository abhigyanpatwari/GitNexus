import type { ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
  UnqualifiedCallResolution,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  findAllCallableBindingCandidatesInScope,
  findEnclosingClassDef,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { utf8StringLiteral } from './constructor-collections.js';
import { constructorNamesFor } from './qualified-type-names.js';
import { protectedReceiverAllowed } from './invocation-members.js';
import { populateCsharpNamespaceSiblings } from './namespace-siblings.js';
import type { CsharpResolutionConfig } from './resolution-config.js';

const valueDeclarations = new Set(['Variable', 'Field', 'Property', 'Parameter']);
const namesByIndex = new WeakMap<ScopeResolutionIndexes, ReturnType<typeof constructorNamesFor>>();

function hasUtf8Argument(site: ReferenceSite): boolean {
  return site.argumentTypes?.includes(utf8StringLiteral) === true;
}

function needsLiteralBinding(site: ReferenceSite): boolean {
  if (hasUtf8Argument(site)) return true;
  return (
    (site.callForm === 'free' || site.callForm === 'member') &&
    site.argumentDetails?.some(
      (arg, i) => arg.name || (arg.mode && /[<.:]/u.test(site.argumentTypes?.[i] ?? '')),
    ) === true &&
    site.argumentTypes?.every((type) => type.length > 0) === true
  );
}

export const prepareCsharpCallTypes: NonNullable<ScopeResolver['populateNamespaceSiblings']> = (
  files,
  indexes,
  inputs,
) => {
  populateCsharpNamespaceSiblings(files, indexes, inputs);
  if (files.some((file) => file.referenceSites.some(needsLiteralBinding)))
    namesByIndex.set(
      indexes,
      constructorNamesFor(files, inputs.resolutionConfig as CsharpResolutionConfig | undefined),
    );
};

export function resolveUtf8FreeCall(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): UnqualifiedCallResolution | undefined {
  if (!needsLiteralBinding(site)) return undefined;
  const owner = findEnclosingClassDef(site.inScope, scopes);
  const owners = new Set(owner && [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]);
  const caller = scopes.scopeTree
    .getScope(site.callerScope ?? site.inScope)
    ?.ownedDefs.find((def) => def.type === 'Method' || def.type === 'Constructor');
  const staticCaller = caller?.valueNamespaceRestrictions?.includes('static') === true;
  const lookup = { position: site.atRange, purpose: 'value' as const, callee: true };
  const claim = lookupNameClaim(site.inScope, site.name, scopes, lookup);
  const value = claim.bindings.find(({ def }) => valueDeclarations.has(def.type));
  if (value)
    return { kind: 'unknown', candidateIds: [value.def.nodeId], detail: 'callee is a value' };
  const bindings = findAllCallableBindingCandidatesInScope(site.inScope, site.name, scopes, lookup);
  const lexical = bindings
    .map(({ def }) => def)
    .filter((def) => (def.ownerId ? owners.has(def.ownerId) : def.type === 'Function'));
  const candidates = staticCaller
    ? lexical.filter(
        (def) => def.type === 'Function' || def.valueNamespaceRestrictions?.includes('static'),
      )
    : lexical;
  return namesByIndex.get(scopes)?.literalMethod(candidates, site, scopes, lexical.length === 0);
}

function receiverSide(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
): 'type' | 'instance' | undefined {
  const name = site.explicitReceiver?.name;
  if (!name) return undefined;
  if (name === 'this' || name === 'base' || /^new\s/.test(name)) return 'instance';
  const claim = lookupNameClaim(site.inScope, name, scopes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (claim.typeBinding || claim.bindings.some(({ def }) => !isClassLike(def.type)))
    return 'instance';
  if (claim.bindings.length) return 'type';
  return undefined;
}

function checkReceiver(
  def: SymbolDefinition,
  side: ReturnType<typeof receiverSide>,
  exclude?: (def: SymbolDefinition) => boolean,
): boolean {
  const isStatic = def.valueNamespaceRestrictions?.includes('static') === true;
  return !exclude?.(def) && (!side || isStatic === (side === 'type'));
}

/** Overloads on unrelated interfaces compete. An applicable declaration hides its ancestors. */
function visibleInterfaceMethods(
  parents: ReadonlyMap<string, readonly SymbolDefinition[]>,
  methodsForOwner: (id: string) => readonly SymbolDefinition[],
  applicable: (methods: readonly SymbolDefinition[]) => boolean,
): SymbolDefinition[] {
  const groups = new Map<string, readonly SymbolDefinition[]>();
  for (const id of parents.keys()) {
    const methods = methodsForOwner(id);
    if (methods.length && applicable(methods)) groups.set(id, methods);
  }
  const hidden = new Set<string>();
  const ancestors = [...groups.keys()].flatMap((id) => parents.get(id) ?? []);
  while (ancestors.length) {
    const ancestor = ancestors.pop()!;
    if (hidden.has(ancestor.nodeId)) continue;
    hidden.add(ancestor.nodeId);
    ancestors.push(...(parents.get(ancestor.nodeId) ?? []));
  }
  return [...groups].flatMap(([id, methods]) => (hidden.has(id) ? [] : [...methods]));
}

function selectedOnReceiver(
  side: ReturnType<typeof receiverSide>,
  result: ReceiverMemberResolution,
): ReceiverMemberResolution {
  if (result.kind === 'resolved' && !side)
    return { kind: 'unknown', candidateIds: [result.definition.nodeId] };
  return result;
}

export const resolveUtf8MemberCall: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  scopes,
  model,
  exclude,
) => {
  if (!needsLiteralBinding(site)) return undefined;
  const names = namesByIndex.get(scopes);
  if (!names) return undefined;
  const chain = [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)];
  let result: ReceiverMemberResolution = { kind: 'inapplicable', candidateIds: [] };
  const side = receiverSide(site, scopes);
  if (owner.type === 'Interface') {
    const parents = names.interfaceHierarchy(owner, site, scopes);
    if (!parents) return { kind: 'unknown', candidateIds: [] };
    const candidates = visibleInterfaceMethods(
      parents,
      (id) =>
        model.methods.lookupAllByOwner(id, name).filter((def) => checkReceiver(def, side, exclude)),
      (methods) => names.literalMethod(methods, site, scopes).kind !== 'inapplicable',
    );
    return selectedOnReceiver(side, names.literalMethod(candidates, site, scopes));
  }
  for (const id of new Set(chain)) {
    if (id !== owner.nodeId && scopes.defs.get(id)?.type === 'Interface') continue;
    const methods = model.methods.lookupAllByOwner(id, name);
    if (!methods.length) continue;
    const eligible = methods.filter(
      (method) =>
        checkReceiver(method, side, exclude) &&
        protectedReceiverAllowed(method, owner, site, scopes),
    );
    result = names.literalMethod(eligible, site, scopes);
    if (result.kind !== 'inapplicable') return selectedOnReceiver(side, result);
  }
  return result;
};
