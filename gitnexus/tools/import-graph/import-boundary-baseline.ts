/**
 * Existing violations, accepted so CI can fail on every NEW one from day one.
 * Each entry is one edge, one cycle, or one import the scan cannot follow;
 * fix the code, then delete its line.
 * The tests also fail on an entry that no longer matches, so this only shrinks.
 */

/** `core` is the engine; the layers that sit on top of it must not leak back into it. */
export const LOWER_LAYER = 'core';
export const UPPER_LAYERS: readonly string[] = ['cli', 'mcp', 'server'];

/** `core` files that reach `cli`, `mcp` or `server`: `importer -> imported (kind)`. */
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
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/file-local-linkage.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/file-local-linkage.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/file-local-linkage.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/adl.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/adl.ts',
  'core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/file-local-linkage.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/callable-bindings.ts',
  'core/ingestion/languages/cpp/callable-bindings.ts > core/ingestion/languages/cpp/inline-namespaces.ts > core/ingestion/languages/cpp/callable-bindings.ts',
  'core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/conversion-rank.ts',
  'core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/conversion-rank.ts',
  'core/ingestion/languages/cpp/conversion-rank.ts > core/ingestion/languages/cpp/user-defined-conversions.ts > core/ingestion/languages/cpp/standard-conversions.ts > core/ingestion/languages/cpp/member-lookup.ts > core/ingestion/languages/cpp/conversion-rank.ts',
  'core/ingestion/languages/csharp/arity-metadata.ts > core/ingestion/languages/csharp/nullable-heritage.ts > core/ingestion/languages/csharp/qualified-type-names.ts > core/ingestion/languages/csharp/constructor-overload.ts > core/ingestion/languages/csharp/constructor-casts.ts > core/ingestion/languages/csharp/constructor-arguments.ts > core/ingestion/languages/csharp/arity-metadata.ts',
  'core/ingestion/languages/r/import-target.ts > core/ingestion/languages/r/namespace-imports.ts > core/ingestion/languages/r/import-target.ts',
  'core/ingestion/languages/r/import-target.ts > core/ingestion/languages/r/package-config.ts > core/ingestion/languages/r/namespace-imports.ts > core/ingestion/languages/r/import-target.ts',
  'core/ingestion/languages/rust/import-target.ts > core/ingestion/languages/rust/simple-hooks.ts > core/ingestion/languages/rust/import-target.ts',
  'core/ingestion/languages/typescript/local-loaders.ts > core/ingestion/languages/typescript/param-destructuring.ts > core/ingestion/languages/typescript/module-kind.ts > core/ingestion/languages/typescript/local-loaders.ts',
];

/**
 * Imports the scan cannot follow: `importer: specifier`, one line per call.
 * A computed `import()` or `require()` shows as `<computed import()>` / `<computed require()>`.
 */
export const BASELINE_COMPUTED_IMPORTS: readonly string[] = [
  // A createRequire() load of the repo's Claude hook, outside src.
  'cli/resolve-invocation.ts: ../../hooks/claude/resolve-analyze-cmd.cjs',
  // Loads an optional watcher package by name.
  'cli/watch-backend.ts: <computed import()>',
  // Loads the vendored Leiden package by its resolved path.
  'core/ingestion/community-processor.ts: <computed require()>',
  // Reads an optional package's package.json by name.
  'core/platform/capabilities.ts: <computed require()>',
  // Loads tree-sitter grammar packages by name.
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  'core/tree-sitter/grammar-sources.ts: <computed require()>',
  // Loads a vendored grammar by its resolved path.
  'core/tree-sitter/vendored-grammars.ts: <computed require()>',
  // Picks `./grep-scan.ts` or `./grep-scan.js` by the running extension.
  'server/grep-worker.ts: <computed import()>',
];
