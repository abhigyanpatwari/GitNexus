import { COMPUTED_IMPORT, COMPUTED_REQUIRE, describeUnresolved } from './source-import-graph.js';

export const LOWER_LAYER = 'core';
export const UPPER_LAYERS: readonly string[] = ['cli', 'mcp', 'server'];

const grammar = (key: string, call = '_require(this.packageName)') =>
  ['core/tree-sitter/grammar-sources.ts', COMPUTED_REQUIRE, `[${key}] ${call}`] as const;

// Only unresolved loads have exceptions. CI matches every occurrence and rejects stale entries.
const unresolved = [
  ['cli/resolve-invocation.ts', '../../hooks/claude/resolve-analyze-cmd.cjs'],
  ['cli/watch-backend.ts', COMPUTED_IMPORT, 'import(entry)'],
  ['core/ingestion/community-processor.ts', COMPUTED_REQUIRE, '_require(leidenPath)'],
  ['core/platform/capabilities.ts', COMPUTED_REQUIRE, 'require(`${name}/package.json`)'],
  grammar('SupportedLanguages.JavaScript'),
  grammar('SupportedLanguages.TypeScript'),
  grammar('`${SupportedLanguages.TypeScript}:tsx`'),
  grammar('SupportedLanguages.Python'),
  grammar('SupportedLanguages.Java'),
  grammar('SupportedLanguages.CSharp', "_require(path.join(root, 'src/node-types.json'))"),
  grammar('SupportedLanguages.CPlusPlus'),
  grammar('SupportedLanguages.Go'),
  grammar('SupportedLanguages.Rust'),
  grammar('SupportedLanguages.PHP'),
  grammar('SupportedLanguages.Ruby'),
  grammar('SupportedLanguages.R'),
  grammar('SupportedLanguages.Vue'),
  [
    'core/tree-sitter/vendored-grammars.ts',
    COMPUTED_REQUIRE,
    '_require(vendoredGrammarDir(packageName))',
  ],
  [
    'server/grep-worker.ts',
    COMPUTED_IMPORT,
    'import(new URL(`./grep-scan${ext}`, import.meta.url).href)',
  ],
] as const;

export const BASELINE_UNRESOLVED = unresolved.map(([file, specifier, call]) =>
  describeUnresolved(file, call ?? specifier),
);
