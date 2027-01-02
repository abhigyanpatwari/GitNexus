import path from 'node:path';
import type { TsPathMapping } from './tsconfig.js';
import { compare, dependencyRanges, setRangeInterval, type Version } from './version-range.js';

// Compiler-mode package lookup follows the same release as the conformance
// oracle. The exact-version fixture checks this choice on each compiler upgrade.
const compilerVersion: Version = [7, 1, 2];

function admitsCompiler(range: string, typescript = false) {
  let accepted = false;
  for (const part of range.split('||')) {
    if (typescript && !part.trim() && range.includes('||')) continue;
    const interval = setRangeInterval(part, typescript);
    if (!interval) return false;
    if (compare(interval.lo, compilerVersion) <= 0 && compare(compilerVersion, interval.hi) < 0)
      accepted = true;
  }
  return accepted;
}

export function declaredCompilerHost(manifest: Record<string, unknown>) {
  const versions = dependencyRanges(manifest, 'typescript');
  if (versions.length)
    return versions.every((range) => typeof range === 'string' && admitsCompiler(range));
}

// TypeScript's version keys reject npm's v prefix and separated operators.
function appliesToCompiler(range: string) {
  if (/~>|[=~^<>]\s/.test(range)) return false;
  return admitsCompiler(range, true);
}

function versionedPaths(mappings: object): readonly TsPathMapping[] {
  const paths: TsPathMapping[] = [];
  for (const [pattern, items] of Object.entries(mappings)) {
    if (!Array.isArray(items) || pattern.indexOf('*') !== pattern.lastIndexOf('*')) continue;
    const targets: string[] = [];
    for (const item of items) {
      if (typeof item !== 'string' || path.posix.isAbsolute(item)) continue;
      // A wildcard can span directories. Resolve ".." only after the
      // captured text and the containing directory are known.
      targets.push(item);
    }
    paths.push({ pattern, targets });
  }
  return paths;
}

/** Only the first matching compiler range participates. Keep unmatched maps
 * distinct from absence so a conflicting consumer pin cannot use the fallback. */
export function versionedTypes(value: unknown): { typesVersions?: readonly TsPathMapping[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  for (const [range, mappings] of Object.entries(value)) {
    if (!range) break;
    if (!appliesToCompiler(range)) continue;
    if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) break;
    return { typesVersions: versionedPaths(mappings) };
  }
  return { typesVersions: [] };
}
