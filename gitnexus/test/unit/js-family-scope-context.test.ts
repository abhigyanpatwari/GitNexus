import { describe, expect, it, vi } from 'vitest';
import { SupportedLanguages, type ParsedFile } from 'gitnexus-shared';
import { collectJsFamilyScopeContextPaths } from '../../src/core/ingestion/languages/js-family-scope-context.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../src/core/ingestion/languages/typescript.js';

function parsedFile(filePath: string, ...targets: string[]): ParsedFile {
  return {
    filePath,
    moduleScope: filePath,
    scopes: [],
    localDefs: [],
    referenceSites: [],
    parsedImports: targets.map((targetRaw) => ({
      kind: 'named',
      importedName: 'value',
      localName: 'value',
      targetRaw,
    })),
  };
}

const tsPass = {
  provider: typescriptProvider,
  siblingProvider: javascriptProvider,
  siblingLanguage: SupportedLanguages.JavaScript,
  resolutionConfig: undefined,
  entryFileContents: new Map<string, string>(),
} as const;

describe('JS-family scope context', () => {
  it('expands each scanned sibling once across duplicate imports and cycles', () => {
    const root = parsedFile('app.ts', 'barrels', ' ');
    const first = parsedFile('first.jsx', 'second.js');
    const second = parsedFile('second.js', 'first.jsx', 'app.ts');
    const parsed = [root, first, second];
    const resolveImportTarget = vi.fn((target: string) =>
      target === 'barrels' ? ['first.jsx', 'first.jsx', 'missing.js', 'foreign.py'] : target,
    );
    const paths = collectJsFamilyScopeContextPaths({
      ...tsPass,
      primaryFilePaths: [root.filePath],
      preExtractedByPath: new Map(parsed.map((file) => [file.filePath, file])),
      allScannedPaths: new Set([...parsed.map((file) => file.filePath), 'foreign.py']),
      resolveImportTarget,
    });

    expect(paths).toEqual(new Set(['app.ts', 'first.jsx', 'second.js']));
    expect(resolveImportTarget.mock.calls.map(([target]) => target)).toEqual([
      'barrels',
      'second.js',
      'first.jsx',
      'app.ts',
    ]);
  });

  it('returns a discovered file even when its parse record and source are unavailable', () => {
    const root = parsedFile('app.ts', 'facade.js');
    const paths = collectJsFamilyScopeContextPaths({
      ...tsPass,
      primaryFilePaths: [root.filePath],
      preExtractedByPath: new Map([[root.filePath, root]]),
      allScannedPaths: new Set(['app.ts', 'facade.js', 'unrelated.js']),
      resolveImportTarget: (target) => target,
    });

    expect(paths).toEqual(new Set(['app.ts', 'facade.js']));
  });
});
