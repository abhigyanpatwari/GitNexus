struct Dog {
  void run();
};

namespace hold {
template <class T> struct Base {
  T *operator->();
};
template <class T> struct Plain : Base<T> {};
template <class T> struct Named : Base<T> {
  using Base<T>::operator->;
};
template <class T> struct Commented {
  T *operator/* arrow */->();
};
template <class T> struct Spaced {
  T *operator // arrow
      -> ();
};
template <class T> struct Caller {
  T *operator->();
  void call(Caller<Caller<T>> &other) { other.operator->(); }
};
template <class T> struct Checked {
  T *operator->() requires(sizeof(T) > 0);
};
template <class T> Plain<T> plain();
template <class T> Named<T> named();
template <class T> Commented<T> commented();
template <class T> Spaced<T> spaced();
template <class T> Caller<T> caller();
template <class T> Checked<T> checked();
} // namespace hold

void inherited() { hold::plain<Dog>()->run(); }
void usingDeclaration() { hold::named<Dog>()->run(); }
void usingVariable() {
  auto holder = hold::named<Dog>();
  holder->run();
}
void comment() { hold::commented<Dog>()->run(); }
void lineComment() { hold::spaced<Dog>()->run(); }
void calledInClass() { hold::caller<Dog>()->run(); }
void constrained() { hold::checked<Dog>()->run(); }
