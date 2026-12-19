function save() {}

class First {
  submit = () => save();
}

class Form {
  ['submit'] = (() => save()) satisfies () => void;
  #cancel = function () { save(); };

  send() {
    this.submit();
    this.#cancel();
  }
}
