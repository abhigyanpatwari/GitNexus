/**
 * Regression matrix for #4488: an untyped method override must not fall through
 * to a base method's return type (including `Self` / receiver-relative types)
 * unless the override can be shown to return `self`/`this`, construct the
 * enclosing class, or delegate to `super`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
  type RelEdge,
} from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function runCase(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-untyped-override-'));
  tempDirs.push(dir);
  writeFixtureRepo(dir, files);
  const result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
  return { result, calls: getRelationships(result, 'CALLS') };
}

function expectCallsClassMethod(
  result: PipelineResult,
  calls: RelEdge[],
  callerName: string,
  className: string,
  methodName: string,
): void {
  const targetIds = new Set(
    calls
      .filter((edge) => edge.source === callerName && edge.target === methodName)
      .map((edge) => edge.rel.targetId),
  );
  const methods = result.graph.relationships.filter(
    (rel) =>
      rel.type === 'HAS_METHOD' &&
      result.graph.getNode(rel.sourceId)?.properties.name === className &&
      result.graph.getNode(rel.targetId)?.properties.name === methodName,
  );
  expect(targetIds.size, callerName).toBe(1);
  expect(targetIds, callerName).toEqual(new Set(methods.map((relation) => relation.targetId)));
}

function expectDeclined(
  result: PipelineResult,
  calls: RelEdge[],
  callerName: string,
  methodName = 'run',
  reason = 'receiver-unresolved',
): void {
  expect(calls.filter((e) => e.source === callerName && e.target === methodName)).toEqual([]);
  const caller = result.graph.nodes.find((node) => node.properties.name === callerName);
  if (!caller) throw new Error(`Missing caller ${callerName}`);
  const { filePath, startLine } = caller.properties;
  const lines = fs.readFileSync(path.join(result.repoPath, filePath), 'utf8').split('\n');
  // Some grammars anchor a callable on its signature alone. Locate its call in
  // the source so an adjacent caller's outcome cannot satisfy the assertion.
  const line =
    lines.findIndex(
      (source, i) =>
        i >= (startLine ?? 0) &&
        [...source.matchAll(/(?:\.|->|::)(\w+)/gu)].some((m) => m[1] === methodName),
    ) + 1;
  const nextFunction = result.graph.nodes.some(
    ({ label, properties }) =>
      label === 'Function' &&
      properties.filePath === filePath &&
      (properties.startLine ?? -1) > (startLine ?? 0) &&
      (properties.startLine ?? -1) < line,
  );
  expect(line, callerName).toBeGreaterThan(0);
  expect(nextFunction, callerName).toBe(false);
  const reasons = (result.resolutionOutcomes ?? [])
    .filter((o) => o.kind === 'suppressed')
    .filter(
      (o) =>
        o.filePath === filePath &&
        o.name === methodName &&
        (o.siteKind === undefined || o.siteKind === 'call') &&
        o.range.startLine <= line &&
        o.range.endLine >= line,
    )
    .map((o) => o.reason);
  expect(reasons, callerName).toContain(reason);
}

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

  it('TypeScript: stops at untyped/async overrides, preserves this, alias, else-branch, and super.step()', async () => {
    const { result, calls } = await runCase({
      'app.ts': `class Other {
  step(): Q { return new Q(); }
  run() { return "Other.run"; }
}

class Q {
  step(): Q { return this; }
  run() { return "Q.run"; }
}

class SubOther extends Q {
  step() { return new Other(); }
  run() { return "SubOther.run"; }
}

class SubSelf extends Q {
  step() { return this; }
  run() { return "SubSelf.run"; }
}

class SubAlias extends Q {
  step() {
    const same = this;
    return same;
  }
  run() { return "SubAlias.run"; }
}

class SubBranch extends Q {
  step(flag: boolean = true) {
    if (flag) {
      return this;
    } else {
      return this;
    }
  }
  run() { return "SubBranch.run"; }
}

class SubSuper extends Q {
  step() { return super.step(); }
  run() { return "SubSuper.run"; }
}

function useSubOther() {
  const s = new SubOther();
  return s.step().run();
}

function useSubSelf() {
  const s = new SubSelf();
  return s.step().run();
}

function useSubAlias() {
  const s = new SubAlias();
  return s.step().run();
}

function useSubBranch() {
  const s = new SubBranch();
  return s.step(true).run();
}

function useSubSuper() {
  const s = new SubSuper();
  return s.step().run();
}
`,
    });

    expectDeclined(result, calls, 'useSubOther');
    expectCallsClassMethod(result, calls, 'useSubSelf', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'useSubAlias', 'SubAlias', 'run');
    expectCallsClassMethod(result, calls, 'useSubBranch', 'SubBranch', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuper', 'SubSuper', 'run');
  });

  it('rejects fluent calls with TypeScript argument-count and argument-type errors', async () => {
    const { result, calls } = await runCase({
      'arity.ts': `class Fluent {
  step(n: number) { return this; }
  run() { return 'Fluent.run'; }
}
class Noise { run() { return 'Noise.run'; } }
function good() { const x = new Fluent(); return x.step(1).run(); }
function missing() { const x = new Fluent(); return x.step().run(); }
function excess() { const x = new Fluent(); return x.step(1, 2).run(); }
function wrongType() { const x = new Fluent(); return x.step("bad").run(); }`,
    });
    expectCallsClassMethod(result, calls, 'good', 'Fluent', 'run');
    for (const caller of ['missing', 'excess', 'wrongType']) {
      expectDeclined(result, calls, caller, 'step', 'overload-inapplicable');
      expectDeclined(result, calls, caller);
    }
  });

  it('declines the incompatible override diagnosed by TS2416', async () => {
    const { result, calls } = await runCase({
      'invalid.ts': `class Product {
  run() { return "Product.run"; }
}
class Root {
  step(): Root { return this; }
  run() { return "Root.run"; }
}
class Invalid extends Root {
  step() { return new Product(); }
  run() { return "Invalid.run"; }
}
function useInvalid() {
  const x = new Invalid();
  return x.step().run();
}`,
    });
    expectDeclined(result, calls, 'useInvalid');
  });

  it('JavaScript: stops at untyped/async overrides, preserves this and super.step() -> SubSuper.run', async () => {
    const { result, calls } = await runCase({
      'app.js': `class Other {
  run() { return "Other.run"; }
}

class Q {
  step() { return this; }
  run() { return "Q.run"; }
}

class SubOther extends Q {
  step() { return new Other(); }
  run() { return "SubOther.run"; }
}

class SubSelf extends Q {
  step() { return this; }
  run() { return "SubSelf.run"; }
}

class SubSuper extends Q {
  step() { return super.step(); }
  run() { return "SubSuper.run"; }
}

class SubAsync extends Q {
  async step() { return this; }
  run() { return "SubAsync.run"; }
}

class Fresh extends Q {
  step() { return new Fresh(); }
  run() { return "Fresh.run"; }
}
class Inherited extends Fresh {
  run() { return "Inherited.run"; }
  only() { return "Inherited.only"; }
}
class Generator extends Q {
  *step() { return this; }
  run() { return "Generator.run"; }
}
class Duplicate extends Q {
  step() { return this; }
  step() { return new Other(); }
  run() { return "Duplicate.run"; }
}
class Unknown extends Q {
  step(value) { return value; }
  run() { return "Unknown.run"; }
}
function useFresh() { const s = new Inherited(); return s.step().run(); }
function useFreshOnly() { const s = new Inherited(); return s.step().only(); }
function useGenerator() { const s = new Generator(); return s.step().run(); }
function useDuplicate() { const s = new Duplicate(); return s.step().run(); }
function useUnknown() { const s = new Unknown(); return s.step(new Other()).run(); }

function useSubOther() {
  const s = new SubOther();
  return s.step().run();
}

function useSubSelf() {
  const s = new SubSelf();
  return s.step().run();
}

function useSubSuper() {
  const s = new SubSuper();
  return s.step().run();
}

function useSubAsync() {
  const s = new SubAsync();
  return s.step().run();
}
`,
    });

    expectDeclined(result, calls, 'useSubOther');
    expectCallsClassMethod(result, calls, 'useSubSelf', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuper', 'SubSuper', 'run');
    expectCallsClassMethod(result, calls, 'useFresh', 'Fresh', 'run');
    expectDeclined(result, calls, 'useFreshOnly', 'only', 'overload-inapplicable');
    expectCallsClassMethod(result, calls, 'useFreshOnly', 'Fresh', 'step');
    expectDeclined(result, calls, 'useGenerator');
    expectDeclined(result, calls, 'useDuplicate');
    expectDeclined(result, calls, 'useUnknown');
    expectDeclined(result, calls, 'useSubAsync');
  });

  it('respects a documented result type when a JavaScript body returns this', async () => {
    const { result, calls } = await runCase({
      'documented.js': `class Documented {
  /** @returns {object} */
  step() { return this; }
  run() { return "Documented.run"; }
}
function useDocumented() {
  const x = new Documented();
  return x.step().run();
}`,
    });
    expectDeclined(result, calls, 'useDocumented');
  });

  it('declines a member absent from a named JavaScript return contract', async () => {
    const { result, calls } = await runCase({
      'external.js': `class ExternalType {}
