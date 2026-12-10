type Version = readonly [number, number, number];
/** The versions `[lo, hi)`. */
interface Interval {
  readonly lo: Version;
  readonly hi: Version;
}

const ZERO: Version = [0, 0, 0];
const FOUR: Version = [4, 0, 0];
const FIVE: Version = [5, 0, 0];
const UNBOUNDED: Version = [Infinity, 0, 0];

// One component: a number without a leading zero (npm refuses `04`), or a wildcard.
const PART = String.raw`(0|[1-9]\d*|[xX*])`;
const PARTIAL = new RegExp(String.raw`^[v=]*${PART}(?:\.${PART})?(?:\.${PART})?$`);
const BUILD = /\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*/g;
const COMPARATOR = /^(<=|>=|<|>|=|~>?|\^)?(.*)$/;
// A complete version that npm does not rewrite keeps its written text, and a comparator takes at
// most one `v` before it (`vv4.17.1`, `v=4.17.1` and `==4.17.1` are no range).
const ONE_PREFIX = /^v?\d/;

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * The leading numeric parts of a partial version: `4` -> [4], `4.x` -> [4], `*` -> [].
 * A prerelease tag, a dist-tag, a URL or any other spelling is `null` (not understood).
 * So is a number after a wildcard (`4.x.1`), which npm refuses, unless `ignoresAfterWildcard`:
 * under `^` and `~` and in a hyphen range npm drops everything after the wildcard instead.
 * npm skips `v` and `=` before the version and drops build metadata (`+build`).
 * A written numeric part above `Number.MAX_SAFE_INTEGER` is refused: npm has no such version.
 * A part AT the limit is a version for npm (`4.9007199254740991.0`); whether a comparator that
 * writes it is a range depends on the bound npm derives from it, see `representable`.
 */
function parsePartial(text: string, ignoresAfterWildcard: boolean): number[] | null {
  const match = PARTIAL.exec((text.trim() || '*').replace(BUILD, ''));
  if (!match) return null;
  const written = match.slice(1).filter((part) => part !== undefined);
  const isNumber = (part: string) => /^\d/.test(part);
  const wildcard = written.findIndex((part) => !isNumber(part));
  if (wildcard >= 0 && !ignoresAfterWildcard && written.slice(wildcard).some(isNumber)) return null;
  // What follows a wildcard under `^`, `~` or in a hyphen range is dropped unread, whatever its size.
  const kept = (wildcard < 0 ? written : written.slice(0, wildcard)).map(Number);
  return kept.some((part) => part > Number.MAX_SAFE_INTEGER) ? null : kept;
}

const fill = (p: number[]): Version => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];

/**
 * The first version after everything the partial names: `4` -> 5.0.0, `4.1` -> 4.2.0, `4.1.2` -> 4.1.3.
 * A part just below the safe-integer limit may become the limit itself, which npm accepts as a
 * version: `>4.9007199254740990 <5` admits `4.9007199254740991.0` (semver 7.8.5 `satisfies`).
 * After a complete version this is only the module's exclusive bound, so it carries at the limit:
 * nothing lies between `4.9007199254740991.9007199254740991` and `5.0.0`.
 */
function after(p: number[]): Version {
  const [major, minor, patch] = fill(p);
  if (p.length === 0) return UNBOUNDED;
  if (p.length === 1) return [major + 1, 0, 0];
  if (p.length === 2) return [major, minor + 1, 0];
  if (patch < Number.MAX_SAFE_INTEGER) return [major, minor, patch + 1];
  return minor < Number.MAX_SAFE_INTEGER ? [major, minor + 1, 0] : [major + 1, 0, 0];
}

/**
 * Whether npm can write the bound. It derives a bound from a partial by raising the major or the
 * minor (`4.1` is `<4.2.0-0`, `>4.1` is `>=4.2.0`, `~4.1.2` is `<4.2.0-0`), and a version whose
 * major or minor is above the safe-integer limit does not exist: `validRange('4.9007199254740991')`
 * and `validRange('>4.9007199254740991 <5')` are null, while `>=4.9007199254740991 <5`,
 * `^4.9007199254740991` and `=4.9007199254740991.0` raise nothing at the limit and are ranges.
 */
function representable(bound: Version): boolean {
  if (bound === UNBOUNDED) return true;
  return bound[0] <= Number.MAX_SAFE_INTEGER && bound[1] <= Number.MAX_SAFE_INTEGER;
}

/**
 * Where a caret range ends: its leftmost part that is not zero may not change. `^1.2.3` ends
 * before 2.0.0, `^0.2.3` before 0.3.0, `^0.0.3` before 0.0.4; a partial ends where its last
 * written part would change (`^0.0` before 0.1.0, `^0` before 1.0.0).
 */
