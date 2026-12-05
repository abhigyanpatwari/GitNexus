import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFixtureRepo } from '../../../helpers/resolution-graph.js';
import { loadRustCargoTargets } from '../../../../src/core/ingestion/languages/rust/cargo-targets.js';
import { rustRestrictionAdmits } from '../../../../src/core/ingestion/languages/rust/simple-hooks.js';

const files = {
  'Cargo.toml':
    '[package]\nname="device"\nversion="0.1.0"\nedition="2021"\n[lib]\npath="native/engine.rs"\n',
  'native/engine.rs': 'mod zone;',
  'native/zone/mod.rs': 'mod gate; mod audit;',
  'native/zone/gate.rs': 'pub(in crate::zone) fn sense() {}',
  'native/zone/audit.rs': '',
  'src/main.rs': 'mod build; mod peer; fn main() {}',
  'src/build.rs': 'mod child; fn ink() {}',
  'src/build/child.rs': '',
  'src/peer.rs': '',
};

describe('Cargo module ancestry for restricted items', () => {
  let repo: string;
  let config: unknown;
  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-rust-module-ancestry-'));
    writeFixtureRepo(repo, files);
    config = await loadRustCargoTargets(repo);
    expect(config).toBeDefined();
  });
  afterAll(async () => {
    if (repo) await fs.rm(repo, { recursive: true, force: true });
  });
  it.each([
    ['self', 'src/build.rs', 'src/build/child.rs', true],
    ['self', 'src/build.rs', 'src/peer.rs', false],
    ['crate::zone', 'native/zone/gate.rs', 'native/zone/audit.rs', true],
    ['crate::zone', 'native/zone/gate.rs', 'native/engine.rs', false],
    ['super', 'src/build.rs', 'native/engine.rs', false],
  ] as const)('%s in %s reaches %s: %s', (visibility, declaring, viewer, allowed) => {
    const workspace = {
      parsedFiles: [],
      resolutionConfig: config,
      allFilePaths: new Set(Object.keys(files)),
    };
    expect(rustRestrictionAdmits(visibility, declaring, viewer, workspace)).toBe(allowed);
  });
});
