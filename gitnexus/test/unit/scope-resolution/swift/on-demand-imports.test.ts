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
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

/** A module of `aliases` files `typealias A<i> = T<i>` and `types` files
 *  `struct T<i>`, imported by `importers` files that each spell `spelled`
 *  aliases, through one grouped statement over the module's shared list. */
function moduleWithAliases(aliases: number, types: number, importers: number, spelled: number) {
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
  const entries = new Map();
  const importerFiles: string[] = [];
  for (let k = 0; k < importers; k++) {
    const file = `App/U${k}.swift`;
    importerFiles.push(file);
    const names = Array.from({ length: spelled }, (_, j) => `A${(k * spelled + j) % aliases}.self`);
    add(file, `import M\n\nfunc use() {\n    _ = [${names.join(', ')}] as [Any]\n}\n`);
    entries.set(`scope:${file}`, [
      {
        targetFiles: files,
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

describe.skipIf(!swiftAvailable)('Swift import X target selection cost', () => {
  it('reads each file of a shared module list once per run, whatever the number of importers', () => {
    const { parsed, importerFiles, indexes } = moduleWithAliases(50, 200, 40, 2);
    let reads = 0;
    const parsedFileOf = (file: string) => {
      reads++;
      return parsed.get(file);
    };
    for (const importer of importerFiles)
      swiftOnDemandImportTargets(parsed.get(importer)!, indexes, parsedFileOf);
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
