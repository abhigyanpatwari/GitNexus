import * as ns from './app.js';

class Host {
  static done() {}
  done() {}
}

export class Relay {
  done() {}
  static done() {}
  /** @this {typeof Host} */
  local() { this.done(); }
  /** @this typeof Host */
  static shadowedClass() { class Host { static done() {} } this.done(); }
  /** @this {ns.Host} */
  qualified() { this.done(); }
  /** @this ns.Host */
  bare() { this.done(); }
  /** @this {typeof ns.Host} */
  static imported() { this.done(); }
  /** @this typeof ns.Host */
  shadowedNamespace() { const ns = { Host }; this.done(); }
}
