/**
 * Pure helpers for the finalize-phase benchmark (#946). No I/O, no timing:
 * every function here is deterministic so the verdict logic can be unit-tested
 * without running the analyzer.
 */

/** Acceptance threshold from #946: finalize under 20% of parse time (medium). */
export const FINALIZE_SHARE_LIMIT = 0.2;
/**
 * Growth exponent `k` in `latency ~ N^k` above which lookup latency is no
 * longer consistent with O(log N). log N between 100 and 100,000 fits
 * k ~= 0.13; linear growth is k = 1. 0.25 leaves room for timer noise while
 * still rejecting any polynomial scan.
 */
export const LOOKUP_GROWTH_LIMIT = 0.25;
/** Per-call p99 / p50 ratio above which a lookup tier is reported as having a tail. */
export const LOOKUP_TAIL_LIMIT = 10;

const PROF_PATTERN =
  /\[scope-resolution prof\] extract=(\d+)ms finalize=(\d+)ms propagate=(\d+)ms rangeBind=([\d.]+)ms resolve=(\d+)ms emit=(\d+)ms(?: pdg=\d+ms taint=\d+ms)? total=(\d+)ms \((\d+) files\)/;

/**
 * Parse one `[scope-resolution prof]` line written by `runScopeResolution`
 * when `PROF_SCOPE_RESOLUTION=1`. Returns `null` for any other text.
 *
 * @param {string} message
 */
export function parseProfLine(message) {
  const match = PROF_PATTERN.exec(message);
  if (match === null) return null;
  const [, extract, finalize, propagate, rangeBind, resolve, emit, total, files] = match;
  return {
    extractMs: Number(extract),
    finalizeMs: Number(finalize),
    propagateMs: Number(propagate),
    rangeBindMs: Number(rangeBind),
    resolveMs: Number(resolve),
    emitMs: Number(emit),
    totalMs: Number(total),
    files: Number(files),
  };
}

