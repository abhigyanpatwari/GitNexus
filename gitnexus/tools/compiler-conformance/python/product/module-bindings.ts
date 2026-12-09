import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  getNodesByLabel,
  getRelationships,
  runInlineProject,
  useFixture,
  writeFixtureRepo,
  useDirectoryFixture,
} from '../support/fixtures.js';

// ---------------------------------------------------------------------------
// Dotted imports: package prefixes must not borrow the leaf module's bindings
// ---------------------------------------------------------------------------
describe('Python dotted import package ownership', () => {
  let repoDir: string;

  it('compares inline/package-ownership with CPython', { timeout: 60000 }, async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-package-ownership-'));
    writeFixtureRepo(repoDir, {
      'app.py': `import pkg.db
import hidden_pkg.leaf
import deep.nested

def construct():
    return pkg.User().save()

def hidden_on_package():
    return hidden_pkg.hidden()

def visible_on_leaf():
    return hidden_pkg.leaf.hidden()

def root_member():
    return deep.marker()

def nested_member():
    return deep.nested.marker()

def renamed_member():
    return pkg.renamed()
`,
      'pkg/__init__.py': 'from .db import User\nfrom .bridge import renamed\n__all__ = []\n',
      'pkg/db.py': 'class User:\n    def save(self):\n        return 1\n',
      'pkg/bridge.py': 'from .service import original as renamed\n',
      'pkg/service.py': 'def original():\n    return 2\n',
      'hidden_pkg/__init__.py': '',
      'hidden_pkg/leaf.py': 'from other import hidden\n',
      'other.py': 'def hidden():\n    return 3\n',
      'deep/__init__.py': 'from .root_service import marker\n',
      'deep/root_service.py': 'def marker():\n    return 4\n',
      'deep/nested/__init__.py': 'from .service import marker\n',
      'deep/nested/service.py': 'def marker():\n    return 5\n',
    });
    await runInlineProject('inline/package-ownership', repoDir, () => {});
  });

  after(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });
});

describe('Python namespace re-export visibility', () => {
  const result = useFixture('inline/reexport-visibility', {
    'pkg/__init__.py': '',
    'pkg/impl.py': `def run():
    return 1

class Service:
    def work(self):
        return 2

def _hidden():
    return 3
`,
    'pkg/named.py': `from .impl import run as renamed, Service, _hidden
__all__ = []
`,
    'pkg/chain.py': 'from .named import renamed as again\n',
    'pkg/star.py': 'from .impl import *\n',
    'pkg/restricted_impl.py': '__all__ = []\ndef run():\n    return 5\n',
    'pkg/restricted.py': 'from .restricted_impl import *\n',
    'pkg/private.py': `def setup():
    from .impl import run
    return run()

class Holder:
    from .impl import Service
`,
    'pkg/local.py': `from .impl import run

def run():
    return 4
`,
    'inner.py': `from pkg import impl as api

def inner_alias():
    from pkg import local as api
    return api.run()

def sibling():
    return api.run()

def local_only():
    from pkg import impl as scoped
    return scoped.run()

def absent_sibling():
    return scoped.run()

def outer():
    from pkg import local as scoped
    def closure():
        return scoped.run()
    return closure()
`,
    'consumer.py': `from pkg import named as ns, chain, star, private, local, restricted

def alias():
    return ns.renamed()

def hidden():
    return ns._hidden()

def chained():
    return chain.again()

def wildcard():
    return star.run()

def wildcard_private():
    return star._hidden()

def wildcard_restricted():
    return restricted.run()

def wildcard_nested():
    return star.work()

def not_exported():
    return private.run()

def not_exported_class():
    return private.Service().work()

def receiver_shadow(ns):
    return ns.renamed()

def local_member():
    return local.run()

def compound():
    return ns.Service().work()
`,
  });

  it('does not publish function-local or class-body imports as module members', () => {
    const callers = new Set([
      'Function:consumer.py:not_exported',
      'Function:consumer.py:not_exported_class',
    ]);
    const calls = getRelationships(result(), 'CALLS').filter((edge) =>
      callers.has(edge.rel.sourceId),
    );
    assert.deepEqual(calls, []);
  });
});

// ---------------------------------------------------------------------------
// Bare import: `import user` from services/auth.py resolves to services/user.py
// not models/user.py, even though models/ is indexed first (proximity wins)
// ---------------------------------------------------------------------------
describe('Python bare import resolution (proximity over index order)', () => {
  const result = useDirectoryFixture('lang-resolution/python-bare-import');

  it('detects User in models/ and UserService in services/', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('UserService'));
  });

  it('resolves `import user` from services/auth.py to services/user.py, not models/user.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const imp = imports.find((e) => e.sourceFilePath === 'services/auth.py');
    assert.ok(imp);
    assert.equal(imp.targetFilePath, 'services/user.py');
    assert.notEqual(imp.targetFilePath, 'models/user.py');
  });
});

