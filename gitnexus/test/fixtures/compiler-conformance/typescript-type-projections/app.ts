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

export type ImportedRight = import('./store.js').Right;
export function fromImportType(value: ImportedRight) {
  value.run();
}
