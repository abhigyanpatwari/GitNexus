import { describe, it, afterEach, runPipelineFromRepo } from '../../../support/fixtures.js';
import {
  createOverrideRunner,
  expectCallsClassMethod,
  expectDeclined,
} from '../../../../../test/helpers/untyped-override-return.js';

const runCase = createOverrideRunner(runPipelineFromRepo, afterEach);
describe('untyped override return-type boundary (#4488)', () => {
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
});
