import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertIncludes,
  getNodesByLabel,
  getRelationships,
  useFixture,
  useDirectoryFixture,
} from '../support/fixtures.js';
import { compareCodeUnits } from '../../compare.mjs';

// ---------------------------------------------------------------------------
// Constructor-inferred type resolution: user = User(); user.save() → User.save
// Cross-file SymbolTable verification (no explicit type annotations)
// ---------------------------------------------------------------------------
describe('Python constructor-inferred type resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-constructor-type-inference');

  it('detects User and Repo classes, both with save methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Constructor-call resolution: User("alice") resolves to User class
// ---------------------------------------------------------------------------
describe('Python constructor-call resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-constructor-calls');

  it('detects User class with __init__ and save methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assertIncludes(getNodesByLabel(result(), 'Method'), ['__init__', 'save']);
    assert.ok(getNodesByLabel(result(), 'Function').includes('process'));
  });

  it('resolves import from app.py to models.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const imp = imports.find((e) => e.source === 'app.py' && e.targetFilePath === 'models.py');
    assert.notEqual(imp, undefined);
  });

  it('emits HAS_METHOD from User class to __init__ and save', () => {
    const hasMethod = getRelationships(result(), 'HAS_METHOD');
    const initEdge = hasMethod.find((e) => e.source === 'User' && e.target === '__init__');
    const saveEdge = hasMethod.find((e) => e.source === 'User' && e.target === 'save');
    assert.notEqual(initEdge, undefined);
    assert.notEqual(saveEdge, undefined);
  });
});

// ---------------------------------------------------------------------------
// #3950: a bare call naming exactly one class (`Plain(1)`) constructs it and
// links to the Class node. A callable of the same name still wins; a name
// with no class binding or two class bindings emits nothing new.
// ---------------------------------------------------------------------------
describe('Python bare class call links to the Class (#3950)', () => {
  const run = useFixture('inline/bare-class-call', {
    'models.py': `from dataclasses import dataclass


class Plain:
    def __init__(self, x):
        self.x = x


@dataclass
class Point:
    x: int


class Base:
    def __init__(self, x):
        self.x = x


class Child(Base):
    pass


def build_local():
    return Plain(2)
`,
    'core.py': `from models import Plain, Point


def helper():
    return 1


def use_helper():
    return helper()


def make_plain():
    return Plain(1)


def make_point():
    return Point(1)
`,
    'aliased.py': `from models import Plain as P


def make_aliased():
    return P(1)
`,
    'inherit.py': `from models import Child


def make_child():
    return Child(1)
`,
    'later.py': `def make_later():
    return Later()


class Later:
    pass


def make_nested():
    class Inner:
        pass

    return Inner()
`,
    'errors.py': `class MyError(Exception):
    pass


def fail_local():
    raise MyError()


def fail_builtin():
    raise ValueError()


class Factory:
    @classmethod
    def create(cls):
        return cls()
`,
    'shadow.py': `from models import Plain


def Plain(x):
    return x


def make_shadowed():
    return Plain(1)
`,
    'fast.py': `class Codec:
    pass
`,
    'slow.py': `class Codec:
    pass
`,
    'conditional.py': `try:
    from fast import Codec
except ImportError:
    from slow import Codec


def make_codec():
    return Codec()
`,
    'qualified.py': `import models


def make_qualified():
    return models.Plain(4)
`,
    'module_level.py': `from models import Plain

INSTANCE = Plain(5)
`,
    'star_classes.py': `class Shadowed:
    pass
`,
    'star_values.py': `Shadowed = 1
`,
    'star_shadow.py': `from star_classes import *
from star_values import *


def make_star_shadowed():
    return Shadowed(1)
`,
  });

  for (const { caller, file, publications } of [
    { caller: 'build_local', file: 'models.py', publications: ['Class:local-call'] },
    { caller: 'make_plain', file: 'core.py', publications: ['Class:import-resolved'] },
    { caller: 'make_point', file: 'core.py', publications: ['Class:import-resolved'] },
    { caller: 'use_helper', file: 'core.py', publications: ['Function:local-call'] },
    {
      caller: 'make_aliased',
      file: 'aliased.py',
      publications: ['Class:import-resolved'],
    },
    {
      caller: 'make_child',
      file: 'inherit.py',
      publications: ['Class:import-resolved'],
    },
    { caller: 'make_later', file: 'later.py', publications: ['Class:local-call'] },
    { caller: 'make_nested', file: 'later.py', publications: ['Class:local-call'] },
    { caller: 'fail_local', file: 'errors.py', publications: ['Class:local-call'] },
    { caller: 'fail_builtin', file: 'errors.py', publications: [] },
    { caller: 'create', file: 'errors.py', publications: [] },
    {
      caller: 'make_shadowed',
      file: 'shadow.py',
      publications: ['Function:local-call'],
    },
    { caller: 'make_codec', file: 'conditional.py', publications: [] },
    { caller: 'make_star_shadowed', file: 'star_shadow.py', publications: [] },
    {
      caller: 'make_qualified',
      file: 'qualified.py',
      publications: ['Class:import-resolved'],
    },
    {
      caller: 'module_level.py',
      file: 'module_level.py',
      publications: ['Class:import-resolved'],
    },
  ] as const) {
    it(`publishes the expected node labels and reasons for ${caller}`, () => {
      const actual = getRelationships(run(), 'CALLS')
        .filter((c) => c.source === caller && c.sourceFilePath === file)
        .map((c) => `${c.targetLabel}:${c.rel.reason}`)
        .sort(compareCodeUnits);
      assert.deepEqual(actual, publications);
    });
  }
});

// ---------------------------------------------------------------------------
// self.save() resolves to enclosing class's own save method
// ---------------------------------------------------------------------------
describe('Python self resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-self-this-resolution');

  it('detects User and Repo classes, each with a save method', () => {
    assert.deepEqual(getNodesByLabel(result(), 'Class'), ['Repo', 'User']);
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});
