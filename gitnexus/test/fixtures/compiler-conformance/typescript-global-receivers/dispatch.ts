function userAll(values: unknown[]) { return values.length; }
function userKeys() { return ["local"]; }
function userGet() { return 42; }

export const actions = { all: userAll, keys: userKeys, get: userGet };

export function plain() {
  Promise.all([]);
  Object.keys({});
  Reflect.get({}, "id");
}

export function local() {
  const Promise: { all: typeof userAll } = actions;
  const Object: { keys: typeof userKeys } = actions;
  const Reflect: { get: typeof userGet } = actions;
  return [Promise.all([]), Object.keys(), Reflect.get()];
}
