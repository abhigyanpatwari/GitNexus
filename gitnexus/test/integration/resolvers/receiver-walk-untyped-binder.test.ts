import { memberCalls, declinesAt } from '../../helpers/resolution-graph.js';
import { describe, expect, it } from 'vitest';
import { useFixture } from './helpers.js';

const UNTYPED = 'receiver-type-unresolved untyped-binder';

describe('Python — nested def parameter and untyped parameter (already stopped by name claims)', () => {
  const run = useFixture('dart11-py', {
    'models.py': `class Address:
    def save_py(self):
        pass


class Other:
    def save_py(self):
        pass
`,
    'app.py': `from models import Address


cs: Address = Address()


def f_py(cs: Address):
    def inner(cs):
        cs.save_py()

    cs.save_py()


def g_py(cs):
    cs.save_py()
`,
  });

  it('only the typed outer parameter site resolves', () => {
    expect(memberCalls(run(), 'save_py')).toEqual([
      'Function:app.py:f_py -> Method:models.py:Address.save_py#0 @11:4',
    ]);
  });

  it('records no lexical-binder decline at the stopped sites', () => {
    expect(declinesAt(run(), 'app.py', 9, 8, 'save_py')).toEqual([]);
    expect(declinesAt(run(), 'app.py', 15, 4, 'save_py')).toEqual([]);
  });
});

// ── Ruby opts into lexical binder names ──────────────────────────
describe('Ruby — a block parameter stops the receiver walk (RUBY-03)', () => {
  const run = useFixture('dart11-rb', {
    'models.rb': `class Address
  def save_rb; end
end

class Other
  def save_rb; end
end
`,
    'app.rb': `require_relative 'models'

def f_rb(items)
  cs = Address.new
  items.each do |cs|
    cs.save_rb
  end
  cs.save_rb
end
`,
  });

  it('records the untyped block binder and preserves the typed outer use', () => {
    expect(memberCalls(run(), 'save_rb')).toEqual([
      'Method:app.rb:f_rb#1 -> Method:models.rb:Address.save_rb#0 @8:2',
    ]);
    expect(declinesAt(run(), 'app.rb', 6, 4, 'save_rb')).toEqual([
      `${UNTYPED} scope:app.rb#5:13-7:5:Block`,
    ]);
  });
});
