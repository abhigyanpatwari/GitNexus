import { describe, expect, it } from 'vitest';
import {
  FINALIZE_SHARE_LIMIT,
  checkCycleResult,
  compareRuns,
  compareSummaries,
  finalizeShareVerdict,
  growthExponent,
  lookupVerdict,
  median,
  parseProfLine,
  percentile,
  summarizeLatency,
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
    language: 'typescript',
    methodsPerEntity: 20,
    files: 1000,
    workloadFingerprint: 'corpus-1000',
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
    expect(() =>
      summarizePipeline([pipelineSample(), pipelineSample({ methodsPerEntity: 5 })]),
    ).toThrow('mix workloads');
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

  it('rejects a baseline of another workload before reporting any delta', () => {
    const before = { size: 1000, ...summarizePipeline([pipelineSample()]) };
    const workload = (overrides: Record<string, unknown>) => ({
      size: 1000,
      ...summarizePipeline([pipelineSample({ parseMs: 4000, ...overrides })]),
    });
    expect(() => compareSummaries(before, workload({ language: 'python' }))).toThrow(
      'language "typescript" != "python"',
    );
    expect(() => compareSummaries(before, workload({ methodsPerEntity: 5 }))).toThrow(
      'methodsPerEntity 20 != 5',
    );
    expect(() => compareSummaries(before, workload({ workloadFingerprint: 'other' }))).toThrow(
      'workloadFingerprint',
    );
    // A baseline written before workload metadata existed cannot be trusted.
    const { workloadFingerprint: _, ...legacy } = before;
    expect(() => compareSummaries(legacy, workload({}))).toThrow('workloadFingerprint');
  });

  it('compares whole runs and records both revisions', () => {
    const row = (parseMs: number) => ({
      size: 1000,
      ...summarizePipeline([pipelineSample({ parseMs })]),
    });
    const baseline = {
      revisions: { harness: 'h1', analyzer: 'main', analyzerDirty: false },
      summaries: [row(2000)],
    };
    const candidate = {
      revisions: { harness: 'h1', analyzer: 'branch', analyzerDirty: false },
      summaries: [row(2200)],
    };
    const comparison = compareRuns(baseline, candidate);
    expect(comparison.harnessChanged).toBe(false);
    expect(comparison.revisions.baseline?.analyzer).toBe('main');
    expect(comparison.rows[0].deltas.parseMs.changePct).toBeCloseTo(10, 10);
    expect(
      compareRuns(baseline, { ...candidate, revisions: { ...candidate.revisions, harness: 'h2' } })
        .harnessChanged,
    ).toBe(true);
    expect(() =>
      compareRuns(baseline, { ...candidate, summaries: [{ ...row(2200), size: 100 }] }),
    ).toThrow('no 100-entity row');
  });
});

describe('finalize-phase benchmark: lookup verdict', () => {
  const spread = (p50: number, tail: number) => [
    ...Array.from({ length: 98 }, () => p50),
    p50 * tail,
    p50 * tail,
  ];
  const tier = (defs: number, p50: number, tail = 1.5) =>
    summarizeLookupTier(defs, spread(p50, 1.1), spread(p50, tail));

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

  it('reads the tail from single calls, not from flat batch means', () => {
    // Every batch of 100 calls has 98 fast calls and 2 calls 20x slower, so all
    // batch means are equal while the per-call p99 / p50 is 20.
    const calls = Array.from({ length: 100 }, () => spread(100, 20)).flat();
    const batchMeans = Array.from({ length: 100 }, () => (98 * 100 + 2 * 2000) / 100);
    const flat = summarizeLookupTier(1000, batchMeans, calls);
    expect(flat.throughput.tail).toBe(1);
    expect(flat.perCall.tail).toBe(20);
    const verdict = lookupVerdict([tier(100, 138), flat]);
    expect(verdict.tiersWithTail).toEqual([1000]);
    expect(verdict.pass).toBe(false);
  });

  it('summarizes large sample sets without spreading them into arguments', () => {
    const samples = new Float64Array(300_000).fill(5);
    samples[0] = 50;
    expect(summarizeLatency(samples)).toEqual({
      samples: 300_000,
      p50: 5,
      p99: 5,
      max: 50,
      tail: 1,
    });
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
