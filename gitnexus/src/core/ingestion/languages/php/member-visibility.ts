import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findEnclosingClassDef } from '../../scope-resolution/scope/walkers.js';
import { phpComposedTraits } from './trait-use.js';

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

/**
 * Whether a call written in `inScope` may name `member`, which `ownerId`
 * declares. A private member is reachable from its own class and from a class
 * that composes the trait declaring it; a protected one also from a subclass or
 * a parent.
 */
export function phpMemberIsAccessible(
  member: SymbolDefinition,
  ownerId: string,
  inScope: ScopeId,
  indexes: ScopeResolutionIndexes,
): boolean {
  if (!member.restrictedVisibility) return true;
  const caller = findEnclosingClassDef(inScope, indexes, { stopAtUnnamedClass: true });
  if (!caller) return false;
  if (caller.nodeId === ownerId) return true;
  if (composesTrait(caller.nodeId, ownerId, indexes)) return true;
  const dispatch = indexes.methodDispatch;
  return (
    member.restrictedVisibility === 'protected' &&
    (dispatch.mroFor(caller.nodeId).includes(ownerId) ||
      dispatch.mroFor(ownerId).includes(caller.nodeId))
  );
}

/**
 * The declaring owners whose PRIVATE method of the called name a call written in
 * `inScope` binds to before it looks at the receiver's own class. PHP resolves a
 * private method against the class the call is written in: inside `Parent`, a
 * call on a `Child` receiver reaches `Parent`'s private method even when `Child`
 * declares one of the same name. That holds when the calling class is an ancestor
 * of the receiver's class; the owners are the calling class and the traits it
 * composes (their members were copied into it).
 */
export function phpCallerPrivateOwners(
  receiverOwnerId: string,
  inScope: ScopeId,
  indexes: ScopeResolutionIndexes,
): readonly string[] {
  const caller = findEnclosingClassDef(inScope, indexes, { stopAtUnnamedClass: true });
  const dispatch = indexes.methodDispatch;
  if (!caller || caller.nodeId === receiverOwnerId) return [];
  if (!dispatch.extendsOnlyMroFor?.(receiverOwnerId).includes(caller.nodeId)) return [];
  const traits = dispatch
    .mroFor(caller.nodeId)
    .filter((traitId) => composesTrait(caller.nodeId, traitId, indexes));
  return [caller.nodeId, ...traits];
}
