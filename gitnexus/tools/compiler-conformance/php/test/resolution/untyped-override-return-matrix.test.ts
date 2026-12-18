import { describe, it, afterEach, expect, runPipelineFromRepo } from '../../../support/fixtures.js';
import {
  createOverrideRunner,
  expectCallsClassMethod,
  expectDeclined,
} from '../../../../../test/helpers/untyped-override-return.js';

const runCase = createOverrideRunner(runPipelineFromRepo, afterEach);
describe('untyped override return-type boundary (#4488)', () => {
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
});
