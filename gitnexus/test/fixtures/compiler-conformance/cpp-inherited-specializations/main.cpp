struct Widget {};

template <class T> struct Base {
  void go();
  void over(T value);
  void only();
};
template <class T> struct Base<T *> {
  void go();
  void over(T *value);
};
template <class T> struct Base<T &> {
  void go();
};
template <class T> struct Base<T *&> {
  void go();
};
template <> struct Base<char> {
  void go();
  void over(char value);
  void over(const char *value);
};

template <class T> struct Derived : Base<T> {};
template <class T> struct Reference : Base<T &> {};
template <class T> struct Deeper : Derived<T> {};
struct Chars : Base<char> {};
struct MoreChars : Derived<char> {};
struct Longs : Base<long> {};
using Alias = Derived<char>;

void primary(Derived<int> value) { value.go(); }
void primaryOverload(Derived<int> value) { value.over(1); }
void primaryOnly(Derived<int> value) { value.only(); }
void pointer(Derived<Widget *> value) { value.go(); }
void pointerOverload(Derived<int *> *value) { value->over(nullptr); }
void reference(Reference<Widget> value) { value.go(); }
void pointerReference(Derived<Widget *&> value) { value.go(); }
void explicitSpecialization(Derived<char> value) { value.go(); }
void firstOverload(Derived<char> value) { value.over('c'); }
void secondOverload(Derived<char> value) { value.over("text"); }
void plainClass(Chars value) { value.go(); }
void plainClassOverload(Chars value) { value.over("text"); }
void indirectClass(MoreChars value) { value.go(); }
void primaryClass(Longs value) { value.go(); }
void twoLevels(Deeper<char> value) { value.go(); }
void twoLevelsPrimary(Deeper<int> value) { value.only(); }
void throughAlias(Alias value) { value.go(); }
