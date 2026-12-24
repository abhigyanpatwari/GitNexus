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
 * cause here. Unlike that summary, it also counts the drops outside test files
 * on their own, so a query that leaves test callers out (`impact()`'s default)
 * is not hedged by a call that only a test made.
 *
 * The summary is also a receipt. Every run writes one, including a complete
 * empty one, so a reader can tell "measured, nothing dropped" apart from an
 * index written before this summary existed, a run that did not inspect every
 * file that could drop a call, and metadata that does not validate. Only the
 * first reads as exact.
 */

import { compareCodeUnits } from '../../../lib/utils.js';
import { isTestFilePath } from '../utils/test-file-path.js';
import { rankAndCap, lookupCount } from './summary-maps.js';

import type { ResolutionOutcome } from './resolution-outcome.js';

/** Cap on distinct names persisted, matching the receiver summary's. Truncation
 *  is reported through `omittedNames`, never silent. */
export const MAX_COMPETING_BINDING_NAMES = 500;

/** Cap on persisted groups of names that share one dropped site. */
export const MAX_COMPETING_BINDING_SHARED_GROUPS = 500;

/** A site recorded under more names than this is not kept as a group. */
export const MAX_COMPETING_BINDING_GROUP_NAMES = 64;

/** Names quoted in one boundary note; the rest are counted, not listed. */
const MAX_NOTE_NAMES = 5;

/** Names that one dropped call site was recorded under, and how many sites
 *  share exactly that set — an aliased import's local spelling and its
 *  source name(s). Lets a query over several names count each site once. */
export interface CompetingBindingSharedSites {
  /** Two or more distinct names, in code-unit order. */
  readonly names: readonly string[];
  readonly sites: number;
}

/** Dropped-call counts over one set of call sites. */
export interface CompetingBindingDropCounts {
  /** Name → number of call sites dropped at a competing-binding barrier.
   *  Capped at `MAX_COMPETING_BINDING_NAMES` entries, highest count first. */
  readonly counts: Readonly<Record<string, number>>;
  /** Total dropped sites, including any beyond the cap. */
  readonly totalSites: number;
  /** Distinct names beyond the cap, omitted from `counts`. Absent when nothing
   *  was dropped from the map. */
  readonly omittedNames?: number;
  /** Sites recorded under several names, grouped by name set. Absent when
   *  every dropped site was recorded under one name. */
  readonly sharedSites?: readonly CompetingBindingSharedSites[];
  /** Name-set groups beyond the cap, omitted from `sharedSites`. */
  readonly omittedSharedGroups?: number;
}

/** Counts over every dropped site, plus the same counts without test files. */
export interface CompetingBindingDropSummary extends CompetingBindingDropCounts {
  readonly schemaVersion: 1;
  /** False when the run did not inspect every file that could drop a call
   *  (see `competingBindingCoverageComplete`), so an empty map does not
   *  establish that nothing was dropped. */
  readonly complete: boolean;
  /** The same counts over sites outside test files (`isTestFilePath`), for a
   *  query that leaves test callers out. */
  readonly excludingTests: CompetingBindingDropCounts;
}

export interface CompetingBindingBoundary {
  readonly notes: readonly string[];
  /** Dropped call sites matched by the queried names. */
  readonly competing: number;
}

/**
 * Names recorded at each call site the barrier dropped. One site can be
 * recorded under several names (an aliased import's local spelling and its
 * source name), so sites are keyed by position and each name counts a site once.
 */
function droppedCallNamesBySite(outcomes: readonly ResolutionOutcome[]): Map<string, Set<string>> {
  const namesBySite = new Map<string, Set<string>>();
  for (const outcome of outcomes) {
    if (
      outcome.kind !== 'suppressed' ||
      outcome.reason !== 'competing-binding-barrier' ||
      outcome.siteKind !== 'call' ||
      outcome.name.length === 0
    )
      continue;
    const { startLine, startCol, endLine, endCol } = outcome.range;
    const site = `${outcome.filePath}:${startLine}:${startCol}:${endLine}:${endCol}`;
    let names = namesBySite.get(site);
    if (names === undefined) {
      names = new Set();
      namesBySite.set(site, names);
    }
    names.add(outcome.name);
  }
  return namesBySite;
}

/**
 * Build the summary. A run with no drops still gets one — the complete empty
 * receipt — so its readers can certify the result as exact. Pass
 * `inputComplete: false` when the run did not inspect every file that could
 * drop a call; `competingBindingCoverageComplete` decides that.
 */
export function summarizeCompetingBindingDrops(
  outcomes: readonly ResolutionOutcome[],
  inputComplete = true,
): CompetingBindingDropSummary {
  return {
    schemaVersion: 1,
    complete: inputComplete,
    ...summarizeDroppedSites(outcomes),
    excludingTests: summarizeDroppedSites(
      outcomes.filter((outcome) => !isTestFilePath(outcome.filePath)),
    ),
  };
}

function summarizeDroppedSites(outcomes: readonly ResolutionOutcome[]): CompetingBindingDropCounts {
  const namesBySite = droppedCallNamesBySite(outcomes);
  const counts = new Map<string, number>();
  const groups = new Map<string, number>();
  // Distinct name sets too large to keep; several sites sharing one count once.
  const oversizedGroups = new Set<string>();
  for (const names of namesBySite.values()) {
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (names.size < 2) continue;
    const key = JSON.stringify([...names].sort(compareCodeUnits));
    if (names.size > MAX_COMPETING_BINDING_GROUP_NAMES) oversizedGroups.add(key);
    else groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const { kept, omitted: omittedNames } = rankAndCap(counts, MAX_COMPETING_BINDING_NAMES);
  const { kept: keptGroups, omitted: cappedGroups } = rankAndCap(
    groups,
    MAX_COMPETING_BINDING_SHARED_GROUPS,
  );
  const omittedSharedGroups = cappedGroups + oversizedGroups.size;
  return {
    counts: Object.fromEntries(kept),
    totalSites: namesBySite.size,
    ...(omittedNames > 0 ? { omittedNames } : {}),
    ...(keptGroups.length > 0
      ? {
          sharedSites: keptGroups.map(([key, sites]) => ({
            names: JSON.parse(key) as string[],
            sites,
          })),
        }
      : {}),
    ...(omittedSharedGroups > 0 ? { omittedSharedGroups } : {}),
  };
}

/**
 * Whether a run's resolution outcomes cover every file that could have
 * produced a competing-binding drop, so an empty summary means "nothing was
 * dropped" rather than "nothing was inspected".
 *
 * Resolution outcomes are always present on a pipeline result, even when the
 * scope phase did not run, so their presence alone proves nothing. The phase
 * skips a language only when it has no parsed files; files whose grammar was
 * unavailable are counted in `unavailableScopeLanguageFiles`. When that count
 * is zero, a phase that did not run had nothing to inspect, and an empty
 * summary is true. A file whose scope extraction failed was omitted from
 * resolution too, so any such failure also leaves coverage partial.
 */
export function competingBindingCoverageComplete(run: {
  readonly resolutionOutcomes?: readonly unknown[];
  readonly unavailableScopeLanguageFiles: number;
  readonly scopeExtractionFailures: readonly string[];
}): boolean {
  return (
    run.resolutionOutcomes !== undefined &&
    run.unavailableScopeLanguageFiles === 0 &&
    run.scopeExtractionFailures.length === 0
  );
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
  if (!record(value) || value.schemaVersion !== 1 || typeof value.complete !== 'boolean') {
    return undefined;
  }
  const all = readDropCounts(value);
  const excludingTests = readDropCounts(value.excludingTests);
  if (
    all === undefined ||
    excludingTests === undefined ||
    excludingTests.totalSites > all.totalSites
  ) {
    return undefined;
  }
  return { schemaVersion: 1, complete: value.complete, ...all, excludingTests };
}

/** One view's counts, or `undefined` when any part is malformed. */
function readDropCounts(value: unknown): CompetingBindingDropCounts | undefined {
  if (!record(value) || !count(value.totalSites) || !record(value.counts)) return undefined;
  const omittedNames = readOptionalPositive(value.omittedNames);
  if (omittedNames === null) return undefined;
  if (!validCounts(value.counts, value.totalSites, omittedNames)) return undefined;
  const sharedSites = readSharedSites(value.sharedSites, value.totalSites);
  if (sharedSites === null) return undefined;
  const omittedSharedGroups = readOptionalPositive(value.omittedSharedGroups);
  if (omittedSharedGroups === null) return undefined;
  return {
    counts: value.counts as Readonly<Record<string, number>>,
    totalSites: value.totalSites,
    ...(omittedNames !== undefined ? { omittedNames } : {}),
    ...(sharedSites !== undefined ? { sharedSites } : {}),
    ...(omittedSharedGroups !== undefined ? { omittedSharedGroups } : {}),
  };
}

/** `undefined` when absent, `null` when present but not a positive integer. */
function readOptionalPositive(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return count(value) && value > 0 ? value : null;
}

/**
 * Per-name counts agree with the cap and the site total: each name stands for
 * at least one site and at most every site (a name counts a site once), and
 * any recorded name, or an omitted one, implies at least one site.
 */
function validCounts(
  counts: Record<string, unknown>,
  totalSites: number,
  omittedNames: number | undefined,
): boolean {
  const names = Object.keys(counts);
  if (names.length > MAX_COMPETING_BINDING_NAMES) return false;
  if (omittedNames !== undefined && names.length !== MAX_COMPETING_BINDING_NAMES) return false;
  const inRange = (name: string): boolean => {
    const sites = counts[name];
    return name.length > 0 && count(sites) && sites > 0 && sites <= totalSites;
  };
  if (!names.every(inRange)) return false;
  return (names.length > 0 || omittedNames !== undefined) === totalSites > 0;
}

/** `undefined` when absent, `null` when present but malformed. */
function readSharedSites(
  value: unknown,
  totalSites: number,
): CompetingBindingSharedSites[] | undefined | null {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_COMPETING_BINDING_SHARED_GROUPS
  ) {
    return null;
  }
  const seen = new Set<string>();
  const groups: CompetingBindingSharedSites[] = [];
  let sharedTotal = 0;
  for (const group of value) {
    if (!record(group) || !count(group.sites) || group.sites === 0) return null;
    const names = group.names;
    if (
      !Array.isArray(names) ||
      names.length < 2 ||
      names.length > MAX_COMPETING_BINDING_GROUP_NAMES ||
      !names.every((name) => typeof name === 'string' && name.length > 0)
    ) {
      return null;
    }
    const sorted = [...(names as string[])].sort(compareCodeUnits);
    if (new Set(sorted).size !== sorted.length || sorted.some((name, i) => name !== names[i])) {
      return null;
    }
    const key = JSON.stringify(sorted);
    if (seen.has(key)) return null;
    seen.add(key);
    sharedTotal += group.sites;
    groups.push({ names: sorted, sites: group.sites });
  }
  return sharedTotal <= totalSites ? groups : null;
}

/** Prototype-safe dropped-call count for a name; see `lookupCount`. */
export function lookupCompetingBindingDropCount(
  summary: CompetingBindingDropCounts | undefined,
  symName: string,
): number | undefined {
  return lookupCount(summary?.counts, symName);
}

/**
 * Distinct dropped sites behind the matched names. A site recorded under k
 * matched names appears in k per-name counts, so each shared group takes back
 * the k - 1 extra copies. If some groups were not persisted, the overlap is
 * not fully known; the largest single-name count is then the figure that
 * cannot overstate.
 */
function distinctMatchedSites(
  summary: CompetingBindingDropCounts,
  matched: readonly (readonly [string, number])[],
): number {
  if (matched.length === 0) return 0;
  if (matched.length === 1) return matched[0][1];
  if (summary.omittedSharedGroups !== undefined) return matched[0][1];
  const matchedNames = new Set(matched.map(([name]) => name));
  let sites = matched.reduce((total, [, count]) => total + count, 0);
  for (const group of summary.sharedSites ?? []) {
    const shared = group.names.filter((name) => matchedNames.has(name)).length;
    if (shared > 1) sites -= (shared - 1) * group.sites;
  }
  return Math.max(matched[0][1], Math.min(sites, summary.totalSites));
}

const quoted = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ');

function droppedSitesNote(
  matched: readonly (readonly [string, number])[],
  competing: number,
): string {
  const shown = matched.slice(0, MAX_NOTE_NAMES).map(([name]) => name);
  const more = matched.length - shown.length;
  const suffix = more > 0 ? ` and ${more} more` : '';
  const nameList = quoted(shown) + suffix;
  const sites = competing === 1 ? 'site' : 'sites';
  const verb = competing === 1 ? 'was' : 'were';
  const subject =
    matched.length === 1
      ? 'the name has competing bindings'
      : 'those names have competing bindings';
  return (
    `${competing} call ${sites} invoking ${nameList} ${verb} dropped because ${subject} ` +
    `(e.g. a try/except ImportError fallback), so no single target could be chosen. Those ` +
    `callers are absent from this result — actual impact may be higher.`
  );
}

function truncationNote(queried: readonly string[]): string {
  return queried.length === 1
    ? `The competing-binding drop summary was truncated, so the dropped-call count ` +
        `for \`${queried[0]}\` cannot be determined. Actual impact may be higher.`
    : 'The competing-binding drop summary was truncated, so dropped-call counts for ' +
        'some names in this query cannot be determined. Actual impact may be higher.';
}

/**
 * Boundary notes for calls dropped at a competing-binding barrier, matched
 * against every name whose callers the query examined — the target alone for
 * `context()`, each expanded node for an upstream `impact()` walk. A drop at an
 * intermediate caller hides that caller's own callers just as surely as a drop
 * at the target hides the target's.
 *
 * Missing or invalid metadata is reported as unverified rather than read as
 * clean, and so is a receipt the analyzer marked incomplete.
 *
 * `includeTests: false` reads only drops outside test files, for a query that
 * leaves test callers out. `traversalComplete: false` warns that names beyond
 * the examined frontier went unchecked.
 */
export function probeCompetingBindingBoundaries(
  value: unknown,
  names: Iterable<string>,
  options: { readonly traversalComplete?: boolean; readonly includeTests?: boolean } = {},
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
  const view: CompetingBindingDropCounts =
    options.includeTests === false ? summary.excludingTests : summary;
  const matched: [string, number][] = [];
  for (const name of queried) {
    const sites = lookupCompetingBindingDropCount(view, name);
    if (sites !== undefined) matched.push([name, sites]);
  }
  matched.sort(([a, aSites], [b, bSites]) => bSites - aSites || compareCodeUnits(a, b));
  const competing = distinctMatchedSites(view, matched);
  const notes: string[] = [];
  if (matched.length > 0) notes.push(droppedSitesNote(matched, competing));
  if (view.omittedNames !== undefined && matched.length < queried.length) {
    notes.push(truncationNote(queried));
  }
  if (!summary.complete) {
    notes.push(
      'Competing-binding drop coverage is partial: this run did not inspect every file that ' +
        'could drop a call (resolution outcomes were unavailable, or files were skipped or ' +
        'failed scope extraction), so absence from the summary does not establish that no ' +
        'call was dropped. Actual impact may be higher.',
    );
  }
  if (options.traversalComplete === false && view.totalSites > 0) {
    notes.push(
      'The impact traversal was incomplete, so competing-binding drops of names outside the ' +
        'examined frontier may also affect this result.',
    );
  }
  return { notes, competing };
}