// ---------------------------------------------------------------------------
// #2826 — unaliased multi-segment namespace import.
//
// `import pkg.db` binds only `pkg`, but the receiver text at the call site is
// the whole dotted path `pkg.db`. Every sibling spelling binds a single-segment
// name and so already resolved; this one fell between the namespace-receiver
// case (keyed on the local binding) and the qualified-receiver hook (C++ only).
//
// The three sibling rows are controls, not decoration: a run where they also
// broke would say nothing about the row under test.
// ---------------------------------------------------------------------------
describe('Python unaliased multi-segment namespace import (#2826)', () => {
  let repoDir: string;

  it('compares inline/dotted-ns with CPython', { timeout: 60000 }, async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-dotted-ns-'));
    writeFixtureRepo(repoDir, {
      'pkg/__init__.py': '',
      'pkg/db.py': `class Model:
    pass


def session_scope():
    return "db"
`,
      // Same member name in a sibling module: makes a cross-resolution visible
      // instead of letting the right answer and a lucky answer look identical.
      'pkg/cache.py': `def session_scope():
    return "cache"
`,
      'pkg/sub/__init__.py': '',
      'pkg/sub/deep.py': `def deep_fn():
    return "deep"
`,
      'caller_dotted.py': `import pkg.db

def uses_dotted():
    return pkg.db.session_scope()
`,
      'caller_from.py': `from pkg.db import session_scope

def uses_from():
    return session_scope()
`,
      'caller_alias.py': `import pkg.db as pdb

def uses_alias():
    return pdb.session_scope()
`,
      'caller_frommod.py': `from pkg import db

def uses_from_module_attr():
    return db.session_scope()
`,
      'caller_two_pkgs.py': `import pkg.db
import pkg.cache

def uses_db():
    return pkg.db.session_scope()

def uses_cache():
    return pkg.cache.session_scope()
`,
      'caller_deep.py': `import pkg.sub.deep

def uses_deep():
    return pkg.sub.deep.deep_fn()
`,
      'caller_construct.py': `import pkg.db

def builds():
    return pkg.db.Model()
`,
    });
    await runInlineProject('inline/dotted-ns', repoDir, () => {});
  });

  after(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// #2826 follow-up — a namespace receiver shadowed by a local declaration.
//
// Case 1 (namespace receiver) in `receiver-bound-calls.ts` consulted the
// per-file namespace map with no lexical guard at all, so a parameter or local
// named like the imported package still resolved through the import. That is a
// WRONG edge, not a missing one, and it predates the dotted-path key — the
// single-segment rows below fail the same way without the guard.
// ---------------------------------------------------------------------------
describe('Python namespace receiver shadowed by a local binding (#2826)', () => {
  let repoDir: string;

  it('compares inline/ns-shadow with CPython', { timeout: 60000 }, async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-ns-shadow-'));
    writeFixtureRepo(repoDir, {
      'pkg/__init__.py': '',
      'pkg/db.py': `def session_scope():
    return "db"
`,
      'single.py': `def session_scope():
    return "single"
`,
      'caller_dotted.py': `import pkg.db

def clean_dotted():
    return pkg.db.session_scope()

def param_shadow_dotted(pkg):
    return pkg.db.session_scope()

def local_shadow_dotted():
    pkg = object()
    return pkg.db.session_scope()
`,
      'caller_single.py': `import single

def clean_single():
    return single.session_scope()

def param_shadow_single(single):
    return single.session_scope()

def local_shadow_single():
    single = object()
    return single.session_scope()
`,
    });
    await runInlineProject('inline/ns-shadow', repoDir, () => {});
  });

  after(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// #2826 follow-up — `import a.b.c` binds THREE receiver spellings, not one.
//
// Python makes `a`, `a.b` and `a.b.c` all callable off a single import, and
// each names a DIFFERENT file. The namespace map originally keyed only the
// bound name `a`, pointed at the LEAF module — wrong in both directions:
// `a.helper()` resolved into the leaf whenever it happened to export `helper`
// (a wrong edge, preferring a decoy over the real definition), and `a.b.mid()`
// resolved to nothing.
// ---------------------------------------------------------------------------
describe('Python dotted import binds every package prefix (#2826)', () => {
  let repoDir: string;

  it('compares inline/prefix with CPython', { timeout: 60000 }, async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-prefix-'));
    writeFixtureRepo(repoDir, {
      // `helper` exists in BOTH the package and the leaf. Without the fix the
      // root key points at the leaf and the decoy wins, so this pair is what
      // makes the wrong edge visible rather than merely plausible.
      'a/__init__.py': `def helper():
    return "package"
`,
      'a/b/__init__.py': `def mid_fn():
    return "mid"
`,
      'a/b/c.py': `def helper():
    return "leaf-decoy"


def leaf_fn():
    return "leaf"
`,
      'caller.py': `import a.b.c

def uses_leaf():
    return a.b.c.leaf_fn()

def uses_mid():
    return a.b.mid_fn()

def uses_root():
    return a.helper()
`,
    });
    await runInlineProject('inline/prefix', repoDir, () => {});
  });

  after(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });
});
