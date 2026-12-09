import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  assertIncludes,
  edgeSet,
  getNodesByLabel,
  getNodesByLabelFull,
  getRelationships,
  getResolutionOutcomes,
  runInlineProject,
  type PipelineResult,
  useFixture,
  writeFixtureRepo,
  useDirectoryFixture,
} from '../support/fixtures.js';
import { compareCodeUnits } from '../../compare.mjs';

// ---------------------------------------------------------------------------
// Parent class resolution: EXTENDS edge
// ---------------------------------------------------------------------------
describe('Python parent resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-parent-resolution');

  it('detects BaseModel and User classes', () => {
    assert.deepEqual(getNodesByLabel(result(), 'Class'), ['BaseModel', 'User']);
  });

  it('emits EXTENDS edge: User → BaseModel', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    assert.equal(extends_.length, 1);
    assert.equal(extends_[0].source, 'User');
    assert.equal(extends_[0].target, 'BaseModel');
  });

  it('EXTENDS edge points to real graph node in base.py', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    const target = result().graph.getNode(extends_[0].rel.targetId);
    assert.ok(target);
    assert.equal(target.properties.filePath, 'models/base.py');
  });
});

// ---------------------------------------------------------------------------
// super().save() resolves to parent class's save method
// ---------------------------------------------------------------------------
describe('Python super resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-super-resolution');

  it('detects BaseModel, User, and Repo classes', () => {
    assert.deepEqual(getNodesByLabel(result(), 'Class'), ['BaseModel', 'Repo', 'User']);
  });
});

// ---------------------------------------------------------------------------
// Walrus operator: if (user := User("alice")): user.save()
// ---------------------------------------------------------------------------
describe('Python walrus operator type inference', () => {
  const result = useDirectoryFixture('lang-resolution/python-walrus-operator');

  it('detects User class with save and greet methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assertIncludes(getNodesByLabel(result(), 'Method'), ['save', 'greet']);
  });
});

// ---------------------------------------------------------------------------
// Class-level annotations: file-scope `user: User` disambiguates method calls
// ---------------------------------------------------------------------------
describe('Python class-level annotation resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-class-annotations');

  it('detects User and Repo classes, both with save methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Return type inference: user = get_user('alice'); user.save()
// Python's scanner captures ALL call assignments, enabling return type inference.
// ---------------------------------------------------------------------------
describe('Python return type inference', () => {
  const result = useDirectoryFixture('lang-resolution/python-return-type-inference');

  it('detects User class', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
  });

  it('detects get_user and save symbols', () => {
    // Python methods inside classes may be labeled Method or Function depending on nesting
    const allSymbols = new Set([
      ...getNodesByLabel(result(), 'Function'),
      ...getNodesByLabel(result(), 'Method'),
    ]);
    assert.ok(allSymbols.has('get_user'));
    assert.ok(allSymbols.has('save'));
  });
});

describe('Python nullable assignment result types (#3498)', () => {
  const result = useDirectoryFixture('lang-resolution/python-conditional-return-type');

  for (const source of ['two_factories', 'or_other'] as const) {
    it(`does not infer a single receiver type for ${source}`, () => {
      const saveCalls = getRelationships(result(), 'CALLS').filter(
        (edge) => edge.source === source && edge.target === 'save',
      );
      assert.equal(saveCalls.length, 0);
    });
  }
});

describe('Python module-qualified factory result types (#3498)', () => {
  const result = useDirectoryFixture('lang-resolution/python-module-factory-return');

  const methodCalls = (source: string) =>
    getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === source && edge.target === 'm')
      .map((edge) => edge.rel.targetId);

  for (const source of [
    'shadowed_namespace',
    'untyped_alias',
    'untyped_inline',
    'untyped_named',
  ] as const) {
    it(`does not guess a receiver type for ${source}`, () => {
      assert.deepEqual(methodCalls(source), []);
    });
  }

  it('records the untyped receivers as dropped sites instead of an exact miss', () => {
    const dropped = getResolutionOutcomes(result())
      .filter((outcome) => outcome.kind === 'suppressed')
      .filter(
        (outcome) => outcome.reason === 'receiver-unresolved' && outcome.filePath === 'callers.py',
      )
      .map((outcome) => `${outcome.range.startLine}:${outcome.name}`)
      .sort(compareCodeUnits);
    assert.deepEqual(dropped, ['27:make', '33:m', '37:m', '42:m']);
  });
});

