import type { Named, Pair as Input, Reverse } from './pairs.js';

class First {
  run() {}
}
class Second {
  run() {}
}
type Pair = ['first', Second] | ['second', First];
type Logical = [true, First] | [false, Second];

export function bothBranches([enabled, value]: Logical) {
  if (enabled) value.run();
  else value.run();
}

export function read([key, value]: Input) {
  if (key === 'second') value.run();
  else value.run();
}

export function check(entry: Input) {
  if (entry[0] !== 'first') entry[1].run();
  else entry[1].run();
}

export function reversed([value, code]: Reverse) {
  if (1 === code) value.run();
  else value.run();
}

export function declared([tag, current]: Named) {
  if (tag === 'a') current.run();
  else current.run();
}

export function local(entry: Pair) {
  if ('second' === entry[0]) entry[1].run();
  else entry[1].run();
}

export function rest(...[tag, value]: Input) {
  if (tag === 'second') value.run();
  else value.run();
}

export function fromVariable(entry: Input) {
  const [key, item] = entry;
  switch (key) {
    case 'first':
      item.run();
      break;
    case 'second':
      item.run();
      break;
  }
}

export function annotated(entry: Input) {
  const [key, item]: Input = entry;
  return key === 'first' ? item.run() : item.run();
}
