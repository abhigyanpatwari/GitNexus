import { Red, Blue, Outside, type Pair, type Nested as Grid, type PrivateRow, type RowList } from './owners.js';
import type { Cell, Cells, Column, Escaped, EscapedReadonly, EscapedSuffix, MixedCells, Piece, Pieces, PrivateCells } from './owners.js';
import type { Crate, Crates, Holder, PrivateCrates } from './owners.js';

export function nested([, [first, second]]: readonly [Outside, readonly [Red, Blue]]) {
  first.save();
  second.save();
}

export function optional([, second]: [Red, Blue?]) {
  second?.save();
}

export function labeled([, /* skip first */ second]: readonly [first: Red, second?: Blue]) {
  if (second) second.save();
}

export function defaulted([, second = new Blue()]: [Red, Blue?]) {
  second.save();
}

export function fixedRest([first, ...rest]: [Red, Blue]) {
  first.save();
  rest[0].save();
}

type Duo<T> = [T, T];
type Shifted<T> = [T, Red];
type Extended<T> = [Red, ...Duo<T>];

export function restAlias([, ...rest]: Duo<Blue>, pair: Duo<Red>, [, ...other]: Shifted<Blue>) {
  const [, ...tail] = pair;
  rest[0].save();
  tail[0].save();
  other[0].save();
}

export function spreadAlias([first, second, third]: [Red, ...Duo<Blue>]) {
  first.save();
  second.save();
  third.save();
}

export function tupleAliases([, left, right]: Extended<Blue>, [, ...rest]: [Blue, ...Duo<Red>]) {
  left.save();
  right.save();
  rest[0].save();
  rest[1].save();
}

export function variadic([first, , last]: [first: Red, ...middle: any[], last: Blue]) {
  first.save();
  last.save();
}

export function unnamed([, second]: [...any[], Blue]) {
  second.save();
}

export function local(pair: readonly [Red, Blue]) {
  const [first, second] = pair;
  first.save();
  second.save();
}

export function annotated(pair: [Red, Blue]) {
  const [, second]: [Red, Blue] = pair;
  second.save();
}

export function constructed() {
  const [first, second] = [new Red(), new Blue()] as const;
  first.save();
  second.save();
}

export function shadow(second: Outside, pair: [Red, Blue]) {
  {
    const [, second] = pair;
    second.save();
  }
  second.save();
}

export function arrays([first]: Red[], [, second]: readonly Blue[], [last]: Array<Outside>) {
  first.save();
  second.save();
  last.save();
}

export function iterate(pairs: [Red, Blue][]) {
  for (const [first, second] of pairs) {
    first.save();
    second.save();
  }
}

export function indexed(pair: readonly [left: Red, right: Blue]) {
  pair[0].save();
  pair['1'].save();
}

export function indexedNested(pair: [Red, [Blue, Outside]]) {
  pair[1][0].save();
}

export function alias([first, second]: Pair) {
  first.save();
  second.save();
}

export function aliasLocal(pair: Pair) {
  const [, second] = pair;
  second.save();
  pair[0].save();
}

export function terminal([head, first, second]: [Red, ...Blue[]]) {
  head.save();
  first.save();
  second.save();
}

export function terminalNamed([, first]: [head: Red, ...tail: Blue[]]) {
  first.save();
}

export function terminalLocal(pair: [head: Red, ...tail: Blue[]]) {
  const [, first] = pair;
  first.save();
  pair[2].save();
}

export function localRest(pair: [Red, Blue]) {
  const [first, ...rest] = pair;
  first.save();
  rest[0].save();
}

export function aliasRest([, ...rest]: Pair) {
  rest[0].save();
}

export function readonlyIndex(values: readonly Blue[]) {
  values[0].save();
}

export function indexedRow(values: [Red, Blue][]) {
  values[0][1].save();
}

export function aliasRows(values: Pair[]) {
  for (const [first, second] of values) {
    first.save();
    second.save();
  }
}

export function optionalIndex(pair: [Red, Blue?]) {
  pair[1]?.save();
}

export function optionalLocal(pair: [first: Red, second?: Blue]) {
  const [, second] = pair;
  second?.save();
}

export function optionalAssigned(pair: [Red, Blue?]) {
  const [, second = new Blue()] = pair;
  second.save();
}

export function optionalTyped(pair: [Red, Blue?]) {
  const [, second]: [Red, Blue?] = pair;
  second?.save();
}

export function restTail([, ...others]: [Red, ...Blue[]]) {
  others[0].save();
}

export function nestedAlias([, [, second]]: [Outside, Pair]) {
  second.save();
}

export function nestedIteration(rows: [Red, [Blue], Pair][]) {
  for (const [first, [second], [, third]] of rows) {
    first.save();
    second.save();
    third.save();
  }
}

export function optionalIteration(rows: [Red, Blue?][]) {
  for (const [, second] of rows) second?.save();
}

export function nestedContainers([first, second]: [[Red], Blue[]]) {
  first[0].save();
  second[0].save();
}

export function indexedContainers(row: [Pair, Blue[]]) {
  row[0][0].save();
  row[1][0].save();
  const [, [second]] = row;
  second.save();
}

