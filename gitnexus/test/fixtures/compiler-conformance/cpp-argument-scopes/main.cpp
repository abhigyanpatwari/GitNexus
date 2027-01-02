// A template argument is looked up where the caller writes it.
template <class T> struct Inner {
  T *operator->() { return nullptr; }
};
template <class T> struct Outer {
  Inner<T> operator->() { return {}; }
};
struct Local {
  void run();
};
namespace lib {
template <class T> T make() { return {}; }
} // namespace lib

namespace far {
struct Local {
  void run();
};
void namespaceClass() { lib::make<Outer<Local>>()->run(); }
void storedClass() {
  auto local = lib::make<Outer<Local>>();
  local->run();
}
} // namespace far

void globalClass() { lib::make<Outer<Local>>()->run(); }
void blockClass() {
  struct Local {
    void run() {}
  };
  lib::make<Outer<Local>>()->run();
}
