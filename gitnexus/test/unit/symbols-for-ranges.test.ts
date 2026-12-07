/**
 * The pure half of `symbols-for-ranges` (#1901): request validation, path
 * resolution, the own-lines rule and the 1-based ⇄ 0-based line
 * conversion, plus the cost bounds (one wide range over many siblings, many
 * narrow ranges over one large file) and multi-range equivalence with the
 * slice-and-filter overlap scan, and the `lookup-failed` helpers (failed batches
 * and the resolutions they invalidate), `boundsPerFile` (one bound per cluster
 * of overlapping or adjacent ranges, ordered by path), `clusterSpans` and its
 * per-file cap (smallest gaps merged first, ties by lower `lo`),
 * `dedupeSymbolRows`, `matchedRanges` association capping + `buildSymbolsTruncation`,
 * and `evaluateIndexProvenance` (clean/dirty/unknown working tree). The engine
 * half is `test/integration/symbols-for-ranges.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../src/lib/utils.js';
import {
  MAX_BOUNDS_PER_FILE,
  MAX_INPUT_RANGES,
  MAX_PATH_CANDIDATES,
  boundsPerFile,
  buildSymbolsTruncation,
  clusterSpans,
  commitMatches,
  dedupeSymbolRows,
  evaluateIndexProvenance,
  itemsOfFailedBatches,
  markIndexedPathsFailed,
  markRequestedPathsFailed,
  matchRangesToSymbols,
  parseSymbolsForRangesRequest,
  resolveRequestedPaths,
  type PathResolution,
  type RangeRequest,
  type SymbolRow,
} from '../../src/mcp/local/symbols-for-ranges.js';

const range = (index: number, filePath: string, startLine: number, endLine: number) =>
  ({ index, filePath, startLine, endLine }) as RangeRequest;

/** Rows carry 0-based lines, as the graph stores them. */
const row = (id: string, filePath: string, startLine: number, endLine: number): SymbolRow => ({
  id,
  name: id.slice(id.lastIndexOf(':') + 1),
  type: 'Function',
  filePath,
  startLine,
  endLine,
});

describe('parseSymbolsForRangesRequest', () => {
  it('requires a side for the run', () => {
    expect(parseSymbolsForRangesRequest({ ranges: [] }, undefined)).toHaveProperty('error');
    expect(parseSymbolsForRangesRequest({ ranges: [] }, 'both')).toHaveProperty('error');
  });

  it('rejects a request without a ranges array', () => {
    expect(parseSymbolsForRangesRequest(null, 'new')).toHaveProperty('error');
    expect(parseSymbolsForRangesRequest({ ranges: {} }, 'new')).toHaveProperty('error');
  });

  it('rejects more ranges than the cap instead of cutting them', () => {
    const ranges = Array.from({ length: MAX_INPUT_RANGES + 1 }, () => ({
      filePath: 'a.ts',
      startLine: 1,
      endLine: 1,
    }));
    expect(parseSymbolsForRangesRequest({ ranges }, 'new')).toEqual({
      error: expect.stringContaining('Too many ranges'),
    });
  });

  it('rejects a non-string expectedCommit', () => {
    expect(parseSymbolsForRangesRequest({ ranges: [], expectedCommit: 7 }, 'new')).toHaveProperty(
      'error',
    );
  });

  it('marks bad entries invalid-range and keeps the rest', () => {
    const parsed = parseSymbolsForRangesRequest(
      {
        ranges: [
          { filePath: '', startLine: 1, endLine: 1 },
          { filePath: 'a.ts', startLine: 0, endLine: 1 },
          { filePath: 'a.ts', startLine: 5, endLine: 4 },
          { filePath: 'a.ts', startLine: 1.5, endLine: 2 },
          { filePath: 'a.ts', startLine: 1, endLine: 1e300 },
          { filePath: 'a.ts', side: 'mid', startLine: 1, endLine: 1 },
          'not an object',
          { filePath: 'a.ts', startLine: 3, endLine: 4 },
        ],
      },
      'new',
    );
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.unmatched.map((u) => [u.index, u.reason])).toEqual([
      [0, 'invalid-range'],
      [1, 'invalid-range'],
      [2, 'invalid-range'],
      [3, 'invalid-range'],
      [4, 'invalid-range'],
      [5, 'invalid-range'],
      [6, 'invalid-range'],
    ]);
    expect(parsed.ranges).toEqual([range(7, 'a.ts', 3, 4)]);
  });

  it('returns ranges for the other side as other-side, and takes a missing side as this one', () => {
    const parsed = parseSymbolsForRangesRequest(
      {
        expectedCommit: 'abc1234',
        ranges: [
          { filePath: 'a.ts', side: 'old', startLine: 1, endLine: 2 },
          { filePath: 'b.ts', side: 'new', startLine: 1, endLine: 2 },
          { filePath: 'c.ts', startLine: 1, endLine: 2 },
        ],
      },
      'new',
    );
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.expectedCommit).toBe('abc1234');
    expect(parsed.unmatched).toEqual([
      { index: 0, filePath: 'a.ts', side: 'old', startLine: 1, endLine: 2, reason: 'other-side' },
    ]);
    expect(parsed.ranges.map((r) => r.filePath)).toEqual(['b.ts', 'c.ts']);
  });
});

