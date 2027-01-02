template <class T> concept Any = true;
template <class T> concept Small = sizeof(T) < 4;

namespace kinds {
template <class T> struct Box {};
template <class... Ts> struct Pack {
  static Pack make();
  void run();
  struct Inner {
    static void enter();
  };
};
template <class... Ts> struct Listed {
  static Listed make();
};
template <> struct Listed<long> {
  static Listed make();
};
template <class T, class... Ts> struct Head {
  static Head make();
  void run();
};
template <template <class> class C, class T> struct Nested {
  static Nested make();
  void run();
};
template <class T>
  requires(sizeof(T) > 0)
struct Required {
  static Required make();
  void run();
};
template <Any T> struct Constrained {
  static Constrained make();
  void run();
};
template <class T> struct Ordered {
  static Ordered make();
};
template <Small T> struct Ordered<T *> {
  static Ordered make();
};
template <auto N> struct Value {
  static Value make();
  void run();
};
} // namespace kinds

using PackAlias = kinds::Pack<int, char>;

void packStatic() { kinds::Pack<int, char>::make(); }
void packAlias() { PackAlias::make(); }
void packNested() { kinds::Pack<int, char>::Inner::enter(); }
void packAliasNested() { PackAlias::Inner::enter(); }
void packObject(kinds::Pack<int> &pack) { pack.run(); }
void listedPrimary() { kinds::Listed<int, char>::make(); }
void listedSpecialized() { kinds::Listed<long>::make(); }
void headStatic() { kinds::Head<int>::make(); }
void headMore() { kinds::Head<int, char, long>::make(); }
void headObject(kinds::Head<int, char> &head) { head.run(); }
void nestedStatic() { kinds::Nested<kinds::Box, int>::make(); }
void nestedObject(kinds::Nested<kinds::Box, int> &nested) { nested.run(); }
void requiredStatic() { kinds::Required<int>::make(); }
void requiredObject(kinds::Required<int> &required) { required.run(); }
void constrainedStatic() { kinds::Constrained<int>::make(); }
void constrainedResult() {
  auto value = kinds::Constrained<int>::make();
  value.run();
}
void orderedPrimary() { kinds::Ordered<int>::make(); }
void orderedPointer() { kinds::Ordered<char *>::make(); }
void valueStatic() { kinds::Value<3>::make(); }
void valueResult() { kinds::Value<'c'>::make().run(); }
