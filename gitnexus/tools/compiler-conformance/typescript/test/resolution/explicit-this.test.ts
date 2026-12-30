import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['app.js', 'app.ts']) {
  it('honors explicit this and stops at untyped ordinary functions in ' + file, async () => {
    const js = file.endsWith('.js');
    const annotation = (type: string) => (js ? '/** @this {' + type + '} */ ' : '');
    const param = (type: string) => (js ? '' : 'this: ' + type);
    const method = 'Method:' + file + ':';
    const fn = 'Function:' + file + ':';
    const target = js ? 'target.js' : 'target.ts';
    await assertCachedCalls(
      {
        [target]: 'export class Base { done() {} }',
        [file]: `class Base { done() {} }
class Other { done() {} }
class Host {
  done() {}
  static done() {}
  ${annotation('Base')}method(${param('Base')}) {
    function unbound() { this.done(); }
    const ordinary = function () { this.done(); };
    const nested = () => this.done();
  }
  ${annotation('Base')}static launch(${param('Base')}) {
    this.done();
    const ordinary = function () { this.done(); };
  }
  ${annotation('Base | Other')}blocked(${param('Base | Other')}) { this.done(); }
  ${annotation('Base | Other')}static ambiguous(${param('Base | Other')}) { this.done(); }
  ${annotation('any')}static dynamic(${param('any')}) { this.done(); }
  ${annotation('typeof Host')}static self(${param('typeof Host')}) { this.done(); }
}
${annotation('Other')}export const direct = function (${param('Other')}) { this.done(); };
import { Base as Receiver } from './target';
${annotation('Receiver')}export function imported(${param('Receiver')}) {
  class Receiver { done() {} }
  this.done();
}`,
      },
      [
        fn + 'Host.method.nested@8:4 -> ' + method + 'Base.done#0',
        method + 'Host.launch#0 -> ' + method + 'Base.done#0',
        method + 'Host.self#0 -> ' + method + 'Host.done#0@5:2',
        fn + 'direct -> ' + method + 'Other.done#0',
        fn + 'imported -> Method:' + target + ':Base.done#0',
      ],
    );
  });
}

it('resolves explicit static receivers in signatures before registered callbacks', async () => {
  function source(typed: boolean) {
    const receiver = typed ? 'this:typeof Another' : '';
    const declaration = typed ? '' : '/** @this {typeof Another} */\n ';
    return `export class Public {save(){return 10}}
export class Private {save(){return 20}}
export class Stale {save(){return 30}}
export class Trap {save(){return 40}}
export class Another { run(){return new Private()} static run(){return new Public()} }
export function run(){return new Trap()}
export const obj={run}
export class Desk {
 run(){return new Trap()}
 static run(){return new Stale()}
 ${declaration}static pick(${receiver}){return this.run().save()}
 ${declaration}static copied(${receiver}){const ref=this;return ref.run().save()}
 ${declaration}static hidden(${receiver}){class Another{static run(){return new Trap()}} return this.run().save()}
 static implicit(){return this.run().save()}
}`;
  }
  const files = { 'typed.ts': source(true), 'plain.js': source(false) };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    const desk = method + 'Desk.';
    const selected = method + 'Another.run#0@5:51';
    expected.push(
      'Function:' + file + ':run -> ' + cls + 'Trap',
      method + 'Another.run#0@5:23 -> ' + cls + 'Private',
      selected + ' -> ' + cls + 'Public',
      desk + 'run#0@9:1 -> ' + cls + 'Trap',
      desk + 'run#0@10:1 -> ' + cls + 'Stale',
      desk + 'Another.run#0 -> ' + cls + 'Trap',
      desk + 'implicit#0 -> ' + desk + 'run#0@10:1',
      desk + 'implicit#0 -> ' + method + 'Stale.save#0',
    );
    for (const caller of ['pick', 'copied', 'hidden']) {
      expected.push(
        desk + caller + '#0 -> ' + selected,
        desk + caller + '#0 -> ' + method + 'Public.save#0',
      );
    }
  }
  await assertCachedCalls(files, expected);
});