describe('resolveRequestedPaths', () => {
  const indexed = ['src/lib/a.ts', 'lib/b.ts', 'pkg/lib/b.ts', 'src/mylib/c.ts'];

  it('prefers the exact path over a suffix match', () => {
    expect(resolveRequestedPaths(['lib/b.ts'], indexed).get('lib/b.ts')).toEqual({
      indexedPath: 'lib/b.ts',
    });
  });

  it('resolves a unique segment-anchored suffix', () => {
    expect(resolveRequestedPaths(['lib/a.ts'], indexed).get('lib/a.ts')).toEqual({
      indexedPath: 'src/lib/a.ts',
    });
  });

  it('does not match a plain string suffix', () => {
    // 'src/mylib/c.ts' ends with 'lib/c.ts' but not with '/lib/c.ts'.
    expect(resolveRequestedPaths(['lib/c.ts'], indexed).get('lib/c.ts')).toEqual({
      reason: 'file-not-indexed',
    });
  });

  it('reports an ambiguous suffix instead of guessing', () => {
    expect(resolveRequestedPaths(['b.ts'], indexed).get('b.ts')).toEqual({
      reason: 'ambiguous-path',
      candidates: ['lib/b.ts', 'pkg/lib/b.ts'],
      candidateCount: 2,
    });
  });

  it('caps the candidate list and keeps the full count', () => {
    const many = Array.from({ length: MAX_PATH_CANDIDATES + 3 }, (_, i) => `p${i}/index.ts`);
    const resolution = resolveRequestedPaths(['index.ts'], many).get('index.ts');
    expect(resolution).toMatchObject({
      reason: 'ambiguous-path',
      candidateCount: MAX_PATH_CANDIDATES + 3,
    });
    expect((resolution as { candidates: string[] }).candidates).toHaveLength(MAX_PATH_CANDIDATES);
  });
});

