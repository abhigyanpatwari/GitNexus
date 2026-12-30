import path from 'node:path';
import { manifestProjects } from '../fixture-projects.mjs';

function registeredProjects(manifest) {
  const names = new Set();
  for (const config of Object.values(manifest)) {
    if (typeof config?.path === 'string') {
      names.add(path.posix.basename(config.path));
    }
  }
  return (parts) => parts.some((part) => names.has(part));
}

export const rustFixtureRule = {
  label: 'Rust',
  resolutionRows: true,
  extension: '.rs',
  mentionsFixture: /rust|qualified-over-local-rust|FIXTURES|\brs\b/i,
  ownsProject: manifestProjects(
    import.meta.url,
    /(?:^|\/)(?:lang-resolution|compiler-conformance)\/(?:rust-[^/]+|qualified-over-local-rust)/,
    registeredProjects,
  ),
  source:
    /\b(?:fn|struct|enum|trait|type|mod|use|const|static|impl)\s+[\p{XID_Start}_]|\bimpl\s*</u,
  inlineSuites: /(?:^|\/)(?:integration\/(?:resolvers\/|rust[-.])|conformance\/rust\/)/,
  // Performance measurements stay in the integration benchmark job.
  independentSuites: new Set([
    'rust-pipeline-benchmark.test.ts',
    'rust-scope-capture-tripwire.test.ts',
  ]),
  limitProjectMapsToInlineSuites: true,
};
