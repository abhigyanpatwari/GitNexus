import * as dispatch from './dispatch.js';
import { defaultValue, route as named } from './dispatch.js';

export function repeat() { defaultValue(); defaultValue(); }

const key = `home`;
export function viaTemplate() { return dispatch.route(key).run(); }
export function viaEscape() { return dispatch.route("ho\u006de").run(); }
export function viaString() { return dispatch.route('away').run(); }
export function typed() {
  /** @type {string} */
  const key = 'home';
  return dispatch.route(key).run();
}
export function saved() {
  const key = 'home';
  const task = dispatch.route(key);
  return task.run();
}

export function current() {
  let task = () => 1;
  task = () => 2;
  return task;
}

export function namedCall() { return named(`ho${'me'}`).run(); }
export function namedWide(key = 'me') {
  const path = `ho${key}`;
  return named(path).run();
}
export function namedSaved() {
  const end = 'me';
  const target = named(`ho${end}`);
  return target.run();
}

export function integer() { return dispatch.classify(2n).run(); }
export function negative() { return dispatch.classify(-2n).run(); }
export function cast() { return named(/** @type {string} */ ('home')).run(); }
export function literalCast() { return named(/** @type {const} */ ('home')).run(); }
export function copied() {
  const name = 'home';
  const value = name;
  return named(value).run();
}
