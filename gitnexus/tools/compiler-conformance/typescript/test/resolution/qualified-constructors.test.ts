import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('keeps qualified value lookup across an import, a namespace and a shadowing parameter', async () => {
  await assertCachedCalls(
    {
      'models.ts': `export class User<T> {}
export namespace Nested { export class User {} }`,
      'app.ts': `import * as ns from './models.js';
class User {}
export function explicit() { new ns.User<string>(); }
export function nested() { new ns.Nested.User(); }
export function own() { new User(); }
export function shadow(ns: any) { new ns.User(); }
export function dynamic(runtime: any) { new runtime.User(); }`,
    },
    [
      'Function:app.ts:explicit -> Class:models.ts:User',
      'Function:app.ts:nested -> Class:models.ts:Nested.User',
      'Function:app.ts:own -> Class:app.ts:User',
    ],
  );
});
