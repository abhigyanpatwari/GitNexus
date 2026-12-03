/**
 * Rust glob imports, re-exports and visibility, checked against rustc (#4391).
 *
 * Each fixture is a Cargo project built and run with rustc 1.100: its `main`
 * prints which item every call reaches, and the rows below assert the CALLS
 * and IMPORTS edges GitNexus persists for that same source, at both ends.
 * A NEGATIVE fixture does not compile; its comment names rustc's error. Calls
 * inside `println!`/`format!` are token trees GitNexus does not parse, so every
 * asserted call sits outside a macro.
 */
import { describe, it, expect } from 'vitest';
import { getRelationships, useFixture, type PipelineResult } from './helpers.js';

type Files = Record<string, string>;

const MODES = [
  ['with Cargo metadata', true],
  ['from the file layout alone', false],
] as const;

/** Without its manifests GitNexus reads the crate from the file layout alone. */
const inMode = (files: Files, withCargo: boolean): Files =>
  withCargo
    ? files
    : Object.fromEntries(Object.entries(files).filter(([file]) => !file.endsWith('Cargo.toml')));

const callsFrom = (result: PipelineResult, source: string): string[] =>
  getRelationships(result, 'CALLS')
    .filter((c) => c.source === source)
    .map((c) => `${c.sourceFilePath}:${c.source} -> ${c.targetFilePath}:${c.target}`)
    .sort();

const importsOf = (result: PipelineResult, file: string): string[] => [
  ...new Set(
    getRelationships(result, 'IMPORTS')
      .filter((r) => r.sourceFilePath === file)
      .map((r) => r.targetFilePath),
  ),
];

const G14: Files = {
  'Cargo.toml': `[package]
name = "g14"
version = "0.1.0"
edition = "2021"
`,
  'src/main.rs': `mod secret;
mod user;
fn main() { println!("{}", user::u()); }
`,
  'src/secret.rs': `#[allow(dead_code)]
fn helper() -> u32 { 1 }
`,
  'src/user.rs': `#[allow(unused_imports)]
use crate::secret::*;
pub fn u() -> &'static str { "user::u" }
`,
};

// C4: a glob that brings in no visible item still imports its module; rustc
// resolves `use crate::secret::*` (warning: unused import) and runs.
describe.each(MODES)('Rust glob of only invisible items (#4391) %s', (_label, withCargo) => {
  const result = useFixture('rust-invisible-glob', inMode(G14, withCargo));

  it('keeps the file-level import', () => {
    expect(importsOf(result(), 'src/user.rs')).toContain('src/secret.rs');
  });
});
