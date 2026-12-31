import { test } from 'node:test';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';

for (const file of ['receiver.js', 'receiver.ts']) {
  const fn = 'Function:' + file + ':';
  const method = 'Method:' + file + ':';
  const type = 'Class:' + file + ':';

  test(
    'binds this in an instance initializer and keeps bare calls lexical in ' + file,
    async () => {
      const source = `function load(){return 0}
export class C { value = this.load(); other = load(); static load() { return 2; } load() { return 1; } }
export class Other { value = this.load(); load() { return 4; } }`;
      const target = method + 'C.load#0@2:82';
      await assertCachedCalls(
        { [file]: source },
        [
          type + 'C -> ' + target,
          type + 'C -> ' + fn + 'load',
          type + 'Other -> ' + method + 'Other.load#0',
        ],
        ({ graph }) => {
          assertCallAt(graph, type + 'C', target, '2:25:2:36');
          assertCallAt(graph, type + 'Other', method + 'Other.load#0', '3:29:3:40');
        },
      );
    },
  );

  test('matches each static call to its preceding object assignment in ' + file, async () => {
    const source = `function installed() { return 1; }
function other() { return 2; }
class Changed { static take() { return 0; } }
export function read() {
  Object.assign(Changed, { take: installed });
  const first = Changed.take();
  Object.assign(Changed, { take: other });
  return Changed.take();
}`;
    const caller = fn + 'read';
    await assertCachedCalls(
      { [file]: source },
      [caller + ' -> ' + fn + 'installed', caller + ' -> ' + fn + 'other'],
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'installed', '6:16:6:30');
        assertCallAt(graph, caller, fn + 'other', '8:9:8:23');
      },
    );
  });

  // Each input has exactly one possible reset so another write cannot enable the guard.
  for (const [kind, value] of [
    ['plain undefined', 'undefined'],
    ['commented undefined', '/* reset */ undefined'],
    ['line comment before null', '// reset\n  null'],
    ['commented void', '/* reset */ (void 0)'],
    ['live receiver', '/* keep */ new Box()'],
  ]) {
    test('checks the receiver after a write with ' + kind + ' in ' + file, async () => {
      const source = `class Box { run() { return 1; } }
export function read() {
  let x = new Box();
  x = ${value};
  x.run();
}`;
      const caller = fn + 'read';
      const expected = [caller + ' -> ' + type + 'Box'];
      if (kind === 'live receiver') expected.push(caller + ' -> ' + method + 'Box.run#0');
      await assertCachedCalls({ [file]: source }, expected);
    });
  }
}
