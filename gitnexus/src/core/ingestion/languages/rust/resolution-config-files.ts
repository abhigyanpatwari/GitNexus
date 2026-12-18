/** Every Cargo.toml: `cargo-targets.ts` reads each one to map crate names to library roots. */
export function isRustResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return name === 'Cargo.toml';
}
