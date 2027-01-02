import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('intersection dispatch requires a unique member on fully resolved types', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export {};
interface Reader { load(): void }
interface Writer { save(): void }
interface Other { load(): void }
interface Inherited extends Other {}
interface CallableField { load: () => void }
interface Hidden { save(): void; 'load': () => void }
interface Computed { save(): void; ['load']: () => void }
interface Indexable { save(): void; [key: string]: () => void }
interface MissingBase extends Missing { save(): void }
interface Common extends Reader { save(): void }
class Decoy { load() {} }
class Item { open() {} }
class Wrong { open() {} }
interface Field { item: Item }
interface Replacement { item: Wrong }
interface Derived extends Field { save(): void }
type Both = Reader & Writer;
type SameName = Reader & Other;
type Incomplete = Reader & Missing;
type Recursive = Reader & Recursive;
type Opaque = Other;
type AliasCollision = Reader & Opaque;
type InlineCollision = Reader & { load(): void };
type UnionCollision = Reader & ({ load(): void } | { save(): void });
function conflict(v: SameName) { v.load(); }
function inheritedCollision(v: Reader & Inherited) { v.load(); }
function property(v: Reader & CallableField) { v.load(); }
function inline(v: Reader & { load: () => void }) { v.load(); }
function anonymous(v: InlineCollision) { v.load(); }
function union(v: UnionCollision) { v.load(); }
function quoted(v: Reader & Hidden) { v.load(); }
function computed(v: Reader & Computed) { v.load(); }
function open(v: Reader & Indexable) { v.load(); }
function unknownBase(v: Reader & MissingBase) { v.load(); }
function shared(v: Reader & Common) { v.load(); }
function typeParameter<Reader>(v: Reader & Other) { v.load(); }
function aliasParameter<Both>(v: Both) { v.load(); }
function shadowed(v: Both, d: Decoy) { { const v = d; v.load(); } v.load(); }
function unknown(v: Incomplete) { v.load(); }
function recursive(v: Recursive) { v.load(); }
function indirect(v: AliasCollision) { v.load(); }
function fieldCollision(v: Field & Replacement) { v.item.open(); }
function inheritedField(v: Derived & Reader) { v.item.open(); }
function dynamic(v: Both, key: keyof Both) { v[key](); }`,
    },
    [
      'Function:app.ts:shadowed -> Method:app.ts:Decoy.load#0',
      'Function:app.ts:shadowed -> Method:app.ts:Reader.load#0',
      'Function:app.ts:inheritedField -> Method:app.ts:Item.open#0',
      'Function:app.ts:shared -> Method:app.ts:Reader.load#0',
    ],
  );
});
