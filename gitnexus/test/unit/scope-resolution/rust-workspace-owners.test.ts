import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRustCargoTargets } from '../../../src/core/ingestion/languages/rust/cargo-targets.js';
import { rustScopeResolver } from '../../../src/core/ingestion/languages/rust/scope-resolver.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Rust workspace impl owners', () => {
  // A trait impl may target a foreign type; a local homonym must not collect
  // its methods. Paths through `crate::` or an in-workspace `use` still do.
  it('attaches impl methods only to types the receiver path can name', async () => {
    const sources = {
      'src/lib.rs': 'pub mod clock; pub mod describe; pub mod foreign;',
      'src/clock.rs':
        'pub struct Duration; pub struct PathBuf; pub struct Gadget; pub struct Local;',
      'src/describe.rs': 'pub trait Describe { fn describe(&self) -> u32; }',
      'src/foreign.rs': `use std::time::Duration;
use crate::clock;
use crate::describe::Describe;
impl Describe for Duration { fn describe(&self) -> u32 { 1 } }
impl Describe for std::path::PathBuf { fn describe(&self) -> u32 { 2 } }
impl Describe for crate::clock::Gadget { fn describe(&self) -> u32 { 3 } }
impl Describe for clock::Local { fn describe(&self) -> u32 { 4 } }
`,
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-rust-owners-'));
    temporary.push(root);
    for (const [file, source] of Object.entries({
      'Cargo.toml': '[package]\nname = "owners"\nversion = "0.1.0"\nedition = "2021"\n',
      ...sources,
    })) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), source);
    }
    const resolutionConfig = await loadRustCargoTargets(root);
    const parsedFiles = Object.entries(sources).map(([file, source]) => {
      const parsed = extractParsedFile(rustScopeResolver.languageProvider, source, file);
      if (parsed === undefined) throw new Error(`Failed to parse ${file}`);
      rustScopeResolver.populateOwners?.(parsed);
      return parsed;
    });
    rustScopeResolver.populateWorkspaceOwners?.(parsedFiles, { resolutionConfig });

    const clock = parsedFiles.find((file) => file.filePath === 'src/clock.rs')!;
    const typeId = (name: string) =>
      clock.localDefs.find((def) => def.qualifiedName === name)?.nodeId;
    // The impl on source line `line` of foreign.rs.
    const ownerOf = (line: number) =>
      parsedFiles
        .find((file) => file.filePath === 'src/foreign.rs')!
        .localDefs.find((def) => def.type === 'Method' && def.nodeId.includes(`#${line}:`))
        ?.ownerId;

    expect(ownerOf(4)).toBeUndefined(); // Duration from `use std::time::Duration`
    expect(ownerOf(5)).toBeUndefined(); // std::path::PathBuf
    expect(ownerOf(6)).toBe(typeId('Gadget'));
    expect(ownerOf(7)).toBe(typeId('Local'));
  });
});
