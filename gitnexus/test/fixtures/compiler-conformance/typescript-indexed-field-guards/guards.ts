class Product {
  save() {}
}
class Other {
  save() {}
}
class Holder<T> {
  readonly item!: Product;
  protected hidden!: Product;
  private secret!: Product;
  static shared: Product;
  maybe?: T;
  optional?: Product;
  rest!: T;
  self() {
    this.secret.save();
    this.hidden.save();
  }
  peer(x: Holder<Product>) {
    x.secret.save();
    x.hidden.save();
  }
}
class Child extends Holder<Other> {
  sub(peer: Child) {
    peer.hidden.save();
  }
}
interface Entry<T> {
  optional?: T;
  fixed: Product;
  value: T;
}
function named(x: Holder<Other>['item']) {
  x.save();
}
function local(x: Holder<Other>) {
  x.item.save();
}
function optional(x: Holder<Other>['maybe']) {
  x?.save();
}
function guarded(x: Holder<Other>) {
  x.maybe?.save();
}
function guard(x: Holder<Other>['optional']) {
  x?.save();
}
function privateKey(x: Holder<Other>['secret']) {
  x.save();
}
function signature(x: Entry<Other>) {
  x.value.save();
}
function fixedOther(x: Entry<Other>) {
  x.fixed.save();
}
function safeSignature(x: Entry<Other>) {
  x.optional?.save();
}
function nonnull(x: Holder<Other>) {
  x.maybe!.save();
}
function safeIf(x: Holder<Other>) {
  if (x.maybe) x.maybe.save();
}
function safeReturn(x: Holder<Other>) {
  if (!x.optional) return;
  x.optional.save();
}
function logical(x: Holder<Other>) {
  x.maybe && x.maybe.save();
}
function alt(z: Entry<Other>['optional']) {
  if (z) z.save();
}
function asserted(z: Entry<Other>['optional']) {
  z!.save();
}
function checked(x: Holder<Other | undefined>) {
  x.rest?.save();
}
