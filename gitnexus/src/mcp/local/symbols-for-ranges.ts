/**
 * `symbols-for-ranges` (#1901): map caller-supplied file line ranges onto the
 * indexed symbols they touch.
 *
 * An integration computes its own diff (PR provider, explicit commits, ignored
 * commits, renames) and hands GitNexus only paths and line ranges. This module
 * owns the pure part of that contract — input validation, path resolution, the
 * own-lines rule and the output shape — so it can be tested without an
 * engine. `LocalBackend.symbolsForRanges` owns the two graph reads.
 *
 * Line numbers on both sides of the contract are 1-based and inclusive, like a
 * unified diff. The graph stores 0-based lines, so ranges convert on the way in
 * and symbol spans convert back on the way out.
 *
 * One run answers one side. A single index holds one snapshot, so an `old`
 * range matched against the head graph would map onto whatever moved into those
 * lines. The caller runs once with `side: 'old'` against the base index and once
 * with `side: 'new'` against the head index; ranges for the other side come back
 * as `other-side` instead of being dropped.
 */
import { compareCodeUnits } from '../../lib/utils.js';
import { toOneBasedLine, toZeroBasedLine } from '../../core/ingestion/utils/line-base.js';

export const SYMBOLS_FOR_RANGES_SCHEMA_VERSION = 1;
/** Input cap. Larger requests are rejected, not silently cut. */
export const MAX_INPUT_RANGES = 10_000;
/** Output cap. A cut is reported in `truncation`. */
export const MAX_OUTPUT_SYMBOLS = 10_000;
/**
 * Cap on total `matchedRanges` entries across all returned symbols. Prevents
 * overlapping inputs from expanding memory and output as `ranges * symbols`.
 * A cut is reported in `truncation.matchedRanges`.
 */
export const MAX_OUTPUT_MATCHED_RANGES = 50_000;
/**
 * Row cap per symbol-overlap graph query. Queries ask for one extra row
 * (`LIMIT MAX_SYMBOL_QUERY_ROWS + 1`, unordered) so an overflow is detected
 * without materialising every overlapping symbol of a broad range.
 */
export const MAX_SYMBOL_QUERY_ROWS = MAX_OUTPUT_SYMBOLS;
/** `ambiguous-path` lists at most this many candidates; `candidateCount` has the total. */
export const MAX_PATH_CANDIDATES = 10;

export type RangeSide = 'old' | 'new';

export type UnmatchedReason =
  | 'file-not-indexed'
  | 'no-symbol-in-range'
  | 'invalid-range'
  | 'ambiguous-path'
  | 'other-side'
  /** The graph read for this range's file failed, so there is no answer (the result is also `partial`). */
  | 'lookup-failed';

/** A validated range for the requested side, still in the caller's 1-based space. */
export interface RangeRequest {
  /** Position in the input `ranges` array, so callers can correlate results. */
  index: number;
  filePath: string;
  /** As given; absent means the side this run answers. */
  side?: RangeSide;
  startLine: number;
  endLine: number;
}

export interface UnmatchedRange {
  index: number;
  /** The input fields, echoed as given (an invalid range may hold any JSON value). */
  filePath: unknown;
  side: unknown;
  startLine: unknown;
  endLine: unknown;
  reason: UnmatchedReason;
  detail?: string;
  /** `ambiguous-path` only: indexed files the path's suffix matched, first {@link MAX_PATH_CANDIDATES}. */
  candidates?: string[];
  /** `ambiguous-path` only: how many indexed files the suffix matched. */
  candidateCount?: number;
}

export interface ParsedRequest {
  side: RangeSide;
  expectedCommit?: string;
  ranges: RangeRequest[];
  /** `invalid-range` and `other-side` entries, decided before any graph read. */
  unmatched: UnmatchedRange[];
}

/** A row as the symbol query returns it; lines are 0-based. */
export interface SymbolRow {
  id: string;
  name: string | null;
  type: string;
  filePath: string;
  startLine: number;
  endLine: number;
}

export interface SymbolRef {
  id: string;
  name: string | null;
  type: string;
  startLine: number;
  endLine: number;
}

export interface MatchedSymbol extends SymbolRef {
  filePath: string;
  matchedRanges: { index: number; startLine: number; endLine: number; overlapLines: number }[];
  /** Matched symbols that enclose this one, outermost first. */
  parents: SymbolRef[];
}

