import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadCsharpResolutionConfig } from '../../../src/core/ingestion/languages/csharp/resolution-config.js';
import {
  loadRustManifestConfig,
  loadRustResolutionConfig,
} from '../../../src/core/ingestion/languages/rust/cargo-targets.js';

const missing = (name: string) => (): never => {
  throw new Error(`Cannot find module '${name}'`);
};
const broken = vi.hoisted(() => new Map<string, () => never>());
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (from: string | URL) => {
      const load = actual.createRequire(from);
      return Object.assign((id: string) => (broken.get(id) ?? (() => load(id)))(), load);
    },
  };
});

// A manifest that cannot be read only limits the configuration. A parser that cannot be loaded
// would do the same for every manifest, and the graph would lose calls without a word.
it.each([
  {
    parser: 'fast-xml-parser',
    manifest: 'App.csproj',
    text: '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    load: loadCsharpResolutionConfig,
  },
  {
    parser: 'smol-toml',
    manifest: 'Cargo.toml',
    text: '[package]\nname = "demo"\nversion = "0.1.0"\n',
    load: loadRustResolutionConfig,
  },
  {
    parser: 'smol-toml',
    manifest: 'Cargo.toml',
    text: '[package]\nname = "demo"\nversion = "0.1.0"\n',
    load: loadRustManifestConfig,
  },
])('reports a missing $parser from $load.name', async ({ parser, manifest, text, load }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-config-parser-'));
  try {
    await fs.writeFile(path.join(root, manifest), text);
    broken.set(parser, missing(parser));
    await expect(load(root)).rejects.toThrow(`Cannot find module '${parser}'`);
    broken.clear();
    await expect(load(root)).resolves.toBeDefined();
  } finally {
    broken.clear();
    await fs.rm(root, { recursive: true, force: true });
  }
});
