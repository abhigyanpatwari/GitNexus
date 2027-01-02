import type {
  Both,
  Inherited,
  WithField,
  Group,
  Readable as Reader,
  Writable as Writer,
  Stored,
} from './store.js';

// These declarations have the same names as the types in the exporting module.
interface Readable {
  load(): void;
}
interface Writable {
  save(): void;
}
class Item {
  open() {}
}

export function fromAlias(value: Both) {
  value.load();
  value.save();
}
export function inline(value: Reader & Writer) {
  value.load();
  value.save();
}
export function local(value: Readable & Writable) {
  value.load();
  value.save();
}
export function derived(value: Inherited) {
  value.load();
  value.save();
  value.extra();
}
export function field(value: WithField) {
  value.item.open();
  value.save();
}
export function annotated(source: Both) {
  const item: Reader & Writer = source;
  item.load();
}
export function nested(value: Group) {
  value.load();
  value.save();
  value.item.open();
}
export function parenthesized(value: Reader & (Writer & Stored)) {
  value.load();
  value.save();
  value.store();
}
export function extended(value: Reader & Writer & { note: string }) {
  value.load();
  value.save();
}