export type PathResolution =
  | { indexedPath: string }
  | { reason: 'file-not-indexed' }
  | { reason: 'lookup-failed' }
  | { reason: 'ambiguous-path'; candidates: string[]; candidateCount: number };

// Safe integers only: a value like 1e300 is an integer to JS but not an INT64 to the engine.
const isPositiveInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;

/**
 * Validate a request. Returns `{ error }` for a problem with the request as a
 * whole; a bad entry only marks that entry `invalid-range`.
 */
export function parseSymbolsForRangesRequest(
  input: unknown,
  side: unknown,
): ParsedRequest | { error: string } {
  if (side !== 'old' && side !== 'new') {
    return { error: 'side is required and must be "old" or "new".' };
  }
  if (
    typeof input !== 'object' ||
    input === null ||
    !Array.isArray((input as { ranges?: unknown }).ranges)
  ) {
    return { error: 'Input must be a JSON object with a "ranges" array.' };
  }
  const { ranges, expectedCommit } = input as { ranges: unknown[]; expectedCommit?: unknown };
  if (ranges.length > MAX_INPUT_RANGES) {
    return { error: `Too many ranges: ${ranges.length} (limit ${MAX_INPUT_RANGES}).` };
  }
  if (expectedCommit !== undefined && (typeof expectedCommit !== 'string' || !expectedCommit)) {
    return { error: 'expectedCommit must be a non-empty string when present.' };
  }

  const parsed: ParsedRequest = { side, ranges: [], unmatched: [] };
  if (typeof expectedCommit === 'string') parsed.expectedCommit = expectedCommit;
  ranges.forEach((raw, index) => {
    const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const echo = {
      index,
      filePath: r.filePath,
      side: r.side,
      startLine: r.startLine,
      endLine: r.endLine,
    };
    const invalid = (detail: string) =>
      parsed.unmatched.push({ ...echo, reason: 'invalid-range', detail });

    // An empty path would become the suffix '/', which every indexed path ends with.
    if (typeof r.filePath !== 'string' || r.filePath.length === 0) {
      return invalid('filePath must be a non-empty string.');
    }
    if (r.side !== undefined && r.side !== 'old' && r.side !== 'new') {
      return invalid('side must be "old" or "new" when present.');
    }
    if (!isPositiveInt(r.startLine) || !isPositiveInt(r.endLine)) {
      return invalid('startLine and endLine must be integers >= 1.');
    }
    if (r.endLine < r.startLine) return invalid('endLine must not be less than startLine.');
    // A range without a side belongs to the side this run answers.
    if (r.side !== undefined && r.side !== side) {
      parsed.unmatched.push({ ...echo, reason: 'other-side' });
      return;
    }
    parsed.ranges.push({
      index,
      filePath: r.filePath,
      ...(r.side !== undefined && { side: r.side as RangeSide }),
      startLine: r.startLine,
      endLine: r.endLine,
    });
  });
  return parsed;
}

/**
 * Resolve each requested path against the indexed file paths: the exact path
 * wins; otherwise a segment-anchored suffix (see `path-predicate.ts`) must name
 * exactly one indexed file. Two or more is `ambiguous-path` rather than a guess.
 */
export function resolveRequestedPaths(
  requested: Iterable<string>,
  indexedPaths: Iterable<string>,
): Map<string, PathResolution> {
  const indexed = [...new Set(indexedPaths)].sort(compareCodeUnits);
  const exact = new Set(indexed);
  const out = new Map<string, PathResolution>();
  for (const path of requested) {
    if (out.has(path)) continue;
    if (exact.has(path)) {
      out.set(path, { indexedPath: path });
      continue;
    }
    const suffix = `/${path}`;
    const candidates = indexed.filter((p) => p.endsWith(suffix));
    if (candidates.length === 1) out.set(path, { indexedPath: candidates[0] });
    else if (candidates.length === 0) out.set(path, { reason: 'file-not-indexed' });
    else
      out.set(path, {
        reason: 'ambiguous-path',
        candidates: candidates.slice(0, MAX_PATH_CANDIDATES),
        candidateCount: candidates.length,
      });
  }
  return out;
}

