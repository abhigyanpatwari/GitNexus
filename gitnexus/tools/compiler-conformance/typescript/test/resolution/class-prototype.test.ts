import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

for (const file of ['app.js', 'app.ts']) {
  it('requires an unchanged instance method for a prototype call in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `export {};
class StaticOnly { static run() {} }
class Field { run = () => {}; }
class Original { run() {} }
class Replaced { run() {} }
class Child extends Replaced {}
export function invoke() {
  StaticOnly.prototype.run();
  Field.prototype.run();
  Original.prototype.run();
  Replaced.prototype.run();
  Child.prototype.run();
}
function replacement() {}
Replaced.prototype.run = replacement;`,
      },
      [`Function:${file}:invoke -> Method:${file}:Original.run#0`],
    );
  });
}
