import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelationships, useFixture, type PipelineResult } from '../support/fixtures.js';
import { assertMethodDeclaration } from '../support/method-declaration.js';
import { ordered } from '../support/ordered.mjs';

const receiverClasses = `class Base:
    def go(self): return 1
class A(Base): pass
class B(Base): pass
class Decoy:
    def go(self): return 2
`;

const stepServers = `class Base:
    def step(self): return 1
class A(Base): pass
class B(Base): pass
`;

function registerStepDeclarationCheck(run: () => PipelineResult): void {
  it('publishes the shared method under its owner-qualified identity', () => {
    assertMethodDeclaration(run(), {
      file: 'servers.py',
      line: 2,
      column: 4,
      name: 'step',
      id: 'Method:servers.py:Base.step#0',
    });
  });
}

function callTargets(result: PipelineResult, name: string, file?: string): string[] {
  const callers = result.graph.nodes.filter(
    (node) =>
      (node.label === 'Function' || node.label === 'Method') &&
      node.properties.name === name &&
      (file === undefined || node.properties.filePath === file),
  );
  assert.equal(callers.length, 1, `Expected one ${name} in ${file ?? 'the project'}`);
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.rel.sourceId === callers[0].id)
    .map((edge) => edge.rel.targetId);
}

describe('Python union receiver when the workspace provides typing.py', () => {
  const run = useFixture('inline/local-typing', {
    'typing.py': 'Union = tuple\n',
    'app.py': `from typing import Union

class Shared:
    def count(self, value): return 'Shared.count'
class A(Shared): pass
class B(Shared): pass

def shadowed_typing(x: Union[A, B]): return x.count(2)
`,
  });

  it('declines the project module constructor', () => {
    assert.deepEqual(callTargets(run(), 'shadowed_typing'), []);
  });
});

describe('Python union receiver after a module-level rebinding of the constructor', () => {
  const REBINDINGS: ReadonlyArray<readonly [string, string]> = [
    ['assignment', 'Union = tuple'],
    ['def', 'def Union(): pass'],
    ['class', 'class Union: pass'],
    ['import as', 'from collections import OrderedDict as Union'],
    ['del', 'del Union'],
    ['augmented assignment', 'Union |= tuple'],
    ['annotated assignment', 'Union: type = tuple'],
    ['for target', 'for Union in (tuple,): pass'],
    ['with target', 'import contextlib\nwith contextlib.nullcontext(tuple) as Union: pass'],
    ['except target', 'try:\n    raise ValueError\nexcept ValueError as Union:\n    pass'],
    ['walrus', '(Union := tuple)'],
  ];
  const files: Record<string, string> = {
    'eager_before.py': `from typing import Union\n${receiverClasses}\ndef probe(x: Union[A, B]): return x.go()\n\nUnion = tuple\n`,
  };
  for (const [index, [, source]] of REBINDINGS.entries()) {
    files[`before_${index}.py`] =
      `from typing import Union\n${receiverClasses}\n${source}\n\ndef probe(x: Union[A, B]): return x.go()\n`;
    files[`quoted_${index}.py`] =
      `from typing import Union\n${receiverClasses}\ndef probe(x: "Union[A, B]"): return x.go()\n\n${source}\n`;
    files[`nested_${index}.py`] =
      `from typing import Union\n${receiverClasses}\ndef outer():\n    def probe(x: Union[A, B]): return x.go()\n    return probe\n\n${source}\n`;
  }
  const run = useFixture('inline/union-rebound', files);

  it('keeps the union for an annotation evaluated before the rebinding', () => {
    assertMethodDeclaration(run(), {
      file: 'eager_before.py',
      line: 3,
      column: 4,
      name: 'go',
      id: 'Method:eager_before.py:Base.go#0',
    });
    assert.equal(callTargets(run(), 'probe', 'eager_before.py').length, 1);
  });

  for (const [index, [binding]] of REBINDINGS.entries()) {
    it(`declines eager, quoted and nested annotations after ${binding}`, () => {
      for (const position of ['before', 'quoted', 'nested']) {
        const file = `${position}_${index}.py`;
        assert.deepEqual(callTargets(run(), 'probe', file), [], file);
      }
    });
  }
});

describe('Python union receiver across a bare reassignment of the imported name', () => {
  const run = useFixture('inline/union-bare-reassignment', {
    'app.py': `from typing import Union

class Base:
    def step(self): return 'Base.step'
class A(Base): pass
class B(Base): pass
class Other:
    def step(self): return 'Other.step'

def before(x: Union[A, B]): return x.step()

class Replacement:
    def __class_getitem__(cls, args): return Other

Union = Replacement

def after(x: Union[A, B]): return x.step()
`,
  });

  it('links only the annotation evaluated before the reassignment', () => {
    assertMethodDeclaration(run(), {
      file: 'app.py',
      line: 4,
      column: 4,
      name: 'step',
      id: 'Method:app.py:Base.step#0',
    });
    assert.equal(callTargets(run(), 'before').length, 1);
    assert.deepEqual(callTargets(run(), 'after'), []);
  });
});