/**
 * The items of the batches whose query failed. `results` is `mapConcurrent`'s
 * output, one entry per batch in order, `undefined` for a batch that threw.
 */
export function itemsOfFailedBatches<T>(batches: readonly T[][], results: readonly unknown[]): T[] {
  return batches.filter((_, i) => results[i] === undefined).flat();
}

/**
 * Mark the requested paths whose File lookup failed as `lookup-failed`. A
 * failed batch leaves that path's exact and suffix candidates unknown, so
 * `file-not-indexed` and `ambiguous-path` computed from the rest would both be
 * guesses. Mutates `resolutions`.
 */
export function markRequestedPathsFailed(
  resolutions: Map<string, PathResolution>,
  failedPaths: Iterable<string>,
): void {
  for (const path of failedPaths) resolutions.set(path, { reason: 'lookup-failed' });
}

/**
 * Mark every request that resolved to an indexed path whose symbol read failed
 * as `lookup-failed`, so none of them reports `no-symbol-in-range`. Mutates `resolutions`.
 */
export function markIndexedPathsFailed(
  resolutions: Map<string, PathResolution>,
  failedIndexedPaths: Iterable<string>,
): void {
  const failed = new Set(failedIndexedPaths);
  for (const [path, resolution] of resolutions) {
    if ('indexedPath' in resolution && failed.has(resolution.indexedPath)) {
      resolutions.set(path, { reason: 'lookup-failed' });
    }
  }
}

const toRef = (row: SymbolRow): SymbolRef => ({
  id: row.id,
  name: row.name,
  type: row.type,
  startLine: toOneBasedLine(row.startLine),
  endLine: toOneBasedLine(row.endLine),
});

const strictlyInside = (inner: SymbolRow, outer: SymbolRow) =>
  inner.startLine >= outer.startLine &&
  inner.endLine <= outer.endLine &&
  (inner.startLine > outer.startLine || inner.endLine < outer.endLine);

/** Start ascending, then the wider span first, so a container precedes what it holds. */
const byPosition = (a: SymbolRow, b: SymbolRow) =>
  a.startLine - b.startLine || b.endLine - a.endLine || compareCodeUnits(a.id, b.id);

/** First index in `[low, high)` whose `endLine` is at most `maxEnd` (`endLine` is descending). */
function firstEndingAtMost(sorted: SymbolRow[], low: number, high: number, maxEnd: number): number {
  let l = low;
  let r = high;
  while (l < r) {
    const mid = (l + r) >>> 1;
    if (sorted[mid].endLine > maxEnd) l = mid + 1;
    else r = mid;
  }
  return l;
}

/**
 * Does the range [lo, hi] touch a line of `sorted[i]` that no smaller symbol
 * covers? `sorted` is in `byPosition` order (`startLine` asc, `endLine` desc),
 * so every symbol strictly inside this one comes after it, and each
 * `startLine` group is processed in O(log n) via binary search rather than
 * scanning identical-span or same-start ties linearly. Lines are 0-based.
 */
function touchesOwnLines(sorted: SymbolRow[], i: number, lo: number, hi: number): boolean {
  const symbol = sorted[i];
  const from = Math.max(lo, symbol.startLine);
  const to = Math.min(hi, symbol.endLine);
  let next = from;
  for (let j = i + 1; j < sorted.length && sorted[j].startLine <= to; ) {
    const start = sorted[j].startLine;
    const groupEnd = startsAfter(sorted, start);
    const maxEnd = start === symbol.startLine ? symbol.endLine - 1 : symbol.endLine;
    const k = firstEndingAtMost(sorted, j, groupEnd, maxEnd);
    if (k < groupEnd) {
      if (Math.max(from, start) > next) return true;
      next = Math.max(next, Math.min(to, sorted[k].endLine) + 1);
      if (next > to) return false;
    }
    j = groupEnd;
  }
  return next <= to;
}

/** Index of the first row in `sorted` that starts after `line`. */
function startsAfter(sorted: SymbolRow[], line: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid].startLine <= line) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** A file's rows in `byPosition` order plus a max-`endLine` segment tree over them. */
interface IndexedRows {
  rows: SymbolRow[];
  /** Node 1 covers every row; node `n` covers `[l, r]`, its children `2n` and `2n + 1`. */
  maxEnd: number[];
}

