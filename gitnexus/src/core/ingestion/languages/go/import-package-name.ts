/**
 * Guess a qualifier from the goimports path conventions. Drop a version suffix
 * and a leading `go-`, then keep the initial Go identifier. Unlike goimports,
 * leave the guess empty if it starts with a digit. An explicit alias or a
 * readable package clause can still supply the binding.
 */
export function goImportPackageName(importPath: string): string {
  const segments = importPath.split('/').filter(Boolean);
  const leaf = segments.at(-1) ?? importPath;
  const base = /^v\d+$/.test(leaf) ? (segments.at(-2) ?? leaf) : leaf;
  const name = base.startsWith('go-') ? base.slice('go-'.length) : base;
  return /^[\p{L}_][\p{L}\p{Nd}_]*/u.exec(name)?.[0] ?? '';
}
