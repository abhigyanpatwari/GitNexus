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
/** p99 / p50 ratio above which a lookup tier is reported as having a tail. */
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
  const fingerprints = new Set(samples.map((sample) => sample.fingerprint));
  if (fingerprints.size !== 1) throw new Error('Pipeline graph differs between samples');
  const pick = (/** @type {(s: PipelineSample) => number} */ read) => median(samples.map(read));
  const parseMs = pick((s) => s.parseMs);
  const finalizeMs = pick((s) => s.prof.finalizeMs);
  const emitMs = pick((s) => s.prof.emitMs);
  const resolutionMs = pick((s) => s.prof.totalMs);
  const emittedEdges = samples[0].emittedEdges;
  return {
    files: samples[0].files,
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
 * Summarize lookup latency samples (nanoseconds per call) for one tier.
 *
 * @param {number} defs
 * @param {readonly number[]} nanos
 */
export function summarizeLookupTier(defs, nanos) {
  const p50 = percentile(nanos, 50);
  const p99 = percentile(nanos, 99);
  return { defs, samples: nanos.length, p50, p99, max: Math.max(...nanos), tail: p99 / p50 };
}

/**
 * #946 acceptance for `Registry.lookup`: median latency grows no faster than
 * O(log N) across tiers, and no tier has an outsized p99 tail.
 *
 * @param {readonly ReturnType<typeof summarizeLookupTier>[]} tiers
 */
export function lookupVerdict(
  tiers,
  growthLimit = LOOKUP_GROWTH_LIMIT,
  tailLimit = LOOKUP_TAIL_LIMIT,
) {
  const exponent = growthExponent(tiers.map((tier) => ({ n: tier.defs, value: tier.p50 })));
  const tails = tiers.filter((tier) => tier.tail > tailLimit).map((tier) => tier.defs);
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

/**
 * Percent change of every numeric pipeline metric between a baseline summary
 * and a candidate summary of the same workload. Positive means the candidate
 * is larger (slower / more memory).
 *
 * @param {Record<string, unknown>} baseline
 * @param {Record<string, unknown>} candidate
 */
export function compareSummaries(baseline, candidate) {
  if (baseline.files !== candidate.files) {
    throw new Error(`Cannot compare ${baseline.files}-file and ${candidate.files}-file runs`);
  }
  /** @type {Record<string, { baseline: number, candidate: number, changePct: number | null }>} */
  const deltas = {};
  for (const [key, before] of Object.entries(baseline)) {
    const after = candidate[key];
    if (key === 'size' || key === 'files' || key === 'samples') continue;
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
 * @typedef {object} PipelineSample
 * @property {number} files
 * @property {number} parseMs
 * @property {NonNullable<ReturnType<typeof parseProfLine>>} prof
 * @property {number} peakRssBytes
 * @property {number} nodes
 * @property {number} edges
 * @property {number} emittedEdges
 * @property {string} fingerprint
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