it('rejects ambiguous or changed declared receivers without losing direct installations', async () => {
  function source(typed: boolean) {
    function probe(name: string, type: string, change = '') {
      const declaration = typed ? '' : '/** @this {' + type + '} */\n ';
      const receiver = typed ? 'this:' + type : '';
      return `${declaration}static ${name}(${receiver}){${change}return this.run().save()}`;
    }
    return `export class Current {save(){return 1}}
export class Fallback {save(){return 2}}
export function run(){return new Fallback()}
export const obj={run}
export class Source {static run(){return new Current()}}
export class Moved {static run(){return new Current()}}
Moved.run=Math.random()?run:Moved.run;
export class Probe {
 ${probe('maybe', 'typeof Source', 'if(Math.random())this.run=run;')}
 ${probe('unknown', 'typeof Source | typeof Moved')}
 ${probe('stale', 'typeof Moved')}
 ${probe('installed', 'typeof Source', 'this.run=run;')}
 ${probe('valid', 'typeof Source')}
}`;
  }
  const files = { 'typed.ts': source(true), 'plain.js': source(false) };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    const fn = 'Function:' + file + ':run';
    expected.push(
      fn + ' -> ' + cls + 'Fallback',
      method + 'Source.run#0 -> ' + cls + 'Current',
      method + 'Moved.run#0 -> ' + cls + 'Current',
      method + 'Probe.installed#0 -> ' + fn,
      method + 'Probe.installed#0 -> ' + method + 'Fallback.save#0',
      method + 'Probe.valid#0 -> ' + method + 'Source.run#0',
      method + 'Probe.valid#0 -> ' + method + 'Current.save#0',
    );
  }
  await assertCachedCalls(files, expected);
});

it('checks explicit constructor access before propagating a static method result', async () => {
  function source(typed: boolean) {
    const hidden = typed ? 'private ' : '/** @private */\n ';
    const guarded = typed ? 'protected ' : '/** @protected */\n ';
    const annotation = typed ? '' : '/** @this {typeof Owner} */\n ';
    const receiver = typed ? 'this:typeof Owner' : '';
    return `export class Detail {save(){return 1}}
export class Owner {
 ${hidden}static hidden(){return new Detail()}
 ${guarded}static guarded(){return new Detail()}
 ${annotation}static inside(${receiver}){return this.hidden().save()}
}
export class Child extends Owner {
 ${annotation}static permitted(${receiver}){return this.guarded().save()}
}
export class Foreign {
 ${annotation}static blocked(${receiver}){return this.hidden().save()}
 ${annotation}static unsafe(${receiver}){return this.guarded().save()}
}`;
  }
  // Only Foreign's two calls fail the compiler's access checks (TS2341, TS2445).
  const files = { 'plain.js': source(false), 'typed.ts': source(true) };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const method = 'Method:' + file + ':';
    const cls = 'Class:' + file + ':Detail';
    expected.push(
      method + 'Owner.hidden#0 -> ' + cls,
      method + 'Owner.guarded#0 -> ' + cls,
      method + 'Owner.inside#0 -> ' + method + 'Owner.hidden#0',
      method + 'Owner.inside#0 -> ' + method + 'Detail.save#0',
      method + 'Child.permitted#0 -> ' + method + 'Owner.guarded#0',
      method + 'Child.permitted#0 -> ' + method + 'Detail.save#0',
    );
  }
  await assertCachedCalls(files, expected);
});