class Documented {
  /** @return {ExternalType} */
  step() { return this; }
  run() { return 'Documented.run'; }
}
function useExternal() {
  const subject = new Documented();
  return subject.step().run();
}`,
    });
    expectDeclined(result, calls, 'useExternal', 'run', 'overload-inapplicable');
  });

  it('retains the method declared by a named JavaScript return contract', async () => {
    const { result, calls } = await runCase({
      'external.js': `class ExternalType {
  run() { return 'ExternalType.run'; }
}
class Documented extends ExternalType {
  /** @returns {ExternalType} */
  step() { return this; }
}
function useExternal() {
  const subject = new Documented();
  return subject.step().run();
}`,
    });
    expectCallsClassMethod(result, calls, 'useExternal', 'ExternalType', 'run');
  });

  it('Ruby: stops at untyped override and block return, preserves self and super -> SubSuper.run', async () => {
    const { result, calls } = await runCase({
      'app.rb': `class Other
  def run
    "Other.run"
  end
end

class Q
  def step
    self
  end

  def run
    "Q.run"
  end
end

class SubOther < Q
  def step
    Other.new
  end

  def run
    "SubOther.run"
  end
end

class SubBlockReturn < Q
  def step
    [1].each { return Other.new }
    self
  end

  def run
    "SubBlockReturn.run"
  end
