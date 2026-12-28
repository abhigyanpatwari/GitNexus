function save() {}

class Form {
  ['submit'] = (() => save());
  changes = function* () { yield save(); };
  #cancel = async () => save();
  [1] = () => save();
  [-1] = () => save();
  [0x10] = () => save();
  ["confirm"] = () => save();
  ["run"]() { save(); }
  [0x20]() { save(); }
  [48]() { save(); }

  send() {
    this.submit();
    this.changes();
    this.#cancel();
    this[1]();
    this[-1]();
    this[16]();
    this["confirm"]();
    this["run"]();
    this[32]();
    this[0x30]();
  }
}