describe('matchRangesToSymbols', () => {
  const file = 'src/a.ts';
  const resolved = new Map([[file, { indexedPath: file }]]);
  // 0-based: class spans source lines 1-30, its methods 3-10 and 12-20.
  const cls = row('Class:src/a.ts:C', file, 0, 29);
  const m1 = row('Method:src/a.ts:C.m1', file, 2, 9);
  const m2 = row('Method:src/a.ts:C.m2', file, 11, 19);

  it('returns the symbol whose own lines the range touches, with its enclosing symbols as parents', () => {
    const { symbols, unmatched } = matchRangesToSymbols([range(0, file, 5, 6)], resolved, [
      cls,
      m1,
      m2,
    ]);
    expect(unmatched).toEqual([]);
    expect(symbols).toEqual([
      {
        id: m1.id,
        name: 'C.m1',
        type: 'Function',
        filePath: file,
        startLine: 3,
        endLine: 10,
        matchedRanges: [{ index: 0, startLine: 5, endLine: 6, overlapLines: 2 }],
        parents: [{ id: cls.id, name: 'C', type: 'Function', startLine: 1, endLine: 30 }],
      },
    ]);
  });

  it('reports every sibling a range spans as primary', () => {
    const { symbols } = matchRangesToSymbols([range(0, file, 8, 10)], resolved, [cls, m1, m2]);
    expect(symbols.map((s) => s.id)).toEqual([m1.id]);
    // Lines 8-14 reach both methods and line 11 between them, which only the
    // class covers, so the class is reported too.
    const across = matchRangesToSymbols([range(0, file, 8, 14)], resolved, [cls, m1, m2]);
    expect(across.symbols.map((s) => s.id)).toEqual([cls.id, m1.id, m2.id]);
    expect(across.symbols.map((s) => s.matchedRanges[0].overlapLines)).toEqual([7, 3, 3]);
  });

  it('reports the container itself when the range touches only its own lines', () => {
    const { symbols } = matchRangesToSymbols([range(0, file, 1, 1)], resolved, [cls, m1, m2]);
    expect(symbols.map((s) => [s.id, s.parents.length])).toEqual([[cls.id, 0]]);
  });

  it('keeps the method primary when the range also touches its own lines', () => {
    // A shorthand `{ id, total }` on source line 8 is indexed as Property nodes.
    const prop = row('Property:src/a.ts:C.m1.id@7:10', file, 7, 7);
    const spans = (start: number, end: number) =>
      matchRangesToSymbols([range(0, file, start, end)], resolved, [cls, m1, prop]).symbols.map(
        (s) => [s.id, s.parents.map((p) => p.id)],
      );
    expect(spans(6, 8)).toEqual([
      [m1.id, [cls.id]],
      [prop.id, [cls.id, m1.id]],
    ]);
    // Only the property's line: the property is primary, the method a parent.
    expect(spans(8, 8)).toEqual([[prop.id, [cls.id, m1.id]]]);
  });

  it('keeps both symbols when two share an identical span', () => {
    const twin = row('Variable:src/a.ts:alias', file, 2, 9);
    const { symbols } = matchRangesToSymbols([range(0, file, 4, 4)], resolved, [m1, twin]);
    expect(symbols.map((s) => s.id).sort()).toEqual([m1.id, twin.id].sort());
  });

  it('lists a symbol once with every range that matched it', () => {
    const { symbols } = matchRangesToSymbols(
      [range(0, file, 3, 3), range(1, file, 10, 10)],
      resolved,
      [m1],
    );
    expect(symbols).toHaveLength(1);
    expect(symbols[0].matchedRanges.map((m) => m.index)).toEqual([0, 1]);
  });

  it('pins the line base: first line, last line, and one past it', () => {
    // m1 is 0-based [2, 9], so 1-based lines 3..10.
    const hit = (line: number) =>
      matchRangesToSymbols([range(0, file, line, line)], resolved, [m1]).symbols.length;
    expect(hit(2)).toBe(0);
    expect(hit(3)).toBe(1);
    expect(hit(10)).toBe(1);
    expect(hit(11)).toBe(0);
  });

  it('separates a file the index lacks from a range that misses every symbol', () => {
    const resolutions = new Map<string, PathResolution>([
      [file, { indexedPath: file }],
      ['gone.ts', { reason: 'file-not-indexed' }],
      ['x.ts', { reason: 'ambiguous-path', candidates: ['a/x.ts', 'b/x.ts'], candidateCount: 2 }],
    ]);
    const { unmatched } = matchRangesToSymbols(
      [range(0, file, 50, 60), range(1, 'gone.ts', 1, 1), range(2, 'x.ts', 1, 1)],
      resolutions,
      [cls],
    );
    expect(unmatched.map((u) => [u.index, u.reason, u.candidates])).toEqual([
      [0, 'no-symbol-in-range', undefined],
      [1, 'file-not-indexed', undefined],
      [2, 'ambiguous-path', ['a/x.ts', 'b/x.ts']],
    ]);
  });
});

