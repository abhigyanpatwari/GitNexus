import {
  Catalog as Store,
  Numeric,
  Merged as Extended,
  Named,
  Derived,
  Mixed,
  Selected,
} from './static-catalog.js';

class Entry {
  check() {
    return 4;
  }
}

export function byName() {
  return Store['first'].check();
}

export function byNumber() {
  return Numeric[0].check();
}

export function decoy(item: Entry) {
  return item.check();
}

export function instance(Store: Store) {
  return Store['first'].check();
}

export function nativeName() {
  return Store['name'].toUpperCase();
}

export function importedMember() {
  return Extended['selected'].check();
}

export function dotMember() {
  return Extended.selected.check();
}

export function namedMember() {
  return Named['selected'].check();
}

export function inheritedIndex() {
  return Derived['selected'].check();
}

export function ordinaryKey() {
  return Named['other'].check();
}

export function numberKey() {
  return Mixed[0].check();
}

export function numericString() {
  return Mixed['0'].check();
}

export function plainString() {
  return Mixed['001'].check();
}

export function prototypeKey() {
  return Store['prototype']['first'].check();
}

const Alias = Extended;
export function viaAlias() {
  return Alias['selected'].check();
}

export function guarded() {
  if (Store.first instanceof Selected) return Store['first'].check();
}

export function guardExits() {
  if (!(Store['first'] instanceof Selected)) return;
  return Store['first'].check();
}

export function otherKey() {
  if (Store['first'] instanceof Selected) return Store['second'].check();
}

export function overwritten() {
  if (Store['first'] instanceof Selected) {
    Store.first = Store['second'];
    return Store['first'].check();
  }
}

export function later() {
  if (Store['first'] instanceof Selected) return () => Store['first'].check();
}
