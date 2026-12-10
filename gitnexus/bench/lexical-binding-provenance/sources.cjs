/**
 * The source files a benchmark report names by hash. They are derived from what the harness
 * loads, never listed by hand: the modules it loads (the operations inside the timed region and the
 * provider that builds their inputs before the clock starts) and every module those import at run
 * time. Paths are relative to the checkout's `gitnexus/` directory.
 */
const { existsSync, readFileSync } = require('node:fs');
const { dirname, join, normalize } = require('node:path');

const POSITION_INDEX = '../gitnexus-shared/src/scope-resolution/position-index.ts';
// Imported through the `gitnexus-shared` package name, which no relative import follows.
const SHARED_BY_PACKAGE = ['../gitnexus-shared/src/scope-resolution/name-claims.ts'];
// Read by the pinned baseline adapter, which `loadBaselineClosure` checks against a SHA-256.
const BASELINE_ADAPTER = ['src/core/ingestion/pipeline-phases/routes.ts'];

const RUNTIME_IMPORT =
  /^(?:import|export)\s+(?!type\b)[^;]*?from\s+'(\.[^']+)'|\bimport\(\s*'(\.[^']+)'\s*\)/gm;

/** The modules the harness loads, by role, for the checkout at `root`. */
function harnessModules(root) {
  const providerWrapper = 'src/core/ingestion/languages/typescript/fetch-wrapper.ts';
  const frameworkProvider = 'src/core/ingestion/languages/typescript/framework-constant-paths.ts';
  return {
    // Builds the `ParsedFile` each timed framework and wrapper operation receives.
    provider: 'src/core/ingestion/languages/typescript.ts',
    bridge: 'src/core/ingestion/scope-extractor-bridge.ts',
    // Historical baselines implemented the production extractor directly in the collector.
    framework: existsSync(join(root, frameworkProvider))
      ? frameworkProvider
      : 'src/core/ingestion/route-extractors/framework-route-facts.ts',
    resolver: 'src/core/ingestion/route-extractors/framework-route-resolver.ts',
    wrapper: existsSync(join(root, providerWrapper))
      ? providerWrapper
      : 'src/core/ingestion/route-extractors/fetch-wrapper.ts',
    classifier: 'src/core/ingestion/route-extractors/fetch-wrapper-index.ts',
    positionIndex: POSITION_INDEX,
  };
}

/** The entries and every module they import at run time (type-only imports are erased). */
function sourceClosure(root, entries) {
  const seen = new Set();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file) || !existsSync(join(root, file))) continue;
    seen.add(file);
    for (const match of readFileSync(join(root, file), 'utf8').matchAll(RUNTIME_IMPORT)) {
      pending.push(normalize(join(dirname(file), match[1] ?? match[2])).replace(/\.js$/, '.ts'));
    }
  }
  return [...seen];
}

/** What a report hashes: the closure of the loaded modules, and the adapter file read as text. */
function measuredSources(root) {
  const loaded = sourceClosure(root, [
    ...Object.values(harnessModules(root)),
    ...SHARED_BY_PACKAGE,
  ]);
  const adapter = BASELINE_ADAPTER.filter((file) => existsSync(join(root, file)));
  return [...new Set([...loaded, ...adapter])].sort((a, b) => Number(a > b) - Number(a < b));
}

module.exports = { harnessModules, measuredSources, sourceClosure };
