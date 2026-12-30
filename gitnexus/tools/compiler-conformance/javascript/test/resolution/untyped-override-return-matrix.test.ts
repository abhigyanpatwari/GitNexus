import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../../compare.mjs';
import { describe, it, afterEach, runPipelineFromRepo } from '../../../support/fixtures.js';
import {
  createOverrideRunner,
  expectCallsClassMethod,
  expectDeclined,
} from '../../../../../test/helpers/untyped-override-return.js';

const runCase = createOverrideRunner(runPipelineFromRepo, afterEach);
describe('untyped override return-type boundary (#4488)', () => {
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

function freshOther() { return new SubOther().step().run(); }
function savedOther() { const x = new SubOther(); const r = x.step(); return r.run(); }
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

    for (const caller of ['useSubOther', 'freshOther']) {
      expectCallsClassMethod(result, calls, caller, 'SubOther', 'step');
      expectDeclined(result, calls, caller);
    }
    expectCallsClassMethod(result, calls, 'savedOther', 'SubOther', 'step');
    assert.deepEqual(
      calls
        .filter((edge) => edge.source === 'savedOther')
        .map((edge) => edge.target)
        .sort(compareCodeUnits),
      ['SubOther', 'step'],
    );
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
    expectCallsClassMethod(result, calls, 'useDocumented', 'Documented', 'step');
    expectDeclined(result, calls, 'useDocumented');
    assert.deepEqual(
      calls
        .filter((edge) => edge.source === 'useDocumented')
        .map((edge) => edge.target)
        .sort(compareCodeUnits),
      ['Documented', 'step'],
    );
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
    expectCallsClassMethod(result, calls, 'useExternal', 'Documented', 'step');
    expectDeclined(result, calls, 'useExternal', 'run', 'overload-inapplicable');
    assert.deepEqual(
      calls
        .filter((edge) => edge.source === 'useExternal')
        .map((edge) => edge.target)
        .sort(compareCodeUnits),
      ['Documented', 'step'],
    );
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
    expectCallsClassMethod(result, calls, 'useExternal', 'Documented', 'step');
    expectCallsClassMethod(result, calls, 'useExternal', 'ExternalType', 'run');
    assert.deepEqual(
      calls
        .filter((edge) => edge.source === 'useExternal')
        .map((edge) => edge.target)
        .sort(compareCodeUnits),
      ['Documented', 'run', 'step'],
    );
  });
});