function buildIndexedRows(rows: SymbolRow[]): IndexedRows {
  const maxEnd: number[] = new Array(Math.max(1, rows.length) * 4).fill(-Infinity);
  const build = (node: number, l: number, r: number): number => {
    if (l === r) {
      maxEnd[node] = rows[l].endLine;
    } else {
      const mid = (l + r) >>> 1;
      maxEnd[node] = Math.max(build(node * 2, l, mid), build(node * 2 + 1, mid + 1, r));
    }
    return maxEnd[node];
  };
  if (rows.length > 0) build(1, 0, rows.length - 1);
  return { rows, maxEnd };
}

/**
 * The rows at an index below `end` whose `endLine` is at least `lo`, in index
 * order. The walk skips every subtree whose largest `endLine` is below `lo`,
 * so a range that overlaps few rows costs O((k + 1) log n) for k hits rather
 * than a pass over every row that starts before `end`.
 */
function rowsEndingFrom({ rows, maxEnd }: IndexedRows, lo: number, end: number): SymbolRow[] {
  const hits: SymbolRow[] = [];
  const visit = (node: number, l: number, r: number): void => {
    if (l >= end || maxEnd[node] < lo) return;
    if (l === r) {
      hits.push(rows[l]);
      return;
    }
    const mid = (l + r) >>> 1;
    visit(node * 2, l, mid);
    visit(node * 2 + 1, mid + 1, r);
  };
  if (rows.length > 0) visit(1, 0, rows.length - 1);
  return hits;
}

/** The rows of a file that overlap the range [lo, hi], in `byPosition` order. */
function hitsIn(indexed: IndexedRows | undefined, lo: number, hi: number): SymbolRow[] {
  return indexed ? rowsEndingFrom(indexed, lo, startsAfter(indexed.rows, hi)) : [];
}

/**
 * The hits of one range [lo, hi] that are primary for it, each with the hits
 * that enclose it. One sweep in position order: `open` holds the hits that
 * have not ended before the current one starts, which is every symbol that can
 * enclose it and only as many as the nesting is deep.
 */
function primaryHits(
  hits: SymbolRow[],
  lo: number,
  hi: number,
  needEnclosing: boolean,
): { row: SymbolRow; enclosing: SymbolRow[] }[] {
  const primary: { row: SymbolRow; enclosing: SymbolRow[] }[] = [];
  let open: SymbolRow[] = [];
  for (let i = 0; i < hits.length; i++) {
    const row = hits[i];
    let enclosing: SymbolRow[] = [];
    if (needEnclosing) {
      open = open.filter((outer) => outer.endLine >= row.startLine);
      enclosing = open.filter((outer) => strictlyInside(row, outer));
      open.push(row);
    }
    if (touchesOwnLines(hits, i, lo, hi)) primary.push({ row, enclosing });
  }
  return primary;
}

type Match = { symbol: MatchedSymbol; parents: Map<string, SymbolRow> };

/** The entry for `row`, created on its first match. */
function matchFor(matches: Map<string, Match>, row: SymbolRow): Match {
  let match = matches.get(row.id);
  if (!match) {
    const symbol = { ...toRef(row), filePath: row.filePath, matchedRanges: [], parents: [] };
    match = { symbol, parents: new Map() };
    matches.set(row.id, match);
  }
  return match;
}

/**
 * Most bounds one file contributes to the graph query. Every bound makes the
 * query cross all of that file's nodes, so a request of thousands of disjoint
 * ranges on one file must not become thousands of bounds.
 */
export const MAX_BOUNDS_PER_FILE = 64;

/**
 * Merge `spans` (0-based, any order) into clusters of overlapping or adjacent
 * ranges, ordered by `lo`. Past `cap` clusters, the ones separated by the
 * smallest gaps are merged further (ties: lower `lo` first). Merging only
 * widens what is read; the per-range test in `matchRangesToSymbols` decides
 * the hits, so the matched symbols and unmatched ranges are unchanged.
 * O(n log n).
 */