describe('matchRangesToSymbols cost and definition', () => {
  const file = 'src/a.ts';
  const resolved = new Map([[file, { indexedPath: file }]]);

  it('reads each disjoint sibling a bounded number of times under one wide range', () => {
    // A new file of 400 functions, one range over all of it (#4277 review):
    // the pairwise scan read startLine 643,200 times here.
    const count = 400;
    let reads = 0;
    const rows = Array.from({ length: count }, (_, i) => {
      const base = row(`Function:src/a.ts:f${i}`, file, i * 3, i * 3 + 1);
      let startLine = base.startLine;
      return Object.defineProperty(base, 'startLine', {
        get: () => (reads++, startLine),
        set: (value: number) => (startLine = value),
      });
    });
    const { symbols } = matchRangesToSymbols([range(0, file, 1, count * 3)], resolved, rows);
    expect(symbols).toHaveLength(count);
    expect(symbols.every((s) => s.parents.length === 0)).toBe(true);
    expect(reads).toBeLessThan(count * 40);
  });

  /** Is `a` strictly inside `b`? */
  const inside = (a: SymbolRow, b: SymbolRow) =>
    a.startLine >= b.startLine &&
    a.endLine <= b.endLine &&
    (a.startLine > b.startLine || a.endLine < b.endLine);
  /** Order `[id, ...]` tuples by id so two result lists compare regardless of order. */
  const summarize = <T extends [string, ...unknown[]]>(tuples: T[]) =>
    [...tuples].sort((a, b) => compareCodeUnits(a[0], b[0]));

  /** Count every read of `startLine` and `endLine` on the returned rows. */
  const countingRow = (id: string, startLine: number, endLine: number, counter: { n: number }) => {
    const base = row(id, file, startLine, endLine);
    const values = { startLine, endLine };
    for (const key of ['startLine', 'endLine'] as const) {
      Object.defineProperty(base, key, {
        get: () => (counter.n++, values[key]),
        set: (value: number) => (values[key] = value),
      });
    }
    return base;
  };

  it('reads few rows per narrow range when one file holds many symbols', () => {
    // 2,000 sibling functions inside one class spanning the file, one
    // single-line range on each (#4277 review). The slice-and-filter scan read
    // endLine of every row starting at or before each range: about 2,085,000
    // reads here, against about 82,000 for the segment-tree walk.
    const count = 2000;
    const counter = { n: 0 };
    const rows = [
      countingRow('Class:src/a.ts:Big', 0, count * 3, counter),
      ...Array.from({ length: count }, (_, i) =>
        countingRow(`Function:src/a.ts:f${i}`, i * 3 + 1, i * 3 + 2, counter),
      ),
    ];
    const ranges = Array.from({ length: count }, (_, i) => range(i, file, i * 3 + 2, i * 3 + 2));
    const { symbols, unmatched } = matchRangesToSymbols(ranges, resolved, rows);
    expect(unmatched).toHaveLength(0);
    expect(symbols).toHaveLength(count);
    expect(symbols.every((s) => s.parents.length === 1 && s.matchedRanges.length === 1)).toBe(true);
    expect(counter.n).toBeLessThan(count * 60);
  });

  it('memoizes duplicate broad ranges and skips same-start nested ties in touchesOwnLines', () => {
    const count = 200;
    const probe = (copies: number, maxMatchedRanges: number) => {
      const counter = { n: 0 };
      // Same-start nested spans [0, count], [0, count - 1], ..., [0, 1].
      const rows = Array.from({ length: count }, (_, i) =>
        countingRow(`Function:src/a.ts:n${i}`, 0, count - i, counter),
      );
      const ranges = Array.from({ length: copies }, (_, i) => range(i, file, 1, count + 1));
      const matched = matchRangesToSymbols(ranges, resolved, rows, maxMatchedRanges);
      return { matched, reads: counter.n };
    };

    // With association cap = 0, enclosing parents are skipped and only
    // touchesOwnLines runs: tie-skipping keeps reads O(N log N), not Θ(N²).
    const ownLinesOnly = probe(1, 0);
    expect(ownLinesOnly.matched.totalMatchedRanges).toBe(count);
    expect(ownLinesOnly.reads).toBeLessThan(count * 40);

    // Identical-span ties [0, 10] repeated `count` times must also stay O(N log N).
    const tieCounter = { n: 0 };
    const identicalRows = Array.from({ length: count }, (_, i) =>
      countingRow(`Function:src/a.ts:eq${i}`, 0, 10, tieCounter),
    );
    const identicalMatched = matchRangesToSymbols(
      [range(0, file, 1, 11)],
      resolved,
      identicalRows,
      0,
    );
    expect(identicalMatched.totalSymbols).toBe(count);
    expect(tieCounter.n).toBeLessThan(count * 40);

    // 1,000 duplicate broad ranges reuse the cached primaryHits from the first
    // range instead of repeating the matching work 1,000 times.
    const once = probe(1, 500);
    const thousand = probe(1_000, 500);
    expect(thousand.matched.totalMatchedRanges).toBe(count * 1_000);
    expect(thousand.matched.symbols.reduce((sum, s) => sum + s.matchedRanges.length, 0)).toBe(500);
    expect(thousand.reads).toBeLessThan(once.reads + 2_000);
  });

  it('agrees with the slice-and-filter scan on random multi-range requests', () => {
    // The overlap scan as it was before the segment tree (slice, then filter),
    // with the own-lines rule written out pairwise, accumulated per symbol.
    type Entry = { ranges: number[][]; parents: Set<string> };
    const ownsALine = (x: SymbolRow, overlapping: SymbolRow[], lo: number, hi: number) => {
      for (let line = Math.max(lo, x.startLine); line <= Math.min(hi, x.endLine); line++)
        if (!overlapping.some((o) => inside(o, x) && o.startLine <= line && o.endLine >= line))
          return true;
      return false;
    };
    const record = (
      entries: Map<string, Entry>,
      x: SymbolRow,
      overlapping: SymbolRow[],
      r: number[],
    ) => {
      const [index, lo, hi] = r;
      const entry = entries.get(x.id) ?? { ranges: [], parents: new Set<string>() };
      entry.ranges.push([index, Math.min(hi, x.endLine) - Math.max(lo, x.startLine) + 1]);
      for (const o of overlapping) if (inside(x, o)) entry.parents.add(o.id);
      entries.set(x.id, entry);
    };
    const reference = (rows: SymbolRow[], ranges: RangeRequest[]) => {
      const sorted = [...rows].sort(
        (a, b) =>
          a.startLine - b.startLine || b.endLine - a.endLine || compareCodeUnits(a.id, b.id),
      );
      const entries = new Map<string, Entry>();
      const unmatched: number[] = [];
      for (const r of ranges) {
        const lo = r.startLine - 1;
        const hi = r.endLine - 1;
        const hits = sorted.slice(0, sorted.filter((x) => x.startLine <= hi).length);
        const overlapping = hits.filter((x) => x.endLine >= lo);
        if (overlapping.length === 0) unmatched.push(r.index);
        for (const x of overlapping)
          if (ownsALine(x, overlapping, lo, hi)) record(entries, x, overlapping, [r.index, lo, hi]);
      }
      return {
        unmatched,
        symbols: summarize(
          [...entries].map(([id, e]) => [id, e.ranges, [...e.parents].sort(compareCodeUnits)]),
        ),
      };
    };
    let seed = 11;
    const next = (n: number) => (
      (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff),
      seed % n
    );
    for (let trial = 0; trial < 200; trial++) {
      const rows = Array.from({ length: 1 + next(25) }, (_, i) => {
        const start = next(40);
        return row(`Function:src/a.ts:s${i}`, file, start, start + next(15));
      });
      const ranges = Array.from({ length: 1 + next(8) }, (_, i) => {
        const lo = 1 + next(50);
        return range(i, file, lo, lo + next(12));
      });
      // A duplicate of the first range and one covering the whole file.
      ranges.push(
        range(ranges.length, file, ranges[0].startLine, ranges[0].endLine),
        range(ranges.length + 1, file, 1, 60),
      );
      const actual = matchRangesToSymbols(ranges, resolved, rows);
      const expected = reference(rows, ranges);
      expect(actual.unmatched.map((u) => u.index)).toEqual(expected.unmatched);
      expect(
        summarize(
          actual.symbols.map((s) => [
            s.id,
            s.matchedRanges.map((m) => [m.index, m.overlapLines]),
            s.parents.map((p) => p.id).sort(compareCodeUnits),
          ]),
        ),
      ).toEqual(expected.symbols);
    }
  });

  it('agrees with the own-lines definition on random spans', () => {
    // The definition, written out pairwise.
    const reference = (rows: SymbolRow[], lo: number, hi: number) => {
      const hits = rows.filter((r) => r.startLine <= hi && r.endLine >= lo);
      return hits
        .filter((r) => {
          for (let line = Math.max(lo, r.startLine); line <= Math.min(hi, r.endLine); line++)
            if (!hits.some((o) => inside(o, r) && o.startLine <= line && o.endLine >= line))
              return true;
          return false;
        })
        .map((r) => [
          r.id,
          hits
            .filter((o) => inside(r, o))
            .map((o) => o.id)
            .sort(),
        ])
        .sort();
    };
    let seed = 7;
    const next = (n: number) => (
      (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff),
      seed % n
    );
    for (let trial = 0; trial < 300; trial++) {
      const rows = Array.from({ length: 1 + next(12) }, (_, i) => {
        const start = next(30);
        return row(`Function:src/a.ts:s${i}`, file, start, start + next(12));
      });
      const lo = 1 + next(35);
      const hi = lo + next(10);
      const { symbols } = matchRangesToSymbols([range(0, file, lo, hi)], resolved, rows);
      const actual = symbols.map((s) => [s.id, s.parents.map((p) => p.id).sort()]).sort();
      expect(actual).toEqual(reference(rows, lo - 1, hi - 1));
    }
  });
});

