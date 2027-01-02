export class State { static run() {} }
export namespace State { export function begin() { State.run(); } }

export function create() { return 1; }
export namespace create { export function inspect() { return 2; } }

class Session { open() {} }
const current = new Session();
namespace current { export type Name = string; }

export function paired() {
  State.run();
  State.begin();
  current.open();
  return create() + create.inspect();
}

class Local { run() {} begin() {} }
export function shadow(State: Local) {
  State.run();
  State.begin();
}
