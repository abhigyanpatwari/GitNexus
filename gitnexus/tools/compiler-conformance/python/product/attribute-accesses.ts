import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getRelationships, useFixture } from '../support/fixtures.js';
import { compareCodeUnits } from '../../compare.mjs';
// Issue #3794. Attribute reads and assignments are different operations:
// https://docs.python.org/3/reference/expressions.html#attribute-references
// https://docs.python.org/3/reference/simple_stmts.html#assignment-statements
describe('Python attribute access edges (#3794)', () => {
  const result = useFixture('inline/attributes', {
    'pkg/__init__.py': '',
    'pkg/model.py': `from dataclasses import dataclass, field

@dataclass
class Result:
    failures: dict[str, str] = field(default_factory=dict)

class Plain:
    def __init__(self) -> None:
        self.value = 1
        for self.loop in (1,):
            pass

class Decoy:
    def __init__(self):
        self.value = 2

class Replaced:
    def __init__(self):
        self.stale = 1
    def __init__(self):
        self.live = 2

class AssignedConstructor:
    def __init__(self):
        self.stale = 1
    __init__ = object.__init__

class ReboundReceiver:
    def __init__(self):
        def self():
            pass
        self.foreign = 1

def check() -> Result:
    return Result()
`,
    'pkg/use.py': `from pkg.model import Plain, Result, check

def read_from_annotated_return() -> dict[str, str]:
    r = check()
    return r.failures

def read_from_constructor() -> dict[str, str]:
    r = Result()
    return r.failures

def read_from_annotated_param(p: Plain) -> int:
    return p.value

def read_from_loop_target(p: Plain) -> int:
    return p.loop

def increment(p: Plain) -> None:
    p.value += 1

def increment_fallback(p) -> None:
    p.loop += 1
`,
    'ts/box.ts': `export class Box { size = 1; }
export function readBox(b: Box): number { return b.size; }
`,
  });

  for (const reader of ['read_from_annotated_return', 'read_from_constructor'] as const) {
    it(`links ${reader} to the dataclass field`, () => {
      const accesses = getRelationships(result(), 'ACCESSES').filter(
        (edge) => edge.source === reader,
      );
      assert.deepEqual(
        accesses.map((edge) => [edge.rel.targetId, edge.rel.reason]),
        [['Property:pkg/model.py:Result.failures', 'read']],
      );
    });
  }

  it('creates a Property for an attribute assigned on the constructor receiver', () => {
    assert.partialDeepStrictEqual(result().graph.getNode('Property:pkg/model.py:Plain.value'), {
      label: 'Property',
      properties: { name: 'value', filePath: 'pkg/model.py', startLine: 8 },
    });
  });

  it('links an annotated parameter read to its instance field', () => {
    const accesses = getRelationships(result(), 'ACCESSES').filter(
      (edge) => edge.source === 'read_from_annotated_param',
    );
    assert.deepEqual(
      accesses.map((edge) => [edge.rel.targetId, edge.rel.reason]),
      [['Property:pkg/model.py:Plain.value', 'read']],
    );
  });

  it('does not create fields from a replaced constructor', () => {
    assert.equal(result().graph.getNode('Property:pkg/model.py:Replaced.stale'), undefined);
    assert.partialDeepStrictEqual(result().graph.getNode('Property:pkg/model.py:Replaced.live'), {
      label: 'Property',
      properties: { name: 'live' },
    });
  });

  it('links reads to a field introduced by a constructor loop target', () => {
    assert.partialDeepStrictEqual(result().graph.getNode('Property:pkg/model.py:Plain.loop'), {
      label: 'Property',
      properties: { name: 'loop' },
    });
    const accesses = getRelationships(result(), 'ACCESSES').filter(
      (edge) => edge.source === 'read_from_loop_target',
    );
    assert.deepEqual(
      accesses.map((edge) => [edge.rel.targetId, edge.rel.reason]),
      [['Property:pkg/model.py:Plain.loop', 'read']],
    );
  });

  for (const [caller, field] of [
    ['increment', 'value'],
    ['increment_fallback', 'loop'],
  ] as const) {
    it(`retains both access kinds for ${caller}`, () => {
      const accesses = getRelationships(result(), 'ACCESSES').filter(
        (edge) => edge.source === caller,
      );
      assert.deepEqual(
        accesses.map((edge) => edge.rel.targetId),
        [`Property:pkg/model.py:Plain.${field}`, `Property:pkg/model.py:Plain.${field}`],
      );
      assert.deepEqual(
        accesses.map((edge) => edge.rel.reason?.split(': ').pop()).sort(compareCodeUnits),
        ['read', 'write'],
      );
      assert.equal(new Set(accesses.map((edge) => edge.rel.id)).size, 2);
    });
  }

  it('rejects replaced constructors and locally rebound receivers', () => {
    assert.equal(
      result().graph.getNode('Property:pkg/model.py:AssignedConstructor.stale'),
      undefined,
    );
    assert.equal(
      result().graph.getNode('Property:pkg/model.py:ReboundReceiver.foreign'),
      undefined,
    );
  });

  it('retains the TypeScript control edge', () => {
    const accesses = getRelationships(result(), 'ACCESSES').filter(
      (edge) => edge.source === 'readBox',
    );
    assert.deepEqual(
      accesses.map((edge) => [edge.rel.targetId, edge.rel.reason]),
      [['Property:ts/box.ts:Box.size', 'read']],
    );
  });
});
