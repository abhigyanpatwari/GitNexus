/**
 * Cost of selecting persisted `import X` targets. A grouped module list is
 * the same array for every importer; its files are indexed by name once per
 * run, so an importer costs lookups for the names it uses, not one test per
 * file of the module, and an alias costs lookups for the names it stands
 * for, not a scan of the module.
 */
import { describe, expect, it } from 'vitest';
import { createGroupedImportVisibility, type ParsedFile } from 'gitnexus-shared';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/captures.js';
import { collectSwiftCaptureSideChannel } from '../../../../src/core/ingestion/languages/swift/name-facts.js';
import { swiftOnDemandImportTargets } from '../../../../src/core/ingestion/languages/swift/on-demand-imports.js';
import { resolveSwiftImportTarget } from '../../../../src/core/ingestion/languages/swift/import-target.js';
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

/** A module of `aliases` files `typealias A<i> = T<i>` and `types` files
 *  `struct T<i>`, imported by `importers` files that each spell `spelled`
 *  aliases, through one grouped statement over the module's list: the
 *  shared answer `resolveSwiftImportTarget` gives every importer, or, with
 *  `resolved: false`, a list built here that no resolver answered. */
function moduleWithAliases(
  aliases: number,
  types: number,
  importers: number,
  spelled: number,
  { resolved = true }: { resolved?: boolean } = {},
) {
  const parsed = new Map<string, ParsedFile>();
  const add = (filePath: string, source: string) => {
    emitSwiftScopeCaptures(source, filePath);
    parsed.set(filePath, {
      filePath,
      moduleScope: `scope:${filePath}`,
      captureSideChannel: collectSwiftCaptureSideChannel(filePath),
    } as unknown as ParsedFile);
  };
  const files: string[] = [];
  for (let i = 0; i < aliases; i++) {
    files.push(`M/Alias${i}.swift`);
    add(`M/Alias${i}.swift`, `public typealias A${i} = T${i % types}\n`);
  }
  for (let i = 0; i < types; i++) {
    files.push(`M/Type${i}.swift`);
    add(`M/Type${i}.swift`, `public struct T${i} {}\n`);
  }
  const importerFiles: string[] = [];
  for (let k = 0; k < importers; k++) {
    const file = `App/U${k}.swift`;
    importerFiles.push(file);
    const names = Array.from({ length: spelled }, (_, j) => `A${(k * spelled + j) % aliases}.self`);
    add(file, `import M\n\nfunc use() {\n    _ = [${names.join(', ')}] as [Any]\n}\n`);
  }
  const allFilePaths = new Set(parsed.keys());
  const listFor = (file: string): readonly string[] => {
    if (!resolved) return files;
    const targets = resolveSwiftImportTarget(
      { kind: 'namespace', localName: 'M', importedName: 'M', targetRaw: 'M' },
      { fromFile: file, allFilePaths },
    );
    if (typeof targets === 'string' || targets === null) throw new Error('no module list');
    return targets;
  };
  const entries = new Map();
  for (const file of importerFiles) {
    entries.set(`scope:${file}`, [
      {
        targetFiles: listFor(file),
        via: {
          localName: 'M',
          targetFile: null,
          targetExportedName: '',
          kind: 'namespace',
          groupsFiles: true,
          atRange: { startLine: 1, startCol: 0, endLine: 1, endCol: 8 },
        },
      },
    ]);
  }
  const indexes = {
    imports: createGroupedImportVisibility(entries),
  } as unknown as ScopeResolutionIndexes;
  return { parsed, importerFiles, indexes };
}

/** Run `select` and count the membership checks it makes: `Map.get`,
 *  `Set.has`, and the elements `Array.includes` scans. */
function countChecks<T>(select: () => T): { result: T; checks: number } {
  let checks = 0;
  const { get } = Map.prototype;
  const { has } = Set.prototype;
  const { includes } = Array.prototype;
  Map.prototype.get = function (key) {
    checks++;
    return get.call(this, key);
  };
  Set.prototype.has = function (value) {
    checks++;
    return has.call(this, value);
  };
  Array.prototype.includes = function (value, from) {
    const at = this.indexOf(value, from);
    checks += at < 0 ? this.length : at + 1;
    return at >= 0;
  };
  try {
    return { result: select(), checks };
  } finally {
    Map.prototype.get = get;
    Set.prototype.has = has;
    Array.prototype.includes = includes;
  }
}

/** Module `Core` (directory name, no manifest): `sources` files under
 *  `Core/Sources`, `tests` files under `Core/Tests` that are members of Core
 *  and import it, and `apps` importers under `App`. Each importer's targets
 *  are what `resolveSwiftImportTarget` answers it, one group per statement. */