// #3498: two shapes where the namespace's module is not the module that owns
// the return annotation. `import pkg.b` binds `pkg` but targets `pkg/b.py`, and
// `-> models.Order` is spelled against the producer's own `models` import, not
// the caller's. Both fail closed (no edge, a recorded drop) instead of
// borrowing the wrong class.
describe('Python namespace factory results that name another module (#3498)', () => {
  const result = useFixture('inline/namespace-factory', {
    'pkg/__init__.py': `class C1:
    def m(self):
        return 1


def make() -> C1:
    return C1()
`,
    'pkg/b.py': `class C2:
    def m(self):
        return 2


def make() -> C2:
    return C2()
`,
    'callers.py': `import pkg.b


def submodule_import():
    x = pkg.make()
    return x.m()


def submodule_import_inline():
    return pkg.make().m()
`,
    'shop/__init__.py': '',
    'shop/models.py': `class Order:
    def save(self):
        return 1
`,
    'shop/service.py': `from . import models


def get_order() -> models.Order:
    return models.Order()
`,
    'billing/__init__.py': '',
    'billing/models.py': `class Order:
    def save(self):
        return 2
`,
    'billing/views.py': `from . import models
import shop.service as svc


def producer_spelled_return():
    order = svc.get_order()
    return order.save()


def local_order():
    order = models.Order()
    return order.save()
`,
  });

  for (const { source, member, targets } of [
    { source: 'submodule_import', member: 'm', targets: [] },
    { source: 'submodule_import_inline', member: 'm', targets: [] },
    { source: 'producer_spelled_return', member: 'save', targets: [] },
  ] as const) {
    it(`resolves ${member} called from ${source} to ${targets}`, () => {
      assert.deepEqual(
        getRelationships(result(), 'CALLS')
          .filter((edge) => edge.source === source && edge.target === member)
          .map((edge) => edge.rel.targetId),
        targets,
      );
    });
  }

  it('records the undecided receivers as dropped sites', () => {
    const dropped = getResolutionOutcomes(result())
      .filter((outcome) => outcome.kind === 'suppressed')
      .filter((outcome) => outcome.reason === 'receiver-unresolved')
      .map((outcome) => `${outcome.filePath}:${outcome.range.startLine}:${outcome.name}`)
      .sort(compareCodeUnits);
    assert.deepEqual(dropped, ['billing/views.py:7:save', 'callers.py:10:m', 'callers.py:6:m']);
  });
});

// #3498: the namespace lookup also runs in Phase 4, after the out-of-core seal
// has made `scopeTree.byId` throw. A partition whose namespace calls are all
// inline warms nothing before the seal, so the lookup must never need that walk.
// The seal is a memory optimization: the edges must match an in-memory run.
describe('Python inline namespace factory under the out-of-core scope seal (#3498)', () => {
  let inMemory: PipelineResult;
  let sealed: PipelineResult;
  let repoDir: string;
  let storeDir: string;

  before(
    async () => {
      repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-sealed-factory-'));
      storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-sealed-store-'));
      writeFixtureRepo(repoDir, {
        'mod.py': `class C:
    def m(self):
        return 1


def make() -> C:
    return C()
`,
        'callers.py': `import mod as rp


def inline_alias():
    return rp.make().m()
`,
      });
      inMemory = await runInlineProject('inline/sealed-factory', repoDir, () => {});
      const prev = process.env.GITNEXUS_DISK_SCOPE_INDEX;
      process.env.GITNEXUS_DISK_SCOPE_INDEX = '1';
      try {
        sealed = await runInlineProject('inline/sealed-factory', repoDir, () => {}, {
          parsedFileStorePath: storeDir,
        });
      } finally {
        if (prev === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
        else process.env.GITNEXUS_DISK_SCOPE_INDEX = prev;
      }
    },
    { timeout: 120000 },
  );

  after(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
    if (storeDir !== undefined) fs.rmSync(storeDir, { recursive: true, force: true });
  });

  const callEdges = (result: PipelineResult): string[] =>
    getRelationships(result, 'CALLS')
      .map((edge) => `${edge.source} -> ${edge.rel.targetId}`)
      .sort(compareCodeUnits);

  it('emits the same CALLS edges as the in-memory run', () => {
    assert.deepEqual(callEdges(sealed), callEdges(inMemory));
  });
});