export function clusterSpans(
  spans: { lo: number; hi: number }[],
  cap: number = MAX_BOUNDS_PER_FILE,
): { lo: number; hi: number }[] {
  const clusters: { lo: number; hi: number }[] = [];
  for (const span of [...spans].sort((a, b) => a.lo - b.lo)) {
    const last = clusters.at(-1);
    if (last && span.lo <= last.hi + 1) last.hi = Math.max(last.hi, span.hi);
    else clusters.push({ ...span });
  }
  const excess = clusters.length - cap;
  if (excess <= 0) return clusters;
  // Gap i separates clusters i and i + 1. The gaps are fixed, so closing any
  // subset of them leaves the others unchanged.
  const closed = new Set(
    clusters
      .slice(1)
      .map((c, i) => ({ i, gap: c.lo - clusters[i].hi }))
      .sort((a, b) => a.gap - b.gap || a.i - b.i)
      .slice(0, excess)
      .map((g) => g.i),
  );
  const merged: { lo: number; hi: number }[] = [];
  clusters.forEach((cluster, i) => {
    const prev = merged.at(-1);
    if (prev && closed.has(i - 1)) prev.hi = cluster.hi;
    else merged.push(cluster);
  });
  return merged;
}

/**
 * 0-based [lo, hi] bounds for the graph query: one per cluster of overlapping
 * or adjacent ranges within a resolved file (at most `MAX_BOUNDS_PER_FILE`,
 * see `clusterSpans`), ordered by path then `lo`. Disjoint ranges stay
 * separate, so the query does not read the symbols in the gaps between them.
 * A symbol enclosing two clusters is returned once per cluster; see
 * `dedupeSymbolRows`. The per-range test runs in `matchRangesToSymbols`.
 */
export function boundsPerFile(
  ranges: RangeRequest[],
  resolutions: Map<string, PathResolution>,
): { path: string; lo: number; hi: number }[] {
  const spansByPath = new Map<string, { lo: number; hi: number }[]>();
  for (const range of ranges) {
    const resolution = resolutions.get(range.filePath);
    if (!resolution || !('indexedPath' in resolution)) continue;
    const span = { lo: toZeroBasedLine(range.startLine), hi: toZeroBasedLine(range.endLine) };
    const spans = spansByPath.get(resolution.indexedPath);
    if (spans) spans.push(span);
    else spansByPath.set(resolution.indexedPath, [span]);
  }
  return [...spansByPath.keys()]
    .sort(compareCodeUnits)
    .flatMap((path) => clusterSpans(spansByPath.get(path)!).map((c) => ({ path, ...c })));
}

/**
 * Partition `bounds` by `path`, preserving order of first appearance. Used
 * when a multi-file symbol batch hits `MAX_SYMBOL_QUERY_ROWS` so each file can
 * be re-queried on its own without poisoning sibling files.
 */
export function groupBoundsByPath<T extends { path: string }>(bounds: readonly T[]): T[][] {
  const byPath = new Map<string, T[]>();
  for (const bound of bounds) {
    const list = byPath.get(bound.path);
    if (list) list.push(bound);
    else byPath.set(bound.path, [bound]);
  }
  return [...byPath.values()];
}

/**
 * Drop repeated rows (same id, type, file and lines). With several bounds per file a
 * symbol enclosing more than one cluster comes back once per cluster, possibly
 * from different batches.
 */
export function dedupeSymbolRows<T extends SymbolRow>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.id}\0${row.type}\0${row.filePath}\0${row.startLine}\0${row.endLine}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Map each range onto the symbols it overlaps.
 *
 * A symbol is primary for a range when the range touches one of its own lines:
 * a line that no smaller overlapping symbol covers. An edit inside a method
 * body reports the method even when the index also holds small symbols on
 * other lines of that body (a TypeScript object-literal shorthand becomes a
 * `Property` node, for one); an edit on such a line alone reports the small
 * symbol, with the method as its parent. Sibling functions under one range are
 * all primary, and so are two symbols with the identical span. Every other
 * overlapping symbol encloses a primary one and is reported as that symbol's
 * parent. A symbol matched by several ranges appears once, with every range
 * in `matchedRanges`.
 *
 * `rows` must already exclude unusable ids; their lines are 0-based.
 */
interface AssociationBudget {
  kept: number;
  total: number;
  readonly cap: number;
}

type PrimaryHit = { row: SymbolRow; enclosing: SymbolRow[] };

