import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertOneString,
  describeInlineProjects,
  getRelationships,
  getResolutionOutcomes,
  type PipelineResult,
  useDirectoryFixture,
} from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';

function assertNoCall(result: PipelineResult, caller: string, target: string, reason?: string) {
  const edges = getRelationships(result, 'CALLS').filter(
    (edge) =>
      edge.source === caller &&
      edge.target === target &&
      (reason === undefined || reason === edge.rel.reason),
  );
  assert.deepEqual(edges, []);
}

function suppressions(result: PipelineResult, name: string, reason: string, file?: string) {
  return getResolutionOutcomes(result)
    .filter((outcome) => outcome.kind === 'suppressed')
    .filter(
      (outcome) =>
        outcome.name === name &&
        outcome.reason === reason &&
        (file === undefined || outcome.filePath === file),
    );
}

function missingSubtype(className: string) {
  return (result: PipelineResult) => {
    const suffix = ':Class:' + className;
    assert.ok(
      suppressions(result, 'hook', 'receiver-unresolved').some((outcome) =>
        outcome.candidateIds.some((id) => id.endsWith(suffix)),
      ),
      className,
    );
  };
}

function refusedCalls(calls: Readonly<Record<string, string>>, file?: string) {
  return (result: PipelineResult) => {
    for (const [caller, target] of Object.entries(calls)) {
      assertNoCall(result, caller, target);
      assert.ok(suppressions(result, target, 'receiver-unresolved', file).length, target);
    }
  };
}

describe('Python mixin self-dispatch', () => {
  const result = useDirectoryFixture('lang-resolution/python-mixin-self-dispatch');

  it('does not fan ordinary annotated receivers out through concrete subtypes', () => {
    assertNoCall(result(), 'call_annotated', 'helper', 'interface-dispatch');
  });
  it('does not treat a renamed classmethod receiver as instance dispatch', () => {
    assertNoCall(result(), 'invoke', 'class_only', 'interface-dispatch');
    assert.deepEqual(suppressions(result(), 'class_only', 'receiver-unresolved', 'mixins.py'), []);
  });
  it('does not use pseudo-receivers or captured classmethod receivers for instance fan-out', () => {
    assertNoCall(result(), 'variadic_dispatch', 'variadic_target', 'interface-dispatch');
    assertNoCall(result(), 'inner', 'instance_only', 'interface-dispatch');
  });
  it('suppresses a missing self member instead of falling back to a same-named free function', () => {
    assertNoCall(result(), 'missing', 'missing_target');
    assert.ok(
      suppressions(result(), 'missing_target', 'receiver-unresolved', 'mixins.py').some(
        (outcome) => outcome.receiverOrigin === 'in-program',
      ),
    );
  });

  it('records only the expected mixin dispatch gaps and partial coverage', () => {
    const unresolvedSites = ordered(
      getResolutionOutcomes(result())
        .filter((outcome) => outcome.kind === 'suppressed')
        .filter(
          (outcome) => outcome.reason === 'receiver-unresolved' && outcome.filePath === 'mixins.py',
        )
        .map((outcome) => `${outcome.range.startLine}:${outcome.name}`),
    );
    assert.deepEqual(
      unresolvedSites,
      ordered([
        '3:helper',
        '6:helper',
        '9:helper',
        '12:missing_target',
        '52:shadow_hook',
        '75:keyword_only_target',
        '78:positional_only_target',
        '81:required_keyword_target',
        '94:__private_hook',
        '99:abstract_hook',
        '104:duplicate_hook',
      ]),
    );
  });

  it('keeps duplicate same-owner definitions ambiguous without generic Python call arity', () => {
    assertNoCall(result(), 'dispatch_duplicate', 'duplicate_hook');
    assert.ok(
      suppressions(result(), 'duplicate_hook', 'member-lookup-ambiguous', 'mixins.py').length,
    );
  });
});

describeInlineProjects('Python unproven subtype methods', [
  {
    name: 'keeps unproven subtype targets unresolved beside a concrete sibling',
    id: 'inline/unproven-subtype',
    files: {
      'worker.py': `from abc import ABC, abstractmethod as am
class Mixin:
    def dispatch(self):
        return self.hook()
class Concrete(Mixin):
    def hook(self):
        return 0
class AbstractWorker(Mixin, ABC):
    @am
    def hook(self):
        return 1
class Receiverless(Mixin):
    def hook():
        pass`,
    },
    verify(result) {
      const ids = suppressions(result, 'hook', 'receiver-unresolved').flatMap(
        (o) => o.candidateIds,
      );
      assert.deepEqual(ordered(ids), [
        'def:worker.py#10:4:Method:hook',
        'def:worker.py#13:4:Method:hook',
      ]);
    },
  },
  {
    name: 'marks a member-less intermediate subtype partial and keeps the leaf edge',
    id: 'inline/intermediate-subtype',
    files: {
      'worker.py': `class Mixin:
    def dispatch(self):
        return self.hook()
class Base(Mixin):
    pass
class Impl(Base):
    def hook(self):
        return 1`,
    },
    verify(result) {
      const ids = suppressions(result, 'hook', 'receiver-unresolved').flatMap(
        (o) => o.candidateIds,
      );
      assertOneString(ids, /:Class:Base$/);
    },
  },
]);

