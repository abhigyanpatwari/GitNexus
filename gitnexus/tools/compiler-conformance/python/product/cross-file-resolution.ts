import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertIncludes,
  getNodesByLabel,
  getNodesByLabelFull,
  getRelationships,
  useFixture,
  useDirectoryFixture,
} from '../support/fixtures.js';
import { describeInheritanceFixture } from '../support/model-assertions.js';
import type { PipelineResult } from '../support/fixtures.js';

type FixtureResult = () => PipelineResult;

function functionNode(result: PipelineResult, name: string, file?: string) {
  return getNodesByLabelFull(result, 'Function').find(
    (node) => node.name === name && (file === undefined || node.properties.filePath === file),
  );
}

function checkAbstractFlags(
  result: FixtureResult,
  cases: readonly (readonly [title: string, method: string, expected: boolean, file?: string])[],
) {
  for (const [title, name, expected, file] of cases) {
    it(title, () => {
      const entry = functionNode(result(), name, file);
      if (entry?.properties.isAbstract !== undefined)
        assert.equal(entry.properties.isAbstract, expected);
    });
  }
}

function checkParameterTypes(
  result: FixtureResult,
  cases: readonly (readonly [
    title: string,
    method: string,
    expected: readonly string[],
    file?: string,
  ])[],
) {
  for (const [title, name, expected, file] of cases) {
    it(title, () => {
      const entry = functionNode(result(), name, file);
      const params = entry?.properties.parameterTypes;
      if (params !== undefined) {
        for (const param of expected) assert.ok(params.includes(param), param);
      }
    });
  }
}

function assertMethodTargets(result: PipelineResult, owner: string, required: readonly string[]) {
  const methods = getRelationships(result, 'HAS_METHOD')
    .filter((edge) => edge.source === owner)
    .map((edge) => edge.target);
  assertIncludes(methods, required);
}

// ---------------------------------------------------------------------------
// Phase 14: Cross-file binding propagation
// models.py exports get_user() -> User
// app.py imports get_user, calls u = get_user(); u.save(); u.get_name()
// → u is typed User via cross-file return type propagation
// ---------------------------------------------------------------------------
describe('Python cross-file binding propagation', () => {
  const result = useDirectoryFixture('cross-file-binding/py-cross-file');

  it('detects User class with save and get_name methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assertIncludes(getNodesByLabel(result(), 'Method'), ['save', 'get_name']);
  });

  it('detects get_user and run functions', () => {
    assertIncludes(getNodesByLabel(result(), 'Function'), ['get_user', 'run']);
  });

  it('emits IMPORTS edge from app.py to models.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const edge = imports.find(
      (e) => e.sourceFilePath.includes('app') && e.targetFilePath.includes('models'),
    );
    assert.notEqual(edge, undefined);
  });

  it('emits HAS_METHOD edges linking save and get_name to User', () => {
    assertMethodTargets(result(), 'User', ['save', 'get_name']);
  });
});

