import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findEnclosingClassDef } from '../../scope-resolution/scope/walkers.js';

/**
 * Whether a call written in `inScope` may name `member`, which `ownerId`
 * declares. A private or protected member is reachable from its own class, from
 * the class a trait is used in, and (protected only) from a subclass or a parent.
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
  const dispatch = indexes.methodDispatch;
  // A trait's private members belong to its direct using class.
  if (dispatch.implementorsOf(ownerId).includes(caller.nodeId)) return true;
  return (
    member.restrictedVisibility === 'protected' &&
    (dispatch.mroFor(caller.nodeId).includes(ownerId) ||
      dispatch.mroFor(ownerId).includes(caller.nodeId))
  );
}
