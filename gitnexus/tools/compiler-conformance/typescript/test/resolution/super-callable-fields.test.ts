import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['fields.js', 'fields.ts']) {
  it('super reads constructor fields but cannot read instance fields in ' + file, async () => {
    const method = 'Method:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `class Parent {
  static handler = () => 1;
  handler = () => 2;
}
class Child extends Parent {
  static boot() { return super.handler(); }
  run() { return super.handler(); }
  direct() { return this.handler(); }
  static nested() { return () => super.handler(); }
}
class Decoy { handler() {} }`,
      },
      [
        method + 'Child.boot#0 -> ' + method + 'Parent.handler#0@2:2',
        method + 'Child.direct#0 -> ' + method + 'Parent.handler#0@3:2',
        'Function:' + file + ':Child.nested.fn@8:27 -> ' + method + 'Parent.handler#0@2:2',
      ],
    );
  });
}
