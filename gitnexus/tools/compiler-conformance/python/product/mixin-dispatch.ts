import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  assertOneString,
  getRelationships,
  getResolutionOutcomes,
  runInlineProject,
  writeFixtureRepo,
  useDirectoryFixture,
} from '../support/fixtures.js';
import { compareCodeUnits } from '../../compare.mjs';

// ---------------------------------------------------------------------------
// Mixin self-dispatch: a method supplied only by a concrete subtype
// ---------------------------------------------------------------------------
describe('Python mixin self-dispatch', () => {
  const result = useDirectoryFixture('lang-resolution/python-mixin-self-dispatch');

  it('does not fan ordinary annotated receivers out through concrete subtypes', () => {
    const annotatedFanout = getRelationships(result(), 'CALLS').filter(
      (call) =>
        call.source === 'call_annotated' &&
        call.target === 'helper' &&
        call.rel.reason === 'interface-dispatch',
    );
    assert.deepEqual(annotatedFanout, []);
  });

  it('does not treat a renamed classmethod receiver as instance dispatch', () => {
    const classReceiverFanout = getRelationships(result(), 'CALLS').filter(
      (call) =>
        call.source === 'invoke' &&
        call.target === 'class_only' &&
        call.rel.reason === 'interface-dispatch',
    );
    assert.deepEqual(classReceiverFanout, []);
    assert.equal(
      getResolutionOutcomes(result()).some(
        (outcome) =>
          outcome.kind === 'suppressed' &&
          outcome.filePath === 'mixins.py' &&
          outcome.name === 'class_only' &&
          outcome.reason === 'receiver-unresolved',
      ),
      false,
    );
  });

  it('does not use pseudo-receivers or captured classmethod receivers for instance fan-out', () => {
    const falseFanout = getRelationships(result(), 'CALLS').filter(
      (call) =>
        call.rel.reason === 'interface-dispatch' &&
        ((call.source === 'variadic_dispatch' && call.target === 'variadic_target') ||
          (call.source === 'inner' && call.target === 'instance_only')),
    );
    assert.deepEqual(falseFanout, []);
  });

  it('suppresses a missing self member instead of falling back to a same-named free function', () => {
    const missingCalls = getRelationships(result(), 'CALLS').filter(
      (call) => call.source === 'missing' && call.target === 'missing_target',
    );
    assert.deepEqual(missingCalls, []);
    assert.equal(
      getResolutionOutcomes(result()).some(
        (outcome) =>
          outcome.kind === 'suppressed' &&
          outcome.filePath === 'mixins.py' &&
          outcome.name === 'missing_target' &&
          outcome.reason === 'receiver-unresolved' &&
          outcome.receiverOrigin === 'in-program',
      ),
      true,
    );
  });

  it('records only the expected mixin dispatch gaps and partial coverage', () => {
    const unresolvedSites = getResolutionOutcomes(result())
      .filter((outcome) => outcome.kind === 'suppressed')
      .filter(
        (outcome) => outcome.reason === 'receiver-unresolved' && outcome.filePath === 'mixins.py',
      )
      .map((outcome) => `${outcome.range.startLine}:${outcome.name}`)
      .sort(compareCodeUnits);
    assert.deepEqual(
      unresolvedSites,
      [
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
      ].sort(compareCodeUnits),
    );
  });

  it('keeps duplicate same-owner definitions ambiguous without generic Python call arity', () => {
    const duplicateCalls = getRelationships(result(), 'CALLS').filter(
      (call) => call.source === 'dispatch_duplicate' && call.target === 'duplicate_hook',
    );
    assert.deepEqual(duplicateCalls, []);
    assert.equal(
      getResolutionOutcomes(result()).some(
        (outcome) =>
          outcome.kind === 'suppressed' &&
          outcome.filePath === 'mixins.py' &&
          outcome.name === 'duplicate_hook' &&
          outcome.reason === 'member-lookup-ambiguous',
      ),
      true,
    );
  });
});

