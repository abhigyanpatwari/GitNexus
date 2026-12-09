/**
 * Fluent chains through unannotated `return self` methods: the result of such
 * a method is typed like `-> Self` (receiver-relative), so every later link of
 * the chain gets its CALLS edge. A method that may return anything else leaves
 * its result untyped.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelationships, useFixture } from '../support/fixtures.js';
import { compareCodeUnits } from '../../compare.mjs';
describe('Python implicit `return self` fluent chains', () => {
  const result = useFixture('inline/implicit-self-return', {
    'query.py': `class Query:
    def where(self, clause):
        self.clauses = [clause]
        return self

    def order_by(self, column):
        if column:
            return self
        return self

    def run(self):
        return []


class AuditedQuery(Query):
    def audit(self):
        return True
`,
    'members.py': `class Value:
    def done(self): return "Value.done"

class Parent:
    member: Value
    def __init__(self): self.member = Value()

class Child(Parent):
    def member(self): return self
    def done(self): return "Child.done"

class Setter:
    @property
    def member(self) -> Value: return Value()
    @member.setter
    def member(self, v): return self
    def done(self): return "Setter.done"

class Deleter:
    @property
    def member(self) -> Value: return Value()
    @member.deleter
    def member(self): return self
    def done(self): return "Deleter.done"

class Bare:
    def member(self): return self
    def done(self): return "Bare.done"

class Callable:
    @property
    def member(self): return self
    def __call__(self): return Value()
    def done(self): return "Callable.done"

class Base:
    def step(self): return self
    def requires(self, name): return self
    def done(self): return "Base.done"
    @classmethod
    def unbound_in_classmethod(cls): return cls.step(Sub()).done()

class Sub(Base):
    def done(self): return "Sub.done"
`,
    'negatives.py': `class Maybe:
    def step(self, x):
        if x:
            return self

    def finish(self):
        return 1


class Gen:
    def step(self):
        yield 1
        return self

    def finish(self):
        return 2


class Klass:
    @classmethod
    def step(cls):
        return cls

    def finish(self):
        return 3


class Rebound:
    def alias(self, manager):
        with manager as self:
            pass
        return self

    def gone(self):
        del self
        return self

    def finish(self):
        return 4
`,
    'app.py': `from query import AuditedQuery, Query
from negatives import Gen, Klass, Maybe, Rebound
from members import Bare, Base, Callable, Child, Deleter, Setter, Sub, Value


def read_inherited_field(x: Child):
    return x.member.done()

def read_setter(x: Setter):
    x.member = 3
    return x.member.done()

def read_deleter(x: Deleter):
    del x.member
    return x.member.done()

def read_method(x: Bare):
    return x.member.done()

def call_property(x: Callable):
    return x.member().done()

def call_unbound():
    return Base.step(Sub()).done()

def assign_unbound():
    x = Base.step(Sub())
    return x.done()

def typed_class(x: type[Base]):
    return x.step(Sub()).done()

def assign_annotated():
    x: Value = Base.step(Value())
    return x.done()

def call_bound(x: Sub):
    return x.step().done()

def call_grouped():
    return (Sub()).step().done()

def different_arities():
    return Sub().step().requires("ok").done()

def extra_argument():
    return Base().step(42).done()

def missing_argument():
    return Base().requires().done()

def wrong_keyword():
    return Base().requires(wrong=1).done()

def assigned_extra_argument():
    value = Base().step(42)
    return value.done()


def use_chain():
    Query().where("a").order_by("b").where("c").run()


def use_variable():
    q = Query().where("a")
    q.run()


def use_subclass():
    AuditedQuery().where("a").audit()


def use_negatives():
    Maybe().step(1).finish()
    Gen().step().finish()
    Klass.step().finish()
    Rebound().alias(Maybe()).finish()
    Rebound().gone().finish()
`,
  });

  const calls = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.sourceFilePath === 'app.py' && c.source === caller)
      .map((c) => c.rel.targetId)
      .sort(compareCodeUnits);

  it('preserves distinct publications for repeated chained calls from one caller', () => {
    const targets = calls('use_chain');
    const countByTarget = new Map<string, number>();
    for (const target of targets) countByTarget.set(target, (countByTarget.get(target) ?? 0) + 1);
    assert.deepEqual(
      [...countByTarget.values()].sort((a, b) => a - b),
      [1, 1, 1, 2],
    );
  });

  it('leaves the result untyped when the method may return something else', () => {
    assert.deepEqual(
      calls('use_negatives').filter((id) => id.includes('.finish#')),
      [],
    );
  });

  for (const caller of [
    'extra_argument',
    'missing_argument',
    'wrong_keyword',
    'assigned_extra_argument',
  ] as const) {
    it(`does not propagate through an invalid invocation for ${caller}`, () => {
      assert.deepEqual(
        calls(caller).filter((id) => id.includes('.done#')),
        [],
      );
    });
  }
});