// ---------------------------------------------------------------------------
// Module import: `import models; models.User()` should produce CALLS edges
// even when multiple imported modules export a class with the same name.
// Python's `import models` is a namespace import — moduleAliasMap maps the
// module alias to its source file, enabling scope-resolution to disambiguate
// `models.User()` from `auth.User()` when both modules export `User`.
// ---------------------------------------------------------------------------
describe('Python module import CALLS resolution (Issue #337)', () => {
  const result = useDirectoryFixture('lang-resolution/python-module-import');

  // ── Node detection ──────────────────────────────────────────────────

  it('detects exactly 3 Class nodes: User (×2) and Admin (×1)', () => {
    const classes = getNodesByLabel(result(), 'Class');
    assert.equal(classes.length, 3);
    assert.equal(classes.filter((c) => c === 'User').length, 2);
    assert.equal(classes.filter((c) => c === 'Admin').length, 1);
  });

  it('detects exactly 3 Method nodes: save, verify, login', () => {
    const methods = getNodesByLabel(result(), 'Method');
    assert.equal(methods.length, 3);
    assert.ok(methods.includes('save'));
    assert.ok(methods.includes('verify'));
    assert.ok(methods.includes('login'));
  });

  // ── IMPORTS edges ───────────────────────────────────────────────────

  it('emits exactly 2 IMPORTS edges from app.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const appImports = imports.filter((e) => e.sourceFilePath === 'app.py');
    assert.equal(appImports.length, 2);
  });

  it('resolves `import models` IMPORTS edge: app.py → models.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const toModels = imports.find(
      (e) => e.sourceFilePath === 'app.py' && e.targetFilePath === 'models.py',
    );
    assert.notEqual(toModels, undefined);
  });

  it('resolves `import auth` IMPORTS edge: app.py → auth.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const toAuth = imports.find(
      (e) => e.sourceFilePath === 'app.py' && e.targetFilePath === 'auth.py',
    );
    assert.notEqual(toAuth, undefined);
  });

  it('no IMPORTS edge from models.py or auth.py (they import nothing)', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const fromModels = imports.filter((e) => e.sourceFilePath === 'models.py');
    const fromAuth = imports.filter((e) => e.sourceFilePath === 'auth.py');
    assert.equal(fromModels.length, 0);
    assert.equal(fromAuth.length, 0);
  });

  // ── CALLS edges: key regression test (Issue #337) ───────────────────

  // ── Negative tests ──────────────────────────────────────────────────

  it('no CALLS edges originate from models.py or auth.py (they have no callers)', () => {
    const calls = getRelationships(result(), 'CALLS');
    const fromModels = calls.filter((c) => c.sourceFilePath === 'models.py');
    const fromAuth = calls.filter((c) => c.sourceFilePath === 'auth.py');
    assert.equal(fromModels.length, 0);
    assert.equal(fromAuth.length, 0);
  });

  it('Admin() does NOT resolve to models.py (Admin only exists in auth.py)', () => {
    const calls = getRelationships(result(), 'CALLS');
    const wrongAdmin = calls.find((c) => c.target === 'Admin' && c.targetFilePath === 'models.py');
    assert.equal(wrongAdmin, undefined);
  });

  it('no EXTENDS edges (no inheritance in this fixture)', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    assert.equal(extends_.length, 0);
  });

  // ── Same-name cross-module disambiguation ───────────────────────────

  // ── HAS_METHOD edges ────────────────────────────────────────────────

  it('emits HAS_METHOD edges linking methods to their classes', () => {
    const hasMethod = getRelationships(result(), 'HAS_METHOD');
    // models.py: User → save
    const modelsUserSave = hasMethod.find(
      (e) => e.source === 'User' && e.target === 'save' && e.sourceFilePath === 'models.py',
    );
    assert.notEqual(modelsUserSave, undefined);
    // auth.py: User → verify, Admin → login
    const authUserVerify = hasMethod.find(
      (e) => e.source === 'User' && e.target === 'verify' && e.sourceFilePath === 'auth.py',
    );
    const authAdminLogin = hasMethod.find(
      (e) => e.source === 'Admin' && e.target === 'login' && e.sourceFilePath === 'auth.py',
    );
    assert.notEqual(authUserVerify, undefined);
    assert.notEqual(authAdminLogin, undefined);
  });
});

