class Actual {
  check() {
    return 1;
  }
}

export class Array<T> {
  [index: number]: Actual;
}

export class Bag<T> {
  [index: number]: Actual;
}

export class Unit<T> {
  check() {
    return 2;
  }
}

export type LocalArray<T> = Actual[];
export type Bucket<T> = readonly Actual[];
export type Shelf = ReadonlyArray<Unit<number>>;
export type Row = [Actual, Unit<number>];
export type Dict = { key: Unit<string> };
