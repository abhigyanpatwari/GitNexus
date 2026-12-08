import type { NodeWorkspacePackages } from './workspace-packages.js';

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

const PARTIAL = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;
const COMPARATOR = /^(<=|>=|<|>|=|~>?|\^)?(.*)$/;

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * The leading numeric parts of a partial version: `4` -> [4], `4.x` -> [4], `*` -> [].
 * A prerelease or build tag, a dist-tag, a URL or any other spelling is `null` (not understood).
 */
function parsePartial(text: string): number[] | null {
  const match = PARTIAL.exec(text.trim() || '*');
  if (!match) return null;
  const parts: number[] = [];
  for (const part of match.slice(1)) {
    if (part === undefined || !/^\d/.test(part)) break;
    parts.push(Number(part));
  }
  return parts;
}

const fill = (p: number[]): Version => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];

/** The first version after everything the partial names: `4` -> 5.0.0, `4.1` -> 4.2.0, `4.1.2` -> 4.1.3. */
function after(p: number[]): Version {
  const [major, minor, patch] = fill(p);
  if (p.length === 0) return UNBOUNDED;
  if (p.length === 1) return [major + 1, 0, 0];
  return p.length === 2 ? [major, minor + 1, 0] : [major, minor, patch + 1];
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
      // Only the major matters below: a caret on 0.y.z stays in major 0, below `FOUR`.
      return { lo: fill(p), hi: p.length === 0 ? UNBOUNDED : [p[0] + 1, 0, 0] };
    case '~':
    case '~>':
      return { lo: fill(p), hi: p.length >= 2 ? [p[0], p[1] + 1, 0] : after(p) };
    default:
      return { lo: fill(p), hi: after(p) };
  }
}

/** One space-separated comparator set (`>=4.0.0 <5`, `4.0 - 4.9`, `^4.17`), or `null` when not understood. */
function setInterval(set: string): Interval | null {
  const tokens = set
    .trim()
    .replace(/([<>=~^]+)\s+/g, '$1')
    .split(/\s+/);
  const comparators =
    tokens.length === 3 && tokens[1] === '-' ? [`>=${tokens[0]}`, `<=${tokens[2]}`] : tokens;
  let range: Interval = { lo: ZERO, hi: UNBOUNDED };
  for (const comparator of comparators) {
    const [, op = '', version = ''] = COMPARATOR.exec(comparator) ?? [];
    const parts = op && !version.trim() ? null : parsePartial(version);
    if (!parts) return null;
    const next = comparatorInterval(op, parts);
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
    const interval = setInterval(set);
    if (!interval) return false;
    if (compare(interval.lo, interval.hi) >= 0) continue; // admits nothing
    if (compare(interval.lo, FOUR) < 0 || compare(interval.hi, FIVE) > 0) return false;
    admitsFour = true;
  }
  return admitsFour;
}

export function declaresExpressFour(manifest: Record<string, unknown>): boolean {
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
  return (
    versions.length > 0 && versions.every((v) => typeof v === 'string' && rangeIsExpressFour(v))
  );
}

/** The package of the factory import owns the router, including when a client re-exports it. */
export function importsExpressFour(file: string, resolutionConfig: unknown): boolean {
  const config = resolutionConfig as { nodeWorkspacePackages?: NodeWorkspacePackages } | undefined;
  const packages = config?.nodeWorkspacePackages;
  if (!packages?.expressFourDirs) return false;
  let dir = file;
  for (;;) {
    const slash = dir.lastIndexOf('/');
    dir = slash < 0 ? '' : dir.slice(0, slash);
    if (!dir || packages.packageModules?.has(dir)) return packages.expressFourDirs.has(dir);
  }
}