function countDuplicateRangeKeys(
  ranges: readonly RangeRequest[],
  resolutions: ReadonlyMap<string, PathResolution>,
): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const range of ranges) {
    const resolution = resolutions.get(range.filePath);
    if (!resolution || !('indexedPath' in resolution)) continue;
    const key = `${resolution.indexedPath}\0${toZeroBasedLine(range.startLine)}\0${toZeroBasedLine(range.endLine)}`;
    if (seen.has(key)) duplicates.add(key);
    else seen.add(key);
  }
  return duplicates;
}

function recordPrimaryHits(
  matches: Map<string, Match>,
  primary: readonly PrimaryHit[] | number,
  range: RangeRequest,
  lo: number,
  hi: number,
  budget: AssociationBudget,
): void {
  if (typeof primary === 'number' || budget.kept >= budget.cap) {
    budget.total += typeof primary === 'number' ? primary : primary.length;
    return;
  }
  for (const { row, enclosing } of primary) {
    budget.total++;
    if (budget.kept >= budget.cap) continue;
    budget.kept++;
    const match = matchFor(matches, row);
    match.symbol.matchedRanges.push({
      index: range.index,
      startLine: range.startLine,
      endLine: range.endLine,
      overlapLines: Math.min(hi, row.endLine) - Math.max(lo, row.startLine) + 1,
    });
    for (const outer of enclosing) match.parents.set(outer.id, outer);
  }
}

export function matchRangesToSymbols(
  ranges: RangeRequest[],
  resolutions: Map<string, PathResolution>,
  rows: SymbolRow[],
  maxMatchedRanges: number = MAX_OUTPUT_MATCHED_RANGES,
): {
  symbols: MatchedSymbol[];
  unmatched: UnmatchedRange[];
  totalSymbols: number;
  totalMatchedRanges: number;
} {
  const rowsByPath = new Map<string, SymbolRow[]>();
  for (const row of rows) {
    const list = rowsByPath.get(row.filePath) ?? [];
    list.push(row);
    rowsByPath.set(row.filePath, list);
  }
  const indexedByPath = new Map<string, IndexedRows>();
  for (const [path, list] of rowsByPath) {
    list.sort(byPosition);
    indexedByPath.set(path, buildIndexedRows(list));
  }

  const matches = new Map<string, Match>();
  const seenSymbolIds = new Set<string>();
  const unmatched: UnmatchedRange[] = [];
  const budget: AssociationBudget = { kept: 0, total: 0, cap: maxMatchedRanges };
  // Only cache `(indexedPath, lo, hi)` keys that appear more than once, and
  // bound total cached entries to `maxMatchedRanges` (storing count-only once
  // the association budget is exhausted) so distinct ranges retain zero arrays.
  const duplicateKeys = countDuplicateRangeKeys(ranges, resolutions);
  const primaryCache = new Map<string, PrimaryHit[] | number | null>();
  let cachedEntries = 0;
  const lookupPrimary = (indexedPath: string, lo: number, hi: number) => {
    const cacheKey = `${indexedPath}\0${lo}\0${hi}`;
    const cached = primaryCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const hits = hitsIn(indexedByPath.get(indexedPath), lo, hi);
    const needEnclosing = budget.kept < budget.cap;
    const primary = hits.length === 0 ? null : primaryHits(hits, lo, hi, needEnclosing);
    if (primary !== null) {
      for (const { row } of primary) seenSymbolIds.add(row.id);
    }
    if (duplicateKeys.has(cacheKey)) {
      if (primary === null) {
        primaryCache.set(cacheKey, null);
      } else if (!needEnclosing) {
        primaryCache.set(cacheKey, primary.length);
      } else if (cachedEntries + primary.length <= maxMatchedRanges) {
        cachedEntries += primary.length;
        primaryCache.set(cacheKey, primary);
      }
    }
    return primary;
  };
  for (const range of ranges) {
    const echo = {
      index: range.index,
      filePath: range.filePath,
      side: range.side,
      startLine: range.startLine,
      endLine: range.endLine,
    };
    const resolution = resolutions.get(range.filePath) ?? { reason: 'file-not-indexed' };
    if (!('indexedPath' in resolution)) {
      unmatched.push({
        ...echo,
        reason: resolution.reason,
        ...('candidates' in resolution && {
          candidates: resolution.candidates,
          candidateCount: resolution.candidateCount,
        }),
      });
      continue;
    }
    const lo = toZeroBasedLine(range.startLine);
    const hi = toZeroBasedLine(range.endLine);
    const primary = lookupPrimary(resolution.indexedPath, lo, hi);
    if (primary === null) {
      unmatched.push({ ...echo, reason: 'no-symbol-in-range' });
      continue;
    }
    recordPrimaryHits(matches, primary, range, lo, hi, budget);
  }

  for (const { symbol, parents } of matches.values()) {
    symbol.parents = [...parents.values()].sort(byPosition).map(toRef);
  }
  const sorted = [...matches.values()]
    .map((m) => m.symbol)
    .sort(
      (a, b) =>
        compareCodeUnits(a.filePath, b.filePath) ||
        a.startLine - b.startLine ||
        compareCodeUnits(a.id, b.id),
    );
  return {
    symbols: sorted,
    unmatched,
    totalSymbols: seenSymbolIds.size,
    totalMatchedRanges: budget.total,
  };
}

