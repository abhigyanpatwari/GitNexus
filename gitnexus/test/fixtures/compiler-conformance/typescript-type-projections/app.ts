import type {
  State as Store,
  ReadRight as Selected,
  Extended,
  ObjectState,
  RightOnly,
  Table,
  Decide,
} from './store.js';

// The imported aliases and field annotations are interpreted in store.ts.
class Right {
  run() {}
}
interface State {
  right: Right;
}

export function indexed(v: Store['right']) {
  v.run();
}
export function declared(v: Selected) {
  v.run();
}
export function local(v: State['right']) {
  v.run();
}
export function intersection(v: Extended) {
  v.right.run();
}
export function inline(v: { detail: string } & Store) {
  v.left.run();
}
export function object(v: ObjectState) {
  v.right.run();
}
export function picked(v: RightOnly) {
  v.right.run();
}
export function mapped(v: Table<Store>) {
  v.left.run();
}
export function conditional(a: Decide<string>, b: Decide<number>) {
  a.run();
  b.run();
}
export function shadowed(v: Selected, other: Right) {
  {
    const v = other;
    v.run();
  }
  v.run();
}
export function optional(v?: Store['right']) {
  v?.run();
}
export function annotated(v: Selected) {
  const other: Store['right'] = v;
  other.run();
}
export function directPick(v: Pick<Store, 'left'>) {
  v.left.run();
}
export function customPick() {
  class Pick<T, K> {
    own() {}
    right!: Right;
  }
  function check(v: Pick<Store, 'right'>) {
    v.own();
    v.right.run();
  }
  return check;
}

export function directImport(value: import('./store.js').Right, other?: import('./store.js').Left) {
  const selected: import('./store.js').Right = value;
  value.run();
  other?.run();
  selected.run();
}

export type ImportedRight = import('./store.js').Right;
export function fromImportType(value: ImportedRight) {
  value.run();
}

// The inferred Right belongs only to the outer true branch.
export type Conditional<T> = T extends (infer Right extends string ? Right : Store)
  ? Right
  : Right;
export type Constructed<T> = T extends new () => infer Right extends string ? 1 : 0
  ? Right
  : Right;
export type Explicit<T> = T extends ((infer Right) extends string ? Right : Store)
  ? Right
  : Right;
export type Constrained<T> = T extends (infer /* local */ Right extends Store) ? Right : Right;
export type Bare<T> = T extends infer Right extends Store ? Right : Right;
export type Nested<T> = T extends [infer Right extends Table<Store>] ? Right : Right;
export type Shadowed<T, Store> = T extends infer Right extends Store ? Right : Right;

export type Unicode<T> = T extends (infer Å extends Store ? Right : Store) ? Å : Right;
export type WithSuffix<ÅRight> = [ÅRight, Right];
export type WithBound<𝒯extends extends Store> = [𝒯extends, Store];
export type WithPrefix<extends𝒰> = [extends𝒰, Right];

// Signature parameters introduce a scope. The type uses still belong to the alias,
// except when the signature declares a named method.
export type Create = new (input: Right) => Store;
export type Next = (input: Store) => Right;
export type Factory = {
  new (input: Right): Store;
  (input: Store): Right;
  method(input: Right): Store;
  field: Right;
};
export type Pair = [() => Right, { new (): Store }];
export type Masked<Right> = <Store>(input: Right) => Store;
export function live(arg: Store): Right {
  return arg.right;
}
