struct Dog {
  void run();
};

namespace own {
template <class T> struct Box {
  void run();
};
template <bool Condition, class T> using enable_if_t = Box<T>;
template <class T> enable_if_t<true, T> make();
} // namespace own

void ownAlias() { own::make<Dog>().run(); }