// ---------------------------------------------------------------------------
// Issue #289: static/classmethod classes must have HAS_METHOD edges
// ---------------------------------------------------------------------------
describe('Python static/classmethod class resolution (issue #289)', () => {
  const result = useDirectoryFixture('lang-resolution/python-static-class-methods');

  it('detects UserService and AdminService classes', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('UserService'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('AdminService'));
  });

  it('detects all static/class methods as symbols', () => {
    const allSymbols = new Set([
      ...getNodesByLabel(result(), 'Function'),
      ...getNodesByLabel(result(), 'Method'),
    ]);
    assert.ok(allSymbols.has('find_user'));
    assert.ok(allSymbols.has('create_user'));
    assert.ok(allSymbols.has('from_config'));
    assert.ok(allSymbols.has('delete_user'));
  });

  it('emits HAS_METHOD edges linking static methods to their enclosing class', () => {
    // This is the core of issue #289: without HAS_METHOD, context() and impact()
    // return empty for classes whose methods are all @staticmethod/@classmethod
    const hasMethod = getRelationships(result(), 'HAS_METHOD');

    const userServiceMethods = hasMethod.filter((e) => e.source === 'UserService');
    assert.equal(userServiceMethods.length, 3); // find_user, create_user, from_config

    const adminServiceMethods = hasMethod.filter((e) => e.source === 'AdminService');
    assert.equal(adminServiceMethods.length, 2); // find_user, delete_user
  });
});

