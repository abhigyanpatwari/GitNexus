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

  send() {
    this.confirm();
    this.notify();
    this.submit();
    this.#cancel();
  }
}
