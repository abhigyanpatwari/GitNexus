import * as dispatch from './dispatch.js';
import { route } from './dispatch.js';
import * as lib from './factory.js';
import { create } from './factory.js';
import * as api from './barrel.js';

class Task { run() { return 9; } }

export function direct() { return lib.create().run(); }
export function saved() { const value = lib.make(); return value.run(); }
export function twice() { create(); create(); }
export function renamed() { return api.pick(3).run(); }

type Key = number;
class Numeric { run() { return 8; } }
export function exact() { return dispatch.pick<Key>(2).run(); }
export function shadow<Key extends string>() { return dispatch.pick<Key>(1).run(); }
export function generic() { return dispatch.pick<number>(2).run(); }

export function tuple() {
  const values = ['home'] as const;
  return dispatch.route(...values).run();
}
export function typedTuple() {
  const values: readonly ['home'] = ['home'];
  return dispatch.route(...values).run();
}
export function widened() {
  let key = 'home';
  return dispatch.route(key).run();
}
export function literal() {
  const key = 'home' as const;
  return dispatch.route(key).run();
}
export function escaped() { return dispatch.route(...['ho\u006de'] as const).run(); }

export function current() {
  let task = () => 1;
  task = () => 2;
  return task;
}

type Escaped = [path: "ho\\u006de"];
export function escapedTuple() {
  const values: Escaped = ["ho\\u006de"];
  return route(...values).run();
}
export function escapedLabel() {
  const values: [p\u0061th:"ho\u006de"] = ["home"];
  return dispatch.route(...values).run();
}

type Dynamic = any;
type UnknownInput = unknown;
type TextKey = string;

export function written(key: 'home' | 'away') {
  key = 'home';
  return route(key).run();
}
export function reassigned(key: string) {
  if (key !== 'home') return;
  key = 'away';
  return route(key).run();
}
export function aliased(key: string) {
  const matches = key === 'home';
  if (matches) return route(key).run();
}
export function shadowed(key: string) {
  if (key === 'home') {
    const key = 'away';
    return route(key).run();
  }
}
export function subset(key: 'home' | number) {
  if (typeof key === 'string') return dispatch.route(key).run();
}
export function nested() {
  const key: number | TextKey | boolean = 'home';
  return dispatch.route(key).run();
}
export function narrowed(key: UnknownInput) {
  type UnknownInput = any;
  if (key === 'home') return dispatch.mirror(key).run();
}
export function dynamic(key: Dynamic) {
  type Dynamic = unknown;
  if (key === 'home') return dispatch.mirror(key).run();
}
export function possible(key: any) { return dispatch.possible(key).run(); }

const ending = 'me';
const path = `ho${ending}`;
export function outer(ending: string) { return route(path).run(); }
export function inner(ending: string) { return route(`ho${ending}`).run(); }
export function concatenation() { return route(`ho${'m' + 'e'}`).run(); }
export function fresh() {
  const key = `ho${'me' as const}`;
  return route(key).run();
}

export function asserted(input: unknown) { return route(input as "home").run(); }
export function checked() { return route("home" satisfies string).run(); }
export function optional(input?: boolean) { return dispatch.classify(input).run(); }
export function present(input?: boolean) {
  if (input === undefined) return;
  return dispatch.classify(input).run();
}
export function shadowedUndefined(input?: boolean, undefined = false) {
  if (input !== undefined) return dispatch.classify(input).run();
}
export function filtered(input: "home" | null | undefined) {
  if (input != null) return route(input).run();
}
export function replacement() {
  let enabled = false;
  enabled = true;
  return dispatch.classify(enabled).run();
}
let enabled = true;
export function hoisted() { return dispatch.classify(enabled).run(); }
export function delayed() {
  let local = true;
  return () => dispatch.classify(local).run();
}

export function truthy(input: "home" | "") {
  if (input) return route(input).run();
  return route(input).run();
}
export function maybeHome(input: "home" | "away") {
  if (input) return route(input).run();
}
export function falsy(input: "home" | false) {
  if (!input) return dispatch.classify(input).run();
  return route(input).run();
}
export function strict(input: unknown) {
  if (input === "home") return dispatch.mirror(input).run();
}
export function loose(input: unknown) {
  if (input == "home") return dispatch.mirror(input).run();
}

export function retained(input: "home" | "away") {
  if (input !== "\u0061way") return route(input).run();
  return route(input).run();
}
export function excluded(input: "home" | false) {
  if (input === false) return;
  return route(input).run();
}
export function remaining(input: boolean) {
  if (input !== false) return dispatch.classify(input).run();
  return dispatch.classify(input).run();
}
export function otherType(input: string | number) {
  if (typeof input !== 'number') return dispatch.select(input).run();
  return dispatch.select(input).run();
}
