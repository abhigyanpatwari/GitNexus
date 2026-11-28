/**
 * Aggregate free calls dropped at a competing-binding barrier into the small,
 * index-persisted summary that `impact()` / `context()` read to decide whether
 * their result is exact or a lower bound.
 *
 * A provider blocks a name whose bindings compete — `try: from a import f`
 * with an `except ImportError: f = None` fallback — rather than guess which one
 * runs, so no CALLS edge reaches any candidate. That barrier is intended; the
 * silence was not: the real target's caller count read as an exact zero,
 * indistinguishable from an unused function.
 *
 * Keyed by name for the same reason as `summarizeUnresolvedReceivers`: the drop
 * names no target, only the name invoked. Kept separate from that summary
 * because its consumer's note blames an untyped receiver, which is not the
 * cause here.
 *
 * The summary is also a receipt. Every run writes one, including a complete
 * empty one, so a reader can tell "measured, nothing dropped" apart from an
 * index written before this summary existed, a run whose resolution outcomes
 * were unavailable, and metadata that does not validate. Only the first reads
 * as exact.
 */

import { compareCodeUnits } from '../../../lib/utils.js';
import { rankAndCap, lookupCount } from './summary-maps.js';

import type { ResolutionOutcome } from './resolution-outcome.js';

/** Cap on distinct names persisted, matching the receiver summary's. Truncation
 *  is reported through `omittedNames`, never silent. */
export const MAX_COMPETING_BINDING_NAMES = 500;

/** Names quoted in one boundary note; the rest are counted, not listed. */
const MAX_NOTE_NAMES = 5;

export interface CompetingBindingDropSummary {
  readonly schemaVersion: 1;
  /** False when the run could not see its resolution outcomes, so an empty
   *  map does not establish that nothing was dropped. */
  readonly complete: boolean;
  /** Name → number of call sites dropped at a competing-binding barrier.
   *  Capped at `MAX_COMPETING_BINDING_NAMES` entries, highest count first. */
  readonly counts: Readonly<Record<string, number>>;
  /** Total dropped sites, including any beyond the cap. */
  readonly totalSites: number;
  /** Distinct names beyond the cap, omitted from `counts`. Absent when nothing
   *  was dropped from the map. */
  readonly omittedNames?: number;
}

export interface CompetingBindingBoundary {
  readonly notes: readonly string[];
  /** Dropped call sites matched by the queried names. */
  readonly competing: number;
}

/**
 * Build the summary. A run with no drops still gets one — the complete empty
 * receipt — so its readers can certify the result as exact. Pass
 * `inputComplete: false` when the run's resolution outcomes were unavailable.
 */