describe('Python unproven subtype methods', () => {
  it(
    'keeps unproven subtype targets unresolved beside a concrete sibling',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-unproven-subtype-'));
      try {
        writeFixtureRepo(repoDir, {
          'worker.py': [
            'from abc import ABC, abstractmethod as am',
            'class Mixin:',
            '    def dispatch(self):',
            '        return self.hook()',
            'class Concrete(Mixin):',
            '    def hook(self):',
            '        return 0',
            'class AbstractWorker(Mixin, ABC):',
            '    @am',
            '    def hook(self):',
            '        return 1',
            'class Receiverless(Mixin):',
            '    def hook():',
            '        pass',
          ].join('\n'),
        });
        const result = await runInlineProject('inline/unproven-subtype', repoDir, () => {});

        const unresolved = getResolutionOutcomes(result)
          .filter((outcome) => outcome.kind === 'suppressed')
          .filter((outcome) => outcome.name === 'hook' && outcome.reason === 'receiver-unresolved');
        assert.deepEqual(
          unresolved.flatMap((outcome) => outcome.candidateIds).sort(compareCodeUnits),
          [
            // AbstractWorker.hook (line 10) and Receiverless.hook (line 13).
            'def:worker.py#10:4:Method:hook',
            'def:worker.py#13:4:Method:hook',
          ],
        );
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'marks a member-less intermediate subtype partial and keeps the leaf edge',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-intermediate-subtype-'));
      try {
        writeFixtureRepo(repoDir, {
          'worker.py': [
            'class Mixin:',
            '    def dispatch(self):',
            '        return self.hook()',
            // Base() is instantiable, and its dispatch() raises AttributeError.
            'class Base(Mixin):',
            '    pass',
            'class Impl(Base):',
            '    def hook(self):',
            '        return 1',
          ].join('\n'),
        });
        const result = await runInlineProject('inline/intermediate-subtype', repoDir, () => {});

        assertOneString(
          getResolutionOutcomes(result)
            .filter((outcome) => outcome.kind === 'suppressed')
            .filter(
              (outcome) => outcome.name === 'hook' && outcome.reason === 'receiver-unresolved',
            )
            .flatMap((outcome) => outcome.candidateIds),
          /:Class:Base$/,
        );
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Incomplete Python inheritance must not invent an MRO binding
// ---------------------------------------------------------------------------
describe('Python incomplete inheritance', () => {
  it('records a missing subtype alongside a valid sibling target', { timeout: 60000 }, async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-missing-subtype-'));
    try {
      writeFixtureRepo(repoDir, {
        'case.py': `class Mixin:
    def dispatch(self):
        return self.hook()

class HasHook(Mixin):
    def hook(self):
        pass

class MissingHook(Mixin):
    pass
`,
      });
      const result = await runInlineProject('inline/missing-subtype', repoDir, () => {});

      assert.equal(
        getResolutionOutcomes(result).some(
          (outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.name === 'hook' &&
            outcome.reason === 'receiver-unresolved' &&
            outcome.candidateIds.some((id) => id.endsWith(':Class:MissingHook')),
        ),
        true,
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it(
    'retains explicit annotated parameters under an outer staticmethod',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-stacked-staticmethod-'));
      try {
        writeFixtureRepo(repoDir, {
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
        });
        await runInlineProject('inline/stacked-staticmethod', repoDir, () => {});
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'does not trust shadowed decorator spellings or receiver annotations',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-decorator-shadow-'));
      try {
        writeFixtureRepo(repoDir, {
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
        });
        const result = await runInlineProject('inline/decorator-shadow', repoDir, () => {});
        const calls = getRelationships(result, 'CALLS');
        for (const [source, target] of [
          ['bare', 'bare_hook'],
          ['abstract_alias', 'abstract_alias_hook'],
          ['qualified', 'qualified_hook'],
          ['annotated', 'annotated_hook'],
        ]) {
          assert.deepEqual(
            calls.filter((edge) => edge.source === source && edge.target === target),
            [],
          );
          assert.equal(
            getResolutionOutcomes(result).some(
              (outcome) =>
                outcome.kind === 'suppressed' &&
                outcome.name === target &&
                outcome.reason === 'receiver-unresolved',
            ),
            true,
          );
        }
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'keeps proven property accessors while declining unverified decorator names',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-known-decorators-'));
      try {
        writeFixtureRepo(repoDir, {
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
        });
        const result = await runInlineProject('inline/known-decorators', repoDir, () => {});
        const calls = getRelationships(result, 'CALLS');

        for (const [source, target] of [
          ['abstract', 'abstract_helper'],
          ['overridden', 'override_helper'],
        ]) {
          assert.deepEqual(
            calls.filter((edge) => edge.source === source && edge.target === target),
            [],
          );
          assert.equal(
            getResolutionOutcomes(result).some(
              (outcome) =>
                outcome.kind === 'suppressed' &&
                outcome.name === target &&
                outcome.reason === 'receiver-unresolved',
            ),
            true,
          );
        }
        assert.deepEqual(
          calls.filter((edge) => edge.source === 'field' && edge.target === 'wrapped_helper'),
          [],
        );
        assert.deepEqual(
          calls.filter((edge) => edge.source === 'rebound' && edge.target === 'rebound_helper'),
          [],
        );
        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.name === 'wrapped_helper' &&
              outcome.reason === 'receiver-unresolved',
          ),
          true,
        );
        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.name === 'rebound_helper' &&
              outcome.reason === 'receiver-unresolved',
          ),
          true,
        );
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'does not infer instance dispatch through an aliased classmethod decorator',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-classmethod-alias-'));
      try {
        writeFixtureRepo(repoDir, {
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
        });
        const result = await runInlineProject('inline/classmethod-alias', repoDir, () => {});
        assert.deepEqual(
          getRelationships(result, 'CALLS').filter(
            (edge) => edge.source === 'dispatch' && edge.target === 'hook',
          ),
          [],
        );
        assert.deepEqual(
          getRelationships(result, 'CALLS').filter(
            (edge) => edge.source === 'compound_false' && edge.target === 'nested_hook',
          ),
          [],
        );
        assert.deepEqual(
          getRelationships(result, 'CALLS').filter(
            (edge) => edge.source === 'direct_false' && edge.target === 'own_hook',
          ),
          [],
        );
        assert.deepEqual(
          getRelationships(result, 'CALLS').filter(
            (edge) => edge.source === 'unicode_false' && edge.target === 'unicode_helper',
          ),
          [],
        );

        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.filePath === 'case.py' &&
              outcome.name === 'hook' &&
              outcome.reason === 'receiver-unresolved',
          ),
          true,
        );
        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.filePath === 'case.py' &&
              outcome.name === 'own_hook' &&
              outcome.reason === 'receiver-unresolved',
          ),
          true,
        );
        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.filePath === 'case.py' &&
              outcome.name === 'unicode_helper' &&
              outcome.reason === 'receiver-unresolved',
          ),
          true,
        );
        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.filePath === 'case.py' &&
              outcome.name === 'nested_hook' &&
              outcome.reason === 'receiver-unresolved',
          ),
          true,
        );
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'ignores a self-named external base without losing the class for its children',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-self-parent-'));
      try {
        writeFixtureRepo(repoDir, {
          'case.py': `import unittest

class TestCase(unittest.TestCase):
    def project_helper(self):
        return 1

class Child(TestCase):
    def call(self):
        return self.project_helper()
`,
        });
        const result = await runInlineProject('inline/self-parent', repoDir, () => {});
        const extendsEdges = getRelationships(result, 'EXTENDS');
        assert.equal(
          extendsEdges.some((edge) => edge.rel.sourceId === edge.rel.targetId),
          false,
        );
        assert.deepEqual(
          extendsEdges.map((edge) => `${edge.source}->${edge.target}`),
          ['Child->TestCase'],
        );
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'keeps an unindexed earlier base unresolved while retaining direct overrides',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-unknown-base-'));
      try {
        writeFixtureRepo(repoDir, {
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
        });
        const result = await runInlineProject('inline/unknown-base', repoDir, () => {});

        // The external parent may supply hook at runtime, so First and Second
        // are not proven targets. DirectWorker's own method still binds first.
        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.name === 'hook' &&
              outcome.reason === 'receiver-unresolved' &&
              outcome.candidateIds.some((id) => id.endsWith(':Class:Worker')),
          ),
          true,
        );
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'records partial coverage when the final known MRO owner has an unindexed base',
    { timeout: 60000 },
    async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-unknown-tail-'));
      try {
        writeFixtureRepo(repoDir, {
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
        });
        const result = await runInlineProject('inline/unknown-tail', repoDir, () => {});

        assert.equal(
          getResolutionOutcomes(result).some(
            (outcome) =>
              outcome.kind === 'suppressed' &&
              outcome.name === 'hook' &&
              outcome.reason === 'receiver-unresolved' &&
              outcome.candidateIds.some((id) => id.endsWith(':Class:Worker')),
          ),
          true,
        );
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  );
});
