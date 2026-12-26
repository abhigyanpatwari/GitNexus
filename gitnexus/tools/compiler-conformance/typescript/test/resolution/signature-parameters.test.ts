import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('keeps type-only signature parameters out of the enclosing value scope', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Local { run() {} }
class Shadow { run() {} }
export function callback(x: Local, fn: (x: Shadow) => Local) { x.run(); }
export function ctor(x: Local, fn: new (x: Shadow) => Local) { x.run(); }
export function callable(x: Local, fn: { (x: Shadow): Local }) { x.run(); }
export function constructible(x: Local, fn: { new (x: Shadow): Local }) { x.run(); }`,
    },
    [
      'Function:app.ts:callback -> Method:app.ts:Local.run#0',
      'Function:app.ts:ctor -> Method:app.ts:Local.run#0',
      'Function:app.ts:callable -> Method:app.ts:Local.run#0',
      'Function:app.ts:constructible -> Method:app.ts:Local.run#0',
    ],
  );
});
