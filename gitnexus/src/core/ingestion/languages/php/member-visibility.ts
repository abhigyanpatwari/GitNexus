import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findEnclosingClassDef } from '../../scope-resolution/scope/walkers.js';
import { phpComposedTraits, phpTraitUsers } from './trait-use.js';

/**
 * Whether `callerId` composes the trait `traitId` itself, directly or through
 * another trait. PHP copies a trait's members, private ones included, into each
 * class that uses it; a subclass of that class gets no access to the copy unless
 * it uses the trait too.
 */
function composesTrait(
  callerId: string,
  traitId: string,
  indexes: ScopeResolutionIndexes,
): boolean {
  if (indexes.defs.get(traitId)?.type !== 'Trait') return false;
  const dispatch = indexes.methodDispatch;
  const own = phpComposedTraits(dispatch.mroByOwnerDefId, callerId);
  if (own) return own.includes(traitId);
  // Without the builder's table the MRO is all there is: a trait the parent also
  // lists cannot be told from one the class uses again, and is not counted.
  if (!dispatch.mroFor(callerId).includes(traitId)) return false;
  const parent = dispatch.extendsOnlyMroFor?.(callerId)[0];
  return parent === undefined || !dispatch.mroFor(parent).includes(traitId);
}

/** Whether code running in the scope of the class `callerId` may name `member`, which `ownerId` declares. */
function reachableFrom(
  callerId: string,
  member: SymbolDefinition,
  ownerId: string,
  indexes: ScopeResolutionIndexes,
): boolean {
  if (callerId === ownerId || composesTrait(callerId, ownerId, indexes)) return true;
  const dispatch = indexes.methodDispatch;
  return (
    member.restrictedVisibility === 'protected' &&
    (dispatch.mroFor(callerId).includes(ownerId) || dispatch.mroFor(ownerId).includes(callerId))
  );
}

/**
 * Whether a call written in `inScope` may name `member`, which `ownerId`
 * declares. A private member is reachable from its own class and from a class
 * that composes the trait declaring it; a protected one also from a subclass or
 * a parent. A trait's methods run in the scope of the class that uses it, so a
 * call written in a trait must be reachable from every class the index knows
 * to use that trait: one that is not would fail at run time, and a receiver
 * with several possible classes is not linked either. `scopeClassId` names the
 * class the call runs in when the caller already picked one of those.
 */
export function phpMemberIsAccessible(
  member: SymbolDefinition,
  ownerId: string,
  inScope: ScopeId,
  indexes: ScopeResolutionIndexes,
  scopeClassId?: string,
): boolean {
  if (!member.restrictedVisibility) return true;
  const scopes = scopeClassId === undefined ? callScopes(inScope, indexes) : [scopeClassId];
  return scopes.length > 0 && scopes.every((id) => reachableFrom(id, member, ownerId, indexes));
}

/** The classes known to use `traitId`, directly or through other traits. */
export function phpUsingClasses(
  traitId: string,
  indexes: ScopeResolutionIndexes,
): readonly SymbolDefinition[] {
  return phpTraitUsers(indexes.methodDispatch.mroByOwnerDefId, traitId)
    .map((id) => indexes.defs.get(id))
    .filter((def): def is SymbolDefinition => def !== undefined && def.type !== 'Trait');
}

/**
 * The classes in whose scope code written in `inScope` runs: the enclosing
 * class, or for a trait every class the index knows to use it (the trait alone
 * when none). Empty outside any class.
 */
function callScopes(inScope: ScopeId, indexes: ScopeResolutionIndexes): readonly string[] {
  const caller = findEnclosingClassDef(inScope, indexes, { stopAtUnnamedClass: true });
  if (!caller) return [];
  const users = caller.type === 'Trait' ? phpUsingClasses(caller.nodeId, indexes) : [];
  return users.length > 0 ? users.map((user) => user.nodeId) : [caller.nodeId];
}

/**
 * The declaring owners whose PRIVATE method of the called name a call written in
 * `inScope` binds to before it looks at the receiver's own class. PHP resolves a
 * private method against the class the call is written in: inside `Parent`, a
 * call on a `Child` receiver reaches `Parent`'s private method even when `Child`
 * declares one of the same name. That holds when the calling class is an ancestor
 * of the receiver's class; the owners are the calling class and the traits it
 * composes (their members were copied into it). A call written in a trait runs in
 * each using class: `depends` is set when those classes disagree, and the owners
 * are then those of all of them.
 */
export function phpCallerPrivateOwners(
  receiverOwnerId: string,
  inScope: ScopeId,
  indexes: ScopeResolutionIndexes,
  scopeClassId?: string,
): { readonly owners: readonly string[]; readonly depends: boolean } {
  const scopes = scopeClassId === undefined ? callScopes(inScope, indexes) : [scopeClassId];
  const perScope = scopes.map((id) => ownersInScope(receiverOwnerId, id, indexes));
  return {
    owners: [...new Set(perScope.flat())],
    depends: perScope.some((owners) => owners.join() !== perScope[0].join()),
  };
}

function ownersInScope(
  receiverOwnerId: string,
  scopeClassId: string,
  indexes: ScopeResolutionIndexes,
): readonly string[] {
  const dispatch = indexes.methodDispatch;
  if (scopeClassId === receiverOwnerId) return [];
  if (!dispatch.extendsOnlyMroFor?.(receiverOwnerId).includes(scopeClassId)) return [];
  const traits = dispatch
    .mroFor(scopeClassId)
    .filter((traitId) => composesTrait(scopeClassId, traitId, indexes));
  return [scopeClassId, ...traits];
}
