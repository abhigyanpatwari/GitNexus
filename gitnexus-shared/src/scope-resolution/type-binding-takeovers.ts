/**
 * Position-aware reads of a scope's type facts (#4483).
 *
 * See `TypeBindingTakeover`: a declaration that reuses a parameter's name in
 * the parameter's own scope owns the name only from the end of its declaration
 * to the end of its block. These helpers pick the fact that owns a name at a
 * given position.
 */
import { buildRangeLookup } from './position-index.js';
import type { Range, Scope, SourcePosition, TypeBindingTakeover, TypeRef } from './types.js';

interface DeclarationGroup {
  readonly range: Range;
  readonly slots: number[];
}

const declarations = new WeakMap<
  readonly TypeBindingTakeover[],
  (call: Range) => DeclarationGroup | undefined
>();

/**
 * A factory call belongs to the smallest declaration containing the whole call.
 * A declaration can own multiple spans, for example inside and after a branch.
 * Cache their indices, since inference replaces the facts but keeps the anchors.
 */
export function declarationSlotsAt(
  takeovers: readonly TypeBindingTakeover[],
  call: Range,
): readonly number[] | undefined {
  let lookup = declarations.get(takeovers);
  if (!lookup) {
    const groups = new Map<string, DeclarationGroup>();
    for (const [slot, { declaration: range }] of takeovers.entries()) {
      const key = `${range.startLine}:${range.startCol}-${range.endLine}:${range.endCol}`;
      const group = groups.get(key);
      if (group) group.slots.push(slot);
      else groups.set(key, { range, slots: [slot] });
    }
    lookup = buildRangeLookup([...groups.values()]);
    declarations.set(takeovers, lookup);
  }
  return lookup(call)?.slots;
}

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
  const index = ownerIndexOf(takeovers);
  if (index === undefined) return scanOwner(takeovers, position);
  const owner = ownerAt(index, position);
  // Read the entry live: inference replaces an entry with a typed copy of it.
  return owner < 0 ? undefined : takeovers[owner];
}

/** The index of the entry that owns `position`, or -1. */
function ownerAt(index: OwnerIndex, position: SourcePosition): number {
  // The last boundary at or before `position`; before the first one no span holds it.
  let low = 0;
  let high = index.boundaries.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (atOrBefore(index.boundaries[mid], position)) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found < 0 ? -1 : index.owners[found];
}

/**
 * The owner by linear scan, for a list not ordered by `from`: the latest
 * entry whose span holds `position`, wherever it sits in the list.
 */
function scanOwner(
  takeovers: readonly TypeBindingTakeover[],
  position: SourcePosition,
): TypeBindingTakeover | undefined {
  let owner: TypeBindingTakeover | undefined;
  for (const takeover of takeovers) {
    if (!atOrBefore(takeover.from, position)) continue;
    // `until` is the block's exclusive end: the position just past it.
    if (takeover.until !== undefined && atOrBefore(takeover.until, position)) continue;
    // The latest start wins, wherever it sits; a tie goes to the later entry.
    if (owner === undefined || atOrBefore(owner.from, takeover.from)) owner = takeover;
  }
  return owner;
}

/**
 * A list's spans cut at every `from` and `until` into intervals, each with
 * the index of the entry that owns it (-1 for none): the latest entry whose
 * span holds the interval's start, as the scan picks. Lookups binary-search
 * it, so a run of lookups over n spans is O(n log n) instead of O(n²).
 */
interface OwnerIndex {
  readonly length: number;
  readonly boundaries: readonly SourcePosition[];
  readonly owners: readonly number[];
}

const ownerIndexes = new WeakMap<readonly TypeBindingTakeover[], OwnerIndex | null>();

/**
 * The cached index of `takeovers`, rebuilt when its length changed.
 * `undefined` for a list not ordered by `from`.
 *
 * A list's spans never change once it is built: inference only replaces an
 * entry with a copy that keeps its `from` and `until` (it sets `type`), so an
 * index stays valid for the entries' spans and reads their types live.
 */
function ownerIndexOf(takeovers: readonly TypeBindingTakeover[]): OwnerIndex | undefined {
  const cached = ownerIndexes.get(takeovers);
  if (cached === null) return undefined;
  if (cached !== undefined && cached.length === takeovers.length) return cached;
  const built = buildOwnerIndex(takeovers);
  ownerIndexes.set(takeovers, built ?? null);
  return built;
}

function comparePositions(a: SourcePosition, b: SourcePosition): number {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

function bindingBoundaries(takeovers: readonly TypeBindingTakeover[]): SourcePosition[] {
  const points: SourcePosition[] = [];
  for (const takeover of takeovers) {
    points.push(takeover.from);
    if (takeover.until !== undefined) points.push(takeover.until);
  }
  points.sort(comparePositions);
  const boundaries: SourcePosition[] = [];
  for (const point of points) {
    const last = boundaries[boundaries.length - 1];
    if (last === undefined || comparePositions(last, point) !== 0) boundaries.push(point);
  }
  return boundaries;
}

function buildOwnerIndex(takeovers: readonly TypeBindingTakeover[]): OwnerIndex | undefined {
  for (let i = 1; i < takeovers.length; i++) {
    if (comparePositions(takeovers[i - 1].from, takeovers[i].from) > 0) return undefined;
  }
  const boundaries = bindingBoundaries(takeovers);
  // Starts are ordered, including ties in declaration order. The top of the
  // stack wins until it expires. An expired entry below it can be discarded
  // when exposed, so each entry is pushed and popped at most once.
  const active: number[] = [];
  const owners: number[] = [];
  let next = 0;
  for (const boundary of boundaries) {
    while (next < takeovers.length && comparePositions(takeovers[next].from, boundary) <= 0) {
      active.push(next++);
    }
    while (active.length > 0) {
      const until = takeovers[active[active.length - 1]].until;
      if (until === undefined || comparePositions(boundary, until) < 0) break;
      active.pop();
    }
    owners.push(active.at(-1) ?? -1);
  }
  return {
    length: takeovers.length,
    boundaries,
    owners,
  };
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