describe('Python union receiver and names that shadow typing inside a scope', () => {
  const HEAD = `import typing
from typing import Union, Optional

${receiverClasses}class Box: pass

`;
  const TAIL = `
def probe_attr(x: typing.Union[A, B]): return x.go()
def probe_named(x: Union[A, B]): return x.go()
`;
  const BOTH = ['probe_attr', 'probe_named'];
  const NAMED_ONLY = ['probe_named'];
  const SHADOWS: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ['a parameter named typing', 'def helper(typing): typing.Union = tuple', BOTH],
    [
      'a local variable named typing',
      'def helper():\n    typing = Box()\n    typing.Union = tuple',
      BOTH,
    ],
    ['a class-body name typing', 'class K:\n    typing = Box()\n    typing.Union = tuple', BOTH],
    [
      'a local typing of an enclosing function',
      'def outer():\n    typing = Box()\n    def inner():\n        typing.Union = tuple',
      BOTH,
    ],
    ['a parameter named Union', 'def helper(Union): return Union', BOTH],
    [
      'a local variable named Optional',
      'def helper():\n    Optional = list\n    return Optional',
      BOTH,
    ],
    ['a write through the module', 'def patch(): typing.Union = tuple\npatch()', NAMED_ONLY],
    [
      'a write through global typing',
      'def patch():\n    global typing\n    typing.Union = tuple\npatch()',
      NAMED_ONLY,
    ],
  ];
  const run = useFixture(
    'inline/union-shadows',
    Object.fromEntries(
      SHADOWS.map(([, source], index) => [`case_${index}.py`, HEAD + source + '\n' + TAIL]),
    ),
  );

  for (const [index, [shadow, , expected]] of SHADOWS.entries()) {
    it(`preserves the bindings with ${shadow}`, () => {
      const file = `case_${index}.py`;
      const calls = getRelationships(run(), 'CALLS').filter(
        (edge) => edge.sourceFilePath === file && edge.source.startsWith('probe_'),
      );
      assert.deepEqual(ordered(calls.map((edge) => edge.source)), expected);
      if (!expected.includes('probe_attr')) {
        assert.deepEqual(callTargets(run(), 'probe_attr', file), []);
      }
    });
  }
});

describe('Python union receiver and a typing write above the named import', () => {
  const TAIL = `class Base:
    def go(self): return 1
class A(Base): pass
class B(Base): pass

def probe_named(x: Union[A, B]): return x.go()
`;
  const run = useFixture('inline/union-write-above-import', {
    'module_write.py': `import typing\ntyping.Union = tuple\nfrom typing import Union\n${TAIL}`,
    'helper_write.py': `import typing\ndef patch(): typing.Union = tuple\npatch()\nfrom typing import Union\n${TAIL}`,
  });

  for (const file of ['module_write.py', 'helper_write.py']) {
    it(`declines the copy taken in ${file}`, () => {
      assert.deepEqual(callTargets(run(), 'probe_named', file), []);
    });
  }
});

describe('Python union receiver on a stored field and a rebinding of the constructor', () => {
  const HEAD = `import typing\nfrom typing import Union\nfrom servers import A, B\n`;
  const PARAM = `class Holder:
    def __init__(self, s: typing.Union[A, B]): self.s = s
    def go(self): return self.s.step()
`;
  const BODY = `class Holder:
    s: typing.Union[A, B]
    def __init__(self, s): self.s = s
    def go(self): return self.s.step()
`;
  const NAMED = `class Holder:
    def __init__(self, s: Union[A, B]): self.s = s
    def go(self): return self.s.step()
`;
  const run = useFixture('inline/union-stored-field-position', {
    'servers.py': stepServers,
    'param_after.py': `${HEAD}${PARAM}\ntyping.Union = tuple\n`,
    'param_before.py': `${HEAD}typing.Union = tuple\n\n${PARAM}`,
    'body_after.py': `${HEAD}${BODY}\ntyping.Union = tuple\n`,
    'body_before.py': `${HEAD}typing.Union = tuple\n\n${BODY}`,
    'named_after.py': `${HEAD}${NAMED}\nUnion = tuple\n`,
    'named_before.py': `${HEAD}Union = tuple\n\n${NAMED}`,
  });

  registerStepDeclarationCheck(run);

  for (const position of ['param', 'body', 'named']) {
    it(`uses the annotation's position for the ${position} field`, () => {
      assert.equal(callTargets(run(), 'go', `${position}_after.py`).length, 1);
      assert.deepEqual(callTargets(run(), 'go', `${position}_before.py`), []);
    });
  }
});

describe('Python union receiver and whitespace between the constructor and its bracket', () => {
  const SPELLINGS: Record<string, string> = {
    compact: 'Union[A, B]',
    blank: 'Union [A, B]',
    tab: 'Union\t[A, B]',
    qualified_blank: 'typing.Union  [A, B]',
    qualified_dotted: 'typing . Union [A, B]',
    line_break: 'Union\n    [A, B]',
    continuation: 'Union \\\n    [A, B]',
    comment_break: 'Union  # either\n    [A, B]',
    nested_optional: 'Optional [Union [A, B]]',
    quoted: '"Union [A, B]"',
    quoted_qualified: '"typing.Union  [A, B]"',
  };
  const probes = Object.entries(SPELLINGS)
    .map(([name, spelling]) => `def probe_${name}(x: ${spelling}): return x.step()\n`)
    .join('');
  const run = useFixture('inline/union-bracket-whitespace', {
    'servers.py': stepServers,
    'probes.py': `import typing\nfrom typing import Union, Optional\nfrom servers import A, B\n${probes}`,
    'declined.py':
      'from typing import Union\nfrom servers import A, B\ndef probe_list(x: list [A]): return x.step()\n',
  });

  registerStepDeclarationCheck(run);

  for (const spelling of Object.keys(SPELLINGS)) {
    it(`binds the ${spelling} spelling to the shared member`, () => {
      assert.equal(callTargets(run(), `probe_${spelling}`).length, 1);
    });
  }

  it('declines a container with a blank before its bracket', () => {
    assert.deepEqual(callTargets(run(), 'probe_list'), []);
  });
});
