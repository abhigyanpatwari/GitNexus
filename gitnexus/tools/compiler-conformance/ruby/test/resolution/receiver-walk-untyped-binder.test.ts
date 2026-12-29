import { memberCalls, declinesAt } from '../../../../../test/helpers/resolution-graph.js';
import { describe, expect, it, useFixture } from '../../../support/fixtures.js';

const UNTYPED = 'receiver-type-unresolved untyped-binder';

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
