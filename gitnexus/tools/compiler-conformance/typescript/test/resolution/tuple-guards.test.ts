import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('tuple guard narrowing stays attached to the tested binding across cache replay', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export {};
class A { run() {} }
class B { run() {} }
class Decoy { run() {} }
type Pair = ['a', A] | ['b', B];
type Repeated = ['a', A] | ['a', B];
type Mixed = ['1', A] | [1, B];
type MissingArm = ['a', A] | ['b', Unavailable];
type Optional = ['a', A?] | ['b', B?];
type Logical = [true, A] | [false, B];
function left([tag, value]: Pair) { if (tag === 'a') value.run(); }
function right(entry: Pair) { if (entry[0] === 'a') return; entry[1].run(); }
function truth([flag, value]: Logical) { if (flag) value.run(); }
function falseBranch([flag, value]: Logical) { if (!flag) value.run(); }
function strict([tag, value]: Mixed) { if (tag === 1) value.run(); }
function rest(...[tag, value]: Pair) { if (tag === 'b') value.run(); }
function copied(entry: Pair) { const [tag, value] = entry; if (tag === 'a') value.run(); }
function unknown([tag, value]: Pair) { value.run(); }
function unknownSlot(entry: Pair) { entry[1].run(); }
function wrong([tag, value]: Pair) { if (tag === 'x') value.run(); }
function loose([tag, value]: Mixed) { if (tag == 1) value.run(); }
function duplicate([tag, value]: Repeated) { if (tag === 'a') value.run(); }
function other([tag, value]: Pair, [key, second]: Pair) { if (tag === 'a') second.run(); }
function unrelated(entry: Pair, another: Pair) { if (entry[0] === 'a') another[1].run(); }
function different([tag, value]: Pair) { { const tag = 'a'; if (tag === 'a') value.run(); } }
function nested([tag, value]: Pair, d: Decoy) { if (tag === 'a') { const value = d; value.run(); } }
function assigned([tag, value]: Pair, b: B) { if (tag === 'a') { value = b; value.run(); } }
function changed([tag, value]: Pair) { tag = 'a'; if (tag === 'a') value.run(); }
function replaced(entry: Pair, other: Pair) { if (entry[0] === 'a') { entry = other; entry[1].run(); } }
function replacedSlot(entry: Pair, b: B) { if (entry[0] === 'a') { entry[1] = b; entry[1].run(); } }
function replacedTag(entry: Pair) { if (entry[0] === 'a') { entry[0] = 'b'; entry[1].run(); } }
function reassigned([tag, value]: Pair) { if (tag === 'a') value.run(); tag = 'b'; }
function mutable(entry: Pair) { let [tag, value] = entry; if (tag === 'a') value.run(); }
function contradiction([tag, value]: Pair) { if (tag === 'a' && tag === 'b') value.run(); }
function generic<Pair>([tag, value]: Pair) { if (tag === 'a') value.run(); }
function absent([tag, value]: MissingArm) { if (tag === 'b') value.run(); }
function incomplete([tag, value]: Optional) { if (tag === 'a') value.run(); }
function defaulted([tag, value = new A()]: Pair) { if (tag === 'a') value.run(); }
function dynamic(entry: Pair, i: 0 | 1) { if (entry[0] === 'a') entry[i].run(); }`,
    },
    [
      'Function:app.ts:left -> Method:app.ts:A.run#0',
      'Function:app.ts:right -> Method:app.ts:B.run#0',
      'Function:app.ts:truth -> Method:app.ts:A.run#0',
      'Function:app.ts:falseBranch -> Method:app.ts:B.run#0',
      'Function:app.ts:strict -> Method:app.ts:B.run#0',
      'Function:app.ts:rest -> Method:app.ts:B.run#0',
      'Function:app.ts:copied -> Method:app.ts:A.run#0',
      'Function:app.ts:nested -> Method:app.ts:Decoy.run#0',
      'Function:app.ts:defaulted -> Class:app.ts:A',
    ],
  );
});
