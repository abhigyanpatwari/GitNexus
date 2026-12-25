class Root {
  static before() {}
  before() {}
}
export class Worker extends Root {
  side() {}
  static side() {}
  static handler = () => { super.before(); this.side(); };
  handler = () => { super.before(); this.side(); };
  ['launch'] = (() => this.handler());
  static ['launch'] = (() => this.handler());
  static sole = () => this.side();
  static literal = /** @this {Declared} */ function () { this.side(); };
  /** @this {Declared} */
  literal = function () { this.side(); };
  start() { this.launch(); this.literal(); }
  static boot() { this.launch(); this.sole(); this.literal(); }
}
class Declared { side() {} }
class Decoy {
  static launch() {}
  handler() {}
  side() {}
}
function run() {
  Worker.handler();
  const worker = new Worker();
  worker.handler();
}
