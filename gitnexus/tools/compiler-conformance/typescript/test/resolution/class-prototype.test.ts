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

for (const file of ['app.js', 'app.ts']) {
  for (const write of [
    'Desk.prototype.run = work;',
    'Object.assign(Desk.prototype, { run: work });',
  ]) {
    it(
      'invalidates the replaced prototype key on instances in ' + file + ' with ' + write,
      async () => {
        const fn = 'Function:' + file + ':';
        const method = 'Method:' + file + ':';
        const cls = 'Class:' + file + ':';
        await assertCachedCalls(
          {
            [file]: `export class Desk { run(){return 4} keep(){return 3} static run(){return 5} }
class Child extends Desk { viaSuper(){return super.run()} here(){return this.run()} }
class Override extends Desk { run(){return 8} }
class OwnField extends Desk { run=()=>9 }
class Other { run(){return 7} }
function work(){return 1}
function run(){return 0}
export const before = new Desk().run();
${write}
export function direct(){return new Desk().run()}
export function saved(){const v=new Desk();return v.run()}
export function sub(){return new Child().run()}
export function own(){return new Override().run()}
export function field(){return new OwnField().run()}
export function other(){return new Other().run()}
export function keep(){return new Desk().keep()}
export function onClass(){return Desk.run()}`,
          },
          [
            `File:${file} -> ${cls}Desk`,
            `File:${file} -> ${method}Desk.run#0@1:20`,
            `${fn}direct -> ${cls}Desk`,
            `${fn}saved -> ${cls}Desk`,
            `${fn}sub -> ${cls}Child`,
            `${fn}own -> ${cls}Override`,
            `${fn}own -> ${method}Override.run#0`,
            `${fn}field -> ${cls}OwnField`,
            `${fn}field -> ${method}OwnField.run`,
            `${fn}other -> ${cls}Other`,
            `${fn}other -> ${method}Other.run#0`,
            `${fn}keep -> ${cls}Desk`,
            `${fn}keep -> ${method}Desk.keep#0`,
            `${fn}onClass -> ${method}Desk.run#0@1:53`,
          ],
        );
      },
    );
  }
  it('discards a replaced producer and its chained result in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `class Result { use(){return 1} }
class Different extends Result {use(){return 2}}
class Maker { create(){return new Result()} }
function work(){return new Different()}
Maker.prototype.create = work;
export function direct(){return new Maker().create().use()}
export function saved(){const v=new Maker();return v.create().use()}
export function chain(){const m = new Maker().create();return m.use()}`,
      },
      [
        `Method:${file}:Maker.create#0 -> Class:${file}:Result`,
        `Function:${file}:work -> Class:${file}:Different`,
        `Function:${file}:direct -> Class:${file}:Maker`,
        `Function:${file}:saved -> Class:${file}:Maker`,
        `Function:${file}:chain -> Class:${file}:Maker`,
      ],
    );
  });
  it('isolates a subclass prototype write from the parent and sibling in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `class Result { use(){return 1} }
class Different extends Result {use(){return 2}}
class Maker { create(){return new Result()} }
class Replaced extends Maker{}
class Other extends Maker{}
function work(){return new Different()}
Replaced.prototype.create = work;
export function direct(){return new Replaced().create().use()}
export function sibling(){return new Other().create().use()}
export function saved(){const v=new Replaced();return v.create().use()}
export function parent(){return new Maker().create().use()}`,
      },
      [
        `Method:${file}:Maker.create#0 -> Class:${file}:Result`,
        `Function:${file}:work -> Class:${file}:Different`,
        `Function:${file}:direct -> Class:${file}:Replaced`,
        `Function:${file}:saved -> Class:${file}:Replaced`,
        `Function:${file}:parent -> Class:${file}:Maker`,
        `Function:${file}:parent -> Method:${file}:Maker.create#0`,
        `Function:${file}:parent -> Method:${file}:Result.use#0`,
        `Function:${file}:sibling -> Class:${file}:Other`,
        `Function:${file}:sibling -> Method:${file}:Maker.create#0`,
        `Function:${file}:sibling -> Method:${file}:Result.use#0`,
      ],
    );
  });
}

