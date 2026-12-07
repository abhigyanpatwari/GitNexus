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
  let index = ownerIndexOf(takeovers, false);
  if (index === undefined) return scanOwner(takeovers, position);
  let owner = ownerAt(index, position);
  // Entries are replaced only by copies that keep their span (inference
  // types them); a changed span means the list was rebuilt in place.
  if (owner >= 0 && !sameSpan(index, takeovers, owner)) {
    index = ownerIndexOf(takeovers, true);
    if (index === undefined) return scanOwner(takeovers, position);
    owner = ownerAt(index, position);
  }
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
    if (takeover.until === undefined || !atOrBefore(takeover.until, position)) owner = takeover;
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
  readonly spans: readonly (readonly [SourcePosition, SourcePosition | undefined])[];
  readonly boundaries: readonly SourcePosition[];
  readonly owners: readonly number[];
}

const ownerIndexes = new WeakMap<readonly TypeBindingTakeover[], OwnerIndex | null>();

/**
 * The cached index of `takeovers`, rebuilt when its length changed or on
 * `rebuild`. `undefined` for a list not ordered by `from`.
 */
function ownerIndexOf(
  takeovers: readonly TypeBindingTakeover[],
  rebuild: boolean,
): OwnerIndex | undefined {
  const cached = ownerIndexes.get(takeovers);
  if (!rebuild && cached === null) return undefined;
  if (!rebuild && cached !== undefined && cached !== null && cached.length === takeovers.length) {
    return cached;
  }
  const built = buildOwnerIndex(takeovers);
  ownerIndexes.set(takeovers, built ?? null);
  return built;
}

function sameSpan(
  index: OwnerIndex,
  takeovers: readonly TypeBindingTakeover[],
  at: number,
): boolean {
  const [from, until] = index.spans[at];
  return takeovers[at].from === from && takeovers[at].until === until;
}

function comparePositions(a: SourcePosition, b: SourcePosition): number {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

function buildOwnerIndex(takeovers: readonly TypeBindingTakeover[]): OwnerIndex | undefined {
  for (let i = 1; i < takeovers.length; i++) {
    if (comparePositions(takeovers[i - 1].from, takeovers[i].from) > 0) return undefined;
  }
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
  // Sweep the boundaries in order, keeping the started entries in a max-heap
  // by index; an entry whose span has ended is dropped when it reaches the top.
  const heap: number[] = [];
  const push = (value: number): void => {
    heap.push(value);
    for (let i = heap.length - 1; i > 0; ) {
      const parent = (i - 1) >> 1;
      if (heap[parent] >= heap[i]) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  };
  const pop = (): void => {
    const last = heap.pop();
    if (last === undefined || heap.length === 0) return;
    heap[0] = last;
    for (let i = 0; ; ) {
      const left = 2 * i + 1;
      const right = left + 1;
      let largest = i;
      if (left < heap.length && heap[left] > heap[largest]) largest = left;
      if (right < heap.length && heap[right] > heap[largest]) largest = right;
      if (largest === i) break;
      [heap[largest], heap[i]] = [heap[i], heap[largest]];
      i = largest;
    }
  };
  const owners: number[] = [];
  let next = 0;
  for (const boundary of boundaries) {
    while (next < takeovers.length && comparePositions(takeovers[next].from, boundary) <= 0) {
      push(next++);
    }
    while (heap.length > 0) {
      const until = takeovers[heap[0]].until;
      if (until === undefined || comparePositions(boundary, until) < 0) break;
      pop();
    }
    owners.push(heap.length > 0 ? heap[0] : -1);
  }
  return {
    length: takeovers.length,
    spans: takeovers.map((takeover) => [takeover.from, takeover.until] as const),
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
