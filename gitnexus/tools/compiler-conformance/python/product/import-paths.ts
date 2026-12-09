/**
 * Python: relative imports + class inheritance + ambiguous module disambiguation
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  getRelationships,
  runInlineProject,
  type PipelineResult,
  writeFixtureRepo,
  useDirectoryFixture,
  useFixture,
} from '../support/fixtures.js';
// ---------------------------------------------------------------------------
// Ancestor directory import: Python single-segment import resolved via ancestor walk
// Issue #417 — prevents cross-language misresolution when suffix matching picks .ts over .py
// ---------------------------------------------------------------------------
describe('Python ancestor directory import resolution (Issue #417)', () => {
  const result = useDirectoryFixture('lang-resolution/python-ancestor-import');

  it('resolves from middleware import to backend/middleware.py, not frontend/middleware.ts', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const middlewareImport = imports.find(
      (i) =>
        i.sourceFilePath === 'backend/services/auth.py' && i.targetFilePath.includes('middleware'),
    );
    assert.ok(middlewareImport);
    assert.equal(middlewareImport.targetFilePath, 'backend/middleware.py');
  });

  it('resolves depth-2 ancestor import: a/b/c/deep.py → a/utils.py (not suffix match)', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const utilsImport = imports.find(
      (i) => i.sourceFilePath === 'a/b/c/deep.py' && i.targetFilePath.includes('utils'),
    );
    assert.ok(utilsImport);
    assert.equal(utilsImport.targetFilePath, 'a/utils.py');
  });
});

// ---------------------------------------------------------------------------
// Multi-segment ancestor walk: `from services.sync import X` style imports
// from a sibling sub-package nested under a shared root directory.
//
// Before this fix, single-segment ancestor walks worked (`from middleware
// import X` from `backend/services/auth.py` → `backend/middleware.py`) but
// multi-segment dotted imports were only resolved against the workspace
// root. In a `backend/`-prefixed repo, `from services.sync import X` from
// `backend/routers/cron.py` would silently drop because `services/sync.py`
// does not exist at the workspace root — only `backend/services/sync.py`
// does. The fix mirrors the single-segment ancestor walk for multi-segment
// paths.
// ---------------------------------------------------------------------------
describe('Python multi-segment ancestor directory import resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-multi-segment-ancestor-import');

  it('resolves from services.sync import to backend/services/sync.py via ancestor walk', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const syncImport = imports.find(
      (i) =>
        i.sourceFilePath === 'backend/routers/cron.py' &&
        i.targetFilePath === 'backend/services/sync.py',
    );
    assert.notEqual(syncImport, undefined);
  });

  it('resolves from services.alerts import to backend/services/alerts.py via ancestor walk', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const alertsImport = imports.find(
      (i) =>
        i.sourceFilePath === 'backend/routers/cron.py' &&
        i.targetFilePath === 'backend/services/alerts.py',
    );
    assert.notEqual(alertsImport, undefined);
  });

  it('resolves from routers.alerts import to backend/routers/alerts.py (sibling sub-package)', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const routerImport = imports.find(
      (i) =>
        i.sourceFilePath === 'backend/routers/cron.py' &&
        i.targetFilePath === 'backend/routers/alerts.py',
    );
    assert.notEqual(routerImport, undefined);
  });
});

// ---------------------------------------------------------------------------
// Negative case for `hasRepoCandidate` widening: a vendored copy of an
// external package (e.g. `vendor/django/urls.py`) must not cause an external
// import like `from django.urls import path` issued from an unrelated file
// (`app/main.py`) to be treated as a local candidate. The ancestor-bounded
// nested check rejects vendored matches that don't sit on the importer's
// own ancestor path.
// ---------------------------------------------------------------------------
describe('Python multi-segment widening: vendored external package false-positive guard', () => {
  const result = useFixture('inline/vendored-django', {
    'app/main.py': `from django.urls import path

def boot():
    path("/")
`,
    'vendor/django/__init__.py': '',
    'vendor/django/urls.py': `def path(p):
    return p
`,
  });

  it('does not resolve from django.urls to vendor/django/urls.py from an unrelated importer', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const stray = imports.find(
      (i) => i.sourceFilePath === 'app/main.py' && i.targetFilePath === 'vendor/django/urls.py',
    );
    assert.equal(stray, undefined);
  });

  it('does not emit a CALLS edge from app/main.py:boot to vendor/django/urls.py:path', () => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (c) => c.sourceFilePath === 'app/main.py',
    );
    const stray = calls.find(
      (c) => c.target === 'path' && c.targetFilePath === 'vendor/django/urls.py',
    );
    assert.equal(stray, undefined);
  });
});

// ---------------------------------------------------------------------------
// src layout (#3949): `tests/` and `scripts/` import the package that lives
// under `src/`, as pytest and setuptools put `src/` on the import path.
// ---------------------------------------------------------------------------
describe('Python src layout: dotted imports from tests/ and scripts/ resolve into src/', () => {
  const result = useFixture('inline/src-layout', {
    'src/mypkg/__init__.py': '',
    'src/mypkg/core.py': `def compute(x):
    return x * 2
`,
    'src/mypkg/inside.py': `from mypkg.core import compute

def use_inside():
    return compute(1)
`,
    'tests/test_core.py': `from mypkg.core import compute

def test_compute():
    assert compute(2) == 4
`,
    'scripts/run.py': `import sys
sys.path.insert(0, "src")
from mypkg.core import compute

def main():
    print(compute(3))
`,
  });

  for (const { importer } of [
    { importer: 'src/mypkg/inside.py' },
    { importer: 'tests/test_core.py' },
    { importer: 'scripts/run.py' },
  ] as const) {
    it(`emits IMPORTS ${importer} → src/mypkg/core.py`, () => {
      const edge = getRelationships(result(), 'IMPORTS').find(
        (i) => i.sourceFilePath === importer && i.targetFilePath === 'src/mypkg/core.py',
      );
      assert.notEqual(edge, undefined);
    });
  }
});

// ---------------------------------------------------------------------------
// Workspace-root precedence: when both `services/sync.py` (root) and
// `backend/services/sync.py` (ancestor) exist, an importer at
// `backend/routers/cron.py` doing `from services.sync import X` resolves to
// the root file. Mirrors Python's `sys.path` semantics where the project
// root is searched before package-local namespaces.
// ---------------------------------------------------------------------------
describe('Python multi-segment resolution: workspace root wins over ancestor', () => {
  const result = useFixture('inline/root-precedence', {
    'services/__init__.py': '',
    'services/sync.py': `def root_marker():
    return "root"
`,
    'backend/__init__.py': '',
    'backend/services/__init__.py': '',
    'backend/services/sync.py': `def ancestor_marker():
    return "ancestor"
`,
    'backend/routers/__init__.py': '',
    'backend/routers/cron.py': `from services.sync import root_marker

def handler():
    return root_marker()
`,
  });

  it('resolves the import edge to the root services/sync.py, not backend/services/sync.py', () => {
    const imports = getRelationships(result(), 'IMPORTS').filter(
      (i) => i.sourceFilePath === 'backend/routers/cron.py',
    );
    const rootEdge = imports.find((i) => i.targetFilePath === 'services/sync.py');
    assert.notEqual(rootEdge, undefined);

    const ancestorEdge = imports.find((i) => i.targetFilePath === 'backend/services/sync.py');
    assert.equal(ancestorEdge, undefined);
  });
});

// ---------------------------------------------------------------------------
// Suffix-fallback determinism: when both root + ancestor walk miss but the
// suffix scan finds multiple candidates in unrelated trees, the resolver
// must pick the same file regardless of file-set insertion order. The
// previous implementation returned the first match in `Set` iteration
// order, which depended on file ingestion order and produced flapping
// edges across runs in multi-directory collision repos.
//
// Tie-break order: fewest path segments, then lexicographic.
// ---------------------------------------------------------------------------
describe('Python multi-segment resolution: suffix fallback determinism', () => {
  const result = useFixture('inline/suffix-determinism', {
    // Importer's package. The `app/services/marker.py` file makes the
    // `services` segment gate-pass under the ancestor-bounded
    // `hasRepoCandidate` check, but `app/services/sync.py` is
    // intentionally absent so the ancestor walk misses and the suffix
    // fallback fires.
    'app/services/marker.py': `def _marker(): return True
`,
    'app/main.py': `from services.sync import handler

def boot():
    return handler()
`,
    // Two suffix candidates outside the importer's ancestor tree.
    // `lib/services/sync.py` has 3 path segments, the alternative has
    // 4 — the deterministic pick is `lib/services/sync.py`.
    'lib/services/sync.py': `def handler():
    return "lib"
`,
    'tooling/extras/services/sync.py': `def handler():
    return "tooling"
`,
  });

  it('picks the shortest-path candidate (lib/services/sync.py) and only that one', () => {
    const imports = getRelationships(result(), 'IMPORTS').filter(
      (i) => i.sourceFilePath === 'app/main.py',
    );

    const libEdge = imports.find((i) => i.targetFilePath === 'lib/services/sync.py');
    assert.notEqual(libEdge, undefined);

    const toolingEdge = imports.find((i) => i.targetFilePath === 'tooling/extras/services/sync.py');
    assert.equal(toolingEdge, undefined);
  });
});

// ---------------------------------------------------------------------------
// Lexicographic tiebreak: when two suffix candidates have the same
// directory depth, the lexicographically smaller path wins. Without this,
// equal-depth collisions would still depend on file-set insertion order.
// ---------------------------------------------------------------------------
describe('Python multi-segment resolution: suffix fallback lexicographic tiebreak', () => {
  const result = useFixture('inline/suffix-lex-tiebreak', {
    // Same gate-passing pattern as the determinism test — non-init
    // marker file makes the `services` segment satisfy
    // `hasRepoCandidate` for an importer at `app/main.py`.
    'app/services/marker.py': `def _marker(): return True
`,
    'app/main.py': `from services.sync import handler

def boot():
    return handler()
`,
    // Both candidates have depth 3, so directory-depth alone cannot
    // disambiguate. Lexicographic order picks `alpha/...` over
    // `omega/...` regardless of which file was ingested first.
    'alpha/services/sync.py': `def handler():
    return "alpha"
`,
    'omega/services/sync.py': `def handler():
    return "omega"
`,
  });

  it('picks the lexicographically smaller path on equal-depth ties', () => {
    const imports = getRelationships(result(), 'IMPORTS').filter(
      (i) => i.sourceFilePath === 'app/main.py',
    );

    const alphaEdge = imports.find((i) => i.targetFilePath === 'alpha/services/sync.py');
    assert.notEqual(alphaEdge, undefined);

    const omegaEdge = imports.find((i) => i.targetFilePath === 'omega/services/sync.py');
    assert.equal(omegaEdge, undefined);
  });
});

// ---------------------------------------------------------------------------
// Insertion-order independence: re-runs the depth and lexicographic
// scenarios with the candidate files written in reverse order. The
// deterministic sort in `resolveAbsoluteFromFiles` should pick the same
// winner regardless. If a future refactor accidentally drops the sort
// and falls back to `Set` insertion order, these tests pin the
// regression directly.
// ---------------------------------------------------------------------------
describe('Python multi-segment resolution: suffix fallback insertion-order independence', () => {
  let depthRepoDir: string;
  let lexRepoDir: string;
  let depthResult: PipelineResult;
  let lexResult: PipelineResult;

  before(
    async () => {
      // Depth scenario, files written in reverse order: tooling first, lib
      // second. `writeFixtureRepo` iterates in object-property insertion
      // order, and the pipeline scanner's directory traversal is also
      // affected by mtime/inode order on most filesystems. The expected
      // winner is still `lib/services/sync.py` (depth 3 < depth 4).
      depthRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-suffix-determinism-rev-'));
      writeFixtureRepo(depthRepoDir, {
        'tooling/extras/services/sync.py': `def handler():
    return "tooling"
`,
        'lib/services/sync.py': `def handler():
    return "lib"
`,
        'app/services/marker.py': `def _marker(): return True
`,
        'app/main.py': `from services.sync import handler

def boot():
    return handler()
`,
      });
      depthResult = await runInlineProject('inline/suffix-determinism-rev', depthRepoDir, () => {});

      // Lexicographic scenario, files written in reverse order: omega first.
      // Expected winner is still `alpha/services/sync.py`.
      lexRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-suffix-lex-rev-'));
      writeFixtureRepo(lexRepoDir, {
        'omega/services/sync.py': `def handler():
    return "omega"
`,
        'alpha/services/sync.py': `def handler():
    return "alpha"
`,
        'app/services/marker.py': `def _marker(): return True
`,
        'app/main.py': `from services.sync import handler

def boot():
    return handler()
`,
      });
      lexResult = await runInlineProject('inline/suffix-lex-rev', lexRepoDir, () => {});
    },
    { timeout: 120000 },
  );

  after(() => {
    if (depthRepoDir !== undefined) fs.rmSync(depthRepoDir, { recursive: true, force: true });
    if (lexRepoDir !== undefined) fs.rmSync(lexRepoDir, { recursive: true, force: true });
  });

  it('depth tiebreak still picks lib/services/sync.py with reversed file-write order', () => {
    const imports = getRelationships(depthResult, 'IMPORTS').filter(
      (i) => i.sourceFilePath === 'app/main.py',
    );

    const libEdge = imports.find((i) => i.targetFilePath === 'lib/services/sync.py');
    assert.notEqual(libEdge, undefined);

    const toolingEdge = imports.find((i) => i.targetFilePath === 'tooling/extras/services/sync.py');
    assert.equal(toolingEdge, undefined);
  });

  it('lex tiebreak still picks alpha/services/sync.py with reversed file-write order', () => {
    const imports = getRelationships(lexResult, 'IMPORTS').filter(
      (i) => i.sourceFilePath === 'app/main.py',
    );

    const alphaEdge = imports.find((i) => i.targetFilePath === 'alpha/services/sync.py');
    assert.notEqual(alphaEdge, undefined);

    const omegaEdge = imports.find((i) => i.targetFilePath === 'omega/services/sync.py');
    assert.equal(omegaEdge, undefined);
  });
});
