class Holder {
  static saved = 1; saved = 2;
  static load() { return Holder.saved; }
  read() { return this.saved; }
}
const holder = new Holder();
export function readClass() { return Holder.load(); }
export function readInstance() { return holder.read(); }