function caretEnd(p: number[]): Version {
  if (p.length === 0) return UNBOUNDED;
  const [major, minor, patch] = fill(p);
  if (major > 0 || p.length === 1) return [major + 1, 0, 0];
  if (minor > 0 || p.length === 2) return [0, minor + 1, 0];
  return [0, 0, patch + 1];
}

function comparatorInterval(op: string, p: number[]): Interval {
  switch (op) {
    case '>':
      return { lo: after(p), hi: UNBOUNDED };
    case '>=':
      return { lo: fill(p), hi: UNBOUNDED };
    case '<':
      return { lo: ZERO, hi: fill(p) };
    case '<=':
      return { lo: ZERO, hi: after(p) };
    case '^':
      return { lo: fill(p), hi: caretEnd(p) };
    case '~':
    case '~>':
      return { lo: fill(p), hi: p.length >= 2 ? [p[0], p[1] + 1, 0] : after(p) };
    default:
      return { lo: fill(p), hi: after(p) };
  }
}

/** The versions one comparator (`>=4.0.0`, `^4.17`, `4.x`) admits, or `null` when npm has no such range. */
function comparatorRange(comparator: string, hyphen: boolean): Interval | null {
  const [, op = '', version = ''] = COMPARATOR.exec(comparator) ?? [];
  const rewritten = /^[~^]/.test(op);
  const parts = op && !version.trim() ? null : parsePartial(version, hyphen || rewritten);
  if (!parts || (parts.length === 3 && !rewritten && !ONE_PREFIX.test(version.trim()))) return null;
  const interval = comparatorInterval(op, parts);
  return representable(interval.lo) && representable(interval.hi) ? interval : null;
}

/** One space-separated comparator set (`>=4.0.0 <5`, `4.0 - 4.9`, `^4.17`), or `null` when not understood. */
function setRangeInterval(set: string): Interval | null {
  const tokens = set
    .trim()
    // Whitespace goes only between one whole operator and the version after it: `>= 4` is `>=4`,
    // `> = 4` stays two tokens and is refused, as npm refuses it. After a caret or tilde npm
    // drops the whitespace whatever follows (`^ =4` is `^=4`).
    .replace(/(?<![v=<>])(<=|>=|[<>=])\s+(?=[v=]*[\dxX*])/g, '$1')
    .replace(/(~>|[~^])\s+/g, '$1')
    .split(/\s+/);
  const hyphen = tokens.length === 3 && tokens[1] === '-';
  const comparators = hyphen ? [`>=${tokens[0]}`, `<=${tokens[2]}`] : tokens;
  let range: Interval = { lo: ZERO, hi: UNBOUNDED };
  for (const comparator of comparators) {
    const next = comparatorRange(comparator, hyphen);
    if (!next) return null;
    range = {
      lo: compare(next.lo, range.lo) > 0 ? next.lo : range.lo,
      hi: compare(next.hi, range.hi) < 0 ? next.hi : range.hi,
    };
  }
  return range;
}

/**
 * Whether an npm version range admits Express 4 and nothing else: it admits at least one version,
 * and every version it admits lies in `[4.0.0, 5.0.0)`. `^4.1`, `~4.18`, `4.x`, `4.17.1`,
 * `>=4.0.0 <5` and `4.0.0 - 4.9.9` qualify; `>=4`, `*`, `4 || 5`, `latest` and prerelease
 * bounds (`<5.0.0-0`, whose edge depends on prerelease ordering) do not.
 */
export function rangeIsExpressFour(range: string): boolean {
  let admitsFour = false;
  for (const set of range.split('||')) {
    const interval = setRangeInterval(set);
    if (!interval) return false;
    if (compare(interval.lo, interval.hi) >= 0) continue; // admits nothing
    if (compare(interval.lo, FOUR) < 0 || compare(interval.hi, FIVE) > 0) return false;
    admitsFour = true;
  }
  return admitsFour;
}

/**
 * What a manifest says about Express: `undefined` when it declares none, `true` when every
 * declaration admits Express 4 only, `false` otherwise (Express 5, a mixed or unreadable range).
 */
export function declaredExpressFour(manifest: Record<string, unknown>): boolean | undefined {
  const versions: unknown[] = [];
  for (const section of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const deps = manifest[section];
    if (deps && typeof deps === 'object' && 'express' in deps) versions.push(deps.express);
  }
  if (versions.length === 0) return undefined;
  return versions.every((v) => typeof v === 'string' && rangeIsExpressFour(v));
}

export function declaresExpressFour(manifest: Record<string, unknown>): boolean {
  return declaredExpressFour(manifest) === true;
}
