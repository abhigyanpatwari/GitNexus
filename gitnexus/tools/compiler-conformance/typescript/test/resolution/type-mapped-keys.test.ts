import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('mapped keys require one exact source property and the declared access form', async () => {
  await assertCachedCalls(
    {
      'schema.ts': `export class Left { run() {} }
export class Right { run() {} }
export interface Store { left: Left; right: Right }
export type Getter<T> = { [P in keyof T as \`get\${Capitalize<string & P>}\`]: () => T[P] };
export type Field<T> = { [P in keyof T as \`get\${Capitalize<P & string>}\`]: T[P] };`,
      'app.ts': `import type { Store, Getter, Field } from './schema.js';
class Left { run() {} }
class Right { run() {} }
interface Ambiguous { left: Left; Left: Right }
interface Quoted { left: Left; 'Left': Right }
interface Parent { Left: Right }
interface Child extends Parent { left: Left }
type Other<T> = { [P in keyof T as \`get\${Capitalize<string & P>}\`]: () => Right };
type Multiple<T> = { [P in keyof T as \`get\${Capitalize<string & P>}\`]: () => T[keyof T] };
type Parameter<T> = { [P in keyof T as \`get\${Capitalize<string & P>}\`]: (x: string) => T[P] };
function positive(v: Getter<Store>) { v.getLeft().run(); v.getRight().run(); }
function field(v: Field<Store>) { v.getLeft.run(); }
function ambiguous(v: Getter<Ambiguous>) { v.getLeft().run(); }
function quoted(v: Getter<Quoted>) { v.getLeft().run(); }
function inherited(v: Getter<Child>) { v.getLeft().run(); }
function unrelated(v: Other<Store>) { v.getLeft().run(); }
function multiple(v: Multiple<Store>) { v.getLeft().run(); }
function parameter(v: Parameter<Store>) { v.getLeft().run(); }
function incorrect(v: Getter<Store>) { v.getOther().run(); v.getLeft.run(); v.left.run(); }
function calledField(v: Field<Store>) { v.getLeft().run(); v.left.run(); }
function extra(v: Getter<Store>) { v.getLeft(1).run(); }
function shadowed<Getter>(v: Getter) { v.getLeft().run(); }
function generic<Store>(v: Getter<Store>) { v.getLeft().run(); }
function custom() {
  type Capitalize<T> = 'Other';
  type Remapped<T> = { [P in keyof T as \`get\${Capitalize<string & P>}\`]: T[P] };
  function local(v: Remapped<Store>) { v.getLeft.run(); }
}`,
    },
    [
      'Function:app.ts:positive -> Method:schema.ts:Left.run#0',
      'Function:app.ts:positive -> Method:schema.ts:Right.run#0',
      'Function:app.ts:field -> Method:schema.ts:Left.run#0',
    ],
  );
});
