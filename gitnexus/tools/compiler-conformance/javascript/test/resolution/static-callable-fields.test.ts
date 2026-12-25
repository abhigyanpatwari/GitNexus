import { test } from 'node:test';
import { describe, it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { checkStaticFields } from '../../../typescript/test/resolution/static-callable-fields.js';

describe('class field methods in fields.js', () => {
  for (const [title, body] of Object.entries(checkStaticFields('fields.js'))) it(title, body);
});

test('a computed key keeps the outer receiver and the initializer sees the inner class', async () => {
  await assertCachedCalls(
    {
      'keys.js': `class Outer {
  key() { return 'p'; }
  create() {
    class Inner {
      static key() { return 'q'; }
      static [this.key()] = this.key();
    }
    return Inner;
  }
}`,
    },
    [
      'Method:keys.js:Outer.create#0 -> Method:keys.js:Outer.key#0',
      'Class:keys.js:Outer.Inner -> Method:keys.js:Outer.Inner.key#0',
    ],
  );
});