/** @param {readonly number[]} values */
export function median(values) {
  if (values.length === 0) throw new Error('median of an empty list');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Nearest-rank percentile of `values` (0 < p <= 100).
 *
 * @param {readonly number[]} values
 * @param {number} p
 */
export function percentile(values, p) {
  if (values.length === 0) throw new Error('percentile of an empty list');
  if (!(p > 0 && p <= 100)) throw new Error(`percentile out of range: ${p}`);
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * Least-squares slope of log(value) against log(n): the `k` in value ~ n^k.
 * Needs at least two distinct sizes and strictly positive values.
 *
 * @param {readonly { n: number, value: number }[]} points
 */
export function growthExponent(points) {
  if (new Set(points.map((point) => point.n)).size < 2) {
    throw new Error('growthExponent needs at least two distinct sizes');
  }
  for (const { n, value } of points) {
    if (!(n > 0 && value > 0)) throw new Error(`growthExponent needs positive values (n=${n})`);
  }
  const xs = points.map((point) => Math.log(point.n));
  const ys = points.map((point) => Math.log(point.value));
  const meanX = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const meanY = ys.reduce((sum, y) => sum + y, 0) / ys.length;
  let covariance = 0;
  let variance = 0;
  for (let i = 0; i < xs.length; i++) {
    covariance += (xs[i] - meanX) * (ys[i] - meanY);
    variance += (xs[i] - meanX) ** 2;
  }
  return covariance / variance;
}

/**
 * Median of each pipeline metric across repeated samples of one size, plus the
 * derived ratios #946 asks for.
 *
 * @param {readonly PipelineSample[]} samples
 */
export function summarizePipeline(samples) {
  if (samples.length === 0) throw new Error('No pipeline samples');
  const files = new Set(samples.map((sample) => sample.files));
  if (files.size !== 1) throw new Error('Pipeline samples mix workload sizes');
  const workloads = new Set(
    samples.map((s) => JSON.stringify([s.language, s.methodsPerEntity, s.workloadFingerprint])),
  );
  if (workloads.size !== 1) throw new Error('Pipeline samples mix workloads');
  const fingerprints = new Set(samples.map((sample) => sample.fingerprint));
  if (fingerprints.size !== 1) throw new Error('Pipeline graph differs between samples');
  const pick = (/** @type {(s: PipelineSample) => number} */ read) => median(samples.map(read));
  const parseMs = pick((s) => s.parseMs);
  const finalizeMs = pick((s) => s.prof.finalizeMs);
  const emitMs = pick((s) => s.prof.emitMs);
  const resolutionMs = pick((s) => s.prof.totalMs);
  const emittedEdges = samples[0].emittedEdges;
  return {
    language: samples[0].language,
    methodsPerEntity: samples[0].methodsPerEntity,
    files: samples[0].files,
    workloadFingerprint: samples[0].workloadFingerprint,
    samples: samples.length,
    parseMs,
    resolutionMs,
    ingestionMs: pick((s) => s.parseMs + s.prof.totalMs),
    extractMs: pick((s) => s.prof.extractMs),
    finalizeMs,
    propagateMs: pick((s) => s.prof.propagateMs),
    resolveMs: pick((s) => s.prof.resolveMs),
    emitMs,
    peakRssBytes: pick((s) => s.peakRssBytes),
    nodes: samples[0].nodes,
    edges: samples[0].edges,
    emittedEdges,
    edgesPerSecond: emitMs > 0 ? (emittedEdges / emitMs) * 1000 : null,
    finalizeShareOfParse: parseMs > 0 ? finalizeMs / parseMs : null,
    finalizeShareOfIngestion:
      parseMs + resolutionMs > 0 ? finalizeMs / (parseMs + resolutionMs) : null,
    fingerprint: samples[0].fingerprint,
  };
}

/**
 * #946 acceptance: finalize < 20% of parse time on the medium workload.
 *
 * @param {ReturnType<typeof summarizePipeline>} summary
 * @param {number} [limit]
 */
export function finalizeShareVerdict(summary, limit = FINALIZE_SHARE_LIMIT) {
  const share = summary.finalizeShareOfParse;
  if (share === null) return { pass: false, share, limit, reason: 'parse time was zero' };
  return {
    pass: share < limit,
    share,
    limit,
    reason: share < limit ? 'within limit' : 'finalize exceeds the share of parse time',
  };
}

/**
 * Percentiles of one latency sample set, in nanoseconds per call.
 *
 * @param {ArrayLike<number>} nanos
 */
export function summarizeLatency(nanos) {
  const values = Array.from(nanos);
  const p50 = percentile(values, 50);
  const p99 = percentile(values, 99);
  // reduce, not Math.max(...values): spreading 100,000+ samples overflows the
  // argument limit.
  const max = values.reduce((highest, value) => (value > highest ? value : highest), -Infinity);
  return { samples: values.length, p50, p99, max, tail: p99 / p50 };
}

/**
 * Summarize one lookup tier from two independent sample sets:
 *
 * - `batchNanos`: mean cost per call over batches of calls. Precise, so it
 *   drives the growth check, but a batch mean hides how single calls spread,
 *   so it is reported as throughput only.
 * - `callNanos`: single calls, each timed on its own. This is the latency
 *   distribution the tail check reads.
 *
 * @param {number} defs
 * @param {ArrayLike<number>} batchNanos
 * @param {ArrayLike<number>} callNanos
 */
export function summarizeLookupTier(defs, batchNanos, callNanos) {
  return { defs, throughput: summarizeLatency(batchNanos), perCall: summarizeLatency(callNanos) };
}

/**
 * #946 acceptance for `Registry.lookup`: mean cost per call grows no faster
 * than O(log N) across tiers, and no tier has an outsized per-call p99 tail.
 *
 * @param {readonly ReturnType<typeof summarizeLookupTier>[]} tiers
 */
export function lookupVerdict(
  tiers,
  growthLimit = LOOKUP_GROWTH_LIMIT,
  tailLimit = LOOKUP_TAIL_LIMIT,
) {
  const exponent = growthExponent(
    tiers.map((tier) => ({ n: tier.defs, value: tier.throughput.p50 })),
  );
  const tails = tiers.filter((tier) => tier.perCall.tail > tailLimit).map((tier) => tier.defs);
  return {
    pass: exponent <= growthLimit && tails.length === 0,
    exponent,
    growthLimit,
    tailLimit,
    tiersWithTail: tails,
  };
}

/**
 * Deterministic invariants of one adversarial-cycle run: the finalizer must
 * terminate with every intra-cycle import accounted for and the whole cycle in
 * one SCC.
 *
 * @param {CycleResult} result
 */
export function checkCycleResult(result) {
  const problems = [];
  if (result.largestSccSize !== result.files) {
    problems.push(`largest SCC ${result.largestSccSize} != ${result.files} files`);
  }
  if (result.linkedEdges + result.unresolvedEdges !== result.totalEdges) {
    problems.push('linked + unresolved edges do not add up to total edges');
  }
  if (result.unresolvedEdges !== result.expectedUnresolved) {
    problems.push(`unresolved ${result.unresolvedEdges} != expected ${result.expectedUnresolved}`);
  }
  if (result.linkedEdges !== result.expectedLinked) {
    problems.push(`linked ${result.linkedEdges} != expected ${result.expectedLinked}`);
  }
  return problems;
}

/** Fields that define a pipeline workload; runs that differ in any are not comparable. */
const WORKLOAD_KEYS = ['language', 'methodsPerEntity', 'files', 'workloadFingerprint'];
/** Numeric fields that describe the workload or the run, not a measurement. */
const NOT_MEASURED = new Set(['size', 'files', 'samples', 'methodsPerEntity']);

/**
 * Percent change of every numeric pipeline metric between a baseline summary
 * and a candidate summary of the same workload. Positive means the candidate
 * is larger (slower / more memory). Throws before computing any delta when
 * the two summaries describe different workloads, so a different language,
 * method count or generated corpus can never read as a timing change.
 *
 * @param {Record<string, unknown>} baseline
 * @param {Record<string, unknown>} candidate
 */
export function compareSummaries(baseline, candidate) {
  const mismatches = WORKLOAD_KEYS.filter(
    (key) => baseline[key] === undefined || baseline[key] !== candidate[key],
  ).map((key) => `${key} ${JSON.stringify(baseline[key])} != ${JSON.stringify(candidate[key])}`);
  if (mismatches.length > 0) {
    throw new Error(`Cannot compare different workloads: ${mismatches.join('; ')}`);
  }
  /** @type {Record<string, { baseline: number, candidate: number, changePct: number | null }>} */
  const deltas = {};
  for (const [key, before] of Object.entries(baseline)) {
    const after = candidate[key];
    if (NOT_MEASURED.has(key)) continue;
    if (typeof before !== 'number' || typeof after !== 'number') continue;
    deltas[key] = {
      baseline: before,
      candidate: after,
      changePct: before === 0 ? null : ((after - before) / before) * 100,
    };
  }
  return { graphChanged: baseline.fingerprint !== candidate.fingerprint, deltas };
}

/**
 * Compare a candidate pipeline run with a baseline run, row by row. Every
 * candidate size must have a baseline row of the same workload; a missing row
 * or any workload mismatch throws instead of reporting partial deltas.
 *
 * @param {PipelineRun} baseline
 * @param {PipelineRun} candidate
 */
export function compareRuns(baseline, candidate) {
  const rows = candidate.summaries.map((after) => {
    const before = baseline.summaries.find((row) => row.size === after.size);
    if (before === undefined) throw new Error(`Baseline has no ${after.size}-entity row`);
    return { size: after.size, ...compareSummaries(before, after) };
  });
  const harness = (/** @type {PipelineRun} */ run) => run.revisions?.harness ?? null;
  return {
    revisions: { baseline: baseline.revisions ?? null, candidate: candidate.revisions ?? null },
    // Not a rejection: the pinned-main workflow copies the harness onto an
    // older analyzer, so only the analyzer is expected to differ.
    harnessChanged: harness(baseline) === null || harness(baseline) !== harness(candidate),
    rows,
  };
}

/**
 * @typedef {object} PipelineSample
 * @property {string} language
 * @property {number} methodsPerEntity
 * @property {number} files
 * @property {string} workloadFingerprint
 * @property {number} parseMs
 * @property {NonNullable<ReturnType<typeof parseProfLine>>} prof
 * @property {number} peakRssBytes
 * @property {number} nodes
 * @property {number} edges
 * @property {number} emittedEdges
 * @property {string} fingerprint
 */

/**
 * @typedef {object} PipelineRun
 * @property {{ harness: string, analyzer: string | null, analyzerDirty: boolean | null } | null} [revisions]
 * @property {readonly (Record<string, unknown> & { size: number })[]} summaries
 */

/**
 * @typedef {object} CycleResult
 * @property {number} files
 * @property {number} totalEdges
 * @property {number} linkedEdges
 * @property {number} unresolvedEdges
 * @property {number} largestSccSize
 * @property {number} expectedLinked
 * @property {number} expectedUnresolved
 */
