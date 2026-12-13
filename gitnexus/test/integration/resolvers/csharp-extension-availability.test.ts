import { expect, it, vi, type TestContext } from 'vitest';
import './csharp-extension-methods.test.js';

type ParserLoader = typeof import('../../../src/core/tree-sitter/parser-loader.js');

vi.mock('../../../src/core/tree-sitter/parser-loader.js', async (importOriginal) => ({
  ...(await importOriginal<ParserLoader>()),
  isLanguageAvailable: () => false,
}));

function checkExtensionSuites({ task }: TestContext): void {
  const suites = task.file.tasks.filter((entry) => entry.type === 'suite');
  expect(suites.length).toBeGreaterThan(0);
  expect(suites.every((suite) => suite.mode === 'skip')).toBe(true);
}

it('skips every extension suite when the C# parser is unavailable', checkExtensionSuites);