for (const ext of ['js', 'ts']) {
  for (const order of ['a', 'z']) {
    it('invalidates the imported prototype through an alias in ' + order + '.' + ext, async () => {
      const core = 'core.' + ext;
      const app = 'main.' + ext;
      const change = order + '-patch.' + ext;
      await assertCachedCalls(
        {
          [core]: `export class Result { use(){return 1} }
export class Different extends Result {use(){return 2}}
export class Maker { create(){return new Result()} keep(){return 1} }
export class Override extends Maker { create(){return new Different()} }
function decoy(){return 0}
export const bindings = {create: decoy};`,
          [change]: `import { Maker as Base, Different } from './core.js';
function work(){return new Different()}
Base.prototype.create = work;`,
          [app]: `import { Maker, Override } from './core.js';
export function saved(){const v=new Maker();return v.create().use()}
export function direct(){return new Maker().create().use()}
export function field(){const x=new Maker();const v=x.create();return v.use()}
export function own(){return new Override().create()}
export function keep(){return new Maker().keep()}`,
        },
        [
          `Method:${core}:Maker.create#0 -> Class:${core}:Result`,
          `Method:${core}:Override.create#0 -> Class:${core}:Different`,
          `Function:${change}:work -> Class:${core}:Different`,
          `Function:${app}:saved -> Class:${core}:Maker`,
          `Function:${app}:direct -> Class:${core}:Maker`,
          `Function:${app}:field -> Class:${core}:Maker`,
          `Function:${app}:own -> Class:${core}:Override`,
          `Function:${app}:own -> Method:${core}:Override.create#0`,
          `Function:${app}:keep -> Class:${core}:Maker`,
          `Function:${app}:keep -> Method:${core}:Maker.keep#0`,
        ],
      );
    });
  }
}

for (const file of ['app.js', 'app.ts']) {
  it(
    'keeps prototype reads and unaffected keys separate from built-in writes in ' + file,
    async () => {
      await assertCachedCalls(
        {
          [file]: `export {};
class Intact { run() {} }
class Assign { run() {} keep() {} }
class Defined { run() {} keep() {} }
class Reflective { run() {} keep() {} }
class Dynamic { run() {} }
class Shadow { run() {} }
function work() {}
Object.keys(Intact.prototype);
Object.getOwnPropertyNames(Intact.prototype);
Object.create(Intact.prototype);
Object.assign({}, Intact.prototype);
Object.assign(Assign.prototype, /* keys */ { ['run']: work }, { extra: 0 });
Object.defineProperty(Defined.prototype, 'run', { value: work });
Reflect.set(Reflective.prototype, 'run', work);
const key = Date.now() ? 'run' : 'extra';
Object.assign(Dynamic.prototype, { [key]: work });
export function opaque(Object${file === 'app.ts' ? ': any' : ''}) {
  Object.assign(Shadow.prototype, { other: work });
  new Shadow().run();
}
export function read() {
  new Intact().run();
  const assign = new Assign();
  assign.run();
  assign.keep();
  const defined = new Defined();
  defined.run();
  defined.keep();
  const reflective = new Reflective();
  reflective.run();
  reflective.keep();
  new Dynamic().run();
}
export function decoy(value${file === 'app.ts' ? ': any' : ''}) { value.run(); }`,
        },
        [
          `Function:${file}:opaque -> Class:${file}:Shadow`,
          `Function:${file}:read -> Method:${file}:Intact.run#0`,
          ...['Assign', 'Defined', 'Reflective'].flatMap((name) => [
            `Function:${file}:read -> Method:${file}:${name}.keep#0`,
            `Function:${file}:read -> Class:${file}:${name}`,
          ]),
          `Function:${file}:read -> Class:${file}:Intact`,
          `Function:${file}:read -> Class:${file}:Dynamic`,
        ],
      );
    },
  );
}
