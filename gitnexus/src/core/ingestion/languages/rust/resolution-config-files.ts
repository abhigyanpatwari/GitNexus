/**
 * Cargo manifests: `cargo-targets.ts` maps crate names to library roots from every Cargo.toml
 * outside `.git/`, `node_modules/`, `.gitnexus/` and Cargo's `target/` build output. The scanner
 * skips those folders by default, so matching the name is enough.
 */
export function isRustResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return name === 'Cargo.toml';
}