end

class SubSelf < Q
  def step
    self
  end

  def run
    "SubSelf.run"
  end
end

class SubSuper < Q
  def step
    super
  end

  def run
    "SubSuper.run"
  end
end

module Makers; end
class Makers::Factory < Q
  def step; Makers::Factory.new; end
  def run; 'Makers::Factory.run'; end
end
class ChildFactory < Makers::Factory
  def run; 'ChildFactory.run'; end
end
def use_factory
  ChildFactory.new.step.run
end

def use_sub_other
  SubOther.new.step.run
end

def use_sub_block_return
  SubBlockReturn.new.step.run
end

def use_sub_self
  SubSelf.new.step.run
end

def use_sub_super
  SubSuper.new.step.run
end
`,
    });

    expectCallsClassMethod(result, calls, 'use_sub_other', 'Other', 'run');
    expectCallsClassMethod(result, calls, 'use_factory', 'Makers::Factory', 'run');
    expectDeclined(result, calls, 'use_sub_block_return');
    expectCallsClassMethod(result, calls, 'use_sub_self', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_super', 'SubSuper', 'run');
  });

  it('PHP: stops at untyped override, ignores unused closure, preserves $this and case-insensitive parent::STEP()', async () => {
    const { result, calls } = await runCase({
      'app.php': `<?php
namespace App;
class Other {
  public function run() { return "Other.run"; }
}

class Q {
  /** @return Q */
  public function step() { return $this; }
  public function run() { return "Q.run"; }
}

class SubOther extends Q {
  public function step() { return new Other(); }
  public function run() { return "SubOther.run"; }
}

class SubSelf extends Q {
  public function step() { return $this; }
  public function run() { return "SubSelf.run"; }
}

class SubClosure extends Q {
  public function step() {
    $fn = function () { return new Other(); };
    return $this;
  }
  public function run() { return "SubClosure.run"; }
}

class SubSuper extends Q {
  public function step() { return parent::STEP(); }
  public function run() { return "SubSuper.run"; }
}

class Factory extends Q {
  public function step() { return new \\App\\FACTORY(); }
  public function here() { return new self(); }
  public function late() { return new static(); }
  public function run() { return 'Factory.run'; }
}
class ChildFactory extends Factory { public function run() { return 'ChildFactory.run'; } }
class PrivateParent { private function fresh(): self { return $this; } }
class PrivateChild extends PrivateParent {
  public function fresh() { return $this; }
  public function run() { return 'PrivateChild.run'; }
}
class Unclear extends Q {
  public function step() { return $this->getValue(); }
  public function getValue() { return new Other(); }
}
function use_unknown() { $s = new Unclear(); return $s->step()->run(); }
function use_private() { $s = new PrivateChild(); return $s->fresh()->run(); }
function use_factory() { $s = new ChildFactory(); return $s->step()->run(); }
function use_self_constructor() { $s = new ChildFactory(); return $s->here()->run(); }
function use_late_constructor() { $s = new ChildFactory(); return $s->late()->run(); }

function use_sub_other() {
  $s = new SubOther();
  return $s->step()->run();
}

function use_sub_self() {
  $s = new SubSelf();
  return $s->step()->run();
}

function use_sub_closure() {
  $s = new SubClosure();
  return $s->step()->run();
}

