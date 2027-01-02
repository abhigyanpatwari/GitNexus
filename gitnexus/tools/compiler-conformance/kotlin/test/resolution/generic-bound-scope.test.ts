import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('resolves a generic bound where it was declared, outside a shadowing method body', async () => {
  await assertCachedCalls(
    {
      'Box.kt': `open class Base { fun run() {} }
class Box<T: Base> {
  fun verify(value: T) {
    class Base { fun run() {} }
    value.run()
  }
}`,
    },
    ['Method:Box.kt:Box.verify#1 -> Method:Box.kt:Base.run#0'],
  );
});
