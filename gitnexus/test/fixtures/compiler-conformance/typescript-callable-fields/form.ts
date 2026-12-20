function save() {}
type Handler = () => void;

class First {
  submit = () => save();
}

class Form {
  confirm = <Handler>(() => save());
  ['submit'] = (() => save()) satisfies () => void;
  #cancel = function () { save(); };

  send() {
    this.confirm();
    this.submit();
    this.#cancel();
  }
}
