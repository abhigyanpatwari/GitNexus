/**
 * Integration test: TypeScript <-> JavaScript cross-language imports produce
 * IMPORTS and CALLS edges (#4252).
 *
 * Verifies the full pipeline: the scope-resolution phase partitions files by
 * language, so without the JS-family `collectScopeContextPaths` closure a
 * `.ts` file importing a `.js` module (or vice versa) never resolves — the
 * sibling file is not in the pass's file universe. Mixed TS/JS codebases
 * (`allowJs`, gradual JS -> TS migrations) hit this on every cross-language
 * import.
 *
 * Re-export barrels (#4252 review): a caller that reaches the implementation
 * through a barrel in the sibling language needs the closure to trace
 * TRANSITIVELY through the barrel — the barrel's own re-export target must
 * land in the pass's file universe too. That trace only works when the
 * barrel's ParsedFile (or its source, for fallback extraction) is available
 * to the hook: with a disk-backed parsed-file store the barrel has not been
 * loaded yet when the hook runs, and in the resident case the TypeScript
 * pass evicts its context before the JavaScript pass runs, so a JS caller
 * through a TS barrel loses the edge even with resident files. Both
 * directions are covered here, in resident mode and in both scope-index
 * modes over a disk-backed parsed-file store.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import { getRelationships, runPipelineFromRepo, type PipelineResult } from './helpers.js';

function writeFixtureRepo(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
}

const FIXTURE_FILES: Record<string, string> = {
  'jslib/a.js': `
export function fromJs() { return 1; }
export const jsUtils = { fromJs };
`,
  // Barrel-only implementation files: nothing imports these directly, so the
  // ONLY way they enter a pass's file universe is the closure tracing
  // through the barrel that re-exports them. Sharing the direct-import
  // targets (a.js / b.ts) with the barrel cases would mask the gap, since a
  // direct import pulls the target into the pass on its own.
  'jslib/barrel-impl.js': `
export function fromJsBarrel() { return 11; }
`,
  'jslib/barrel.js': `
export { fromJsBarrel } from './barrel-impl';
`,
  'jslib/nested-barrel.js': `
export { fromJsBarrel } from './barrel';
`,
  'tslib/b.ts': `
export function fromTs(): number { return 2; }
`,
  'tslib/barrel-impl.ts': `
export function fromTsBarrel(): number { return 12; }
`,
  'tslib/barrel.ts': `
export { fromTsBarrel } from './barrel-impl';
`,
  'app/t.ts': `
import { fromJs } from '../jslib/a';
export function tDirect(): number { return fromJs(); }
`,
  'app/j.js': `
import { fromTs } from '../tslib/b';
export function jDirect() { return fromTs(); }
`,
  'app/jj.js': `
import { fromJs } from '../jslib/a';
export function jjDirect() { return fromJs(); }
`,
  'app/tagg.ts': `
import { jsUtils } from '../jslib/a';
export function tAgg(): number { return jsUtils.fromJs(); }
`,
  'app/tb.ts': `
import { fromJsBarrel } from '../jslib/barrel';
export function tBarrel(): number { return fromJsBarrel(); }
`,
  'app/tn.ts': `
import { fromJsBarrel } from '../jslib/nested-barrel';
export function tNested(): number { return fromJsBarrel(); }
`,
  'app/jb.js': `
import { fromTsBarrel } from '../tslib/barrel';
export function jBarrel() { return fromTsBarrel(); }
`,
};

type Mode = 'resident' | 'disk-memory' | 'disk-disk';

describe('TypeScript <-> JavaScript cross-language imports', () => {
  const results = new Map<Mode, PipelineResult>();
  const tmpDirs: string[] = [];

  beforeAll(async () => {
    const previousDiskScopeIndex = process.env.GITNEXUS_DISK_SCOPE_INDEX;
    try {
      const modes: Array<{ mode: Mode; diskStore: boolean; diskScopeIndex?: string }> = [
        { mode: 'resident', diskStore: false },
        { mode: 'disk-memory', diskStore: true, diskScopeIndex: '0' },
        { mode: 'disk-disk', diskStore: true, diskScopeIndex: '1' },
      ];
      for (const { mode, diskStore, diskScopeIndex } of modes) {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-js-xlang-'));
        tmpDirs.push(repoDir);
        writeFixtureRepo(repoDir, FIXTURE_FILES);
        let storeDir: string | undefined;
        if (diskStore) {
          storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-js-xlang-store-'));
          tmpDirs.push(storeDir);
        }
        if (diskScopeIndex === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
        else process.env.GITNEXUS_DISK_SCOPE_INDEX = diskScopeIndex;
        results.set(
          mode,
          await runPipelineFromRepo(
            repoDir,
            () => {},
            storeDir === undefined ? undefined : { parsedFileStorePath: storeDir },
          ),
        );
      }
    } finally {
      if (previousDiskScopeIndex === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
      else process.env.GITNEXUS_DISK_SCOPE_INDEX = previousDiskScopeIndex;
    }
  }, 300000);

  afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  describe.each(['resident', 'disk-memory', 'disk-disk'] as const)('mode: %s', (mode) => {
    const getResult = (): PipelineResult => {
      const result = results.get(mode);
      if (result === undefined) throw new Error(`no pipeline result for mode ${mode}`);
      return result;
    };

    it('emits CALLS edges across the TS/JS boundary in both directions', () => {
      const calls = getRelationships(getResult(), 'CALLS');
      const has = (source: string, target: string) =>
        calls.some((c) => c.source === source && c.target === target);
      expect(has('tDirect', 'fromJs')).toBe(true);
      expect(has('jDirect', 'fromTs')).toBe(true);
      expect(has('jjDirect', 'fromJs')).toBe(true);
    });

    it('emits CALLS edge for the aggregated-object call across the boundary', () => {
      const calls = getRelationships(getResult(), 'CALLS');
      expect(calls.some((c) => c.source === 'tAgg' && c.target === 'fromJs')).toBe(true);
    });

    it('emits IMPORTS edges across the TS/JS boundary in both directions', () => {
      const imports = getRelationships(getResult(), 'IMPORTS');
      const has = (sourceFile: string, targetFile: string) =>
        imports.some((e) => e.sourceFilePath === sourceFile && e.targetFilePath === targetFile);
      expect(has('app/t.ts', 'jslib/a.js')).toBe(true);
      expect(has('app/j.js', 'tslib/b.ts')).toBe(true);
      expect(has('app/jj.js', 'jslib/a.js')).toBe(true);
      expect(has('app/tagg.ts', 'jslib/a.js')).toBe(true);
    });

    it('emits CALLS edges through re-export barrels in both directions (#4252 review)', () => {
      const calls = getRelationships(getResult(), 'CALLS');
      const has = (source: string, target: string) =>
        calls.some((c) => c.source === source && c.target === target);
      // TS caller through a JS barrel: the closure must trace barrel.js ->
      // barrel-impl.js.
      expect(has('tBarrel', 'fromJsBarrel')).toBe(true);
      // JS caller through a TS barrel: the closure must trace barrel.ts ->
      // barrel-impl.ts even after the TypeScript pass evicted its context.
      expect(has('jBarrel', 'fromTsBarrel')).toBe(true);
    });

    it('emits CALLS edge through a nested re-export barrel (#4252 review)', () => {
      const calls = getRelationships(getResult(), 'CALLS');
      // nested-barrel.js re-exports from barrel.js, which re-exports from
      // barrel-impl.js: the closure must converge transitively, not stop
      // after one extra level.
      expect(calls.some((c) => c.source === 'tNested' && c.target === 'fromJsBarrel')).toBe(true);
    });

    it('emits IMPORTS edges for barrel imports in both directions', () => {
      const imports = getRelationships(getResult(), 'IMPORTS');
      const has = (sourceFile: string, targetFile: string) =>
        imports.some((e) => e.sourceFilePath === sourceFile && e.targetFilePath === targetFile);
      expect(has('app/tb.ts', 'jslib/barrel.js')).toBe(true);
      expect(has('app/tn.ts', 'jslib/nested-barrel.js')).toBe(true);
      expect(has('app/jb.js', 'tslib/barrel.ts')).toBe(true);
    });
  });
});
