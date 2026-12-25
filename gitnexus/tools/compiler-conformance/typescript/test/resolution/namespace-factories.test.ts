import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

it('retains namespace owners on replay and rejects hidden, shadowed and uncalled factories', async () => {
  await assertCachedCalls(
    {
      'library.ts': `export namespace State {
  export class Item { close() {} }
  export const callback = () => 1;
  function hidden() {}
}
export namespace State {
  export async function start(): Promise<Item> { return new Item(); }
}
export namespace Other {
  export class Item { close() {} }
  export const callback = () => 2;
  export function start(): Item { return new Item(); }
}
`,
      'client.ts': `import { State as Alias, Other } from './library.js';
import * as api from './library.js';
import type * as erased from './library.js';

class Item { close() {} }

export async function run() {
  const a = await Alias.start();
  a.close();
  api.Other.start().close();
  Alias.callback();
  Other.callback();
}

export function invalid(Alias: unknown) {
  Alias.start().close();
  const uncalled = Other.start;
  uncalled.close();
  api.State.hidden();
  erased.Other.start().close();
}
`,
    },
    [
      'Function:library.ts:State.start -> Class:library.ts:State.Item',
      'Function:library.ts:Other.start -> Class:library.ts:Other.Item',
      'Function:client.ts:run -> Function:library.ts:State.start',
      'Function:client.ts:run -> Method:library.ts:State.Item.close#0',
      'Function:client.ts:run -> Function:library.ts:Other.start',
      'Function:client.ts:run -> Method:library.ts:Other.Item.close#0',
      'Function:client.ts:run -> Function:library.ts:State.callback',
      'Function:client.ts:run -> Function:library.ts:Other.callback',
    ],
  );
});

it('binds aliases to namespaces exported directly from a module', async () => {
  await assertCachedCalls(
    {
      'library.ts': `export namespace State {
  export class Item { close() {} }
  export function start(): Item { return new Item(); }
  function hidden() {}
}
export namespace Other {
  export function start() {}
}
`,
      'client.ts': `import * as lib from './library.js';
import type * as erased from './library.js';
import S = lib.State;
import T = lib.Other;
import E = erased.State;
class Item { close() {} }

export function open() { S.start().close(); }
export function other() { T.start(); }
export function invalid(T: unknown) {
  T.start();
  S.hidden();
  E.start();
}
`,
    },
    [
      'Function:library.ts:State.start -> Class:library.ts:State.Item',
      'Function:client.ts:open -> Function:library.ts:State.start',
      'Function:client.ts:open -> Method:library.ts:State.Item.close#0',
      'Function:client.ts:other -> Function:library.ts:Other.start',
    ],
  );
});