export function summarizeCompetingBindingDrops(
  outcomes: readonly ResolutionOutcome[],
  inputComplete = true,
): CompetingBindingDropSummary {
  const counts = new Map<string, number>();
  // One site can be recorded under several names (an aliased import's local
  // spelling and its source name), so sites are counted by position.
  const sites = new Set<string>();
  for (const outcome of outcomes) {
    if (
      outcome.kind !== 'suppressed' ||
      outcome.reason !== 'competing-binding-barrier' ||
      outcome.siteKind !== 'call' ||
      outcome.name.length === 0
    )
      continue;
    const { startLine, startCol, endLine, endCol } = outcome.range;
    sites.add(`${outcome.filePath}:${startLine}:${startCol}:${endLine}:${endCol}`);
    counts.set(outcome.name, (counts.get(outcome.name) ?? 0) + 1);
  }
  const { kept, omitted: omittedNames } = rankAndCap(counts, MAX_COMPETING_BINDING_NAMES);
  return {
    schemaVersion: 1,
    complete: inputComplete,
    counts: Object.fromEntries(kept),
    totalSites: sites.size,
    ...(omittedNames > 0 ? { omittedNames } : {}),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Metadata comes from JSON: accept only a well-formed current receipt. An
 * index from before the receipt existed, or one that fails any check here,
 * reads as `undefined` — unverified, never clean.
 */
export function readCompetingBindingDropSummary(
  value: unknown,
): CompetingBindingDropSummary | undefined {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    typeof value.complete !== 'boolean' ||
    !count(value.totalSites) ||
    !record(value.counts)
  ) {
    return undefined;
  }
  const rawOmitted = value.omittedNames;
  if (rawOmitted !== undefined && !(count(rawOmitted) && rawOmitted > 0)) return undefined;
  const omittedNames = rawOmitted as number | undefined;
  const names = Object.keys(value.counts);
  if (names.length > MAX_COMPETING_BINDING_NAMES) return undefined;
  if (omittedNames !== undefined && names.length !== MAX_COMPETING_BINDING_NAMES) return undefined;
  for (const name of names) {
    const sites = value.counts[name];
    if (name.length === 0 || !count(sites) || sites === 0) return undefined;
  }
  // Every recorded name stands for at least one recorded site, and a site
  // counted under several names is still one site.
  if ((names.length > 0 || omittedNames !== undefined) !== value.totalSites > 0) return undefined;
  return {
    schemaVersion: 1,
    complete: value.complete,
    counts: value.counts as Readonly<Record<string, number>>,
    totalSites: value.totalSites,
    ...(omittedNames !== undefined ? { omittedNames } : {}),
  };
}

/** Prototype-safe dropped-call count for a name; see `lookupCount`. */
export function lookupCompetingBindingDropCount(
  summary: CompetingBindingDropSummary | undefined,
  symName: string,
): number | undefined {
  return lookupCount(summary?.counts, symName);
}

const quoted = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ');

/**
 * Boundary notes for calls dropped at a competing-binding barrier, matched
 * against every name whose callers the query examined — the target alone for
 * `context()`, each expanded node for an upstream `impact()` walk. A drop at an
 * intermediate caller hides that caller's own callers just as surely as a drop
 * at the target hides the target's.
 *
 * Missing or invalid metadata is reported as unverified rather than read as
 * clean, and so is a receipt the analyzer marked incomplete.
 */
export function probeCompetingBindingBoundaries(
  value: unknown,
  names: Iterable<string>,
  traversalComplete = true,
): CompetingBindingBoundary {
  const queried = [...new Set(names)].filter((name) => name.length > 0);
  if (queried.length === 0) return { notes: [], competing: 0 };
  const summary = readCompetingBindingDropSummary(value);
  if (summary === undefined) {
    return {
      notes: [
        'Competing-binding drop coverage was not recorded or its metadata is invalid. ' +
          'Run analyze --force with the current analyzer before trusting zero callers; ' +
          'actual impact may be higher.',
      ],
      competing: 0,
    };
  }
  const matched: [string, number][] = [];
  for (const name of queried) {
    const sites = lookupCompetingBindingDropCount(summary, name);
    if (sites !== undefined) matched.push([name, sites]);
  }
  matched.sort(([a, aSites], [b, bSites]) => bSites - aSites || compareCodeUnits(a, b));
  // Per-name counts can share a site (an alias and its source name), so the
  // sum is capped by the number of distinct sites the run dropped.
  const competing = Math.min(
    matched.reduce((total, [, sites]) => total + sites, 0),
    summary.totalSites,
  );
  const notes: string[] = [];
  if (matched.length > 0) {
    const shown = matched.slice(0, MAX_NOTE_NAMES).map(([name]) => name);
    const more = matched.length - shown.length;
    const nameList = `${quoted(shown)}${more > 0 ? ` and ${more} more` : ''}`;
    const subject =
      matched.length === 1
        ? 'the name has competing bindings'
        : 'those names have competing bindings';
    notes.push(
      `${competing} call ${competing === 1 ? 'site' : 'sites'} invoking ${nameList} ${
        competing === 1 ? 'was' : 'were'
      } dropped because ${subject} (e.g. a try/except ` +
        `ImportError fallback), so no single target could be chosen. Those ` +
        `callers are absent from this result — actual impact may be higher.`,
    );
  }
  if (summary.omittedNames !== undefined && matched.length < queried.length) {
    notes.push(
      queried.length === 1
        ? `The competing-binding drop summary was truncated, so the dropped-call count ` +
            `for \`${queried[0]}\` cannot be determined. Actual impact may be higher.`
        : 'The competing-binding drop summary was truncated, so dropped-call counts for ' +
            'some names in this query cannot be determined. Actual impact may be higher.',
    );
  }
  if (!summary.complete) {
    notes.push(
      'Competing-binding drop coverage is partial: this run could not inspect its resolution ' +
        'outcomes, so absence from the summary does not establish that no call was dropped. ' +
        'Actual impact may be higher.',
    );
  }
  if (!traversalComplete && summary.totalSites > 0) {
    notes.push(
      'The impact traversal was incomplete, so competing-binding drops of names outside the ' +
        'examined frontier may also affect this result.',
    );
  }
  return { notes, competing };
}
