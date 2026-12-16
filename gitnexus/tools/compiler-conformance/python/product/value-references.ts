import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertIncludes,
  assertOneObject,
  getRelationships,
  useFixture,
} from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';
describe('Python value-reference edges (#3942, #3943)', () => {
  const result = useFixture('inline/value-references', {
    'config.py': `TIMEOUT = 30

def helper(x):
    return x
`,
    'app.py': `import asyncio
from config import TIMEOUT, helper

LOCAL_LIMIT = 5

def calls_directly():
    return helper(1)

def uses_constant():
    return TIMEOUT * 2

def uses_local_constant():
    return LOCAL_LIMIT + 1

async def passes_function():
    return await asyncio.to_thread(helper, 1)

def passes_function_sync(items):
    return list(map(helper, items))

def local_helper(x):
    return x

def passes_local_function(items):
    return sorted(items, key=local_helper)
`,
  });

  for (const [source, target, targetFilePath] of [
    ['uses_constant', 'TIMEOUT', 'config.py'],
    ['uses_local_constant', 'LOCAL_LIMIT', 'app.py'],
  ] as const) {
    it(`links ${source} to the module variable it reads`, () => {
      assertIncludes(getRelationships(result(), 'ACCESSES'), [
        { source, target, targetFilePath, targetLabel: 'Variable' },
      ]);
    });
  }

  for (const [source, target, targetFilePath] of [
    ['passes_function', 'helper', 'config.py'],
    ['passes_function_sync', 'helper', 'config.py'],
    ['passes_local_function', 'local_helper', 'app.py'],
  ] as const) {
    it(`links ${source} to the function it passes as a value`, () => {
      assertIncludes(getRelationships(result(), 'USES'), [
        {
          source,
          target,
          targetFilePath,
          targetLabel: 'Function',
          rel: { reason: 'scope-resolution: value-ref' },
        },
      ]);
      assert.deepEqual(
        getRelationships(result(), 'CALLS').filter(
          (edge) => edge.source === source && edge.target === target,
        ),
        [],
      );
    });
  }
});

describe('Python bare-read positions and lexical ownership', () => {
  const result = useFixture('inline/read-positions', {
    'config.py': `TIMEOUT = 30
X: int = 30

def read_annotated_here():
    return X
`,
    'reads.py': `from config import TIMEOUT, X

def compare(n):
    return n < TIMEOUT

def boolean(n):
    return n or TIMEOUT

def return_value():
    return TIMEOUT

def assign_value():
    value = TIMEOUT
    return value

def positional():
    consume(TIMEOUT)

def keyword():
    consume(timeout=TIMEOUT)

def read_annotated_import():
    return X

class Reader:
    def read_method(self):
        return TIMEOUT

class Collision:
    TIMEOUT = 1
    def sibling_writer(self):
        TIMEOUT = 2
        return TIMEOUT
    def read_module(self):
        return TIMEOUT
    def read_member(self):
        return self.TIMEOUT
    def enclosing(self):
        def read_from_closure():
            return TIMEOUT
        return read_from_closure
`,
    'defaults.py': `from config import TIMEOUT

def module_default(value=TIMEOUT):
    return value

def typed_default(value: int=TIMEOUT):
    return value

class Defaults:
    limit = TIMEOUT
    def method_default(self, value=TIMEOUT):
        return value

def outer_default():
    def nested(value=TIMEOUT):
        return value
    return nested
`,
    'shadows.py': `from config import TIMEOUT

def parameter_shadow(TIMEOUT):
    return TIMEOUT + 1

def local_shadow():
    TIMEOUT = 5
    return TIMEOUT + 1

def comprehension_shadow():
    return [TIMEOUT + 1 for TIMEOUT in range(3)]

def closure_shadow(TIMEOUT):
    def inner_shadow():
        return TIMEOUT + 1
    return inner_shadow
`,
    'annotations.py': `class Foo:
    pass

def annotated(x: int | Foo = None) -> Foo | None:
    return x
`,
  });

  for (const source of [
    'compare',
    'boolean',
    'return_value',
    'assign_value',
    'positional',
    'keyword',
    'read_method',
    'read_module',
    'read_from_closure',
  ] as const) {
    it(`links ${source} to the imported module variable`, () => {
      assertIncludes(getRelationships(result(), 'ACCESSES'), [
        {
          source,
          target: 'TIMEOUT',
          targetFilePath: 'config.py',
          targetLabel: 'Variable',
        },
      ]);
    });
  }

  it('preserves explicit member reads on the same class', () => {
    assertIncludes(getRelationships(result(), 'ACCESSES'), [
      {
        source: 'read_member',
        target: 'TIMEOUT',
        targetFilePath: 'reads.py',
      },
    ]);
  });

  for (const source of ['read_annotated_here', 'read_annotated_import'] as const) {
    it(`links ${source} to the annotated module property`, () => {
      assertIncludes(getRelationships(result(), 'ACCESSES'), [
        {
          source,
          target: 'X',
          targetFilePath: 'config.py',
          targetLabel: 'Property',
        },
      ]);
    });
  }

  it('attributes defaults and class-body reads to their evaluation scopes', () => {
    const defaultOwners = new Set(['module_default', 'typed_default', 'method_default', 'nested']);
    const edges = getRelationships(result(), 'ACCESSES').filter(
      (edge) => edge.sourceFilePath === 'defaults.py' && edge.target === 'TIMEOUT',
    );
    assertIncludes(
      edges.map((edge) => [edge.source, edge.sourceLabel]),
      [
        ['defaults.py', 'File'],
        ['Defaults', 'Class'],
        ['outer_default', 'Function'],
      ],
    );
    assert.equal(
      edges.some((edge) => defaultOwners.has(edge.source)),
      false,
    );
  });

  it('does not link shadowed names to the module variable', () => {
    assert.deepEqual(
      getRelationships(result(), 'ACCESSES').filter(
        (edge) => edge.sourceFilePath === 'shadows.py' && edge.target === 'TIMEOUT',
      ),
      [],
    );
  });

  it('does not turn union annotations into value reads', () => {
    assert.deepEqual(
      getRelationships(result(), 'ACCESSES').filter(
        (edge) => edge.sourceFilePath === 'annotations.py' && edge.target === 'Foo',
      ),
      [],
    );
  });
});

