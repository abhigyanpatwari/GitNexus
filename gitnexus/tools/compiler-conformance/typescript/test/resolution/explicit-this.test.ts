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