function moduleWithSelfImporters(sources: number, tests: number, apps: number) {
  const parsed = new Map<string, ParsedFile>();
  const add = (filePath: string, source: string) => {
    emitSwiftScopeCaptures(source, filePath);
    parsed.set(filePath, {
      filePath,
      moduleScope: `scope:${filePath}`,
      captureSideChannel: collectSwiftCaptureSideChannel(filePath),
    } as unknown as ParsedFile);
  };
  for (let i = 0; i < sources; i++) add(`Core/Sources/F${i}.swift`, `public struct F${i} {}\n`);
  const importers: string[] = [];
  for (let i = 0; i < tests; i++) {
    importers.push(`Core/Tests/T${i}.swift`);
    add(`Core/Tests/T${i}.swift`, `@testable import Core\n\nlet t${i}: F${i % sources}? = nil\n`);
  }
  for (let i = 0; i < apps; i++) {
    importers.push(`App/V${i}.swift`);
    add(`App/V${i}.swift`, `import Core\n\nlet v${i}: F${i % sources}? = nil\n`);
  }
  const allFilePaths = new Set(parsed.keys());
  const entries = new Map();
  for (const file of importers) {
    const targets = resolveSwiftImportTarget(
      { kind: 'namespace', localName: 'Core', importedName: 'Core', targetRaw: 'Core' },
      { fromFile: file, allFilePaths },
    );
    if (typeof targets === 'string' || targets === null) throw new Error('no module list');
    entries.set(`scope:${file}`, [
      {
        targetFiles: targets,
        via: {
          localName: 'Core',
          targetFile: null,
          targetExportedName: '',
          kind: 'namespace',
          groupsFiles: true,
        },
      },
    ]);
  }
  const indexes = {
    imports: createGroupedImportVisibility(entries),
  } as unknown as ScopeResolutionIndexes;
  return { parsed, importers, indexes, moduleFiles: sources + tests };
}

describe.skipIf(!swiftAvailable)('Swift import X target selection cost', () => {
  it('indexes a module once also for importers inside it, which get their own subset', () => {
    const { parsed, importers, indexes, moduleFiles } = moduleWithSelfImporters(200, 100, 40);
    let reads = 0;
    const parsedFileOf = (file: string) => {
      reads++;
      return parsed.get(file);
    };
    const kept = importers.map((importer) => [
      ...(swiftOnDemandImportTargets(parsed.get(importer)!, indexes, parsedFileOf) ?? []),
    ]);
    // One read per file of the module, not one per file and self-importer.
    expect(reads).toBe(moduleFiles);
    expect(kept[0]).toEqual(['Core/Sources/F0.swift']);
    expect(kept[100]).toEqual(['Core/Sources/F0.swift']);
  });

  it('keeps no index for a list only one importer owns', () => {
    const { parsed, importerFiles, indexes } = moduleWithAliases(50, 200, 1, 2, {
      resolved: false,
    });
    let reads = 0;
    const parsedFileOf = (file: string) => {
      reads++;
      return parsed.get(file);
    };
    // The test's module list is not a shared answer of the resolver: seen by
    // one importer it is indexed each time; a second sighting keeps it.
    swiftOnDemandImportTargets(parsed.get(importerFiles[0]!)!, indexes, parsedFileOf);
    swiftOnDemandImportTargets(parsed.get(importerFiles[0]!)!, indexes, parsedFileOf);
    swiftOnDemandImportTargets(parsed.get(importerFiles[0]!)!, indexes, parsedFileOf);
    expect(reads).toBe(2 * 250);
  });

  it('reads each file of a shared module list once per run, whatever the number of importers', () => {
    const { parsed, importerFiles, indexes } = moduleWithAliases(50, 200, 40, 2);
    let reads = 0;
    const parsedFileOf = (file: string) => {
      reads++;
      return parsed.get(file);
    };
    for (const importer of importerFiles)
      swiftOnDemandImportTargets(parsed.get(importer)!, indexes, parsedFileOf);
    // The resolver's shared answer is indexed once and kept.
    expect(reads).toBe(250);
  });

  it('follows 2,000 aliases across 4,000 files with lookups, not a scan per alias', () => {
    const { parsed, importerFiles, indexes } = moduleWithAliases(2000, 2000, 1, 2000);
    const { result, checks } = countChecks(() =>
      swiftOnDemandImportTargets(parsed.get(importerFiles[0]!)!, indexes, (file) =>
        parsed.get(file),
      ),
    );
    expect(result?.size).toBe(4000);
    // Building the index visits each file once; each name the importer uses
    // and each kept file costs a bounded number of lookups. A scan of the
    // module per kept alias file would cost at least 2,000 x 4,000.
    expect(checks).toBeLessThan(10 * (4000 + 2000));
  });

  it('answers many importers of one module with lookups per name they use', () => {
    const { parsed, importerFiles, indexes } = moduleWithAliases(2000, 2000, 100, 20);
    const { result, checks } = countChecks(() =>
      importerFiles.map(
        (importer) =>
          swiftOnDemandImportTargets(parsed.get(importer)!, indexes, (file) => parsed.get(file))
            ?.size,
      ),
    );
    expect(result).toEqual(Array(100).fill(40));
    // One index of 4,000 files, then about 20 names per importer: far below
    // one test per importer and file (400,000).
    expect(checks).toBeLessThan(10 * (4000 + 100 * 40));
  });
});
