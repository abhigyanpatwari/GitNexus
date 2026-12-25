export class Red {
  save() {}
}

export class Blue {
  save() {}
}

export class Outside {
  save() {}
}

export type Pair = readonly [first: Red, second: Blue];

class Hidden {
  save() {}
}

class Item<T> {
  save() {}
}

class T {
  save() {}
}

export type Nested<T> = [[Hidden, T], [T, Hidden], [Hidden?], [Hidden[]], [Hidden, ...Hidden[]], [Item<number>[]]];
export type PrivateRow = [Hidden, Item<string>];
export type RowList = [PrivateRow];

export type Escaped = Array<\u0048idden>;
export type EscapedReadonly = ReadonlyArray<\u0048idden>;
export type EscapedSuffix = \u0048idden[];

export class Cell<Value> {
  [index: number]: Value;
}

export type Cells<T> = Array<Cell<T>>;
export type Piece<T> = [T];
export type Pieces<T> = Array<Piece<T>>;
type PrivatePiece<Value> = [Value, T, [Value, T], Piece<T>];
export type Column<T> = [Piece<T>, Piece<Hidden>, PrivatePiece<T>];
export type PrivateCells = Array<Piece<Hidden>>;
export type MixedCells<T> = Array<[T[], Hidden]>;

export class Crate<T> {
  value!: T;
  readonly content!: T;
  fixed!: Hidden;
}

export interface Holder<T> {
  item: T;
}

export type Crates<T> = Array<Crate<T>>;
export type PrivateCrates = Array<Crate<Hidden>>;