describe('Python bare-read lookup limits', () => {
  const result = useFixture('inline/read-limits', {
    'sibling.py': `LIMIT = 5
class Siblings:
    def sibling_writer(self):
        LIMIT = 1
        return LIMIT
    def sibling_reader(self):
        return LIMIT + 1
`,
    'global_write.py': `X = 1
def mutate():
    global X
    X = 5
def global_reader():
    return X + 1
`,
    'rebound.py': `X = 1
X = 2
def same_file_reader():
    return X + 1
`,
    'import_rebound.py': `from rebound import X
def imported_reader():
    return X + 1
`,
  });

  it('fails closed for the known imported_reader lookup limit', () => {
    assert.deepEqual(
      getRelationships(result(), 'ACCESSES').filter((edge) => edge.source === 'imported_reader'),
      [],
    );
  });

  it('resolves a module variable that another function rebinds through global', () => {
    assertIncludes(getRelationships(result(), 'ACCESSES'), [
      {
        source: 'global_reader',
        target: 'X',
        targetFilePath: 'global_write.py',
      },
    ]);
  });

  it('resolves the module constant despite a sibling method local with the same name', () => {
    assertIncludes(getRelationships(result(), 'ACCESSES'), [
      {
        source: 'sibling_reader',
        target: 'LIMIT',
        targetFilePath: 'sibling.py',
      },
    ]);
  });

  it('still resolves the rebound module variable in its own file', () => {
    assertIncludes(getRelationships(result(), 'ACCESSES'), [
      {
        source: 'same_file_reader',
        target: 'X',
        targetFilePath: 'rebound.py',
      },
    ]);
  });
});

describe('Python reads of names rebound through global', () => {
  const result = useFixture('inline/global-writes', {
    'counter.py': `COUNTER = 0
def bump():
    global COUNTER
    COUNTER = COUNTER + 1
def report():
    return COUNTER + 1
`,
    'installed.py': `def install():
    global INSTALLED
    INSTALLED = 1
def installed_reader():
    return INSTALLED + 1
`,
    'values.py': `Y = 1
`,
    'imported_global.py': `from values import Y
def rebind():
    global Y
    Y = 2
def imported_global_reader():
    return Y + 1
`,
    'receiver.py': `class Foo:
    def save(self):
        pass
class Bar:
    def save(self):
        pass
current = Foo()
stable = Foo()
def swap():
    global current
    current = Bar()
def persist():
    current.save()
def persist_stable():
    stable.save()
`,
    'remote.py': `from counter import COUNTER
def remote_reader():
    return COUNTER + 1
`,
    'class_body.py': `MODE = 'a'
class Config:
    global MODE
    MODE = 'b'
def mode_reader():
    return MODE
`,
    'deleted.py': `FLAG = 1
class Purge:
    global FLAG
    del FLAG
def flag_reader():
    return FLAG
`,
    'typed.py': `from receiver import Foo, Bar
declared: Foo = Foo()
other = Foo()
alias = other
(walrus := Foo())
[(comp := Foo()) for _ in range(1)]
def refresh():
    global declared, alias, walrus, comp
    declared = Foo()
    alias = Bar()
    walrus = Bar()
    comp = Bar()
def use_declared():
    declared.save()
def use_alias():
    alias.save()
def use_walrus():
    walrus.save()
def use_comp():
    comp.save()
`,
  });

  const accessesFrom = (source: string) =>
    getRelationships(result(), 'ACCESSES').filter((edge) => edge.source === source);

  it('links readers in other functions and the writer to the module variable', () => {
    for (const source of ['report', 'bump']) {
      assertOneObject(accessesFrom(source), { target: 'COUNTER', targetFilePath: 'counter.py' });
    }
  });

  it('does not assume a deferred global installer has run', () => {
    assert.deepEqual(accessesFrom('installed_reader'), []);
  });

  it('does not link through an import that a function rebinds through global', () => {
    assert.deepEqual(accessesFrom('imported_global_reader'), []);
  });

  it('keeps receiver typing fail-closed for a global that a function rebinds', () => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.rel.sourceId === 'Function:receiver.py:persist' && edge.target === 'save',
    );
    assert.deepEqual(calls, []);
  });

  // The global write adds a second module Variable def, so this import meets
  // the same known limit as `imported_reader` (a variable assigned twice).
  it('fails closed for an import of a global-written variable', () => {
    assert.deepEqual(accessesFrom('remote_reader'), []);
  });

  it('links readers of a module variable that a class body rebinds through global', () => {
    assertOneObject(accessesFrom('mode_reader'), {
      target: 'MODE',
      targetFilePath: 'class_body.py',
    });
  });

  it('does not link past a module variable that a class body deletes through global', () => {
    assert.deepEqual(accessesFrom('flag_reader'), []);
  });

  it('keeps a declared type but withholds alias and walrus inference for global writes', () => {
    const uncertain = new Set([
      'Function:typed.py:use_alias',
      'Function:typed.py:use_walrus',
      'Function:typed.py:use_comp',
    ]);
    const calls = getRelationships(result(), 'CALLS').filter(
      (edge) => uncertain.has(edge.rel.sourceId) && edge.target === 'save',
    );
    assert.deepEqual(calls, []);
  });
});

