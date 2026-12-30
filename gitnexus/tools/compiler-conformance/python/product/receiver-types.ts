import assert from 'node:assert/strict';
import {
  assertUserAndRepoDefinitions,
  assertUserExtendsBaseModel,
  describeInheritanceFixture,
} from '../support/model-assertions.js';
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
import { ordered } from '../support/ordered.mjs';

function callEdges(result: PipelineResult): string[] {
  return ordered(
    getRelationships(result, 'CALLS').map((edge) => `${edge.source} -> ${edge.rel.targetId}`),
  );
}

function hasDefinitions(classes: readonly string[], methods: readonly string[] = []) {
  return (result: PipelineResult) => {
    assertIncludes(getNodesByLabel(result, 'Class'), classes);
    if (methods.length) assertIncludes(getNodesByLabel(result, 'Method'), methods);
  };
}

// A fixture keeps its original suite and test name. The six receiver ambiguity
// cases also require exactly two distinct method nodes named save.
for (const [suite, fixture, name, verify] of [
  [
    'Python walrus operator type inference',
    'lang-resolution/python-walrus-operator',
    'detects User class with save and greet methods',
    hasDefinitions(['User'], ['save', 'greet']),
  ],
  [
    'Python class-level annotation resolution',
    'lang-resolution/python-class-annotations',
    'detects User and Repo classes, both with save methods',
    assertUserAndRepoDefinitions,
  ],
  [
    'Python nullable receiver resolution',
    'lang-resolution/python-nullable-receiver',
    'detects User and Repo classes, both with save methods',
    assertUserAndRepoDefinitions,
  ],
  [
    'Python assignment chain propagation',
    'lang-resolution/python-assignment-chain',
    'detects User and Repo classes each with a save method',
    assertUserAndRepoDefinitions,
  ],
  [
    'Python nullable (User | None) + assignment chain combined',
    'lang-resolution/python-nullable-chain',
    'detects User and Repo classes each with a save method',
    assertUserAndRepoDefinitions,
  ],
  [
    'Python walrus operator (:=) assignment chain',
    'lang-resolution/python-walrus-chain',
    'detects User and Repo classes each with a save method',
    assertUserAndRepoDefinitions,
  ],
  [
    'Python match/case as-pattern type binding',
    'lang-resolution/python-match-case',
    'detects User and Repo classes each with a save method',
    assertUserAndRepoDefinitions,
  ],
  [
    'Python dict.items() for-loop resolution',
    'lang-resolution/python-dict-items-loop',
    'detects User class with save method',
    hasDefinitions(['User']),
  ],
  [
    'Python member access iterable for-loop',
    'lang-resolution/python-member-access-for-loop',
    'detects User and Repo classes with save methods',
    hasDefinitions(['User', 'Repo'], ['save']),
  ],
  [
    'Python for-loop call_expression iterable resolution (Phase 7.3)',
    'lang-resolution/python-for-call-expr',
    'detects User and Repo classes with competing save methods',
    hasDefinitions(['User', 'Repo']),
  ],
] as const) {
  describe(suite, () => {
    const result = useDirectoryFixture(fixture);
    it(name, () => verify(result()));
  });
}