// ---------------------------------------------------------------------------
// Nullable receiver: user: User | None = find_user(); user.save()
// Python 3.10+ union syntax — stripNullable unwraps `User | None` → `User`
// ---------------------------------------------------------------------------
describe('Python nullable receiver resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-nullable-receiver');

  it('detects User and Repo classes, both with save methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Assignment chain propagation (Phase 4.3)
// ---------------------------------------------------------------------------
describe('Python assignment chain propagation', () => {
  const result = useDirectoryFixture('lang-resolution/python-assignment-chain');

  it('detects User and Repo classes each with a save method', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Python nullable (User | None) + assignment chain combined.
// Python 3.10+ union syntax is parsed as binary_operator by tree-sitter,
// stored as raw text "User | None" in TypeEnv. stripNullable's
// NULLABLE_KEYWORDS.has() path must resolve it at lookup time.
// ---------------------------------------------------------------------------
describe('Python nullable (User | None) + assignment chain combined', () => {
  const result = useDirectoryFixture('lang-resolution/python-nullable-chain');

  it('detects User and Repo classes each with a save method', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Python walrus operator (:=) assignment chain.
// Tests that extractPendingAssignment handles named_expression nodes
// in addition to regular assignment nodes.
// ---------------------------------------------------------------------------
describe('Python walrus operator (:=) assignment chain', () => {
  const result = useDirectoryFixture('lang-resolution/python-walrus-chain');

  it('detects User and Repo classes each with a save method', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Python match/case as-pattern binding: `case User() as u: u.save()`
// Tests Phase 6 extractPatternBinding for Python's match statement.
// ---------------------------------------------------------------------------
describe('Python match/case as-pattern type binding', () => {
  const result = useDirectoryFixture('lang-resolution/python-match-case');

  it('detects User and Repo classes each with a save method', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Chained method calls: svc.get_user().save()
// Tests that Python's scanner correctly handles method-call chains where
// the intermediate receiver type is inferred from the return type annotation.
// ---------------------------------------------------------------------------
describe('Python chained method call resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-chain-call');

  it('detects User, Repo, and UserService classes', () => {
    const classes = getNodesByLabel(result(), 'Class');
    assert.ok(classes.includes('User'));
    assert.ok(classes.includes('Repo'));
    assert.ok(classes.includes('UserService'));
  });

  it('detects get_user and save functions', () => {
    const allSymbols = new Set([
      ...getNodesByLabel(result(), 'Function'),
      ...getNodesByLabel(result(), 'Method'),
    ]);
    assert.ok(allSymbols.has('get_user'));
    assert.ok(allSymbols.has('save'));
  });
});

// ---------------------------------------------------------------------------
// for key, user in data.items() — dict.items() call iterable + tuple unpacking
// ---------------------------------------------------------------------------
describe('Python dict.items() for-loop resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-dict-items-loop');

  it('detects User class with save method', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
  });
});

// ---------------------------------------------------------------------------
// self.users member access iterable: for user in self.users
// ---------------------------------------------------------------------------
describe('Python member access iterable for-loop', () => {
  const result = useDirectoryFixture('lang-resolution/python-member-access-for-loop');

  it('detects User and Repo classes with save methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    assert.ok(getNodesByLabel(result(), 'Method').includes('save'));
  });
});

// ---------------------------------------------------------------------------
// Python for-loop with call_expression iterable: for user in get_users()
// Phase 7.3: call_expression iterable resolution via ReturnTypeLookup
// ---------------------------------------------------------------------------
describe('Python for-loop call_expression iterable resolution (Phase 7.3)', () => {
  const result = useDirectoryFixture('lang-resolution/python-for-call-expr');

  it('detects User and Repo classes with competing save methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
  });
});

// ---------------------------------------------------------------------------
// enumerate() for-loop: for i, k, v in enumerate(d.items())
// ---------------------------------------------------------------------------
describe('Python enumerate() for-loop resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-enumerate-loop');

  it('detects User class with save method', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
  });

  it('publishes no call from the invalid three-name enumerate loop', () => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.rel.sourceId === 'Function:app.py:process_users',
    );
    assert.deepEqual(calls, []);
  });

  it('does NOT resolve v.save() to a non-User target', () => {
    // i is the int index from enumerate — must not produce a spurious CALLS edge
    const calls = getRelationships(result(), 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_users' &&
        !c.targetFilePath?.includes('user.py'),
    );
    assert.equal(wrongSave, undefined);
  });
});

// ---------------------------------------------------------------------------
// Phase 8: Field/property type resolution — annotated attribute capture
// ---------------------------------------------------------------------------
describe('Field type resolution (Python)', () => {
  const result = useDirectoryFixture('lang-resolution/python-field-types');

  it('detects classes: Address, User', () => {
    assert.deepEqual(getNodesByLabel(result(), 'Class'), ['Address', 'User']);
  });

  it('detects Property nodes for Python annotated attributes', () => {
    const properties = getNodesByLabel(result(), 'Property');
    assert.ok(properties.includes('address'));
    assert.ok(properties.includes('name'));
    assert.ok(properties.includes('city'));
  });

  it('emits HAS_PROPERTY edges linking attributes to classes', () => {
    const propEdges = getRelationships(result(), 'HAS_PROPERTY');
    assert.equal(propEdges.length, 3);
    assert.ok(edgeSet(propEdges).includes('User → address'));
    assert.ok(edgeSet(propEdges).includes('User → name'));
    assert.ok(edgeSet(propEdges).includes('Address → city'));
  });

  it('populates field metadata (visibility, isStatic, isReadonly) on Property nodes', () => {
    const properties = getNodesByLabelFull(result(), 'Property');

    const city = properties.find((p) => p.name === 'city');
    assert.ok(city);
    assert.equal(city.properties.visibility, 'public');
    assert.equal(city.properties.isStatic, false);
    assert.equal(city.properties.isReadonly, false);
    assert.equal(city.properties.declaredType, 'str');

    const addr = properties.find((p) => p.name === 'address');
    assert.ok(addr);
    assert.equal(addr.properties.visibility, 'public');
    assert.equal(addr.properties.isStatic, false);
    assert.equal(addr.properties.declaredType, 'Address');
  });
});

// ---------------------------------------------------------------------------
// Phase 8: Field type disambiguation — both User and Address have save()
// ---------------------------------------------------------------------------
describe('Field type disambiguation (Python)', () => {
  const result = useDirectoryFixture('lang-resolution/python-field-type-disambig');

  it('detects both User#save and Address#save', () => {
    const methods = getNodesByLabel(result(), 'Method');
    const saveMethods = methods.filter((m) => m === 'save');
    assert.equal(saveMethods.length, 2);
  });
});

// ---------------------------------------------------------------------------
// ACCESSES write edges from assignment expressions
// ---------------------------------------------------------------------------
describe('Write access tracking (Python)', () => {
  const result = useDirectoryFixture('lang-resolution/python-write-access');

  it('emits ACCESSES write edges for attribute assignments', () => {
    const accesses = getRelationships(result(), 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    assert.equal(writes.length, 2);
    const nameWrite = writes.find((e) => e.target === 'name');
    const addressWrite = writes.find((e) => e.target === 'address');
    assert.ok(nameWrite);
    assert.equal(nameWrite.source, 'update_user');
    assert.ok(addressWrite);
    assert.equal(addressWrite.source, 'update_user');
  });
});

// ---------------------------------------------------------------------------
// Method chain binding (Phase 9C): get_user() → .get_city() → .save()
// ---------------------------------------------------------------------------
describe('Python method chain binding via unified fixpoint (Phase 9C)', () => {
  const result = useDirectoryFixture('lang-resolution/python-method-chain-binding');

  it('publishes no method calls past the missing User.get_city member', () => {
    const methods = getRelationships(result(), 'CALLS').filter(
      (edge) =>
        edge.rel.sourceId === 'Function:app.py:process_chain' && edge.targetLabel === 'Method',
    );
    assert.deepEqual(methods, []);
  });
});

// ---------------------------------------------------------------------------
// Phase B: Deep MRO — walkParentChain() at depth 2 (C→B→A)
// greet() is defined on A, accessed via C. Tests BFS depth-2 parent traversal.
// ---------------------------------------------------------------------------
describe('Python grandparent method resolution via MRO (Phase B)', () => {
  const result = useDirectoryFixture('lang-resolution/python-grandparent-resolution');

  it('detects A, B, C, Greeting classes', () => {
    const classes = getNodesByLabel(result(), 'Class');
    assert.ok(classes.includes('A'));
    assert.ok(classes.includes('B'));
    assert.ok(classes.includes('C'));
    assert.ok(classes.includes('Greeting'));
  });

  it('emits EXTENDS edges: B→A, C→B', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    assert.ok(edgeSet(extends_).includes('B → A'));
    assert.ok(edgeSet(extends_).includes('C → B'));
  });
});

// ── Phase P: Default Parameter Arity Resolution ──────────────────────────
describe('Python default parameter arity resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-default-params');

  it('publishes one aggregate relationship for each caller and target despite repeated calls', () => {
    const targets = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.sourceId === 'Function:app.py:process')
      .map((edge) => edge.rel.targetId);
    assert.equal(targets.length, 2);
    assert.equal(new Set(targets).size, targets.length);
  });
});
