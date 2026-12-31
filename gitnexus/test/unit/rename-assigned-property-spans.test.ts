import { assert, expect, it } from 'vitest';
import { javascriptScopeResolver } from '../../src/core/ingestion/languages/javascript/scope-resolver.js';
import { typescriptScopeResolver } from '../../src/core/ingestion/languages/typescript/scope-resolver.js';

it.each([
  { filePath: 'case.js', scopeResolver: javascriptScopeResolver },
  { filePath: 'case.ts', scopeResolver: typescriptScopeResolver },
])(
  'preserves assigned identifier spans for rename in $filePath',
  async ({ filePath, scopeResolver }) => {
    const { languageProvider } = scopeResolver;
    assert.isDefined(languageProvider.rename);
    const { parsed } = await languageProvider.rename.parseSource({
      filePath,
      content: 'function handle() {}\nconst api = {};\napi.run = (handle);\napi.run = 0;',
      languageProvider,
      scopeResolver,
    });
    const assignments = parsed.referenceSites.filter((site) => site.propertyKey === 'run');
    expect(assignments).toMatchObject([
      {
        name: 'handle',
        nameRange: { startLine: 3, startCol: 11, endLine: 3, endCol: 17 },
      },
      {
        name: '',
        atRange: { startLine: 4, startCol: 10, endLine: 4, endCol: 11 },
        propertyOwner: { name: 'api', unknownValue: true },
      },
    ]);
    expect(assignments[1]).not.toHaveProperty('nameRange');
  },
);
