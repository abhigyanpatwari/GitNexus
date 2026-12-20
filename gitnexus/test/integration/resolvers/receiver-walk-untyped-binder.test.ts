import { memberCalls, declinesAt } from '../../helpers/resolution-graph.js';
import { describe, expect, it } from 'vitest';
import { useFixture } from './helpers.js';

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
