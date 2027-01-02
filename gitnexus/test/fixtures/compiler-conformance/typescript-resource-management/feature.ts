export class Audit {
  [Symbol.dispose]() {}
  done() {}
}
class Decoy { done() {} }
export function run() {
  using a = new Audit();
  a.done();
}
