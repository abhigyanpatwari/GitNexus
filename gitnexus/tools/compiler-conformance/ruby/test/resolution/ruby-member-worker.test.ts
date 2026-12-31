/**
 * #2874 — Ruby member ids keep every enclosing scope.
 *
 * A collapse is worse than a miss: two members that share an id make every
 * CALLS edge land on whichever node was written last. These cases pin the
 * shapes the first attempt got wrong:
 *
 *   - Ruby `module` nesting and compact `class A::B`
 *
 * Every CALLS assertion names both ends. The source id is built by caller
 * attribution and the target id by the definition phase; the edge exists only
 * when those two strings are the same.
 */
import { describe, expect, it } from '../../../support/fixtures.js';
import { analyzeMembers as analyze } from '../../../support/worker.js';

const memberIds = (ids: readonly string[], label: string): readonly string[] =>
  ids.filter((id) => id.startsWith(`${label}:`));

describe('Ruby member ids keep enclosing scope (#2874)', () => {
  it('keeps Ruby module nesting and compact class paths distinct', async () => {
    const { calls, ids } = await analyze({
      'nested.rb': `
        module N
          class Box
            def save; end
            def run; save; end
          end
        end
        class Box
          def save; end
          def run; save; end
        end
        module Outer
          module Inner
            class Box
              def save; end
            end
          end
        end
        class A::B
          def save; end
          def run; save; end
        end
        module A
          class B
            def other; end
          end
        end
      `,
    });
    const methods = memberIds(ids, 'Method').filter((id) => id.includes('nested.rb'));
    expect(methods).toEqual(
      expect.arrayContaining([
        'Method:nested.rb:N.Box.save#0',
        'Method:nested.rb:N.Box.run#0',
        'Method:nested.rb:Box.save#0',
        'Method:nested.rb:Box.run#0',
        'Method:nested.rb:Outer.Inner.Box.save#0',
        'Method:nested.rb:A.B.save#0',
        'Method:nested.rb:A.B.run#0',
        'Method:nested.rb:A.B.other#0',
      ]),
    );
    expect(methods.filter((id) => id.endsWith(':B.save#0') || id.endsWith(':B.save'))).toEqual([]);
    expect(calls).toEqual(
      expect.arrayContaining([
        'Method:nested.rb:N.Box.run#0 -> Method:nested.rb:N.Box.save#0',
        'Method:nested.rb:Box.run#0 -> Method:nested.rb:Box.save#0',
        'Method:nested.rb:A.B.run#0 -> Method:nested.rb:A.B.save#0',
      ]),
    );
  }, 90_000);
});
