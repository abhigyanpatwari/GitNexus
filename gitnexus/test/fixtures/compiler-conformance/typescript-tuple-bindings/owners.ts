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
