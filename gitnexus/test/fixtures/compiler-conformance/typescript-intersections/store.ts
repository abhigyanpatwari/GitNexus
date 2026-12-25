export interface Readable {
  /** A comment is not a second member. */
  load(): void;
}
export interface Writable {
  save(): void;
}
export interface Derived extends Readable {
  extra(): void;
}
export type Both = Readable & Writable;
export type Inherited = Derived & Writable;
export class Item {
  open() {}
}
export interface Shared {
  item: Item;
}
export type WithField = Shared & Writable;
export type Group = Both & Shared;
export type Stored = { store(): void };
