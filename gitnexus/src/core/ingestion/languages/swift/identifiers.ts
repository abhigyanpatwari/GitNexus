/** Semantic identifier spelling; source graph names and ranges remain unchanged. */
export const canonicalName = (name: string): string =>
  name.startsWith('`') && name.endsWith('`') ? name.slice(1, -1) : name;

/**
 * One Swift type identifier as a regular-expression source, for patterns built
 * with the `u` flag. Swift identifiers may use Unicode letters (`Café`,
 * `Größe`), which ASCII classes such as `[A-Za-z_]\w*` truncate or reject.
 */
export const SWIFT_TYPE_IDENT = String.raw`[\p{ID_Start}_][\p{ID_Continue}]*`;

/**
 * UpperCamelCase by its first character, the Swift convention for type names
 * (`LogA`, `Café`); function and value names are lowerCamelCase. A call to such
 * a name is read as an initializer call.
 */
export function startsUppercase(name: string): boolean {
  const [first] = canonicalName(name);
  if (!first) return false;
  return first === first.toUpperCase() && first !== first.toLowerCase();
}
