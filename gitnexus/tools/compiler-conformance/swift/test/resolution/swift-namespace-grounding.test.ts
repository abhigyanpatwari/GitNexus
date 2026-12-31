/**
 * A Swift `import M` names a module, not a definition. Finalize stores it as
 * groups over the module's files that do not bind the name `M`, so the
 * statement must never ground a class named `M` that lives in an unrelated
 * module: evidence is the definition's file among the statement's files, or
 * a per-file edge that links the definition. Asked of both storage forms.
 */
import { afterEach, describe, expect, it, stubEnv, restoreEnv } from '../../../support/fixtures.js';
import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../../../../dist/core/graph/graph.js';
import { createSemanticModel } from '../../../../../dist/core/ingestion/model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../../../../dist/core/ingestion/model/scope-resolution-indexes.js';
import { runScopeResolution } from '../../../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { swiftScopeResolver } from '../../../../../dist/core/ingestion/languages/swift/scope-resolver.js';
import { isClassFileImportGrounded } from '../../../../../dist/core/ingestion/scope-resolution/scope/walkers.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

/** The module `M` imported by `App/Use.swift` holds a factory and an
 *  `extension Array`; an unrelated module `Other` declares `class M`, and
 *  `M/Widget.swift` (inside the imported module) declares `class Widget`. */
const FILES: Record<string, string> = {
  'M/Factory.swift': 'public func make() -> [Int] { [1] }\n',
  'M/ArrayMinus.swift':
    'extension Array {\n    public static func - (lhs: Self, rhs: Self) -> Self { lhs }\n}\n',
  'M/Widget.swift': 'public class Widget {\n    public init() {}\n}\n',
  'Other/M.swift': 'public class M {\n    public init() {}\n}\n',
  'App/Use.swift': 'import M\n\nfunc use() {\n    _ = make() - make()\n}\n',
};

function resolve(files: Record<string, string>) {
  let resolved: { indexes: ScopeResolutionIndexes; parsedFiles: readonly ParsedFile[] } | undefined;
  runScopeResolution(
    {
      graph: createKnowledgeGraph(),
      files: Object.entries(files).map(([path, content]) => ({ path, content })),
      model: createSemanticModel(),
      onResolved: (result) => {
        resolved = { indexes: result.indexes, parsedFiles: result.parsedFiles };
      },
    },
    swiftScopeResolver,
  );
  return resolved!;
}

function classIn(parsedFiles: readonly ParsedFile[], file: string, name: string): SymbolDefinition {
  const def = parsedFiles
    .find((parsed) => parsed.filePath === file)
    ?.localDefs.find((candidate) => candidate.qualifiedName === name);
  if (def === undefined) throw new Error(`no ${name} in ${file}`);
  return def;
}

afterEach(() => restoreEnv());

describe.skipIf(!swiftAvailable)('Swift import M: grounding a class by import evidence', () => {
  it.each([
    ['grouped', ''],
    ['per-file', '1'],
  ])(
    '%s: grounds a class of the imported module, never one of an unrelated module',
    (form, off) => {
      stubEnv('GITNEXUS_DISABLE_IMPORT_GROUPS', off);
      const { indexes, parsedFiles } = resolve(FILES);
      const use = parsedFiles.find((parsed) => parsed.filePath === 'App/Use.swift')!;
      const statements = indexes.imports.statementsAt(use.moduleScope) ?? [];
      // The grouped form holds `import M` as one group that binds no name.
      expect(statements.some((edge) => edge.groupsFiles === true)).toBe(form === 'grouped');
      expect(
        isClassFileImportGrounded(
          use.moduleScope,
          classIn(parsedFiles, 'Other/M.swift', 'M'),
          indexes,
          'M',
        ),
      ).toBe(false);
      expect(
        isClassFileImportGrounded(
          use.moduleScope,
          classIn(parsedFiles, 'M/Widget.swift', 'Widget'),
          indexes,
          'Widget',
        ),
      ).toBe(true);
    },
  );
});
