import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRustCargoTargets } from '../../../src/core/ingestion/languages/rust/cargo-targets.js';
import { rustScopeResolver } from '../../../src/core/ingestion/languages/rust/scope-resolver.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import type { ParsedFile } from 'gitnexus-shared';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function ownersOf(
  root: string,
  manifests: Record<string, string>,
  sources: Record<string, string>,
): Promise<ParsedFile[]> {
  for (const [file, source] of Object.entries({ ...manifests, ...sources })) {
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
  return parsedFiles;
}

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

  // The owner is the type the receiver path resolves to, not any same-named
  // type that shares the impl's Cargo target.
  it('attaches impl methods to the type the receiver path resolves to', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-rust-owners-'));
    temporary.push(root);
    const parsedFiles = await ownersOf(
      root,
      {
        'Cargo.toml': '[workspace]\nmembers = ["app", "dep"]\nresolver = "2"\n',
        'app/Cargo.toml':
          '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\ndep = { path = "../dep" }\n',
        'dep/Cargo.toml': '[package]\nname = "dep"\nversion = "0.1.0"\nedition = "2021"\n',
      },
      {
        'dep/src/lib.rs': 'pub struct Thing;\n',
        'app/src/lib.rs':
          'pub mod describe; pub mod other; pub mod nested; pub mod models; pub mod local;\npub use std::time::Duration;\n',
        'app/src/describe.rs': 'pub trait Describe { fn describe(&self) -> u32; }\n',
        'app/src/other.rs': 'pub struct Thing;\n',
        'app/src/nested.rs': 'pub struct Duration;\n',
        'app/src/models/mod.rs': 'mod inner;\npub use self::inner::Model;\n',
        'app/src/models/inner.rs': 'pub struct Model;\npub struct Spare;\n',
        'app/src/local.rs': `use dep::Thing;
use crate::describe::Describe;
use crate::models::Model;
impl Describe for Thing { fn describe(&self) -> u32 { 1 } }
impl Describe for crate::Duration { fn describe(&self) -> u32 { 2 } }
impl Describe for Model { fn describe(&self) -> u32 { 3 } }
impl Describe for crate::models::Model { fn describe(&self) -> u32 { 4 } }
`,
      },
    );
    const typeId = (file: string, name: string) =>
      parsedFiles
        .find((parsed) => parsed.filePath === file)!
        .localDefs.find((def) => def.qualifiedName === name)?.nodeId;
    const ownerOf = (line: number) =>
      parsedFiles
        .find((parsed) => parsed.filePath === 'app/src/local.rs')!
        .localDefs.find((def) => def.type === 'Method' && def.nodeId.includes(`#${line}:`))
        ?.ownerId;

    expect(ownerOf(4)).toBeUndefined(); // dep::Thing, not app's other::Thing
    expect(ownerOf(5)).toBeUndefined(); // std's Duration re-exported, not nested::Duration
    expect(ownerOf(6)).toBe(typeId('app/src/models/inner.rs', 'Model'));
    expect(ownerOf(7)).toBe(typeId('app/src/models/inner.rs', 'Model'));
  });
});