describe('commitMatches', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  it('accepts the full hash or a 7+ character prefix', () => {
    expect(commitMatches(sha, sha)).toBe(true);
    expect(commitMatches('0123456', sha)).toBe(true);
    expect(commitMatches('0123456789ABCDEF', sha)).toBe(true);
  });
  it('rejects a short prefix, a different commit, or an unknown index commit', () => {
    expect(commitMatches('0123', sha)).toBe(false);
    expect(commitMatches('fedcba9', sha)).toBe(false);
    expect(commitMatches('0123456', undefined)).toBe(false);
  });
});

describe('lookup-failed', () => {
  it('itemsOfFailedBatches returns only the items of batches whose result is undefined', () => {
    expect(itemsOfFailedBatches([['a', 'b'], ['c'], ['d']], [[], undefined, undefined])).toEqual([
      'c',
      'd',
    ]);
  });

  it('markRequestedPathsFailed overrides every kind of resolution of those paths', () => {
    const resolutions = new Map<string, PathResolution>([
      ['a.ts', { reason: 'file-not-indexed' }],
      ['b.ts', { indexedPath: 'b.ts' }],
      ['c.ts', { reason: 'ambiguous-path', candidates: ['x/c.ts', 'y/c.ts'], candidateCount: 2 }],
      ['d.ts', { indexedPath: 'd.ts' }],
    ]);
    markRequestedPathsFailed(resolutions, ['a.ts', 'b.ts', 'c.ts']);
    for (const path of ['a.ts', 'b.ts', 'c.ts']) {
      expect(resolutions.get(path)).toEqual({ reason: 'lookup-failed' });
    }
    expect(resolutions.get('d.ts')).toEqual({ indexedPath: 'd.ts' });
  });

  it('a path in a failed batch does not resolve to a suffix match from another batch', () => {
    // `a.ts` was in the failed batch; the successful batch returned `x/a.ts` for its own paths.
    const resolutions = resolveRequestedPaths(['a.ts', 'x/a.ts'], ['x/a.ts']);
    expect(resolutions.get('a.ts')).toEqual({ indexedPath: 'x/a.ts' });
    markRequestedPathsFailed(resolutions, ['a.ts']);
    expect(resolutions.get('a.ts')).toEqual({ reason: 'lookup-failed' });
    expect(resolutions.get('x/a.ts')).toEqual({ indexedPath: 'x/a.ts' });
  });

  it('markIndexedPathsFailed fails every request that resolved to a failed indexed path', () => {
    const resolutions = new Map<string, PathResolution>([
      ['a.ts', { indexedPath: 'src/a.ts' }],
      ['src/a.ts', { indexedPath: 'src/a.ts' }],
      ['b.ts', { indexedPath: 'src/b.ts' }],
      ['gone.ts', { reason: 'file-not-indexed' }],
    ]);
    markIndexedPathsFailed(resolutions, ['src/a.ts']);
    expect(resolutions.get('a.ts')).toEqual({ reason: 'lookup-failed' });
    expect(resolutions.get('src/a.ts')).toEqual({ reason: 'lookup-failed' });
    expect(resolutions.get('b.ts')).toEqual({ indexedPath: 'src/b.ts' });
    expect(resolutions.get('gone.ts')).toEqual({ reason: 'file-not-indexed' });
  });

  it('matchRangesToSymbols reports lookup-failed for a failed file, even with rows present', () => {
    const resolutions = new Map<string, PathResolution>([['a.ts', { reason: 'lookup-failed' }]]);
    const { symbols, unmatched } = matchRangesToSymbols([range(0, 'a.ts', 1, 5)], resolutions, [
      row('Function:a.ts:f', 'a.ts', 0, 9),
    ]);
    expect(symbols).toEqual([]);
    expect(unmatched).toMatchObject([{ index: 0, reason: 'lookup-failed' }]);
  });
});

