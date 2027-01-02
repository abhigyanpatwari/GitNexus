import { First as Local, Second, Third } from './models.js';
import * as Models from './models.js';
import { asIs as id, explicit, build as make, load, arrow, choose } from './factory.js';

class First { run() {} }
class Derived extends First { override run() {} }
class T { run() {} }

export function factory() {
  const created = make(Second);
  created.run();
  make(Local).run();
  make<First>(First).run();
}
export function identity() {
  id(new Local()).run();
  id<Second>(new Second()).run();
  const assigned = explicit(new Third());
  assigned.run();
  arrow(new Third()).run();
  choose<Local, First>(new Local(), new First()).run();
}
export function typed(first: Local) {
  id(first).run();
  const third = load<Third>();
  third.run();
  load<Local>().run();
}
export function dynamic(value: any) {
  explicit(value).run();
  const assigned = explicit(value);
  assigned.run();
}
export function qualified(input: Models.Second) {
  id(input).run();
  make(Models.First).run();
  load<Models.Third>().run();
}
export function guarded(input: First) {
  if (input instanceof Derived) {
    id(input).run();
    const result = explicit(input);
    result.run();
  }
}
export function alias() {
  const result = make(Second);
  const copy = result;
  const out = copy;
  out.run();
  const typed: First = result;
  typed.run();
}
export function parenthesized() {
  const result = (make(Third));
  result.run();
  (id(new Local()))?.run();
}
export function sameName<T>() {
  make(T).run();
}
export function union(input: Local | Second) {
  if (input instanceof Local) id(input).run();
  else id(input).run();
}
export function constrained<X extends Local>(input: X) {
  class Local { run() {} }
  id<X>(input).run();
  const selected = id(input);
  selected.run();
}
export function writable(input: First) {
  let local = make(Second);
  local.run();
  let base = make(First);
  base = new Derived();
  base.run();
  if (input instanceof Derived) {
    input = new First();
    id(input).run();
  }
}
export function namedAlias() {
  const alias = id;
  const fn = alias;
  {
    const id = () => new Third();
    fn(new Local()).run();
  }
}
export function typedCallback(id: (x: Local) => Second) {
  id(new Local()).run();
  const x = id(new Local());
  x.run();
}
export function inlineProperty(input: { item: Local }) {
  class Local { run() {} }
  const item = id(input.item);
  item.run();
}
export function signatures(x: Second, cb: (x: Local) => Third) {
  x.run();
}
export function constructSignature(x: Second, cb: new (x: Local) => Third) {
  x.run();
}
class Left extends First { readonly tag = 'left'; override run() {} }
class Right extends First { readonly tag = 'right'; override run() {} }
export function reassigned() {
  let item = id<Left | Right>(new Left());
  item = new Right();
  item.run();
  item = new Left();
  item.run();
}
export function selectedSlot() {
  let item = choose<First, Left | Right>(new First(), new Left());
  item = new Right();
  item.run();
}
export function unrelatedSlot() {
  let item = choose<Left | Right, First>(new Left(), new First());
  item = new Right();
  item.run();
}
export function inferredSlot(value: Left | Right) {
  let item = id(value);
  item = new Right();
  item.run();
}
function fixed<T>(value: T): First { return new First(); }
export function fixedResult() {
  let item = fixed<Left | Right>(new Left());
  item = new Right();
  item.run();
}
