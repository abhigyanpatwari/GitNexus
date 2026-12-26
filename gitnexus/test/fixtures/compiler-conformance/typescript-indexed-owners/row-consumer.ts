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
  Selected,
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

export function writtenKeys(rows: Rows) {
  let slot: 0 | 1 = 0;
  const before = rows[slot].save();
  const original = slot;
  slot = 1;
  return [before, rows[slot].save(), rows[original].save()];
}

export function keyAfterInitializer(rows: Rows) {
  let slot: 0 | 1 = 1, replacement = (slot = 0);
  return rows[slot].save();
}

export function orderedKeyWrites(rows: Rows) {
  let slot: 0 | 1 = 0;
  const initial = 0, second = (slot = 1);
  const before = rows[slot].save();
  const next = (slot = 1), last = (slot = 0);
  return [before, rows[slot].save()];
}

export function copiedIndexLiterals(mixed: Mixed, rows: Rows) {
  const text = '0';
  let widened = text;
  const fixed = 0 as const;
  let exact = fixed;
  return [mixed[text].save(), mixed[widened].save(), rows[exact].save()];
}

export function copiedIndexBeforeWrite(rows: Rows) {
  let slot: 0 | 1 = 0;
  let saved = slot;
  slot = 1;
  return [rows[slot].save(), rows[saved].save()];
}

export function twoIndexKeys(rows: Rows, slot: 0 | 1) {
  return slot === 0 ? rows[slot].save() : rows[slot].save();
}

export function twoTextKeys(rows: Rows, slot: '0' | '1') {
  if ('1' != slot) {
    const copy = slot;
    return rows[copy].save();
  }
  return rows[slot].save();
}

export function updatedParameter(rows: Rows, slot: 0 | 1) {
  slot = 1;
  const before = rows[slot].save();
  slot = 0;
  return [before, rows[slot].save()];
}

export function branchUpdate(rows: Rows, slot: 0 | 1) {
  if (slot === 0) {
    slot = 1;
    return rows[slot].save();
  }
  return rows[slot].save();
}

export function orderedReads(mixed: Mixed, name: string) {
  if (name === '0') return [mixed[name].save(), name = '1', mixed[name].save()];
  return (name = '0', mixed[name].save());
}

export function patternKeys(rows: Rows) {
  let slot: 0 | 1 = 0, other: 0 | 1 = 1;
  [other, slot] = [0, 1];
  const first = rows[slot].save();
  ({ left: slot, other } = { left: 0, other: 1 });
  return [first, rows[slot].save(), rows[other].save()];
}

export function keyChoice(dict: Dictionary, name: string) {
  return name === 'start' ? dict[name].save() : dict[name].save();
}

export function guardedCopies(rows: Rows, slot: number) {
  if (slot === 0) {
    const saved = slot;
    return rows[saved].save();
  }
  const saved = slot;
  return rows[saved].save();
}

export function samePrimitive(mixed: Mixed, name: string) {
  if (name == '0') {
    mixed[name].save();
  } else {
    const saved = name;
    mixed[saved].save();
  }
}

export function aliasChoice(mixed: Mixed, name: string) {
  const key = name;
  if (key !== '0') return mixed[key].save();
  return mixed[key].save();
}

export function shadowedKey(rows: Rows) {
  const slot: 0 | 1 = 0;
  {
    const slot = 1;
    rows[slot].save();
  }
  return rows[slot].save();
}

export function skippedWrite(rows: Rows) {
  let slot: 0 | 1 = 0;
  if (false) slot = 1;
  return rows[slot].save();
}

export function independentChoice(rows: Rows, slot: number) {
  const saved = slot;
  if (slot === 0) return rows[saved].save();
  return rows[saved].save();
}

export function writtenPatternSlots(rows: Rows) {
  let slot: 0 | 1 = 0;
  [slot = 1] = [];
  const missing = rows[slot].save();
  [, slot] = [1, 0];
  const skipped = rows[slot].save();
  [slot, slot] = [0, 1];
  const repeated = rows[slot].save();
  ({first: slot, last: slot} = {first: 1, last: 0});
  return [missing, skipped, repeated, rows[slot].save()];
}

export function spreadPatternSlots(rows: Rows) {
  let slot: 0 | 1 = 0, other: 0 | 1 = 1;
  [other, slot] = [0, ...([1] as const)];
  const before = rows[slot].save();
  ({value: slot} = {...{value: 0 as const}});
  return [before, rows[slot].save()];
}

export function guardedLiteral(pair: [Selected, Entry]) {
  const key = 0;
  if (key === 0) return pair[key].save();
}

export function guardedLiteralExit(rows: Rows) {
  const slot = 0;
  if (slot !== 0) return;
  return rows[slot].save();
}

export function guardedText(dict: Dictionary) {
  const name = 'start';
  if ('start' === name) return dict[name].save();
}
