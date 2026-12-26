import {
  Rows,
  Table,
  Dictionary,
  Mixed,
  Reversed,
  Inferred,
  Collection,
  Actions,
  Accessors,
  View,
  Flags,
} from './rows.js';

class Entry {
  save() {
    return 3;
  }
}

export function reads(accessors: Accessors, view: View, rows: Rows) {
  return [
    accessors['first'].save(),
    Accessors['last'].save(),
    view[0].save(),
    view[1].save(),
    rows['first']?.save(),
    Flags['selected'].save(),
  ];
}

export function item(rows: Rows) {
  return rows[1].save();
}

export function numericString(rows: Rows) {
  return rows['1'].save();
}

export function variable(rows: Rows, slot: number) {
  return rows[slot].save();
}

export function specific(rows: Rows) {
  return rows['0'].save();
}

export function initialized(rows: Rows) {
  return rows[2].save();
}

export function parameter(rows: Rows) {
  return rows.first?.save();
}

export function prototype() {
  return Rows.prototype[0].save();
}

export function ordinaryPrototype() {
  return Rows.prototype[4].save();
}

export function constructorKey() {
  return Table[0].save();
}

export function constructorIndex() {
  return Table[3].save();
}

export function instance(table: Table) {
  return table[3].save();
}

export function own(dict: Dictionary) {
  return dict['start'].save();
}

export function separate(dict: Dictionary) {
  return dict['first'].save();
}

export function numberIndex(mixed: Mixed) {
  return mixed[2].save();
}

export function stringIndex(mixed: Mixed) {
  return mixed['02'].save();
}

export function narrower(reversed: Reversed) {
  return reversed['1'].save();
}

export function named(reversed: Reversed) {
  return reversed['title'].save();
}

export function fallback(reversed: Reversed) {
  return reversed['other'].save();
}

export function getter(item: Inferred) {
  return item[0].save();
}

export function fromInitializer() {
  return Inferred['best'].save();
}

export function local(entry: Entry) {
  return entry.save();
}

export function inherited(rows: Collection) {
  return [rows[0].save(), rows[1].save()];
}

export function parameterKey(rows: Rows, first: 0, second: '2') {
  return [rows[first].save(), rows[second].save()];
}

export function localKey(rows: Rows) {
  const key = '2';
  return rows[key].save();
}

export function objectMethods(actions: Actions) {
  actions['stored'].call(actions);
  actions['other'].call(actions);
  actions['toString'].call(actions);
  actions['constructor'].call(actions);
}

export function defaultField(item: Inferred) {
  return [item['chosen'].save(), Inferred.prototype['chosen'].save()];
}

export function signedKeys(rows: Rows, mixed: Mixed) {
  const grouped = -(0);
  const literal = (+0);
  return [
    rows[+(0)].save(),
    rows[-((0x0))].save(),
    rows[+(-0)].save(),
    rows[grouped].save(),
    rows[literal].save(),
    rows[+0].save(),
    rows[-0].save(),
    rows[(+0)].save(),
    mixed[+(0)].save(),
    mixed['00'].save(),
    Table[+(0)].save(),
    Table[+0].save(),
    Rows.prototype[+(0)].save(),
    Rows.prototype[+0].save(),
  ];
}

export function localKeys(rows: Rows, dict: Dictionary) {
  const fixed = '0' as const;
  const checked = 0 satisfies number;
  const angle = <const>0;
  let slot: 0 | 1 = 0;
  let text: '0' | '3' = '0';
  const specific: string | 0 = 0;
  // Mutable initializers and explicit primitive annotations widen the key.
  let amount = 0;
  let name = 'start';
  const broad: number = 0 as const;
  const wide: string = 'start' as const;
  const combined: '0' | number = 0;
  const asserted = 'start' as string;
  return [
    rows[fixed].save(),
    rows[checked].save(),
    rows[angle].save(),
    rows[slot].save(),
    rows[text].save(),
    rows[specific].save(),
    rows[amount].save(),
    dict[name].save(),
    rows[broad].save(),
    dict[wide].save(),
    rows[combined].save(),
    dict[asserted].save(),
  ];
}
