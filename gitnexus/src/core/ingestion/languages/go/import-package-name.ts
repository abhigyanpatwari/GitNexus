/**
 * Conventional package qualifier, as goimports assumes it (`ImportPathToAssumedName`):
 * semantic-version elements name modules, not packages, a `go-` prefix is dropped, and
 * the name stops at the first character an identifier cannot hold, so `nats.go`,
 * `go-sqlite3` and `yaml.v3` are referred to as `nats`, `sqlite3` and `yaml`.
 */
export function goImportPackageName(importPath: string): string {
  const segments = importPath.split('/').filter(Boolean);
  const leaf = segments.at(-1) ?? importPath;
  const base = /^v\d+$/.test(leaf) && segments.length > 1 ? segments[segments.length - 2] : leaf;
  const name = base.startsWith('go-') ? base.slice('go-'.length) : base;
  const end = name.search(/[^\p{L}\p{Nd}_]/u);
  return end === -1 ? name : name.slice(0, end);
}
