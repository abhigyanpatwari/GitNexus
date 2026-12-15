import { describe, it, afterEach, expect, runPipelineFromRepo } from '../../support/fixtures.js';
import {
  createOverrideRunner,
  expectCallsClassMethod,
  expectDeclined,
} from '../../../../test/helpers/untyped-override-return.js';

const runCase = createOverrideRunner(runPipelineFromRepo, afterEach);
describe('untyped override return-type boundary (#4488)', () => {
  it('Python: stops at untyped/rebound/static/async overrides, preserves receiver alias, fresh construction, else-branch, and super().step()', async () => {
    const { result, calls } = await runCase({
      'app.py': `from typing import Self

class Other:
    def run(self):
        return "Other.run"

class Q:
    def step(self) -> Self:
        return self

    def run(self):
        return "Q.run"

class SubOther(Q):
    def step(self):
        return Other()

    def run(self):
        return "SubOther.run"

class SubSelf(Q):
    def step(self):
        return self

    def run(self):
        return "SubSelf.run"

class SubAlias(Q):
    def step(self):
        same = self
        return same

    def run(self):
        return "SubAlias.run"

class SubFresh(Q):
    def step(self):
        return SubFresh()

    def run(self):
        return "SubFresh.run"

class SubCustomParam(Q):
    def step(receiver):
        return receiver

    def run(self):
        return "SubCustomParam.run"

class SubBranch(Q):
    def step(self, flag: bool):
        if flag:
            return self
        else:
            return self

    def run(self):
        return "SubBranch.run"

class SubSuper(Q):
    def step(self):
        return super().step()

    def run(self):
        return "SubSuper.run"

class SubRebind(Q):
    def step(self):
        self = Other()
        return self

    def run(self):
        return "SubRebind.run"

class SubStatic(Q):
    @staticmethod
    def step(self):
        return self

    def run(self):
        return "SubStatic.run"

class SubAsync(Q):
    async def step(self):
        return self

    def run(self):
        return "SubAsync.run"

class BaseUntyped:
    def step(self):
        return self

    def run(self):
        return "BaseUntyped.run"

class SubUntypedInherit(BaseUntyped):
    def run(self):
        return "SubUntypedInherit.run"

class SubUntypedOther(BaseUntyped):
    def step(self):
        return Other()

    def run(self):
        return "SubUntypedOther.run"

def use_sub_other():
    return SubOther().step().run()

def use_sub_self():
    return SubSelf().step().run()

def use_sub_alias():
    return SubAlias().step().run()

def use_sub_fresh():
    return SubFresh().step().run()

def use_sub_custom_param():
    return SubCustomParam().step().run()

def use_sub_branch():
    return SubBranch().step(True).run()

def use_sub_super():
    return SubSuper().step().run()

def use_sub_rebind():
    return SubRebind().step().run()

def use_sub_static():
    return SubStatic().step(Other()).run()

def use_sub_async():
    return SubAsync().step().run()

def use_untyped_inherit():
    return SubUntypedInherit().step().run()

def use_untyped_other():
    return SubUntypedOther().step().run()
`,
    });

    expectDeclined(result, calls, 'use_sub_other');
    expectCallsClassMethod(result, calls, 'use_sub_self', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_alias', 'SubAlias', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_fresh', 'SubFresh', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_custom_param', 'SubCustomParam', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_branch', 'SubBranch', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_super', 'SubSuper', 'run');
    expectDeclined(result, calls, 'use_sub_rebind');
    expectDeclined(result, calls, 'use_sub_static');
    expectDeclined(result, calls, 'use_sub_async');
    expectCallsClassMethod(result, calls, 'use_untyped_inherit', 'SubUntypedInherit', 'run');
    expectDeclined(result, calls, 'use_untyped_other');
  });

  it('Python only propagates proven results of bound overrides', async () => {
    const { result, calls } = await runCase({
      'app.py': `from typing import Self

class Other:
    def run(self): return "Other.run"

class Parent:
    def step(self) -> Self: return self
    def run(self): return "Parent.run"

class Alias(Parent):
    def step(receiver):
        alias = receiver
        return alias
    def run(self): return "Alias.run"

class Rebound(Parent):
    def step(self):
        self = Other()
        alias = self
        return alias
    def run(self): return "Rebound.run"

class Fresh(Parent):
    def step(self): return Fresh()
    def run(self): return "Fresh.run"

class Derived(Fresh):
    def run(self): return "Derived.run"

class Delegate(Parent):
    def step(self): return super().step()
    def run(self): return "Delegate.run"

class Generator(Parent):
    def step(self):
        yield 1
        return self
    def run(self): return "Generator.run"

class Unknown(Parent):
    def step(self):
        value = Other()
        return getattr(value, "next", value)
    def run(self): return "Unknown.run"

def use_alias(): return Alias().step().run()
def use_rebound_alias(): return Rebound().step().run()
def use_fresh_child(): return Derived().step().run()
def use_delegation(): return Delegate().step().run()
def use_unknown(): return Unknown().step().run()
def use_generator(): return Generator().step().run()
def use_invalid_positional(): return Alias().step(1).run()
def use_invalid_keyword(): return Delegate().step(unknown=1).run()

class Explicit(Parent):
    def step(receiver): return super(Explicit, receiver).step()
    def run(self): return "Explicit.run"

class Required:
    def step(self, arg) -> Self: return self
    def run(self): return "Required.run"

class Missing(Required):
    def step(self): return super().step()
    def run(self): return "Missing.run"

def use_explicit(): return Explicit().step().run()
def use_invalid_delegation(): return Missing().step().run()

class Saved(Parent):
    def step(self):
        same = self
        self = Other()
        return same
    def run(self): return "Saved.run"

def use_saved(): return Saved().step().run()
`,
    });
    expectCallsClassMethod(result, calls, 'use_alias', 'Alias', 'run');
    expectCallsClassMethod(result, calls, 'use_saved', 'Saved', 'run');
    expectCallsClassMethod(result, calls, 'use_fresh_child', 'Fresh', 'run');
    expectCallsClassMethod(result, calls, 'use_delegation', 'Delegate', 'run');
    expectCallsClassMethod(result, calls, 'use_explicit', 'Explicit', 'run');
    for (const caller of [
      'use_rebound_alias',
      'use_unknown',
      'use_generator',
      'use_invalid_keyword',
      'use_invalid_positional',
      'use_invalid_delegation',
    ]) {
      expectDeclined(result, calls, caller);
    }
    for (const caller of ['use_invalid_positional', 'use_invalid_keyword']) {
      expectDeclined(result, calls, caller, 'step', 'overload-inapplicable');
    }
    expectCallsClassMethod(result, calls, 'use_invalid_delegation', 'Missing', 'step');
    const delegated = calls.find(
      (edge) => edge.source === 'use_invalid_delegation' && edge.target === 'step',
    );
    const method = delegated && result.graph.getNode(delegated.rel.targetId);
    if (!method || method.properties.startLine === undefined)
      throw new Error('Missing.step was not found');
    expect(
      calls.filter((edge) => edge.rel.sourceId === method.id && edge.target === 'step'),
    ).toEqual([]);
    expect(result.resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        reason: 'overload-inapplicable',
        name: 'step',
        filePath: method.properties.filePath,
        range: expect.objectContaining({ startLine: method.properties.startLine + 1 }),
      }),
    );
  });

  it('Python requires a callable initializer for a fresh declaring-class result', async () => {
    const { result, calls } = await runCase({
      'app.py': `class Base:
    def step(self) -> 'Base': return self
    def run(self): return 'Base.run'

class Fresh(Base):
    def __init__(self, value): pass
    def step(self): return Fresh()
    def run(self): return 'Fresh.run'

class Inherited(Fresh):
    def step(self): return Inherited()
    def run(self): return 'Inherited.run'

class Optional(Base):
    def __init__(self, value=2): pass
    def step(self): return Optional()
    def run(self): return 'Optional.run'

def use_fresh_required(): return Fresh(1).step().run()
def use_inherited_required(): return Inherited(1).step().run()
def use_fresh_optional(): return Optional(1).step().run()
`,
    });
    expectCallsClassMethod(result, calls, 'use_fresh_optional', 'Optional', 'run');
    expectDeclined(result, calls, 'use_fresh_required');
    expectDeclined(result, calls, 'use_inherited_required');
  });

  it('Python follows a shared ancestor on both sides of a diamond and rejects cyclic bases', async () => {
    const { result, calls } = await runCase({
      'diamond.py': `class Root:
    def __init__(self): pass

class Left(Root): pass
class Right(Root): pass

class Diamond(Left, Right):
    def step(self): return Diamond()
    def run(self): pass

class Loop(Cycle):
    def step(self): return Loop()
    def run(self): pass

class Cycle(Loop): pass

def valid(value: Diamond): return value.step().run()
def cyclic(value: Loop): return value.step().run()
`,
    });
    expectCallsClassMethod(result, calls, 'valid', 'Diamond', 'run');
    expectCallsClassMethod(result, calls, 'cyclic', 'Loop', 'step');
    expectDeclined(result, calls, 'cyclic');
  });

  it('Python respects positional-only parameters and the binding of a classmethod super call', async () => {
    const { result, calls } = await runCase({
      'app.py': `class Base:
    def step(self, x, /): return self
    def foo(self, optional=None): return self
    def run(self): return "Base.run"

class Sub(Base):
    @classmethod
    def invoke(cls):
        return super().foo(Sub()).run()
    @classmethod
    def indirect(cls):
        return cls.foo(Sub()).run()
    def run(self): return "Sub.run"

def invalid_keyword(): return Sub().step(x=1).run()
def valid_positional(): return Sub().step(1).run()
def unbound(): return Base.foo(Sub()).run()
`,
    });
    expectDeclined(result, calls, 'invalid_keyword', 'step', 'overload-inapplicable');
    expectDeclined(result, calls, 'invalid_keyword');
    expectCallsClassMethod(result, calls, 'valid_positional', 'Sub', 'run');
    expectCallsClassMethod(result, calls, 'invoke', 'Base', 'foo');
    expectDeclined(result, calls, 'invoke');
    expectCallsClassMethod(result, calls, 'indirect', 'Base', 'foo');
    expectDeclined(result, calls, 'indirect');
    expectCallsClassMethod(result, calls, 'unbound', 'Base', 'foo');
    expectDeclined(result, calls, 'unbound');
  });

  it('Python checks a bound producer before its result is assigned to a local', async () => {
    const { result, calls } = await runCase({
      'app.py': `class Base:
    def step(self): return self
    def done(self): return "Base.done"

class Child(Base):
    def done(self): return "Child.done"

def assigned_extra_argument():
    value = Base().step(42)
    return value.done()

def assigned_bound():
    value = Child().step()
    return value.done()
`,
    });
    expectDeclined(result, calls, 'assigned_extra_argument', 'step', 'overload-inapplicable');
    expectDeclined(result, calls, 'assigned_extra_argument', 'done');
    expectCallsClassMethod(result, calls, 'assigned_bound', 'Base', 'step');
    expectCallsClassMethod(result, calls, 'assigned_bound', 'Child', 'done');
  });
});
