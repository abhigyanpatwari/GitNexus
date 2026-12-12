import { readFileSync } from 'node:fs';
import path from 'node:path';

function registeredProjects() {
  const manifest = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
  const names = new Set();
  for (const config of Object.values(manifest)) {
    if (typeof config?.path === 'string') {
      names.add(path.posix.basename(config.path));
    }
  }
  return names;
}

let projects;
function ownsProject(candidate) {
  const normalized = path.posix.normalize(candidate.replaceAll('\\', '/'));
  if (
    /(?:^|\/)(?:lang-resolution|compiler-conformance)\/(?:rust-[^/]+|qualified-over-local-rust)/.test(
      normalized,
    )
  )
    return true;
  projects ??= registeredProjects();
  return normalized.split('/').some((part) => projects.has(part));
}

export const rustFixtureRule = {
  label: 'Rust',
  extension: '.rs',
  mentionsFixture: /rust|qualified-over-local-rust|FIXTURES|\.rs\b/i,
  ownsProject,
  source:
    /\b(?:fn|struct|enum|trait|type|mod|use|const|static)\s+[\p{XID_Start}_]|\bimpl(?:\s*<|\s+[\p{XID_Start}_])/u,
  inlineSuites: /(?:^|\/)(?:integration\/(?:resolvers\/|rust[-.])|conformance\/rust\/)/,
  // Shared cross-language suites that legitimately test Rust alongside other languages.
  independentSuites: new Set([
    'generic-field-receiver-matrix.test.ts',
    'local-import-persistence.test.ts',
    'receiver-chain-walker-spellings.test.ts',
    'rust-pipeline-benchmark.test.ts',
    'rust-scope-capture-tripwire.test.ts',
  ]),
  limitProjectMapsToInlineSuites: true,
};