it('resolves qualified this parameters on the declared class side and respects replacements', async () => {
  function source(typed: boolean) {
    function method(name: string, type = 'typeof Models.Another') {
      return typed
        ? 'static ' + name + '(this:' + type + ')'
        : '/** @this {' + type + '} */\n static ' + name + '()';
    }
    const escaped = typed
      ? '\n static escaped(this:typeof M\\u006fdels.An\\u006fther){return this.run().save()}'
      : '';
    return `import * as Models from "./lib.js";
export class Trap {save(){return 10}}
export function run(){return new Trap()}
export const obj={run}
export class Desk {
 static run(){return new Trap()}
 ${method('pick')}{return this.run().save()}
 ${method('hidden')}{const Models={Another:Desk};return this.run().save()}
 ${method('child', 'typeof Models.Child')}{return this.run().save()}
 ${method('own', 'typeof Models.Override')}{return this.run().save()}
 ${method('instance', 'Models.Another')}{return this.run().save()}
 ${method('changed')}{this.run=run;return this.run().save()}
 ${method('maybe')}{if(Math.random())this.run=run;return this.run().save()}
 ${method('opaque', 'typeof Models.Another | typeof Desk')}{return this.run().save()}${escaped}
}`;
  }
  const lib = 'Method:lib.ts:';
  const expected = [
    lib + 'Another.run#0@5:23 -> Class:lib.ts:Private',
    lib + 'Another.run#0@5:51 -> Class:lib.ts:Public',
    lib + 'Override.run#0 -> Class:lib.ts:Stale',
  ];
  const files = { 'typed.ts': source(true), 'plain.js': source(false) };
  for (const file of Object.keys(files)) {
    const method = 'Method:' + file + ':';
    const desk = method + 'Desk.';
    const fn = 'Function:' + file + ':run';
    expected.push(
      fn + ' -> Class:' + file + ':Trap',
      desk + 'run#0 -> Class:' + file + ':Trap',
      desk + 'own#0 -> ' + lib + 'Override.run#0',
      desk + 'own#0 -> ' + lib + 'Stale.save#0',
      desk + 'instance#0 -> ' + lib + 'Another.run#0@5:23',
      desk + 'instance#0 -> ' + lib + 'Private.save#0',
      desk + 'changed#0 -> ' + fn,
      desk + 'changed#0 -> ' + method + 'Trap.save#0',
    );
    const callers = ['pick', 'hidden', 'child'];
    if (file === 'typed.ts') callers.push('escaped');
    for (const name of callers) {
      expected.push(
        desk + name + '#0 -> ' + lib + 'Another.run#0@5:51',
        desk + name + '#0 -> ' + lib + 'Public.save#0',
      );
    }
  }
  await assertCachedCalls(
    {
      ...files,
      'lib.ts': `export class Public {save(){return 10}}
export class Private {save(){return 20}}
export class Stale {save(){return 30}}
export class Trap {save(){return 40}}
export class Another { run(){return new Private()} static run(){return new Public()} }
export class Child extends Another{}
export class Override extends Another{static run(){return new Stale()}}`,
    },
    expected,
  );
});

it('rejects a missing namespace member and a changed qualified receiver without a leaf fallback', async () => {
  function source(typed: boolean) {
    function method(name: string, type: string, body: string) {
      const declaration = typed ? '' : '/** @this {typeof M.' + type + '} */\n ';
      return ` ${declaration}static ${name}(${typed ? 'this:typeof M.' + type : ''}){${body}}`;
    }
    return `import * as M from "./lib.js";
export class Local {save(){}}
export class Ghost {static run(){return new Local()}}
export class Desk {
${method('missing', 'Ghost', 'return this.run().save()')}
${method('changed', 'Value', 'Reflect.set(this, "run", Ghost.run); return this.run().save()')}
${method('valid', 'Value', 'return this.run().save()')}
}`;
  }
  // M.Ghost is missing (TS2339). Only the unchanged M.Value has a known method.
  const files = { 'typed.ts': source(true), 'plain.js': source(false) };
  const expected = ['Method:lib.ts:Value.run#0 -> Class:lib.ts:Public'];
  for (const file of Object.keys(files)) {
    const method = 'Method:' + file + ':';
    expected.push(
      method + 'Ghost.run#0 -> Class:' + file + ':Local',
      method + 'Desk.valid#0 -> Method:lib.ts:Value.run#0',
      method + 'Desk.valid#0 -> Method:lib.ts:Public.save#0',
    );
  }
  await assertCachedCalls(
    {
      ...files,
      'lib.ts':
        'export class Public {save(){}}\nexport class Value {static run(){return new Public()}}',
    },
    expected,
  );
});