describeInlineProjects('Python incomplete inheritance', [
  {
    name: 'records a missing subtype alongside a valid sibling target',
    id: 'inline/missing-subtype',
    files: {
      'case.py': `class Mixin:
    def dispatch(self):
        return self.hook()

class HasHook(Mixin):
    def hook(self):
        pass

class MissingHook(Mixin):
    pass
`,
    },
    verify: missingSubtype('MissingHook'),
  },
  {
    name: 'retains explicit annotated parameters under an outer staticmethod',
    id: 'inline/stacked-staticmethod',
    files: {
      'case.py': `class Service:
    def work(self):
        pass

def identity(fn):
    return fn

class Mixin:
    @staticmethod
    @identity
    def dispatch(obj: Service):
        return obj.work()
`,
    },
  },
  {
    name: 'does not trust shadowed decorator spellings or receiver annotations',
    id: 'inline/decorator-shadow',
    files: {
      'case.py': `from builtins import classmethod as override
from builtins import classmethod as cm
from builtins import classmethod as abstractmethod

class FakeTyping:
    override = override

typing = FakeTyping()

class Mixin:
    @override
    def bare(owner):
        return owner.bare_hook()

    @abstractmethod
    def abstract_alias(owner):
        return owner.abstract_alias_hook()

    @typing.override
    def qualified(owner):
        return owner.qualified_hook()

    @cm
    def annotated(owner: 'Mixin'):
        return owner.annotated_hook()

    def bare_hook(self): pass
    def abstract_alias_hook(self): pass
    def qualified_hook(self): pass
    def annotated_hook(self): pass
`,
    },
    verify: refusedCalls({
      bare: 'bare_hook',
      abstract_alias: 'abstract_alias_hook',
      qualified: 'qualified_hook',
      annotated: 'annotated_hook',
    }),
  },
  {
    name: 'keeps proven property accessors while declining unverified decorator names',
    id: 'inline/known-decorators',
    files: {
      'case.py': `import abc
import typing

class Standard:
    @abc.abstractmethod
    def abstract(self):
        return self.abstract_helper()

    @typing.override
    def overridden(self):
        return self.override_helper()

    def abstract_helper(self): pass
    def override_helper(self): pass

class Setter:
    @property
    def value(self):
        return 0

    def unrelated(self):
        pass

    @value.setter
    def value(self, replacement):
        self.setter_helper()

    def setter_helper(self): pass

class Deleter:
    @property
    def entry(self):
        return 0

    @entry.deleter
    def entry(self):
        self.deleter_helper()

    def deleter_helper(self): pass

class WrappedGetter:
    @custom
    @property
    def field(self):
        return 0

    @field.setter
    def field(owner, replacement):
        owner.wrapped_helper()

    def wrapped_helper(self): pass

class CustomDescriptor:
    def setter(self, fn):
        return classmethod(fn)

class ReboundProperty:
    @property
    def rebound(self):
        return 0

    rebound, ignored = CustomDescriptor(), None

    @rebound.setter
    def rebound(owner, replacement):
        owner.rebound_helper()

    def rebound_helper(self): pass
`,
    },
    verify: refusedCalls({
      abstract: 'abstract_helper',
      overridden: 'override_helper',
      field: 'wrapped_helper',
      rebound: 'rebound_helper',
    }),
  },
  {
    name: 'does not infer instance dispatch through an aliased classmethod decorator',
    id: 'inline/classmethod-alias',
    files: {
      'case.py': `from builtins import classmethod as cm

class Child:
    def nested_hook(self):
        pass

class Mixin:
    def __init__(self):
        self.child = Child()

    @cm
    def dispatch(owner):
        return owner.hook()

    @cm
    def direct_false(owner):
        return owner.own_hook()

    @cm
    def unicode_false(é):
        return é.unicode_helper()

    @cm
    def compound_false(owner):
        return owner.child.nested_hook()

    def own_hook(self):
        pass

    def unicode_helper(self):
        pass

    @classmethod
    def direct(cls):
        return cls.class_hook()

    @classmethod
    def class_hook(cls):
        pass

class Worker(Mixin):
    def hook(self):
        pass
`,
    },
    verify: refusedCalls(
      {
        dispatch: 'hook',
        compound_false: 'nested_hook',
        direct_false: 'own_hook',
        unicode_false: 'unicode_helper',
      },
      'case.py',
    ),
  },
  {
    name: 'ignores a self-named external base without losing the class for its children',
    id: 'inline/self-parent',
    files: {
      'case.py': `import unittest

class TestCase(unittest.TestCase):
    def project_helper(self):
        return 1

class Child(TestCase):
    def call(self):
        return self.project_helper()
`,
    },
    verify(result) {
      const edges = getRelationships(result, 'EXTENDS');
      assert.equal(
        edges.some((edge) => edge.rel.sourceId === edge.rel.targetId),
        false,
      );
      assert.deepEqual(
        edges.map((edge) => `${edge.source}->${edge.target}`),
        ['Child->TestCase'],
      );
    },
  },
  {
    name: 'keeps an unindexed earlier base unresolved while retaining direct overrides',
    id: 'inline/unknown-base',
    files: {
      'case.py': `import external

class HookMixin:
    def dispatch(self):
        return self.hook()

class First:
    def hook(self):
        return 1

class Second:
    def hook(self):
        return 2

class Worker(HookMixin, external.Parent, First, Second):
    pass

class DirectWorker(HookMixin, external.Parent, First, Second):
    def hook(self):
        return 3
`,
    },
    verify: missingSubtype('Worker'),
  },
  {
    name: 'records partial coverage when the final known MRO owner has an unindexed base',
    id: 'inline/unknown-tail',
    files: {
      'case.py': `import external

class HookMixin:
    def dispatch(self):
        return self.hook()

class Tail(external.Parent):
    pass

class Worker(HookMixin, Tail):
    pass

class DirectWorker(HookMixin):
    def hook(self):
        return 1
`,
    },
    verify: missingSubtype('Worker'),
  },
]);
