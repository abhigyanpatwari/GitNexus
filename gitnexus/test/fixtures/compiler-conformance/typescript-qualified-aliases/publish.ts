export namespace A {
  export function run() { return 1; }
  export class Thing { read() { return 2; } }
  export interface Item { field: Thing }
}
export namespace B {
  export function run() { return 3; }
  export class Thing { read() { return 4; } }
  export interface Item { field: Thing }
}
export import go = A.run;
export import Thing = B.Thing;
export import Item = A.Item;
export import again = A.run;
export import other = B.run;
export import SameItem = A.Item;
export import OtherItem = B.Item;
