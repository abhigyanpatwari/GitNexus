struct Dog {
  void run();
};
struct Cat {
  void run();
};

namespace hold {
template <class T> struct Temporary {
  Cat *operator->() const &&;
  T *operator->() &&;
};
template <class T> struct Object {
  Cat *operator->() const &;
  T *operator->() &;
};
template <class T> struct Volatile {
  Cat *operator->() volatile;
  T *operator->();
};
template <class T> struct ConstVolatile {
  Cat *operator->() const volatile;
  T *operator->() const;
};
template <class T> Temporary<T> temporary();
template <class T> Object<T> object();
template <class T> Volatile<T> changing();
template <class T> ConstVolatile<T> constant();
} // namespace hold

void plainTemporary() { hold::temporary<Dog>()->run(); }
void plainObject() {
  auto holder = hold::object<Dog>();
  holder->run();
}
void constantObject() {
  const auto holder = hold::object<Dog>();
  holder->run();
}
void volatileTemporary() { hold::changing<Dog>()->run(); }
void plainVolatile() {
  auto holder = hold::changing<Dog>();
  holder->run();
}
void volatileObject() {
  volatile auto holder = hold::changing<Dog>();
  holder->run();
}
void addedConst() {
  auto holder = hold::constant<Dog>();
  holder->run();
}
void sameConst() {
  const auto holder = hold::constant<Dog>();
  holder->run();
}