describe('Python callable arguments and Depends compatibility', () => {
  const result = useFixture('inline/callable-arguments', {
    'config.py': `def helper(x):
    return x
`,
    'callbacks.py': `from config import helper as h

def aliased(items):
    return map(h, items)

def outer():
    def cb(x):
        return x
    register(cb)

class Consumer:
    def pass_method(self, items):
        return map(h, items)
`,
    'noncallables.py': `from config import helper
TIMEOUT = 30
class Foo:
    pass

def parameter(helper, items):
    return map(helper, items)

def local(items):
    helper = len
    return map(helper, items)

def class_value():
    register(Foo)

def constant_value():
    consume(TIMEOUT)
`,
    'depends.py': `from fastapi import Depends
from typing import Annotated

def get_db():
    return None

def get_annotated_db():
    return None

def handler(db=Depends(get_db)):
    return db

def typed_handler(db: object=Depends(get_db)):
    return db

def annotation_handler(db: Annotated[int, Depends(get_annotated_db)]):
    return db

def keyword_handler(db=Depends(dependency=get_db)):
    return db

def keyword_after_option(db=Depends(use_cache=False, dependency=get_db)):
    return db

def other_keyword_handler(db=Depends(use_cache=get_db)):
    return db

def splat_handler(db=Depends(*sources), other=Depends(**options)):
    return db
`,
  });

  for (const [source, target, targetFilePath] of [
    ['aliased', 'helper', 'config.py'],
    ['outer', 'cb', 'callbacks.py'],
    ['pass_method', 'helper', 'config.py'],
  ] as const) {
    it(`resolves the callable argument in ${source}`, () => {
      assertIncludes(getRelationships(result(), 'USES'), [
        {
          source,
          target,
          targetFilePath,
          rel: { reason: 'scope-resolution: value-ref' },
        },
      ]);
      assert.deepEqual(
        getRelationships(result(), 'CALLS').filter(
          (edge) => edge.source === source && edge.target === target,
        ),
        [],
      );
    });
  }

  it('withholds callable-reference edges for locals, parameters, classes and constants', () => {
    assert.deepEqual(
      getRelationships(result(), 'USES').filter(
        (edge) =>
          edge.sourceFilePath === 'noncallables.py' &&
          edge.rel.reason === 'scope-resolution: value-ref',
      ),
      [],
    );
  });

  it('preserves Depends calls without adding references from the default', () => {
    assert.deepEqual(
      ordered(
        getRelationships(result(), 'CALLS')
          .filter((edge) => edge.target === 'get_db')
          .map((edge) => edge.source),
      ),
      ['handler', 'keyword_after_option', 'keyword_handler', 'typed_handler'],
    );
    // Only a callable passed as another keyword is an ordinary value read, at its own range.
    const reads = {
      USES: 'rel:USES:File:depends.py->Function:depends.py:get_db:25:47:25:53',
      ACCESSES: 'rel:ACCESSES:File:depends.py->Function:depends.py:get_db:read:25:47:25:53',
    };
    for (const [type, id] of Object.entries(reads)) {
      assert.deepEqual(
        getRelationships(result(), type)
          .filter((edge) => edge.target === 'get_db')
          .map((edge) => edge.rel.id),
        [id],
      );
    }
  });

  it('keeps callable values inside annotation metadata', () => {
    assertIncludes(getRelationships(result(), 'USES'), [
      {
        target: 'get_annotated_db',
        rel: { reason: 'scope-resolution: value-ref' },
      },
    ]);
    assert.deepEqual(
      getRelationships(result(), 'ACCESSES').filter((edge) => edge.target === 'get_annotated_db'),
      [],
    );
  });
});
