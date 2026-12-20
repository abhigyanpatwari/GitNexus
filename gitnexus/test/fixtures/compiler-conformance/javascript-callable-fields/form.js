function save() {}

class Form {
  ['submit'] = (() => save());
  changes = function* () { yield save(); };
  #cancel = async () => save();
  [1] = () => save();
  [-1] = () => save();
  [0x10] = () => save();
  ["confirm"] = () => save();

  send() {
    this.submit();
    this.changes();
    this.#cancel();
    this[1]();
    this[-1]();
    this[16]();
    this["confirm"]();
  }
}
