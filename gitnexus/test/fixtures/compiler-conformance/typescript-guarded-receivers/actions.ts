import { Red, Blue, Decoy, Green, isBlue as isBlueItem, choose, visible, type Color } from './contracts.js';

export function tagged(value: Red | Blue) {
  if (value.kind === 'blue') {
    value.save();
    value.blue();
  } else {
    value.save();
    value.red();
  }
}
export function checked(value: Red | Blue) {
  if (isBlueItem(value)) value.save();
  else value.save();
}
export function inverse(value: Blue | Red) {
  if (!isBlueItem(value)) value.save();
  else value.save();
}
function isRed(value: Red | Blue): value is Red {
  return value.kind === 'red';
}
export function local(value: Blue | Red) {
  if (isRed(value)) value.save();
  else value.save();
}
export function sw(value: Red | Blue) {
  switch(value.kind) {
    case 'blue': value.save(); break;
    case 'red': value.save(); break;
  }
}
export function reversed(value: Blue | Red) {
  if ('blue' !== value.kind) value.save();
  else value.save();
}
export function negative(value: Red | Blue) {
  if (value.kind !== 'red') value.save();
  else value.save();
}
export function shadow(value: Red | Blue, other: Decoy) {
  if (value.kind === 'blue') {
    { const value = other; value.save(); }
    value.save();
  }
}
export function write(value: Blue | Red, other: Red) {
  if (isBlueItem(value)) {
    value.save();
    value = other;
    value.save();
  }
}
export function laterParameter(value: Red | Blue) {
  if (choose(1, value)) value.save();
}
export function early(value: Red | Blue) {
  if (value.kind === 'red') return;
  value.save();
}
export function earlyPredicate(value: Red | Blue) {
  if (!isBlueItem(value)) throw new Error();
  value.save();
}
export function conditional(value: Red | Blue) {
  return isBlueItem(value) ? value.save() : value.save();
}
export function logical(value: Red | Blue) {
  if (value.kind === 'blue' && visible(value)) value.save();
  isBlueItem(value) && value.save();
  value.kind === 'red' || value.save();
}
export function nested(value: Red | Blue) {
  if (value.kind === 'blue') {
    if (visible(value)) value.save();
  }
  if (value instanceof Blue) {
    if (visible(value)) value.save();
  }
}
export function switched(value: Red | Blue | Green) {
  switch (value.kind) {
    case 'red': value.save(); return;
    case 'green': value.save(); return;
    default: value.save();
  }
}
export function bracket(value: Red | Blue) {
  if ((value['kind']) === ('blue')) value['save']();
}
export function chain(value: Red | Blue | Green) {
  if (value.kind === 'red') value.save();
  else if (value.kind === 'green') value.save();
  else value.save();
}
export function stored(value: Red | Blue) {
  if (isBlueItem(value)) {
    const copy = value;
    copy.save();
  }
}
export function imported(value: Color) {
  class Blue { save() {} }
  if (value.kind === 'blue') value.save();
}
type Off = { active: false; save(): void };
type On = { active: true; save(): void };
export function shapes(value: Off | On) {
  if (value.active) value.save();
}
interface One { tag: 1; save(): void }
interface Two { tag: 2; save(): void }
export function numeric(value: One | Two) {
  if (value.tag == 2) value.save();
}