describe('boundsPerFile', () => {
  const resolved = (...paths: string[]) =>
    new Map<string, PathResolution>(paths.map((p) => [p, { indexedPath: p } as PathResolution]));

  it('keeps disjoint ranges of one file as separate bounds', () => {
    const bounds = boundsPerFile(
      [range(0, 'a.ts', 9001, 9011), range(1, 'a.ts', 1, 10)],
      resolved('a.ts'),
    );
    expect(bounds).toEqual([
      { path: 'a.ts', lo: 0, hi: 9 },
      { path: 'a.ts', lo: 9000, hi: 9010 },
    ]);
  });

  it('merges overlapping and adjacent ranges, but not ones a line apart', () => {
    const bounds = boundsPerFile(
      [
        range(0, 'a.ts', 1, 10),
        range(1, 'a.ts', 5, 20),
        range(2, 'a.ts', 21, 30),
        range(3, 'a.ts', 32, 40),
        range(4, 'a.ts', 2, 3),
      ],
      resolved('a.ts'),
    );
    expect(bounds).toEqual([
      { path: 'a.ts', lo: 0, hi: 29 },
      { path: 'a.ts', lo: 31, hi: 39 },
    ]);
  });

  it('orders several files by path and skips unresolved ones', () => {
    const resolutions = resolved('b.ts', 'a.ts');
    resolutions.set('gone.ts', { reason: 'file-not-indexed' } as unknown as PathResolution);
    const bounds = boundsPerFile(
      [
        range(0, 'b.ts', 1, 2),
        range(1, 'gone.ts', 1, 2),
        range(2, 'a.ts', 50, 60),
        range(3, 'a.ts', 1, 2),
      ],
      resolutions,
    );
    expect(bounds).toEqual([
      { path: 'a.ts', lo: 0, hi: 1 },
      { path: 'a.ts', lo: 49, hi: 59 },
      { path: 'b.ts', lo: 0, hi: 1 },
    ]);
  });
});

