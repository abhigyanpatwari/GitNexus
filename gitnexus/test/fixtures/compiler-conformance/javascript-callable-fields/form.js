function save() {}

class Form {
  ['submit'] = (() => save());
  changes = function* () { yield save(); };
  #cancel = async () => save();

  send() {
    this.submit();
    this.changes();
    this.#cancel();
  }
}
