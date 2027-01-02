import { First, Second } from './models.js';

export function earlier() {
  const first = new First();
  const before = () => first.run();
  const value = new Second();
  value.run();
  return [
    before,
    () => value.run(),
    function () {
      return value.run();
    },
  ];
}

export function nestedTwo() {
  const value = new Second();
  return () =>
    () => value.run();
}

export function siblings() {
  const value = new Second();
  return () => [
    () => value.run(),
    () => value.run(),
  ];
}

export function eager() {
  const value = new First();
  return [value.run()];
}

export function rebound() {
  const current = new Second();
  let get = () => 3;
  get = () => current.run();
  return get;
}

export function assigned() {
  const current = new First();
  let get = () => 5;
  get = function () { return current.run() };
  return get;
}

export function paired() {
  const current = new First();
  let get = () => 6;
  get = () => current.run(); get = () => new Second().run();
  return get;
}
