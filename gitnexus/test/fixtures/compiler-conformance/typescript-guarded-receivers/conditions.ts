import { Blue, Red, Green, visible, isBlue } from './contracts.js';

export function predicateAlias(value: Red | Blue) {
  const selected = !isBlue(value);
  if (!selected) value.save();
  else value.save();
}
export function destructured(value: Red | Blue) {
  const { kind: tag } = value;
  if ('blue' === tag) value.save();
  else value.save();
}
export function shorthand(value: Red | Blue) {
  const { kind } = value;
  if (kind === 'blue') value.save();
}
export function nameOnly(value: Red | Blue) {
  const selected = isBlue(value);
  if (selected) value.save();
  {
    const selected = visible(value);
    if (selected) value.save();
  }
}
export function tagAlias(value: Red | Blue) {
  const tag = value.kind;
  if (tag === 'blue') value.save();
}
export function comparisonAlias(value: Red | Blue) {
  const selected = value.kind === 'blue';
  if (selected) value.save();
}
export function forgotten(value: Red | Blue, other: Red) {
  const selected = isBlue(value);
  value = other;
  if (selected) value.save();
}
export function shadowWrite(value: Red | Blue) {
  if (value instanceof Red && visible(value)) {
    { const value = new Green(); value.save(); }
    value.save();
  }
}
export function conditionalWrite(value: Red | Blue, other: Blue) {
  if (value.kind === 'red' || (value = other)) value.save();
}
export function overwritten(value: Red | Blue, other: Blue) {
  if (value.kind === 'red') {
    if (visible(value)) {
      value = other;
      value.save();
    }
  }
}
export function assigned(value: Red | Blue) {
  value = new Blue();
  if (visible(value)) value.save();
}
export function mutuallyExclusive(value: Red | Blue) {
  if (value.kind === 'red') {
    value = new Blue();
    return;
  }
  value.save();
}
export function both(x: Red | Blue, y: Red | Blue) {
  if (isBlue(x) && isBlue(y)) {
    x.save();
    y.save();
  }
}
export function exclude(value: Red | Blue | Green) {
  if (value.kind === 'green' || value.kind === 'red') return;
  value.save();
}
export function shortCircuit(value: Red | Blue) {
  return value.kind === 'red' || visible(value) || value.save();
}
export function afterInstanceof(value: Red | Blue) {
  if (value instanceof Red) return;
  value.save();
}
export function afterSwitch(value: Red | Blue) {
  switch (value.kind) {
    case 'red': return;
  }
  value.save();
}
export function groupedReturn(value: Red | Blue | Green) {
  switch (value.kind) {
    case 'red':
    case 'green': {
      throw new Error();
    }
  }
  value.save();
}
export function breakIsReachable(value: Red | Blue, condition: boolean) {
  switch (value.kind) {
    case 'red':
      if (condition) break;
      return;
  }
  value.save();
}
export function switchWrite(value: Red | Blue, fallback: Red) {
  switch (value.kind) {
    case 'red': return;
    case 'blue': value = fallback; break;
  }
  value.save();
}
export function arrow(value: Red | Blue) {
  const selected = (v: Red | Blue): v is Blue => v.kind === 'blue';
  if (selected(value)) value.save();
}
interface Numeric { kind: 1; save(): void }
interface Text { kind: '1'; save(): void }
export function grouped(value: Numeric | Text) {
  switch (value.kind) {
    case ('1'): value.save(); break;
  }
}
type Enabled = { active: true; save(): void };
type Disabled = { active: false; save(): void };
function isEnabled(v: Disabled | Enabled): v is Enabled { return v.active; }
export function aliases(value: Disabled | Enabled) {
  if (isEnabled(value)) value.save();
}
export function escapedShadow(value: Red | Blue, flag: boolean) {
  const selected = value instanceof Blue;
  {
    const \u0073elected = flag;
    if (selected) value.save();
  }
  if (value instanceof Blue) {
    const \u0073elected = flag;
    if (selected && selected) value.save();
  }
  if (selected) value.save();
}
export function hoistedShadow(value: Red | Blue) {
  const selected = isBlue(value);
  return function nested() {
    if (selected) value.save();
    var selected: boolean | undefined = true;
  };
}
export function switchShadow(value: Red | Blue) {
  const { kind } = value;
  return function choose(\u006bind: string) {
    switch (kind) { case 'blue': value.save(); }
  };
}
