/**
 * Position-aware reads of a scope's type facts (#4483).
 *
 * See `TypeBindingTakeover`: a declaration that reuses a parameter's name in
 * the parameter's own scope owns the name only from the end of its declaration
 * to the end of its block. These helpers pick the fact that owns a name at a
 * given position.
 */
import type { Scope, SourcePosition, TypeBindingTakeover, TypeRef } from './types.js';

/** `a` is at or before `b`. */
function atOrBefore(a: SourcePosition, b: SourcePosition): boolean {
  return a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol <= b.startCol);
}

/** The takeover that owns `name` at `position`, if any: the latest one whose span holds it. */
export function typeBindingTakeoverAt(
  scope: Pick<Scope, 'typeBindingTakeovers'>,
  name: string,
  position: SourcePosition | undefined,
): TypeBindingTakeover | undefined {
  if (position === undefined) return undefined;
  const takeovers = scope.typeBindingTakeovers?.get(name);
  if (takeovers === undefined) return undefined;
  let owner: TypeBindingTakeover | undefined;
  for (const takeover of takeovers) {
    if (!atOrBefore(takeover.from, position)) break; // ordered by `from`
    // `until` is the block's exclusive end: the position just past it.
    if (takeover.until === undefined || !atOrBefore(takeover.until, position)) owner = takeover;
  }
  return owner;
}

/**
 * The type fact that owns `name` in `scope` at `position`. Without a position,
 * or outside every takeover's span, it is `scope.typeBindings.get(name)`.
 */
export function typeBindingAt(
  scope: Pick<Scope, 'typeBindings' | 'typeBindingTakeovers'>,
  name: string,
  position: SourcePosition | undefined,
): TypeRef | undefined {
  const takeover = typeBindingTakeoverAt(scope, name, position);
  return takeover !== undefined ? takeover.type : scope.typeBindings.get(name);
}
