import { describe, expect, it } from 'vitest';
import {
  FINALIZE_SHARE_LIMIT,
  checkCycleResult,
  compareSummaries,
  finalizeShareVerdict,
  growthExponent,
  lookupVerdict,
  median,
  parseProfLine,
  percentile,
  summarizeLookupTier,
  summarizePipeline,
} from '../../bench/finalize-phase/analysis.mjs';

const PROF =
  '[scope-resolution prof] extract=120ms finalize=45ms propagate=8ms rangeBind=0.4ms ' +
  'resolve=300ms emit=90ms total=563ms (1000 files)';

const prof = parseProfLine(PROF);
if (prof === null) throw new Error('PROF fixture no longer matches the parser');

function pipelineSample(overrides: Record<string, unknown> = {}) {
  return {
    files: 1000,
    parseMs: 2000,
    prof,
    peakRssBytes: 500 * 2 ** 20,
    nodes: 22_000,
    edges: 40_000,
    emittedEdges: 18_000,
    fingerprint: 'abc',
    ...overrides,
  };
}

describe('finalize-phase benchmark: PROF parsing', () => {
  it('reads every sub-phase timing from the scope-resolution PROF line', () => {
    expect(parseProfLine(PROF)).toEqual({
      extractMs: 120,
      finalizeMs: 45,
      propagateMs: 8,
      rangeBindMs: 0.4,
      resolveMs: 300,
      emitMs: 90,
      totalMs: 563,
      files: 1000,
    });
  });

  it('accepts the PDG variant of the line', () => {
    const line = PROF.replace('emit=90ms', 'emit=90ms pdg=12ms taint=3ms');
    expect(parseProfLine(line)?.totalMs).toBe(563);
  });

  it('returns null for unrelated log messages', () => {
    expect(parseProfLine('Worker 0 parse job idle timeout')).toBeNull();
  });
});

describe('finalize-phase benchmark: statistics', () => {
  it('computes medians and nearest-rank percentiles', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 99)).toBe(10);
  });

  it('rejects empty and out-of-range inputs', () => {
    expect(() => median([])).toThrow('empty');
    expect(() => percentile([1], 0)).toThrow('out of range');
    expect(() => growthExponent([{ n: 10, value: 1 }])).toThrow('two distinct sizes');
    expect(() =>
      growthExponent([
        { n: 10, value: 0 },
        { n: 100, value: 1 },
      ]),
    ).toThrow('positive');
  });

  it('recovers the exponent of a power law', () => {
    const linear = [10, 100, 1000].map((n) => ({ n, value: 3 * n }));
    const quadratic = [10, 100, 1000].map((n) => ({ n, value: n * n }));
    expect(growthExponent(linear)).toBeCloseTo(1, 10);
    expect(growthExponent(quadratic)).toBeCloseTo(2, 10);
  });
});

describe('finalize-phase benchmark: pipeline summary and acceptance', () => {
  it('derives the finalize share, ingestion time and edge emission rate', () => {
    const summary = summarizePipeline([pipelineSample(), pipelineSample(), pipelineSample()]);
    expect(summary.finalizeMs).toBe(45);
    expect(summary.finalizeShareOfParse).toBeCloseTo(45 / 2000, 10);
    expect(summary.ingestionMs).toBe(2563);
    expect(summary.edgesPerSecond).toBeCloseTo(200_000, 6);
  });

  it('takes medians so one slow sample does not move the result', () => {
    const summary = summarizePipeline([
      pipelineSample(),
      pipelineSample({ parseMs: 9000 }),
      pipelineSample(),
    ]);
    expect(summary.parseMs).toBe(2000);
  });

  it('rejects samples whose graphs differ or whose sizes are mixed', () => {
    expect(() =>
      summarizePipeline([pipelineSample(), pipelineSample({ fingerprint: 'x' })]),
    ).toThrow('graph differs');
    expect(() => summarizePipeline([pipelineSample(), pipelineSample({ files: 100 })])).toThrow(
      'mix workload sizes',
    );
    expect(() => summarizePipeline([])).toThrow('No pipeline samples');
  });

  it('passes below the 20% limit and fails at or above it', () => {
    const passing = summarizePipeline([pipelineSample()]);
    expect(finalizeShareVerdict(passing).pass).toBe(true);
    const failing = summarizePipeline([pipelineSample({ parseMs: 45 / FINALIZE_SHARE_LIMIT })]);
    expect(finalizeShareVerdict(failing).pass).toBe(false);
  });

  it('fails instead of dividing by zero when parse time is zero', () => {
    const verdict = finalizeShareVerdict(summarizePipeline([pipelineSample({ parseMs: 0 })]));
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toBe('parse time was zero');
  });

  it('compares a candidate with a baseline of the same workload', () => {
    const before = { size: 1000, ...summarizePipeline([pipelineSample()]) };
    const after = { size: 1000, ...summarizePipeline([pipelineSample({ parseMs: 2200 })]) };
    const comparison = compareSummaries(before, after);
    expect(comparison.graphChanged).toBe(false);
    expect(comparison.deltas.parseMs.changePct).toBeCloseTo(10, 10);
    expect(comparison.deltas.size).toBeUndefined();
    expect(() =>
      compareSummaries(before, summarizePipeline([pipelineSample({ files: 100 })])),
    ).toThrow('Cannot compare');
  });
});

describe('finalize-phase benchmark: lookup verdict', () => {
  const tier = (defs: number, p50: number, tail = 1.5) =>
    summarizeLookupTier(defs, [...Array.from({ length: 98 }, () => p50), p50 * tail, p50 * tail]);

  it('accepts latency that grows logarithmically', () => {
    const tiers = [100, 1000, 10_000, 100_000].map((n) => tier(n, 200 * Math.log2(n)));
    const verdict = lookupVerdict(tiers);
    expect(verdict.exponent).toBeLessThan(0.25);
    expect(verdict.pass).toBe(true);
  });

  it('rejects latency that grows linearly with the file', () => {
    const verdict = lookupVerdict([100, 1000, 10_000].map((n) => tier(n, n)));
    expect(verdict.exponent).toBeCloseTo(1, 5);
    expect(verdict.pass).toBe(false);
  });

  it('rejects a tier with an outsized p99 tail', () => {
    const verdict = lookupVerdict([tier(100, 500), tier(1000, 520, 50)]);
    expect(verdict.tiersWithTail).toEqual([1000]);
    expect(verdict.pass).toBe(false);
  });
});

describe('finalize-phase benchmark: cycle invariants', () => {
  const result = {
    files: 100,
    totalEdges: 200,
    linkedEdges: 100,
    unresolvedEdges: 100,
    largestSccSize: 100,
    expectedLinked: 100,
    expectedUnresolved: 100,
  };

  it('accepts a run where the whole cycle is one SCC and every edge is accounted for', () => {
    expect(checkCycleResult(result)).toEqual([]);
  });

  it('reports a split SCC, lost edges and unexpected link outcomes', () => {
    expect(checkCycleResult({ ...result, largestSccSize: 50 })).toEqual([
      'largest SCC 50 != 100 files',
    ]);
    expect(checkCycleResult({ ...result, totalEdges: 201 })).toEqual([
      'linked + unresolved edges do not add up to total edges',
    ]);
    expect(checkCycleResult({ ...result, linkedEdges: 90, unresolvedEdges: 110 })).toEqual([
      'unresolved 110 != expected 100',
      'linked 90 != expected 100',
    ]);
  });
});
