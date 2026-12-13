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
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  mock,
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import { typescriptScopeResolver } from '../../../../../dist/core/ingestion/languages/typescript/scope-resolver.js';

const FIXTURE_FILES: Record<string, string> = {
  'jslib/a.js': `
export function fromJs() { return 1; }
export const jsUtils = { fromJs };
export function lookup() { return 10; }
`,
  // The opposite-language caller can reach each barrel implementation only
  // through its re-export. The direct-import controls use separate files.
  'jslib/barrel-impl.js': `
export function fromJsBarrel() { return 11; }
`,
  'jslib/barrel.js': `
export { fromJsBarrel } from './barrel-impl';
`,
  'jslib/nested-barrel.js': `
export { fromJsBarrel } from './barrel';
`,
  'jslib/mixed-barrel.js': `
export { fromTsBarrel as mixed } from '../tslib/barrel';
`,
  'tslib/b.ts': `
export function fromTs(): number { return 2; }
export const tsUtils = { fromTs };
export function lookup(): number { return 20; }
`,
  'tslib/barrel-impl.ts': `
export function fromTsBarrel<T>(value: T): T { return value; }
`,
  'tslib/barrel.ts': `
export { fromTsBarrel } from './barrel-impl';
`,
  'app/t.ts': `
import { fromJs, lookup as jsLookup } from '../jslib/a';
import { lookup as tsLookup } from '../tslib/b';
export function tDirect(): number { return fromJs(); }
export function tLookups() { return [jsLookup(), tsLookup()]; }
`,
  'app/j.js': `
import { fromTs, tsUtils } from '../tslib/b';
import { tLookups } from './t';
export function jDirect() { return fromTs(); }
export function jAgg() { return tsUtils.fromTs(); }
export function jLookups() { return tLookups(); }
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
import { mixed } from '../jslib/mixed-barrel';
export function tNested(): number { return fromJsBarrel(); }
export function tMixed(): number { return mixed(13); }
`,
  'app/jb.js': `
import { fromTsBarrel } from '../tslib/barrel';
export function jBarrel() { return fromTsBarrel(12); }
`,
};

type Mode = 'resident' | 'disk-memory' | 'disk-disk';

describe('TypeScript <-> JavaScript cross-language imports', () => {
  const results = new Map<Mode, PipelineResult>();
  const tmpDirs: string[] = [];
  const expandedFromDisk: string[] = [];
  const storedFilesWithSource: string[] = [];

  beforeAll(async () => {
    const previousDiskScopeIndex = process.env.GITNEXUS_DISK_SCOPE_INDEX;
    const collector = mock.method(typescriptScopeResolver, 'collectScopeContextPaths');
    try {
      const modes: Array<{ mode: Mode; diskStore: boolean; diskScopeIndex?: string }> = [
        { mode: 'resident', diskStore: false },
        { mode: 'disk-memory', diskStore: true, diskScopeIndex: '0' },
        { mode: 'disk-disk', diskStore: true, diskScopeIndex: '1' },
      ];
      for (const { mode, diskStore, diskScopeIndex } of modes) {
        collector.mock.resetCalls();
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
        if (mode === 'disk-memory') {
          for (const {
            arguments: [batch],
          } of collector.mock.calls) {
            for (const fp of batch.primaryFilePaths) {
              if (!batch.preExtractedByPath.has(fp)) continue;
              expandedFromDisk.push(fp);
              if (batch.entryFileContents.has(fp)) storedFilesWithSource.push(fp);
            }
          }
        }
      }
    } finally {
      collector.mock.restore();
      if (previousDiskScopeIndex === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
      else process.env.GITNEXUS_DISK_SCOPE_INDEX = previousDiskScopeIndex;
    }
  }, 300000);

  afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('expands stored barrels once and reuses their parse facts without reading source', () => {
    expect(expandedFromDisk).toContain('jslib/barrel-impl.js');
    expect(expandedFromDisk).toEqual([...new Set(expandedFromDisk)]);
    expect(storedFilesWithSource).toEqual([]);
  });

  it('keeps scope progress monotonic when language passes share context files', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-js-progress-'));
    tmpDirs.push(repoDir);
    writeFixtureRepo(repoDir, {
      'a.ts': "import { b } from './b.js'; export function a() { return b(); }",
      'b.js': "import { a } from './a.ts'; export function b() { return a(); }",
      'later.rb': 'def later\n  1\nend\n',
    });
    const percents: number[] = [];
    await runPipelineFromRepo(repoDir, (progress) => {
      if (progress.phase === 'scopeResolution') percents.push(progress.percent);
    });
    expect(percents.length).toBeGreaterThan(2);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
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

    it('resolves aggregated-object calls in both directions', () => {
      const calls = getRelationships(getResult(), 'CALLS');
      expect(calls.some((c) => c.source === 'tAgg' && c.target === 'fromJs')).toBe(true);
      expect(calls.some((c) => c.source === 'jAgg' && c.target === 'fromTs')).toBe(true);
    });

    it('binds each alias once to its defining module when both languages export the same name', () => {
      const targets = getRelationships(getResult(), 'CALLS')
        .filter((edge) => edge.sourceFilePath === 'app/t.ts' && edge.source === 'tLookups')
        .map((edge) => [edge.targetFilePath, edge.target])
        .sort();
      expect(targets).toEqual([
        ['jslib/a.js', 'lookup'],
        ['tslib/b.ts', 'lookup'],
      ]);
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

    it('follows an aliased re-export from JavaScript back into TypeScript', () => {
      const targets = getRelationships(getResult(), 'CALLS')
        .filter((edge) => edge.source === 'tMixed')
        .map((edge) => [edge.targetFilePath, edge.target]);
      expect(targets).toEqual([['tslib/barrel-impl.ts', 'fromTsBarrel']]);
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
