function save() {}
type Handler = () => void;
interface Callback { (): void }

class First {
  submit = () => save();
}

class Form {
  confirm = <Handler>(() => save());
  notify: Callback = () => save();
  ['submit'] = (() => save()) satisfies () => void;
  #cancel = function () { save(); };
  changes = function* () { yield save(); };
  combine = (left: number, right: number) => left + right;
  commit: ((value: number) => void) = () => save();

  send() {
    this.confirm();
    this.notify();
    this.submit();
    this.#cancel();
    this.changes();
    this.combine(1, 2);
    this.commit(1);
  }
}
