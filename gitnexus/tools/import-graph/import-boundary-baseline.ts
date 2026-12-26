import { COMPUTED_IMPORT, COMPUTED_REQUIRE, describeUnresolved } from './source-import-graph.js';

// The tests compare each list exactly. Remove an entry when its cause is fixed.
export const LOWER_LAYER = 'core';
export const UPPER_LAYERS: readonly string[] = ['cli', 'mcp', 'server'];

/** The edge entering an interface layer, even when several paths share it. */
export const BASELINE_LAYER_VIOLATIONS: readonly string[] = [
  'core/auto-sync/analysis-worker-launch.ts -> server/analyze-worker-protocol.ts (type-only)',
  'core/auto-sync/repo.ts -> server/git-clone.ts (static)',
  'core/auto-sync/runner.ts -> server/git-clone.ts (static)',
  'core/lbug/pool-adapter.ts -> mcp/stdio-capture.ts (static)',
  'core/lbug/query-memory-guard.ts -> mcp/stdio-capture.ts (static)',
  'core/run-analyze.ts -> cli/ai-context.ts (deferred)',
];

/** Static initialization cycles, each rooted at its smallest file and closed back onto it. */
export const BASELINE_INITIALIZATION_CYCLES: readonly string[] = [
  'core/content-retention.ts > storage/repo-meta.ts > storage/storage-resolver.ts > core/content-retention.ts',
  'core/ingestion/languages/cpp: adl.ts > callable-bindings.ts > file-local-linkage.ts > inline-namespaces.ts > conversion-rank.ts > standard-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > callable-bindings.ts > file-local-linkage.ts > inline-namespaces.ts > conversion-rank.ts > user-defined-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > callable-bindings.ts > file-local-linkage.ts > inline-namespaces.ts > conversion-rank.ts > user-defined-conversions.ts > standard-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > callable-bindings.ts > inline-namespaces.ts > conversion-rank.ts > standard-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > callable-bindings.ts > inline-namespaces.ts > conversion-rank.ts > user-defined-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > callable-bindings.ts > inline-namespaces.ts > conversion-rank.ts > user-defined-conversions.ts > standard-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > inline-namespaces.ts > conversion-rank.ts > standard-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > inline-namespaces.ts > conversion-rank.ts > user-defined-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: adl.ts > inline-namespaces.ts > conversion-rank.ts > user-defined-conversions.ts > standard-conversions.ts > member-lookup.ts > adl.ts',
  'core/ingestion/languages/cpp: callable-bindings.ts > file-local-linkage.ts > inline-namespaces.ts > callable-bindings.ts',
  'core/ingestion/languages/cpp: callable-bindings.ts > inline-namespaces.ts > callable-bindings.ts',
  'core/ingestion/languages/cpp: conversion-rank.ts > standard-conversions.ts > member-lookup.ts > conversion-rank.ts',
  'core/ingestion/languages/cpp: conversion-rank.ts > user-defined-conversions.ts > member-lookup.ts > conversion-rank.ts',
  'core/ingestion/languages/cpp: conversion-rank.ts > user-defined-conversions.ts > standard-conversions.ts > member-lookup.ts > conversion-rank.ts',
  'core/ingestion/languages/csharp: arity-metadata.ts > nullable-heritage.ts > qualified-type-names.ts > constructor-overload.ts > constructor-casts.ts > constructor-arguments.ts > arity-metadata.ts',
  'core/ingestion/languages/r: import-target.ts > namespace-imports.ts > import-target.ts',
  'core/ingestion/languages/r: import-target.ts > package-config.ts > namespace-imports.ts > import-target.ts',
  'core/ingestion/languages/rust: import-target.ts > simple-hooks.ts > import-target.ts',
  'core/ingestion/languages/typescript: local-loaders.ts > param-destructuring.ts > module-kind.ts > local-loaders.ts',
];

const grammar = (key: string, call = '_require(this.packageName)') =>
  ['core/tree-sitter/grammar-sources.ts', COMPUTED_REQUIRE, `[${key}] ${call}`] as const;

// File, unresolved specifier or editor marker, and the exact computed call for CI.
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

/** The editor places reports by marker, one per call in source order. */
export const BASELINE_COMPUTED_IMPORTS = unresolved.map(([file, specifier]) =>
  describeUnresolved(file, specifier),
);