it('prefers the exported class in a local namespace over an unrelated class', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Public { save(){return 20} }
export namespace Models { export class Ghost{static run(){return new Public()}} }
export class Trap {save(){return 10}}
export class Ghost {static run(){return new Trap()}}
export class Desk {
 static run(){return new Trap()}
 static pick(this:typeof Models.Ghost){return this.run().save()}
}`,
    },
    [
      'Method:app.ts:Desk.pick#0 -> Method:app.ts:Models.Ghost.run#0',
      'Method:app.ts:Desk.pick#0 -> Method:app.ts:Public.save#0',
      'Method:app.ts:Models.Ghost.run#0 -> Class:app.ts:Public',
      'Method:app.ts:Ghost.run#0 -> Class:app.ts:Trap',
      'Method:app.ts:Desk.run#0 -> Class:app.ts:Trap',
    ],
  );
});

it('reads the terminal member of a qualified receiver with a matching namespace name', async () => {
  await assertCachedCalls(
    {
      'app.ts': `import * as M from "./barrel.js";
export class Desk {
 static pick(this:typeof M.Nested.Value){return this.run().save()}
 static trivia(this:typeof M.Nested /* c */ . Child){return this.run().save()}
 static decoy(this:typeof M.Nested.Nested){return this.run().save()}
 static applied(this:typeof M.Nested.Value<number>){return this.run().save()}
}`,
      'barrel.ts': 'export * as Nested from "./lib.js";',
      'lib.ts': `export class Public {save(){return 10}}
export class Other {save(){return 20}}
export class Nested {static run(){return new Other()}}
export class Value<T> {run(){return new Other()} static run(){return new Public()}}
export class Child extends Value<number>{}`,
    },
    [
      'Method:lib.ts:Nested.run#0 -> Class:lib.ts:Other',
      'Method:lib.ts:Value.run#0@4:23 -> Class:lib.ts:Other',
      'Method:lib.ts:Value.run#0@4:49 -> Class:lib.ts:Public',
      'Method:app.ts:Desk.pick#0 -> Method:lib.ts:Value.run#0@4:49',
      'Method:app.ts:Desk.pick#0 -> Method:lib.ts:Public.save#0',
      'Method:app.ts:Desk.trivia#0 -> Method:lib.ts:Value.run#0@4:49',
      'Method:app.ts:Desk.trivia#0 -> Method:lib.ts:Public.save#0',
      'Method:app.ts:Desk.decoy#0 -> Method:lib.ts:Nested.run#0',
      'Method:app.ts:Desk.decoy#0 -> Method:lib.ts:Other.save#0',
      'Method:app.ts:Desk.applied#0 -> Method:lib.ts:Value.run#0@4:49',
      'Method:app.ts:Desk.applied#0 -> Method:lib.ts:Public.save#0',
    ],
  );
});

it('retains the instance owner for explicit polymorphic and applied class receivers', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Other { get() {} }
class Box<T> {
  get() {}
  touch(this: this) { this.get(); }
  named(this: Box<T>) { this.get(); }
  static get() {}
  other(this: Other) { this.get(); }
  dynamic(this: any) { this.get(); }
  blocked(this: this | Other) { this.get(); }
  inner<Box extends Other>(this: this) { this.get(); }
  constrained<Box extends Other>(this: Box) { this.get(); }
}
class Wrapped<Wrapped extends Other> {
  get() {}
  same(this: this) { this.get(); }
}`,
    },
    [
      'Method:app.ts:Box.touch#0 -> Method:app.ts:Box.get#0@3:2',
      'Method:app.ts:Box.named#0 -> Method:app.ts:Box.get#0@3:2',
      'Method:app.ts:Box.other#0 -> Method:app.ts:Other.get#0',
      'Method:app.ts:Box.inner#0 -> Method:app.ts:Box.get#0@3:2',
      'Method:app.ts:Box.constrained#0 -> Method:app.ts:Other.get#0',
      'Method:app.ts:Wrapped.same#0 -> Method:app.ts:Wrapped.get#0',
    ],
  );
});

it('checks applied this overloads on direct, saved and indexed receivers', async () => {
  await assertCachedCalls(
    {
      'target.ts': `export class TextResult { run() {} }
export class NumericResult { run() {} }
export class Box<T> {
  value!: T;
  select(this: Box<string>): TextResult;
  select(this: Box<number>): NumericResult;
  select(): TextResult | NumericResult { throw 0; }
}
export interface Strings { [i: number]: Box<string> }
export interface Numbers { [i: number]: Box<number> }`,
      'app.ts': `import { Box as Imported, Numbers, Strings } from './target';
class Box<T> { value!: T; select() {} }
class NumericResult { run() {} }
export function exact(xs: Imported<number>) { xs.select().run(); }
export function saved(xs: Numbers) { const box = xs[0]; box.select().run(); }
export function numeric(xs: Numbers) { xs[0].select().run(); }
export function text(xs: Strings) { xs[0].select().run(); }
export function invalid(xs: Imported<boolean>) { xs.select().run(); }
export function open<T>(xs: Imported<T>) { xs.select().run(); }
export function wrongArity(xs: Imported<number>) { xs.select(1).run(); }`,
    },
    [
      'Function:app.ts:exact -> Method:target.ts:Box.select#0',
      'Function:app.ts:exact -> Method:target.ts:NumericResult.run#0',
      'Function:app.ts:saved -> Method:target.ts:Box.select#0',
      'Function:app.ts:saved -> Method:target.ts:NumericResult.run#0',
      'Function:app.ts:numeric -> Method:target.ts:Box.select#0',
      'Function:app.ts:numeric -> Method:target.ts:NumericResult.run#0',
      'Function:app.ts:text -> Method:target.ts:Box.select#0',
      'Function:app.ts:text -> Method:target.ts:TextResult.run#0',
    ],
  );
});
