function value() { return 3; }
/** @param {TemplateStringsArray} parts */
function plain(parts) { return parts.length; }
/** @param {TemplateStringsArray} parts @param {number} n */
function tagged(parts, n) { return n; }

class Base {
  /** @param {TemplateStringsArray} parts @param {number} n */
  format(parts, n) { return n; }
  execute() {}
}
class Child extends Base {
  execute() {}
  fromThis() { this.format`a${value()}b`; }
  fromSuper() { (super.format)`a${value()}b`; }
  groupedSuper() { (super.execute)(); }
}
class Decoy {
  /** @param {TemplateStringsArray} parts @param {number} n */
  format(parts, n) { return n; }
  execute() {}
}

function empty() { plain``; }
function escaped() { (plain)`a\n\${text}\t`; }
function nested() { ((tagged))`a${plain`inner`}b`; }
function indexed() { const c = new Child(); c["format"]`${value()}`; }
function grouped() { const c = new Child(); ((c?.[`execute`]))?.(); }
function direct() { const c = new Child(); (c.ex\u0065cute)?.(); }
function groupedReceiver() { const c = new Child(); ((c)?.execute)?.(); }
function ordinary() { const c = new Child(); c.execute(); }
