import type { ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  findAllCallableBindingCandidatesInScope,
  findEnclosingClassDef,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { utf8StringLiteral } from './constructor-collections.js';
import { constructorNamesFor } from './qualified-type-names.js';
import { populateCsharpNamespaceSiblings } from './namespace-siblings.js';
import type { CsharpResolutionConfig } from './resolution-config.js';

const valueDeclarations = new Set(['Variable', 'Field', 'Property', 'Parameter']);
const namesByIndex = new WeakMap<ScopeResolutionIndexes, ReturnType<typeof constructorNamesFor>>();

function hasUtf8Argument(site: ReferenceSite): boolean {
  return site.argumentTypes?.includes(utf8StringLiteral) === true;
}

export const prepareCsharpCallTypes: NonNullable<ScopeResolver['populateNamespaceSiblings']> = (
  files,
  indexes,
  inputs,
) => {
  populateCsharpNamespaceSiblings(files, indexes, inputs);
  if (files.some((file) => file.referenceSites.some(hasUtf8Argument)))
    namesByIndex.set(
      indexes,
      constructorNamesFor(files, inputs.resolutionConfig as CsharpResolutionConfig | undefined),
    );
};

export const resolveUtf8FreeCall: NonNullable<ScopeResolver['resolveUnqualifiedCall']> = (
  site,
  scopes,
) => {
  if (!hasUtf8Argument(site)) return undefined;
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
};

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
  result: ReceiverMemberResolution,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  exclude?: (def: SymbolDefinition) => boolean,
): ReceiverMemberResolution {
  if (result.kind !== 'resolved') return result;
  const def = result.definition;
  const candidateIds = [def.nodeId];
  const side = receiverSide(site, scopes);
  if (!side) return { kind: 'unknown', candidateIds };
  const isStatic = def.valueNamespaceRestrictions?.includes('static') === true;
  if (exclude?.(def) || isStatic !== (side === 'type'))
    return { kind: 'inapplicable', candidateIds };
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
  if (!hasUtf8Argument(site)) return undefined;
  const names = namesByIndex.get(scopes);
  if (!names) return undefined;
  const chain = [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)];
  let result: ReceiverMemberResolution = { kind: 'inapplicable', candidateIds: [] };
  for (const id of new Set(chain)) {
    if (id !== owner.nodeId && scopes.defs.get(id)?.type === 'Interface') continue;
    const methods = model.methods.lookupAllByOwner(id, name);
    if (!methods.length) continue;
    result = names.literalMethod(methods, site, scopes);
    if (result.kind !== 'inapplicable') return checkReceiver(result, site, scopes, exclude);
  }
  return result;
};
