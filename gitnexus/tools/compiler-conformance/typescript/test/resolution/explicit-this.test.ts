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
