import assert from 'node:assert/strict';
import {
  describe,
  it,
  afterEach,
  runPipelineFromRepo,
  type RelEdge,
} from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../compare.mjs';
import {
  createOverrideRunner,
  expectCallsClassMethod,
  expectDeclined,
} from '../../../../../test/helpers/untyped-override-return.js';

const runCase = createOverrideRunner(runPipelineFromRepo, afterEach);

function callersOfRun(calls: readonly RelEdge[]) {
  return calls
    .filter((edge) => edge.target === 'run')
    .map((edge) => edge.source)
    .sort(compareCodeUnits);
}

describe('untyped override return-type boundary (#4488)', () => {
  it('selects a concrete override result and preserves this, alias, else-branch and super.step()', async () => {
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

    assert.deepEqual(callersOfRun(calls), [
      'useSubAlias',
      'useSubBranch',
      'useSubOther',
      'useSubSelf',
      'useSubSuper',
    ]);
    // Other implements Q structurally. The unannotated override constructs
    // that class directly, so neither Q.run nor SubOther.run is the target.
    expectCallsClassMethod(result, calls, 'useSubOther', 'Other', 'run');
    expectCallsClassMethod(result, calls, 'useSubSelf', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'useSubAlias', 'SubAlias', 'run');
    expectCallsClassMethod(result, calls, 'useSubBranch', 'SubBranch', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuper', 'SubSuper', 'run');
  });

  it('keeps an async override as the call target without treating its Promise as the instance', async () => {
    const { result, calls } = await runCase({
      'async.ts': `class Chain {
  step(): Chain { return this; }
  run() {}
}
class AsyncChain extends Chain {
  async step() { return this; }
  run() {}
}
function useAsync(value: AsyncChain) { return value.step().run(); }
function useSync(value: Chain) { return value.step().run(); }
`,
    });
    assert.deepEqual(callersOfRun(calls), ['useSync']);
    expectCallsClassMethod(result, calls, 'useAsync', 'AsyncChain', 'step');
    expectDeclined(result, calls, 'useAsync');
    expectCallsClassMethod(result, calls, 'useSync', 'Chain', 'run');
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
function goodBound(value: number) { const x = new Fluent(); return x.step(value).run(); }
function wrongBound(value: string) { const x = new Fluent(); return x.step(value).run(); }
function wrongType() { const x = new Fluent(); return x.step("bad").run(); }`,
    });
    assert.deepEqual(callersOfRun(calls), ['good', 'goodBound']);
    expectCallsClassMethod(result, calls, 'good', 'Fluent', 'run');
    expectCallsClassMethod(result, calls, 'goodBound', 'Fluent', 'run');
    for (const caller of ['missing', 'excess', 'wrongType', 'wrongBound']) {
      expectDeclined(result, calls, caller, 'step', 'overload-inapplicable');
      expectDeclined(result, calls, caller);
    }
  });

  it('uses the applicable fluent override even with another class declaring the same methods', async () => {
    const { result, calls } = await runCase({
      'override.ts': `class Base {
  step(): Base { return this; }
  run() {}
}
class Branch extends Base {
  step(flag: boolean = true) { if (flag) return this; return this; }
  run() {}
}
class Child extends Branch {
  run() {}
}
class Sibling extends Base {
  step(label: string = '') { return this; }
  run() {}
}
function defaultFlag(x: Branch) { return x.step().run(); }
function typedFlag(x: Branch, flag: boolean) { return x.step(flag).run(); }
function inherited(x: Child) { return x.step(false).run(); }
function wrongInherited(x: Child) { return x.step('yes').run(); }
function sibling(x: Sibling) { return x.step('yes').run(); }
function wrongFlag(x: Branch) { return x.step('yes').run(); }
function wrongLabel(x: Sibling) { return x.step(false).run(); }
function extraFlag(x: Branch) { return x.step(true, true).run(); }`,
    });
    assert.deepEqual(callersOfRun(calls), ['defaultFlag', 'inherited', 'sibling', 'typedFlag']);
    expectCallsClassMethod(result, calls, 'defaultFlag', 'Branch', 'run');
    expectCallsClassMethod(result, calls, 'typedFlag', 'Branch', 'run');
    expectCallsClassMethod(result, calls, 'inherited', 'Branch', 'step');
    expectCallsClassMethod(result, calls, 'inherited', 'Child', 'run');
    expectCallsClassMethod(result, calls, 'sibling', 'Sibling', 'run');
    for (const caller of ['wrongFlag', 'wrongLabel', 'extraFlag', 'wrongInherited']) {
      expectDeclined(result, calls, caller, 'step', 'overload-inapplicable');
      expectDeclined(result, calls, caller);
    }
  });

  it('uses the actual receiver of an inline fluent call when both invocations are supported', async () => {
    const { result, calls } = await runCase({
      'inline.ts': String.raw`class Base { step(): Base { return this; } run() {} }
class Branch extends Base {
  step(flag: boolean = true) { if (flag) return this; return this; }
  run() {}
  finish() {}
}
abstract class Abstract extends Branch { run() {} }
class Concrete extends Abstract { run() {} }
class Numbered extends Branch {
  constructor(id: number) { super(); }
  run() {}
}
class Leaf extends Numbered { run() {} }
class Closed extends Branch {
  private constructor() { super(); }
  static inside() { return new Closed().step(false).run(); }
  run() {}
}
class Guarded extends Branch {
  protected constructor(id: number) { super(); }
  run() {}
}
class Derived extends Guarded {
  static insideDerived() { return new Derived(1).step().run(); }
  run() {}
}
class Open extends Guarded {
  constructor() { super(1); }
  run() {}
}
class Computed extends Branch { private ['constructor']() {} run() {} }
class Locked extends Branch { private "constructor"() { super(); } }
class Escaped extends Branch { private cons\u0074ructor() { super(); } }
class PrivateStep { private step(flag: boolean = true) { return this; } run() {} }
class PrivateRun { step(flag: boolean = true) { return this; } private run() {} }
function alternate() { return new Branch().step(false).finish(); }
function implicit() { return new Branch().step(false).run(); }
function derived() { return new Leaf(1).step().run(); }
function concrete() { return new Concrete().step(true).run(); }
function open() { return new Open().step().run(); }
function hiddenStep() { return new PrivateStep().step().run(); }
function hiddenRun() { return new PrivateRun().step().run(); }
function badStepType() { return new Branch().step<number>().run(); }
function badRunType() { return new Branch().step().run<number>(); }
function computed() { return new Computed().step().run(); }
function quoted() { return new Locked().step().run(); }
function escaped() { return new Escaped().step().run(); }
function wrongStep() { return new Numbered(1).step('bad').run(); }
function wrongId() { return new Leaf('bad').step(true).run(); }
function wrongBinding(id: string) { return new Numbered(id).step().run(); }
function missing() { return new Numbered().step().run(); }
function extra() { return new Branch(1).step().run(); }
function outside() { return new Closed().step(false).run(); }
function outsideBase() { return new Guarded(2).step(false).run(); }
function outsideDerived() { return new Derived(2).step().run(); }
function abstracted() { return new Abstract().step().run(); }`,
    });

    expectCallsClassMethod(result, calls, 'computed', 'Computed', 'run');
    expectCallsClassMethod(result, calls, 'alternate', 'Branch', 'finish');
    expectCallsClassMethod(result, calls, 'implicit', 'Branch', 'run');
    expectCallsClassMethod(result, calls, 'derived', 'Leaf', 'run');
    expectCallsClassMethod(result, calls, 'concrete', 'Concrete', 'run');
    expectCallsClassMethod(result, calls, 'open', 'Open', 'run');
    expectCallsClassMethod(result, calls, 'inside', 'Closed', 'run');
    expectCallsClassMethod(result, calls, 'insideDerived', 'Derived', 'run');
    expectDeclined(result, calls, 'wrongStep', 'step', 'overload-inapplicable');
    for (const caller of [
      'wrongStep',
      'wrongId',
      'wrongBinding',
      'missing',
      'extra',
      'hiddenStep',
      'hiddenRun',
      'badStepType',
      'badRunType',
    ]) {
      expectDeclined(result, calls, caller);
    }
    for (const caller of [
      'outside',
      'outsideBase',
      'outsideDerived',
      'abstracted',
      'quoted',
      'escaped',
    ]) {
      expectDeclined(result, calls, caller, 'step');
      expectDeclined(result, calls, caller);
      assert.deepEqual(
        calls.filter((call) => call.source === caller),
        [],
        caller,
      );
    }
  });

  it('checks construction before using direct and inferred receivers', async () => {
    const { result, calls } = await runCase({
      'construct.ts': `class Base {
  step(flag: boolean = true) { if (flag) return this; return this; }
  finish() {}
}
class Numbered extends Base { constructor(n: number) { super(); } finish() {} }
class Leaf extends Numbered { finish() {} }
class Text extends Base { constructor(s: string) { super(); } finish() {} }
class Literal extends Base { constructor(s: 'yes') { super(); } finish() {} }
class Closed extends Base { private constructor() { super(); } finish() {} }
class Guarded extends Base { protected constructor(n: number) { super(); } }
class Derived extends Guarded { finish() {} }
abstract class Abstract extends Base { finish() {} }
declare class Ambient { constructor(n: number); finish(): void; }
class Computed extends Base { private ['constructor'](n: number) {} finish() {} }
function spaced() { return new Base().step(false).finish /* ok */ ( ); }
function multiline() { return new Base().step(/* < */ true).finish(
); }
function angle() { return new Text('<').step().finish(); }
function literal() { return new Literal('yes').step().finish(); }
function ambient() { return new Ambient(1).finish(); }
function computed() { return new Computed().finish(); }
function valid() { const x = new Leaf(1); return x.step().finish(); }
function wrong() { return new Leaf('bad').step().finish(); }
function missing() { return new Numbered().finish(); }
function excess() { return new Base(1).step().finish(); }
function typeArgs() { return new Base<number>().step().finish(); }
function wrongLiteral() { return new Literal('no').finish(); }
function direct() { return new Closed().finish(); }
function wrapped() { return (new Closed()).finish(); }
function stored() { const x = new Closed(); return x.step().finish(); }
function inherited() { const x = new Derived(1); return x.step().finish(); }
function abstracted() { const x = new Abstract(); return x.step().finish(); }`,
    });
    expectCallsClassMethod(result, calls, 'spaced', 'Base', 'finish');
    expectCallsClassMethod(result, calls, 'multiline', 'Base', 'finish');
    expectCallsClassMethod(result, calls, 'angle', 'Text', 'finish');
    expectCallsClassMethod(result, calls, 'literal', 'Literal', 'finish');
    expectCallsClassMethod(result, calls, 'ambient', 'Ambient', 'finish');
    expectCallsClassMethod(result, calls, 'computed', 'Computed', 'finish');
    expectCallsClassMethod(result, calls, 'valid', 'Leaf', 'finish');
    for (const caller of [
      'wrong',
      'missing',
      'excess',
      'typeArgs',
      'wrongLiteral',
      'direct',
      'wrapped',
      'stored',
      'inherited',
      'abstracted',
    ]) {
      expectDeclined(result, calls, caller, 'finish');
      assert.deepEqual(
        calls.filter((call) => call.source === caller),
        [],
        caller,
      );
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
}
function saved() { const x = new Invalid(); const r = x.step(); return r.run(); }
function fresh() { return new Invalid().step().run(); }`,
    });
    assert.deepEqual(callersOfRun(calls), []);
    for (const caller of ['useInvalid', 'fresh']) {
      expectCallsClassMethod(result, calls, caller, 'Invalid', 'step');
      expectDeclined(result, calls, caller);
    }
    expectCallsClassMethod(result, calls, 'saved', 'Invalid', 'step');
    assert.deepEqual(
      calls
        .filter((edge) => edge.source === 'saved')
        .map((edge) => edge.target)
        .sort(compareCodeUnits),
      ['Invalid', 'step'],
    );
  });
});
