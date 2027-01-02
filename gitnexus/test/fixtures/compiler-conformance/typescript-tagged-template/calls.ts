function value() { return 3; }
function plain(parts: TemplateStringsArray) { return parts.length; }
function tagged(parts: TemplateStringsArray, n: number) { return n; }

class Base {
  format(parts: TemplateStringsArray, n: number) { return n; }
  execute() {}
}
class Child extends Base {
  execute() {}
  fromThis() { this.format`a${value()}b`; }
  fromSuper() { (super.format)`a${value()}b`; }
  groupedSuper() { (super.execute)(); }
}
class Decoy {
  format(parts: TemplateStringsArray, n: number) { return n; }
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

function choose(parts: TemplateStringsArray, value: 'left'): void;
function choose(parts: TemplateStringsArray, value: 'right'): void;
function choose(parts: TemplateStringsArray, value: string) {}
function fromLeft() { choose`left${'left'}`; }
function fromRight() { choose`x${'right'}y`; }

class Labels {
  show(parts: TemplateStringsArray, value: 'red'): void;
  show(parts: TemplateStringsArray, value: 'blue'): void;
  show(parts: TemplateStringsArray, value: string) {}
}
function fromRed(labels: Labels) { labels.show`x${'red'}`; }
function fromBlue(labels: Labels) { labels.show`${'blue'}`; }