// ---------------------------------------------------------------------------
// Parent class resolution: EXTENDS edge
// ---------------------------------------------------------------------------
describe('Python parent resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-parent-resolution');

  it('detects BaseModel and User classes', () => {
    assert.deepEqual(getNodesByLabel(result(), 'Class'), ['BaseModel', 'User']);
  });

  it('emits EXTENDS edge: User → BaseModel', () => {
    assertUserExtendsBaseModel(result());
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
// Return type inference: user = get_user('alice'); user.save()
// Python's scanner captures ALL call assignments, enabling return type inference.
// ---------------------------------------------------------------------------
function assertCallableNames(result: PipelineResult, names: readonly string[]) {
  // Nested Python definitions can appear under either label.
  const callables = [...getNodesByLabel(result, 'Function'), ...getNodesByLabel(result, 'Method')];
  assertIncludes(callables, names);
}

describe('Python return type inference', () => {
  const result = useDirectoryFixture('lang-resolution/python-return-type-inference');

  it('detects User class', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
  });

  it('detects get_user and save symbols', () => {
    assertCallableNames(result(), ['get_user', 'save']);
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
    const dropped = ordered(
      getResolutionOutcomes(result())
        .filter((outcome) => outcome.kind === 'suppressed')
        .filter(
          (outcome) =>
            outcome.reason === 'receiver-unresolved' && outcome.filePath === 'callers.py',
        )
        .map((outcome) => `${outcome.range.startLine}:${outcome.name}`),
    );
    assert.deepEqual(dropped, ['27:make', '33:m', '37:m', '42:m']);
  });
});

describe('Python awaited call results', () => {
  const result = useFixture('inline/awaited-call-results', {
    'models.py': `class User:
    active: bool = True

    def save(self):
        return "User.save"

    def copy(self):
        return "User.copy"


class Repo:
    active: bool = True

    async def find(self) -> User:
        return User()

    async def fetch(self) -> list[User]:
        return [User()]

    def save(self):
        return "Repo.save"


class Job:
    def __init__(self, result):
        self.result = result

    def __await__(self):
        yield from ()
        return self.result

    def copy(self):
        return "Job.copy"


async def load_user() -> User:
    return User()


async def load_users() -> list[User]:
    return [User()]


async def load_mapping() -> dict[Repo, User]:
    return {Repo(): User()}


async def load_reversed_mapping() -> dict[User, Repo]:
    return {User(): Repo()}


async def maybe_users() -> "list[User] | None":
    return [User()]


async def unique_users() -> set[User]:
    return {User()}


async def user_tuple() -> tuple[User, ...]:
    return (User(),)


async def mixed_tuple() -> tuple[User, list[User]]:
    return User(), []
`,
    'app.py': `import models
from models import (
    Job, Repo, User, load_mapping, load_reversed_mapping, load_user,
    load_users, mixed_tuple, unique_users, user_tuple,
)


async def assigned():
    user = await load_user()
    return user.save()


async def assigned_method(repo: Repo):
    user = await repo.find()
    return user.save()


async def assigned_module_function():
    user = await models.load_user()
    return user.save()


async def walrus():
    if user := await load_user():
        return user.save()


async def walrus_method(repo: Repo):
    if user := await repo.find():
        return user.save()


async def nullable(enabled: bool):
    user = await load_user() if enabled else None
    return user.save()


async def nullable_or():
    user = await load_user() or None
    return user.save()


async def looped():
    for user in await load_users():
        user.save()


async def rebound_parameter(user: Repo):
    user = await load_user()
    return user.save()


async def rebound_local():
    item = Repo()
    item.save()
    item = await load_user()
    item.save()


async def mapping_keys():
    for key in await load_mapping():
        key.save()


async def reversed_mapping_keys():
    for key in await load_reversed_mapping():
        key.save()


async def whole_list(repo: Repo):
    users = await repo.fetch()
    return users.copy()


async def indexed_list(repo: Repo):
    users = await repo.fetch()
    return users[0].copy()


async def iterate_list(repo: Repo):
    users = await repo.fetch()
    for user in users:
        user.save()


async def awaited_class():
    result = await Job([])
    return result.copy()


async def ordinary_class():
    job = Job([])
    return job.copy()


async def typed_await():
    result: User = await Job(User())
    return result.copy()


async def aliased_list():
    users = await models.maybe_users()
    alias = users
    alias.copy()
    return alias[0].copy()


async def aliased_job():
    result = await models.Job([])
    alias = result
    return alias.copy()


async def aliased_element():
    for user in await unique_users():
        alias = user
        alias.save()


async def assigned_mapping():
    mapping = await load_mapping()
    for key in mapping:
        key.save()


async def read_properties():
    item = Repo()
    before = item.active
    item = await load_user()
    return before, item.active


async def after_unknown_await():
    item = await Job([])
    item.copy()
    item = Repo()
    item.save()


async def iterate_tuple():
    for user in await user_tuple():
        user.save()


async def iterate_mixed_tuple():
    for item in await mixed_tuple():
        if isinstance(item, list):
            return item.copy()


async def rebound_in_loop(user: Repo):
    for _ in (0,):
        user.save()
        user = await load_user()
`,
  });

  for (const [source, method, owners] of [
    ['assigned', 'save', ['User']],
    ['assigned_method', 'save', ['User']],
    ['assigned_module_function', 'save', ['User']],
    ['walrus', 'save', ['User']],
    ['walrus_method', 'save', ['User']],
    ['nullable', 'save', ['User']],
    ['nullable_or', 'save', ['User']],
    ['looped', 'save', ['User']],
    ['rebound_parameter', 'save', ['User']],
    ['rebound_in_loop', 'save', ['Repo']],
    ['rebound_local', 'save', ['Repo', 'User']],
    ['mapping_keys', 'save', ['Repo']],
    ['reversed_mapping_keys', 'save', ['User']],
    ['whole_list', 'copy', []],
    ['indexed_list', 'copy', ['User']],
    ['iterate_list', 'save', ['User']],
    ['awaited_class', 'copy', []],
    ['ordinary_class', 'copy', ['Job']],
    ['typed_await', 'copy', ['User']],
    ['aliased_list', 'copy', ['User']],
    ['aliased_job', 'copy', []],
    ['aliased_element', 'save', ['User']],
    ['assigned_mapping', 'save', ['Repo']],
    ['after_unknown_await', 'copy', []],
    ['after_unknown_await', 'save', ['Repo']],
    ['iterate_tuple', 'save', ['User']],
    ['iterate_mixed_tuple', 'copy', []],
  ] as const) {
    it(`checks the exact ${method} targets in ${source}`, () => {
      assert.deepEqual(
        ordered(
          getRelationships(result(), 'CALLS')
            .filter((edge) => edge.source === source && edge.target === method)
            .map((edge) => edge.rel.targetId),
        ),
        owners.map((owner) => `Method:models.py:${owner}.${method}#0`),
      );
    });
  }

  it('preserves property reads on both sides of an awaited reassignment', () => {
    assert.deepEqual(
      ordered(
        getRelationships(result(), 'ACCESSES')
          .filter((edge) => edge.source === 'read_properties' && edge.target === 'active')
          .map((edge) => edge.rel.targetId),
      ),
      ['Property:models.py:Repo.active', 'Property:models.py:User.active'],
    );
  });
});

// A dotted import binds the parent package. A qualified return annotation in
// another module must still be interpreted in the producer's own scope.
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
    { source: 'submodule_import', member: 'm', targets: ['Method:pkg/__init__.py:C1.m#0'] },
    { source: 'submodule_import_inline', member: 'm', targets: ['Method:pkg/__init__.py:C1.m#0'] },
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
    const dropped = ordered(
      getResolutionOutcomes(result())
        .filter((outcome) => outcome.kind === 'suppressed')
        .filter((outcome) => outcome.reason === 'receiver-unresolved')
        .map((outcome) => `${outcome.filePath}:${outcome.range.startLine}:${outcome.name}`),
    );
    assert.deepEqual(dropped, ['billing/views.py:7:save']);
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
    assertIncludes(getNodesByLabel(result(), 'Class'), ['UserService', 'AdminService']);
  });

  it('detects all static/class methods as symbols', () => {
    assertCallableNames(result(), ['find_user', 'create_user', 'from_config', 'delete_user']);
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
    assertCallableNames(result(), ['get_user', 'save']);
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
describeInheritanceFixture({
  suite: 'Python grandparent method resolution via MRO (Phase B)',
  fixture: 'lang-resolution/python-grandparent-resolution',
  classes: { name: 'detects A, B, C, Greeting classes', members: ['A', 'B', 'C', 'Greeting'] },
  parents: { name: 'emits EXTENDS edges: B→A, C→B', members: ['B → A', 'C → B'] },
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