export interface SymbolsTruncation {
  symbols?: { returned: number; total: number };
  matchedRanges?: { returned: number; total: number };
}

/**
 * Build the `truncation` envelope field when either the returned symbol list
 * or total `matchedRanges` associations hit their cap.
 */
export function buildSymbolsTruncation(
  returnedSymbols: readonly MatchedSymbol[],
  totalSymbols: number,
  totalMatchedRanges: number,
  maxMatchedRanges: number = MAX_OUTPUT_MATCHED_RANGES,
): SymbolsTruncation | null {
  const symbolsCut = totalSymbols > returnedSymbols.length;
  const rangesCut = totalMatchedRanges > maxMatchedRanges;
  if (!symbolsCut && !rangesCut) return null;
  const returnedMatchedRanges = returnedSymbols.reduce(
    (sum, sym) => sum + sym.matchedRanges.length,
    0,
  );
  return {
    ...(symbolsCut && { symbols: { returned: returnedSymbols.length, total: totalSymbols } }),
    ...(rangesCut && {
      matchedRanges: { returned: returnedMatchedRanges, total: totalMatchedRanges },
    }),
  };
}

export type IndexedWorkingTreeState = 'clean' | 'dirty' | 'unknown';

export interface IndexProvenanceWarning {
  code: 'index-commit-mismatch' | 'index-dirty-working-tree';
  message: string;
  [key: string]: unknown;
}

/**
 * Derive working-tree provenance from `meta.indexCoverage?.dirtyPaths` and
 * emit warnings when `expectedCommit` mismatches or when the index was built
 * from a dirty working tree. Shared by `symbols-for-ranges` and
 * `impact-for-symbols` (#1901).
 */
export function evaluateIndexProvenance(
  expectedCommit: string | undefined,
  indexedCommit: string | undefined,
  dirtyPaths: readonly string[] | undefined,
): { indexedWorkingTree: IndexedWorkingTreeState; warnings: IndexProvenanceWarning[] } {
  let indexedWorkingTree: IndexedWorkingTreeState = 'unknown';
  let dirtyFileCount = 0;
  if (Array.isArray(dirtyPaths)) {
    dirtyFileCount = dirtyPaths.length;
    indexedWorkingTree = dirtyFileCount === 0 ? 'clean' : 'dirty';
  }
  const warnings: IndexProvenanceWarning[] = [];
  if (expectedCommit && !commitMatches(expectedCommit, indexedCommit)) {
    warnings.push({
      code: 'index-commit-mismatch',
      message: 'The index was built from a different commit than expectedCommit.',
      expectedCommit,
      indexedCommit: indexedCommit ?? null,
    });
  }
  if (indexedWorkingTree === 'dirty') {
    warnings.push({
      code: 'index-dirty-working-tree',
      message:
        'The index was built from a dirty working tree, so indexed results may differ from indexedCommit.',
      indexedCommit: indexedCommit ?? null,
      dirtyFileCount,
    });
  }
  return { indexedWorkingTree, warnings };
}

/**
 * Does the index commit satisfy the caller's `expectedCommit`? An abbreviated
 * hash (7+ characters) matches as a prefix, as git itself accepts one.
 */
export function commitMatches(expected: string, indexed: string | undefined): boolean {
  if (!indexed) return false;
  const e = expected.toLowerCase();
  const i = indexed.toLowerCase();
  return e === i || (e.length >= 7 && i.startsWith(e));
}
