import { describe, it, afterEach, runPipelineFromRepo } from '../../../support/fixtures.js';
import {
  createOverrideRunner,
  expectCallsClassMethod,
  expectDeclined,
} from '../../../../../test/helpers/untyped-override-return.js';

const runCase = createOverrideRunner(runPipelineFromRepo, afterEach);
describe('untyped override return-type boundary (#4488)', () => {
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
