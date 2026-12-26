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
class Override extends Replaced { run() {} }
class Grandchild extends Override {}
class StaticChild extends Override { static run() {} }
class FieldChild extends Override { run = () => {}; }
class Prefixed extends Replaced { ${file === 'app.ts' ? 'override' : 'async'} run() {} }
class Getter extends Override { get run() { return replacement; } }
class Setter extends Replaced { set run(value) {} }
class StaticOverride extends Replaced { static run() {} }
class FieldOverride extends Replaced { run = () => {}; }
class Clobbered extends Override {}
export function invoke() {
  StaticOnly.prototype.run();
  Field.prototype.run();
  Original.prototype.run();
  Replaced.prototype.run();
  Child.prototype.run();
  Getter.prototype.run();
  Setter.prototype.run(replacement);
  StaticOverride.prototype.run();
  FieldOverride.prototype.run();
  Clobbered.prototype.run();
}
function replacement() {}
Replaced.prototype.run = replacement;
Clobbered.prototype.run = replacement;
export function own() { Override.prototype.run(); }
export function inherited() { Grandchild.prototype.run(); }
export function explicit() { Prefixed.prototype.run(); }
export function throughStatic() { StaticChild.prototype.run(); }
export function throughField() { FieldChild.prototype.run(); }`,
      },
      [
        `Function:${file}:invoke -> Method:${file}:Original.run#0`,
        `Function:${file}:own -> Method:${file}:Override.run#0`,
        `Function:${file}:inherited -> Method:${file}:Override.run#0`,
        `Function:${file}:explicit -> Method:${file}:Prefixed.run#0`,
        `Function:${file}:throughStatic -> Method:${file}:Override.run#0`,
        `Function:${file}:throughField -> Method:${file}:Override.run#0`,
      ],
    );
  });
}
