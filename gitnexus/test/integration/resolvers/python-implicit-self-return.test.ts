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
});
