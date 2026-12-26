export class First {
  run() {}
}
export class Second {
  run() {}
}
export type Pair = ['first', First] | ['second', Second];
export type Reverse = [First, 0] | [Second, 1];
export type Named = readonly [key: 'a', item: First] | readonly [key: 'b', item: Second];