describe('boundsPerFile cap', () => {
  // 70 single-line ranges; six gaps of 3 lines (after ranges 10, 20, ..., 60), the rest 10.
  const lines: number[] = [];
  for (let i = 0, line = 1; i < 70; i++) {
    lines.push(line);
    line += i % 10 === 0 && i > 0 ? 4 : 11;
  }
  const many = lines.map((l, i) => range(i, 'a.ts', l, l));
  const resolutions = new Map<string, PathResolution>([['a.ts', { indexedPath: 'a.ts' }]]);

  it('caps one file at MAX_BOUNDS_PER_FILE bounds that cover every range', () => {
    const bounds = boundsPerFile(many, resolutions);
    expect(bounds).toHaveLength(MAX_BOUNDS_PER_FILE);
    for (const l of lines) {
      expect(bounds.some((b) => b.lo <= l - 1 && l - 1 <= b.hi)).toBe(true);
    }
  });

  it('merges the clusters separated by the smallest gaps', () => {
    const bounds = boundsPerFile(many, resolutions);
    for (const i of [10, 20, 30, 40, 50, 60]) {
      expect(bounds.some((b) => b.lo <= lines[i] - 1 && lines[i + 1] - 1 <= b.hi)).toBe(true);
    }
  });

  it('breaks gap ties by lower lo', () => {
    const spans = Array.from({ length: 6 }, (_, i) => ({ lo: i * 10, hi: i * 10 }));
    expect(clusterSpans(spans, 4)).toEqual([
      { lo: 0, hi: 20 },
      { lo: 30, hi: 30 },
      { lo: 40, hi: 40 },
      { lo: 50, hi: 50 },
    ]);
  });

  it('leaves a file under the cap untouched', () => {
    expect(
      clusterSpans(
        [
          { lo: 5, hi: 6 },
          { lo: 0, hi: 1 },
        ],
        2,
      ),
    ).toEqual([
      { lo: 0, hi: 1 },
      { lo: 5, hi: 6 },
    ]);
  });
});