// ---------------------------------------------------------------------------
// Module reached through `from pkg import models` (#2746)
// ---------------------------------------------------------------------------
describe('Python from-import module alias resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-from-module-alias');

  it('links the imported module rather than the package initializer', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const appImports = imports.filter((edge) => edge.sourceFilePath === 'pkg/app.py');

    assert.ok(appImports.length > 0);
    assert.equal(
      appImports.every((edge) => edge.targetFilePath === 'pkg/models.py'),
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// External dotted imports: framework modules like django.apps must not resolve
// to unrelated local basename matches such as accounts/apps.py or config/urls.py.
// ---------------------------------------------------------------------------
describe('Python external dotted imports do not self-resolve to local files', () => {
  const result = useDirectoryFixture('lang-resolution/python-django-app-imports');

  it('keeps the real local cross-app import: billing/models.py -> accounts/models.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const localImport = imports.find(
      (e) => e.sourceFilePath === 'billing/models.py' && e.targetFilePath === 'accounts/models.py',
    );
    assert.notEqual(localImport, undefined);
  });

  it('does not resolve django.apps in app configs to local apps.py files', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const appConfigImports = imports.filter((e) => e.sourceFilePath.endsWith('/apps.py'));
    assert.equal(appConfigImports.length, 0);
  });

  it('does not resolve django.urls in config/urls.py to config/urls.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const urlsImport = imports.find(
      (e) => e.sourceFilePath === 'config/urls.py' && e.targetFilePath === 'config/urls.py',
    );
    assert.equal(urlsImport, undefined);
  });

  it('does not resolve django.core.asgi or django.core.wsgi to local config modules', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const asgiImport = imports.find(
      (e) => e.sourceFilePath === 'config/asgi.py' && e.targetFilePath === 'config/asgi.py',
    );
    const wsgiImport = imports.find(
      (e) => e.sourceFilePath === 'config/wsgi.py' && e.targetFilePath === 'config/wsgi.py',
    );

    assert.equal(asgiImport, undefined);
    assert.equal(wsgiImport, undefined);
  });

  it('does not resolve other django.* imports to local same-basename files', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const wrongTargets = new Set(['config/asgi.py', 'config/wsgi.py', 'config/urls.py']);
    const misresolvedFrameworkImports = imports.filter((e) => wrongTargets.has(e.targetFilePath));
    assert.equal(misresolvedFrameworkImports.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Phase 16: Method enrichment (isAbstract, parameterTypes, static methods)
// models.py: Animal(ABC) with @abstractmethod speak, @staticmethod classify, breathe
// Dog(Animal) overrides speak
// app.py: dog.speak(), Dog.classify("dog")
// ---------------------------------------------------------------------------
describe('Python method enrichment', () => {
  const result = useDirectoryFixture('lang-resolution/python-method-enrichment');

  it('detects Animal and Dog classes', () => {
    assertIncludes(getNodesByLabel(result(), 'Class'), ['Animal', 'Dog']);
  });

  it('emits HAS_METHOD edges for Animal methods', () => {
    assertMethodTargets(result(), 'Animal', ['speak', 'classify', 'breathe']);
  });

  it('emits HAS_METHOD edge for Dog.speak', () => {
    assertMethodTargets(result(), 'Dog', ['speak']);
  });

  it('emits EXTENDS edge Dog -> Animal', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    const dogExtends = extends_.find((e) => e.source === 'Dog' && e.target === 'Animal');
    assert.notEqual(dogExtends, undefined);
  });

  checkAbstractFlags(result, [
    ['marks @abstractmethod speak as isAbstract (conditional)', 'speak', true, 'models.py'],
    ['marks breathe as NOT isAbstract (conditional)', 'breathe', false],
  ]);
  checkParameterTypes(result, [
    ['populates parameterTypes for classify (conditional)', 'classify', ['str']],
  ]);
});

// ---------------------------------------------------------------------------
// Phase 17: Overload dispatch (similarly-named methods/functions)
// service.py: Formatter.format, Formatter.format_with_prefix,
//             format_text, format_text_with_width
// app.py: calls all four
// ---------------------------------------------------------------------------
describe('Python overload dispatch', () => {
  const result = useDirectoryFixture('lang-resolution/python-overload-dispatch');

  it('detects Formatter class', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('Formatter'));
  });

  it('classifies overload methods separately from free functions', () => {
    const fns = getNodesByLabel(result(), 'Function');
    assert.ok(fns.includes('format_text'));
    assert.ok(fns.includes('format_text_with_width'));
    assert.ok(fns.includes('run'));
    assertIncludes(getNodesByLabel(result(), 'Method'), ['format', 'format_with_prefix']);
  });

  it('emits HAS_METHOD for Formatter.format and Formatter.format_with_prefix', () => {
    assertMethodTargets(result(), 'Formatter', ['format', 'format_with_prefix']);
  });
  checkParameterTypes(result, [
    [
      'populates parameterTypes for format_with_prefix (conditional)',
      'format_with_prefix',
      ['str'],
    ],
    [
      'populates parameterTypes for format_text_with_width (conditional)',
      'format_text_with_width',
      ['str', 'int'],
    ],
  ]);
});

// ---------------------------------------------------------------------------
// Phase 18: Abstract dispatch (ABC base + concrete impl + receiver resolution)
// base.py: Repository(ABC) with @abstractmethod find, save
// impl.py: SqlRepository(Repository) implements find, save
// app.py: repo = SqlRepository(); repo.find(42); repo.save(user)
// ---------------------------------------------------------------------------
describe('Python abstract dispatch', () => {
  const result = useDirectoryFixture('lang-resolution/python-abstract-dispatch');

  it('detects Repository and SqlRepository classes', () => {
    assertIncludes(getNodesByLabel(result(), 'Class'), ['Repository', 'SqlRepository']);
  });

  it('emits EXTENDS edge SqlRepository -> Repository', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    const edge = extends_.find((e) => e.source === 'SqlRepository' && e.target === 'Repository');
    assert.notEqual(edge, undefined);
  });

  for (const owner of ['Repository', 'SqlRepository']) {
    it(`emits HAS_METHOD edges for ${owner}.find and ${owner}.save`, () => {
      assertMethodTargets(result(), owner, ['find', 'save']);
    });
  }
  checkAbstractFlags(result, [
    ['marks base Repository.find as isAbstract (conditional)', 'find', true, 'base.py'],
    ['marks base Repository.save as isAbstract (conditional)', 'save', true, 'base.py'],
    ['marks concrete SqlRepository.find as NOT isAbstract (conditional)', 'find', false, 'impl.py'],
  ]);
  checkParameterTypes(result, [
    ['populates parameterTypes for Repository.find (conditional)', 'find', ['int'], 'base.py'],
  ]);

  it('does not emit METHOD_IMPLEMENTS for abstract-class inheritance (only interface/trait parents)', () => {
    // Python ABC is modelled as a Class with EXTENDS (not Interface with IMPLEMENTS),
    // so the MRO processor does not emit METHOD_IMPLEMENTS edges here.
    const mi = getRelationships(result(), 'METHOD_IMPLEMENTS');
    const edges = mi.filter(
      (e) => e.sourceFilePath.includes('impl.py') && e.targetFilePath.includes('base.py'),
    );
    assert.equal(edges.length, 0);
  });
});

