import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['local.js', 'local.ts']) {
  it(
    'keeps the exact owner of same-key properties on nonescaping const literals in ' + file,
    async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const call = (from: string, to: string) => fn(from) + ' -> ' + fn(to);
      const property = (from: string, key: string) => fn(from) + ' -> Property:' + file + ':' + key;

      await assertCachedCalls(
        {
          [file]: `function selected() {}
function other() {}
function decoy() {}
const one = { run: selected };
const two = { run: other };
export const shared = { run: decoy };
export function first() { one.run(); }
export function second() { two.run(); }
export function sameKey() { const one = { run: other }; one.run(); }
export function alias() { const f = one.run; f(); }
export function third() { shared.run(); }
function handle() {}
const table = { handle };
const alternate = { handle: decoy };
export function byShorthand() { table.handle(); }
export function byPair() { alternate.handle(); }`,
        },
        [
          call('first', 'selected'),
          property('first', 'one.run'),
          call('second', 'other'),
          property('second', 'two.run'),
          call('sameKey', 'other'),
          call('alias', 'selected'),
          call('third', 'decoy'),
          property('third', 'shared.run'),
          call('byShorthand', 'handle'),
          property('byShorthand', 'table.handle'),
          call('byPair', 'decoy'),
          property('byPair', 'alternate.handle'),
        ],
      );
    },
  );
}