describe('dedupeSymbolRows', () => {
  it('drops exact repeats and keeps rows that differ in id, type, file or lines', () => {
    const rows = [
      row('Class:a.ts:C', 'a.ts', 0, 99),
      row('Class:a.ts:C', 'a.ts', 0, 99),
      row('Class:a.ts:C', 'a.ts', 0, 98),
      row('Class:a.ts:C', 'b.ts', 0, 99),
      row('Class:a.ts:D', 'a.ts', 0, 99),
      { ...row('Class:a.ts:C', 'a.ts', 0, 99), type: 'Method' },
    ];
    expect(dedupeSymbolRows(rows)).toEqual([rows[0], rows[2], rows[3], rows[4], rows[5]]);
  });
});

describe('matchedRanges association cap and truncation', () => {
  it('bounds total matchedRanges associations and reports exact total in truncation', () => {
    const file = 'src/a.ts';
    const resolved = new Map<string, PathResolution>([[file, { indexedPath: file }]]);
    const rows = [
      row('Function:src/a.ts:f1', file, 0, 5),
      row('Function:src/a.ts:f2', file, 6, 10),
    ];
    const ranges = [range(0, file, 1, 11), range(1, file, 1, 11), range(2, file, 1, 11)];
    const matched = matchRangesToSymbols(ranges, resolved, rows, 3);
    expect(matched.totalMatchedRanges).toBe(6);
    const kept = matched.symbols.reduce((sum, s) => sum + s.matchedRanges.length, 0);
    expect(kept).toBe(3);
    expect(
      buildSymbolsTruncation(
        matched.symbols,
        matched.symbols.length,
        matched.totalMatchedRanges,
        3,
      ),
    ).toEqual({
      matchedRanges: { returned: 3, total: 6 },
    });
  });

  it('keeps totalSymbols exact when distinct symbols exceed maxMatchedRanges', () => {
    const file = 'src/a.ts';
    const resolved = new Map<string, PathResolution>([[file, { indexedPath: file }]]);
    const rows = Array.from({ length: 5 }, (_, i) =>
      row(`Function:src/a.ts:f${i}`, file, i * 2, i * 2),
    );
    const matched = matchRangesToSymbols([range(0, file, 1, 10)], resolved, rows, 3);
    expect(matched.symbols).toHaveLength(3);
    expect(matched.totalSymbols).toBe(5);
    expect(matched.totalMatchedRanges).toBe(5);
    expect(
      buildSymbolsTruncation(matched.symbols, matched.totalSymbols, matched.totalMatchedRanges, 3),
    ).toEqual({
      symbols: { returned: 3, total: 5 },
      matchedRanges: { returned: 3, total: 5 },
    });
  });

  it('returns null truncation when neither symbols nor matchedRanges exceed caps', () => {
    const file = 'src/a.ts';
    const resolved = new Map<string, PathResolution>([[file, { indexedPath: file }]]);
    const matched = matchRangesToSymbols([range(0, file, 1, 5)], resolved, [
      row('Function:src/a.ts:f1', file, 0, 5),
    ]);
    expect(
      buildSymbolsTruncation(matched.symbols, matched.symbols.length, matched.totalMatchedRanges),
    ).toBeNull();
  });
});

describe('evaluateIndexProvenance', () => {
  it('reports clean, dirty, and unknown working-tree states and warns on dirty even when commit matches', () => {
    const clean = evaluateIndexProvenance('abc1234', 'abc1234def5678', []);
    expect(clean).toEqual({ indexedWorkingTree: 'clean', warnings: [] });

    const dirty = evaluateIndexProvenance('abc1234', 'abc1234def5678', ['src/a.ts', 'src/b.ts']);
    expect(dirty.indexedWorkingTree).toBe('dirty');
    expect(dirty.warnings).toEqual([
      expect.objectContaining({
        code: 'index-dirty-working-tree',
        indexedCommit: 'abc1234def5678',
        dirtyFileCount: 2,
      }),
    ]);

    const unknown = evaluateIndexProvenance('abc1234', 'abc1234def5678', undefined);
    expect(unknown).toEqual({ indexedWorkingTree: 'unknown', warnings: [] });
  });
});