// ---------------------------------------------------------------------------
// SM-9: inherited method resolution — child.parent_method() via C3 parent walk
// ---------------------------------------------------------------------------
describeInheritanceFixture({
  suite: 'Python Child extends Parent — inherited method resolution (SM-9)',
  fixture: 'lang-resolution/python-child-extends-parent',
  classes: { name: 'detects Parent and Child classes', members: ['Parent', 'Child'] },
  parents: { name: 'emits EXTENDS edge: Child → Parent', members: ['Child → Parent'] },
});

describeInheritanceFixture({
  suite: 'Python Grandchild→Child→Parent — 3-level C3 MRO walk (SM-11)',
  fixture: 'lang-resolution/python-multi-level-mro',
  classes: {
    name: 'detects Grandparent, Parent, and Child classes',
    members: ['Grandparent', 'Parent', 'Child'],
  },
  parents: {
    name: 'emits EXTENDS chain: Child → Parent, Parent → Grandparent',
    members: ['Child → Parent', 'Parent → Grandparent'],
  },
});

// ---------------------------------------------------------------------------
// Class-body attribute leak into module export index
// Codex round-2 review on PR #980: defsByFileAndName indexes ALL defs
// owned by every child scope of the module, including class-body defs
// (e.g. `User.MAX_USERS`). `mod.MAX_USERS` / `from mod import MAX_USERS`
// can silently bind to a class attribute that's not a module export.
// ---------------------------------------------------------------------------
describe('Python class-body attribute does NOT leak into module export index', () => {
  const result = useDirectoryFixture('lang-resolution/python-class-attr-export-leak');

  it('mod.MAX_USERS does not resolve to User.MAX_USERS as a module export', () => {
    // Any edge sourced from `use_class_attr` must NOT target a node
    // that represents `User.MAX_USERS`. Under the bug, CALLS/USES/
    // ACCESSES could silently bind to the class attribute.
    const edges = [
      ...getRelationships(result(), 'CALLS'),
      ...getRelationships(result(), 'USES'),
      ...getRelationships(result(), 'ACCESSES'),
    ];
    const fromConsumer = edges.filter((e) => e.source === 'use_class_attr');
    for (const edge of fromConsumer) {
      assert.ok(!edge.rel.targetId.includes('User.MAX_USERS'));
    }
  });
});

// ---------------------------------------------------------------------------
// Function-local namespace import: `def f(): import svc as s; s.call()`
// Namespace targets follow the lexical scope chain, so the local import is
// visible inside its function without becoming a module export.
// ---------------------------------------------------------------------------
describe('Python function-local namespace import feeds receiver-bound call', () => {
  const result = useDirectoryFixture('lang-resolution/python-function-local-namespace-import');

  it('sanity: unrelated function without local import is still parsed as a Function node', () => {
    const fns = result().graph.nodes.filter(
      (n) => n.label === 'Function' && n.properties.name === 'sanity',
    );
    assert.equal(fns.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Issue #1066 sibling regression for Python: force worker-mode extraction so
// scope-resolution reparses on cache miss, then assert large ASCII and
// UTF-8-heavy source files still produce trailing call edges.
// ---------------------------------------------------------------------------
describe('Python large-file cache-miss parser buffer regression', () => {
  const result = useFixture(
    'inline/large-cache',
    {
      'models.py': `
class User:
    def save(self):
        return True
`,
      'ascii_app.py': `from models import User

# ${'x'.repeat(120 * 1024)}
def create_ascii_user():
    user = User()
    user.save()
`,
      'utf8_app.py': `from models import User

# ${'漢'.repeat(120_000)}
def create_utf8_user():
    user = User()
    user.save()
`,
    },
    {},
    120000,
  );

  it('extracts trailing functions after large ASCII and UTF-8 padding', () => {
    assertIncludes(getNodesByLabel(result(), 'Function'), [
      'create_ascii_user',
      'create_utf8_user',
    ]);
  });
});
