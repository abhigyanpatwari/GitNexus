import { readFileSync } from 'node:fs';
import path from 'node:path';

function registeredProjects() {
  const manifest = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
  const names = new Set();
  const inlineNames = new Set();
  for (const id of Object.keys(manifest)) {
    const name = path.posix.basename(id);
    if (id.startsWith('inline/')) {
      inlineNames.add(name);
      names.add('python-' + name);
    } else {
      names.add(name);
    }
  }
  return { names, inlineNames };
}

let projects;
function ownsProject(candidate) {
  const normalized = path.posix.normalize(candidate.replaceAll('\\', '/'));
  if (/(?:^|\/)(?:lang-resolution|compiler-conformance)\/python-[^/]+/.test(normalized))
    return true;
  projects ??= registeredProjects();
  const parts = normalized.split('/');
  return parts.some(
    (name, index) =>
      projects.names.has(name) || (parts[index - 1] === 'inline' && projects.inlineNames.has(name)),
  );
}

export const pythonFixtureRule = {
  label: 'Python',
  extension: '.py',
  mentionsFixture: /python|py-cross-file|inline\/|FIXTURES|\.py\b/i,
  ownsProject,
  source: /\b(?:def|class|from|import)\s+[\p{XID_Start}_]/u,
  inlineSuites: /(?:^|\/)(?:integration\/(?:resolvers\/|python[-.])|conformance\/python\/)/,
  // These shared suites own independent inputs. Registered projects remain reserved everywhere.
  independentSuites: new Set([
    'fastapi-depends.test.ts',
    'fetch-wrapper-consumers.test.ts',
    'generic-field-receiver-matrix.test.ts',
    'ipynb-python-pipeline.test.ts',
    'local-import-persistence.test.ts',
    'receiver-origin-library-boundary.test.ts',
    'receiver-walk-untyped-binder.test.ts',
  ]),
  // Independent parser and scope-unit snippets remain Vitest inputs.
  limitProjectMapsToInlineSuites: true,
};
