import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('written types take precedence over the selected factory result in case.js', async () => {
  const source = `class Static { run() { return 1; } }
class Instance { run() { return 2; } }
export class Factory {
  create() { return new Instance(); }
  static create() { return new Static(); }
}
class Declared { run() { return 4; } }
export function tight() {
  /** @type{Declared} */
  const value = Factory.create();
  return value.run();
}
export function bare() {
  /** @type Declared */
  const value = Factory.create();
  return value.run();
}
export function erased() {
  /** @type {any} */
  const value = Factory.create();
  return value.run();
}
export function inferred() {
  const value = Factory.create();
  return value.run();
}`;
  const shared = 'Method:case.js:Factory.create#0@5:2';
  await assertCachedCalls({ 'case.js': source }, [
    'Method:case.js:Factory.create#0@4:2 -> Class:case.js:Instance',
    shared + ' -> Class:case.js:Static',
    ...['tight', 'bare', 'erased', 'inferred'].map(
      (name) => 'Function:case.js:' + name + ' -> ' + shared,
    ),
    'Function:case.js:tight -> Method:case.js:Declared.run#0',
    'Function:case.js:bare -> Method:case.js:Declared.run#0',
    'Function:case.js:inferred -> Method:case.js:Static.run#0',
  ]);
});