export function nestedConstructed() {
  const [, [second]] = [new Red(), [new Blue()]] as const;
  second.save();
}

export function arrayRest([, ...rest]: readonly Blue[]) {
  rest[0].save();
}

export function spreadRest([, ...tail]: [...[Red, Blue]]) {
  tail[0].save();
}

export function spreadAliasRest([, , ...tail]: [Outside, ...Pair]) {
  tail[0].save();
}

export function spreadAccess(pair: [...[Red, Blue]]) {
  pair[1].save();
}

export function spreadAliasAccess(pair: [...Pair]) {
  pair[1].save();
}

export function spreadOffset([, , ...tail]: [Red, ...Blue[]]) {
  tail[0].save();
}

export function genericArrayRest([, ...tail]: [...Array<Blue>]) {
  tail[0].save();
}

export function optionalDeclared(pair: [Red?]) {
  const [item = new Red()]: [Red?] = pair;
  item.save();
}

export function optionalUnionDefault([item = new Red()]: [Red | undefined]) {
  item.save();
}

export function defaultIteration(rows: [Red?][]) {
  for (const [item = new Red()] of rows) item.save();
}

type Optional<T> = [T?];

export function optionalGeneric(pair: Optional<Blue>) {
  pair[0]?.save();
}

type Rows = [Red[], [Blue, Red], last?: Blue[]];

export function rows(items: Rows) {
  items[0][0].save();
  items[1][0].save();
  items[1][1].save();
  items[2]?.[0].save();
}

export function grouped(pair: [Red?], arrays: [Blue[]?], nested: [[Red]?]) {
  (pair[0])?.save();
  arrays[0]?.[0].save();
  ((nested[0]))?.[0].save();
}

type Mixed<T> = [[string, Red], [Blue?], readonly [Blue, T], [x?: T[]], [Red[], ...Blue[]], [() => void, Red]];

export function mixed(items: Mixed<Red>) {
  items[0][1].save();
  items[1][0]?.save();
  items[2][1].save();
  items[3][0]?.[0].save();
  items[4][1].save();
  items[5][1].save();
}

class Item<T> {
  save() {}
}

enum Slot {
  First = 0,
  Last = 1,
}

type Entries = [Red, Blue?];
type Groups = [Item<number>[]];

export function enumSlots(pair: [Red, Blue?], named: Entries, groups: Groups) {
  pair[Slot.First].save();
  pair[Slot.Last]?.save();
  named[Slot.First].save();
  named[Slot.Last]?.save();
  groups[0][0].save();
}

class Hidden {
  save() {}
}

export function hiddenSlots(items: Grid<Hidden>, pair: PrivateRow, nested: RowList) {
  items[0][0].save();
  items[0][1].save();
  items[1][0].save();
  items[1][1].save();
  items[2][0]?.save();
  items[3][0][1].save();
  items[4][2].save();
  items[5][0][0].save();
  pair[0].save();
  pair[1].save();
  nested[0][1].save();
}

export function constrained<Rows extends [[Blue, Red]]>(items: Rows) {
  items[0][0].save();
  items[0][1].save();
}

export function hiddenEnum(items: Grid<Hidden>) {
  items[Slot.First][Slot.First].save();
  items[Slot.First][Slot.Last].save();
  items[2][Slot.First]?.save();
}

export function escaped(items: Escaped, list: EscapedReadonly, suffix: EscapedSuffix) {
  const [first] = items;
  const [second] = list;
  const [last] = suffix;
  first.save();
  second.save();
  last.save();
  items[0].save();
  list[0].save();
  suffix[0].save();
}

class T {
  save() {}
}

export function applied(items: Cells<Hidden>, cells: Pieces<Hidden>, pair: Column<Hidden>) {
  const [cell] = items;
  const [piece] = cells;
  cell[0].save();
  items[0][0].save();
  piece[0].save();
  cells[0][0].save();
  pair[0][0].save();
  pair[1][0].save();
  pair[2][0].save();
  pair[2][1].save();
  pair[2][2][0].save();
  pair[2][2][1].save();
  pair[2][3][0].save();
}

export function direct(cell: Cell<Hidden>, piece: Piece<Hidden>, fixed: PrivateCells) {
  cell[0].save();
  piece[0].save();
  fixed[0][0].save();
}

export function privateSibling(items: MixedCells<Hidden>) {
  const [row] = items;
  row[1].save();
}

export function directField(box: Crate<Hidden>, entry: Holder<Blue>) {
  box.value.save();
  box.content.save();
  box.fixed.save();
  entry.item.save();
}

export function savedField(box: Crate<Hidden>) {
  const value = box.value;
  value.save();
}

export function boundField([box]: Crates<Hidden>, [fixed]: PrivateCrates) {
  box.value.save();
  fixed.value.save();
}

export function localFields(boxes: Crates<Hidden>, fixed: PrivateCrates) {
  const [box] = boxes;
  const [other] = fixed;
  box.value.save();
  other.value.save();
  const local = box.value;
  const imported = other.value;
  local.save();
  imported.save();
}
