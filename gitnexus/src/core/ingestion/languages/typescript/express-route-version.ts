import { compare, dependencyRanges, setRangeInterval, type Version } from './version-range.js';

const FOUR: Version = [4, 0, 0];
const FIVE: Version = [5, 0, 0];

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
  const versions = dependencyRanges(manifest, 'express');
  if (versions.length === 0) return undefined;
  return versions.every((v) => typeof v === 'string' && rangeIsExpressFour(v));
}

export function declaresExpressFour(manifest: Record<string, unknown>): boolean {
  return declaredExpressFour(manifest) === true;
}
