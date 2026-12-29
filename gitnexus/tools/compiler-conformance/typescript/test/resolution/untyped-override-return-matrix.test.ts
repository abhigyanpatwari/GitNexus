import { describe, it, afterEach, runPipelineFromRepo } from '../../../support/fixtures.js';
import {
  createOverrideRunner,
  expectCallsClassMethod,
  expectDeclined,
} from '../../../../../test/helpers/untyped-override-return.js';

const runCase = createOverrideRunner(runPipelineFromRepo, afterEach);
describe('untyped override return-type boundary (#4488)', () => {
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
    expectCallsClassMethod(result, calls, 'good', 'Fluent', 'run');
    expectCallsClassMethod(result, calls, 'goodBound', 'Fluent', 'run');
    for (const caller of ['missing', 'excess', 'wrongType', 'wrongBound']) {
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
});
