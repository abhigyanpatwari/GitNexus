/**
 * Fluent chains through unannotated `return self` methods: the result of such
 * a method is typed like `-> Self` (receiver-relative), so every later link of
 * the chain gets its CALLS edge. A method that may return anything else leaves
 * its result untyped.
 */
import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

describe('Python implicit `return self` fluent chains', () => {
  const result = useFixture('python-implicit-self-return', {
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
      .sort();

  it('follows every link of a chain through `return self` methods', () => {
    expect(calls('use_chain')).toEqual([
      'Class:query.py:Query',
      'Method:query.py:Query.order_by#1',
      'Method:query.py:Query.run#0',
      'Method:query.py:Query.where#1',
      'Method:query.py:Query.where#1',
    ]);
  });

  it('types a variable assigned from a `return self` call', () => {
    expect(calls('use_variable')).toContain('Method:query.py:Query.run#0');
  });

  it('keeps the subclass when an inherited `return self` method is chained', () => {
    expect(calls('use_subclass')).toContain('Method:query.py:AuditedQuery.audit#0');
  });

  it('leaves the result untyped when the method may return something else', () => {
    expect(calls('use_negatives').filter((id) => id.includes('.finish#'))).toEqual([]);
  });

  it.each(['read_inherited_field', 'read_setter', 'read_deleter'])(
    'preserves the instance attribute or getter type for %s',
    (caller) => {
      expect(calls(caller).filter((id) => id.includes('.done#'))).toEqual([
        'Method:members.py:Value.done#0',
      ]);
    },
  );

  it('does not invoke a method when the expression only reads it', () => {
    expect(calls('read_method').filter((id) => id.includes('.done#'))).toEqual([]);
  });

  it.each([
    ['call_property', 'Value'],
    ['call_unbound', 'Sub'],
    ['assign_unbound', 'Sub'],
    ['typed_class', 'Sub'],
  ])('only permits the runtime result as a target for %s', (caller, owner) => {
    expect(
      calls(caller).filter(
        (id) => id.includes('.done#') && id !== `Method:members.py:${owner}.done#0`,
      ),
    ).toEqual([]);
  });

  it('recognizes the class object supplied to a classmethod', () => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (c) => c.sourceFilePath === 'members.py' && c.source === 'unbound_in_classmethod',
    );
    const targets = calls.map((c) => c.rel.targetId);
    expect(targets).toContain('Method:members.py:Base.step#0');
    expect(
      targets.filter((id) => id.includes('.done#') && id !== 'Method:members.py:Sub.done#0'),
    ).toEqual([]);
  });

  it.each(['extra_argument', 'missing_argument', 'wrong_keyword', 'assigned_extra_argument'])(
    'does not propagate through an invalid invocation for %s',
    (caller) => {
      expect(calls(caller).filter((id) => id.includes('.done#'))).toEqual([]);
    },
  );

  it('uses the bound instance and independently annotated assignment types', () => {
    expect(calls('call_bound')).toContain('Method:members.py:Sub.done#0');
    expect(calls('call_grouped')).toContain('Method:members.py:Sub.done#0');
    expect(calls('different_arities')).toContain('Method:members.py:Sub.done#0');
    expect(calls('assign_annotated')).toContain('Method:members.py:Value.done#0');
  });
});
