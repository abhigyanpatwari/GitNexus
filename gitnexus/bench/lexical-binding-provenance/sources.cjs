/**
 * The source files a benchmark report names by hash. They are derived from what the harness
 * loads, never listed by hand: the modules it loads (the operations inside the timed region and the
 * provider that builds their inputs before the clock starts) and every module those import at run
 * time, including imports of the workspace's own packages (`gitnexus-shared`) followed to their
 * source files. Paths are relative to the checkout's `gitnexus/` directory.
 */
const { existsSync, readFileSync } = require('node:fs');
const { dirname, join, normalize } = require('node:path');

const POSITION_INDEX = '../gitnexus-shared/src/scope-resolution/position-index.ts';
// Read by the pinned baseline adapter, which `loadBaselineClosure` checks against a SHA-256.
const BASELINE_ADAPTER = ['src/core/ingestion/pipeline-phases/routes.ts'];

// Two small patterns, each a quoted specifier after a fixed word and nothing quantified after it.
const FROM_SPECIFIER = /\bfrom\s+'([^']+)'/g;
const DYNAMIC_SPECIFIER = /\bimport\(\s*'([^']+)'\s*\)/g;

/** Whether the import or export statement that holds the match at `at` is type-only. */
function typeOnlyStatement(source, at) {
  const start = Math.max(source.lastIndexOf('\nimport ', at), source.lastIndexOf('\nexport ', at));
  const keywordEnd = source.indexOf(' ', start + 1);
  return source.startsWith('type ', keywordEnd + 1);
}

/** The run-time module specifiers of a source text (type-only statements are erased). */
function runtimeSpecifiers(source) {
  const specifiers = [];
  for (const match of source.matchAll(FROM_SPECIFIER)) {
    if (!typeOnlyStatement(source, match.index)) specifiers.push(match[1]);
  }
  for (const match of source.matchAll(DYNAMIC_SPECIFIER)) specifiers.push(match[1]);
  return specifiers;
}

/**
 * The source file of an import of a package this repository holds: a sibling directory whose
 * `package.json` carries that name, entered through its `exports` map (the built `dist/x.js` is
 * the `src/x.ts` of the checkout). Third-party packages resolve to nothing.
 */
function workspaceEntry(root, specifier) {
  const [first, second] = specifier.split('/');
  const name = specifier.startsWith('@') ? `${first}/${second}` : first;
  const directory = join(root, '..', name);
  const manifest = join(directory, 'package.json');
  if (name.startsWith('.') || !existsSync(manifest)) return undefined;
  const parsed = JSON.parse(readFileSync(manifest, 'utf8'));
  if (parsed.name !== name) return undefined;
  const entry = parsed.exports?.[`.${specifier.slice(name.length)}`];
  const built = typeof entry === 'string' ? entry : entry?.default;
  if (typeof built !== 'string') return undefined;
  return normalize(join('..', name, built.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')));
}

/** The repository-relative file a specifier names from `file`, or undefined. */
function resolveSpecifier(root, file, specifier) {
  if (specifier.startsWith('.')) {
    return normalize(join(dirname(file), specifier)).replace(/\.js$/, '.ts');
  }
  return workspaceEntry(root, specifier);
}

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
    for (const specifier of runtimeSpecifiers(readFileSync(join(root, file), 'utf8'))) {
      const target = resolveSpecifier(root, file, specifier);
      if (target !== undefined) pending.push(target);
    }
  }
  return [...seen];
}

/** What a report hashes: the closure of the loaded modules, and the adapter file read as text. */
function measuredSources(root) {
  const loaded = sourceClosure(root, Object.values(harnessModules(root)));
  const adapter = BASELINE_ADAPTER.filter((file) => existsSync(join(root, file)));
  return [...new Set([...loaded, ...adapter])].sort((a, b) => Number(a > b) - Number(a < b));
}

module.exports = {
  harnessModules,
  measuredSources,
  runtimeSpecifiers,
  sourceClosure,
  workspaceEntry,
};