function use_sub_super() {
  $s = new SubSuper();
  return $s->step()->run();
}
`,
    });

    expectDeclined(result, calls, 'use_sub_other');
    expectCallsClassMethod(result, calls, 'use_factory', 'Factory', 'run');
    expectDeclined(result, calls, 'use_unknown');
    expectCallsClassMethod(result, calls, 'use_private', 'PrivateChild', 'run');
    expectCallsClassMethod(result, calls, 'use_self_constructor', 'Factory', 'run');
    expectCallsClassMethod(result, calls, 'use_late_constructor', 'ChildFactory', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_self', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_closure', 'SubClosure', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_super', 'SubSuper', 'run');
  });

  it.each(['new stdClass()', '$this', 'parent::step()'])(
    'PHP rejects a native override returning %s without the inherited declaration',
    async (expression) => {
      const { result, calls } = await runCase({
        'invalid.php': `<?php
class Q { public function step(): Q { return $this; } public function run() {} }
class Sub extends Q { public function step() { return ${expression}; } }
function via_invalid() { $s = new Sub(); return $s->step()->run(); }
`,
      });
      expectDeclined(result, calls, 'via_invalid');
      expect(
        calls.filter((edge) => edge.source === 'via_invalid' && edge.target === 'step'),
      ).toEqual([]);
      expect(result.resolutionOutcomes).toContainEqual(
        expect.objectContaining({
          kind: 'suppressed',
          name: 'step',
          reason: 'overload-inapplicable',
          detail: 'Override omits inherited native return type',
        }),
      );
    },
  );

  it.each([
    ['Contract', ''],
    ['Narrow', 'interface Narrow extends Contract {}'],
  ])('PHP enforces the declared return type inherited through %s', async (contract, parent) => {
    const { result, calls } = await runCase({
      'invalid.php': `<?php
interface Contract { public function STEP(): Contract; }
${parent}
class Sub implements ${contract} {
    public function step() { return $this; }
    public function run() { return 'Sub.run'; }
}
function via_interface() { $s = new Sub(); return $s->step()->run(); }
`,
    });
    expectDeclined(result, calls, 'via_interface');
    expectDeclined(result, calls, 'via_interface', 'step', 'overload-inapplicable');
  });

  it('Dart declines a chain whose override returns an incompatible type', async () => {
    const { result, calls } = await runCase({
      'invalid.dart': `class Q { Q step() => this; String run() => 'Q.run'; }
class Other { String run() => 'Other.run'; }
class Sub extends Q { step() => Other(); }
String viaInvalid() { final s = Sub(); return s.step().run(); }
void main() { print(viaInvalid()); }
`,
    });
    expectDeclined(result, calls, 'viaInvalid');
  });

  it('Dart: stops at untyped override and super.step().other(), preserves this, arrow and block super.step()', async () => {
    const { result, calls } = await runCase({
      'app.dart': `class Other {
  String run() => 'Other.run';
}

class Q {
  step() => this;
  Other other() => Other();
  String run() => 'Q.run';
}

class SubOther extends Q {
  step() => Other();
  String run() => 'SubOther.run';
}

class SubSuperChain extends Q {
  step() => super.step().other();
  String run() => 'SubSuperChain.run';
}

class SubSelf extends Q {
  step() => this;
  String run() => 'SubSelf.run';
}

class SubSuperArrow extends Q {
  step() => super.step();
  String run() => 'SubSuperArrow.run';
}

class SubSuperBlock extends Q {
  step() {
    return super.step();
  }
  String run() => 'SubSuperBlock.run';
}

class Deferred extends Q { step() async { return this; } String run() => 'Deferred.run'; }
class Factory extends Q { step() => Factory(); String run() => 'Factory.run'; }
class ChildFactory extends Factory { String run() => 'ChildFactory.run'; }

String viaDeferred() { final s = Deferred(); return s.step().run(); }
String viaFactory() { final s = ChildFactory(); return s.step().run(); }
String useSubOther() {
  final s = SubOther();
  return s.step().run();
}

String useSubSuperChain() {
  final s = SubSuperChain();
  return s.step().run();
}

String useSubSelf() {
  final s = SubSelf();
  return s.step().run();
}

String useSubSuperArrow() {
  final s = SubSuperArrow();
  return s.step().run();
}

String useSubSuperBlock() {
  final s = SubSuperBlock();
  return s.step().run();
}
`,
    });

    expectDeclined(result, calls, 'useSubOther');
    expectDeclined(result, calls, 'useSubSuperChain');
    expectDeclined(result, calls, 'viaDeferred');
    expectCallsClassMethod(result, calls, 'viaFactory', 'Factory', 'run');
    expectCallsClassMethod(result, calls, 'useSubSelf', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuperArrow', 'SubSuperArrow', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuperBlock', 'SubSuperBlock', 'run');
  });
});
