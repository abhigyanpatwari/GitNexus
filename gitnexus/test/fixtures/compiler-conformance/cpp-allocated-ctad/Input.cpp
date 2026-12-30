template<class T> struct Box {
  Box(T value) {}
};
template<class T> struct Holder {
  Holder(T value) {}
};
template<> struct Holder<Box<int>> {
  Holder(Box<int> value) {}
  int mark() { return 1; }
};
template<> struct Holder<Box<int>*> {
  Holder(Box<int>* value) {}
  int mark() { return 2; }
};
template<> struct Holder<const char*> {
  Holder(const char* value) {}
  int mark() { return 3; }
};
template<> struct Holder<const wchar_t*> {
  Holder(const wchar_t* value) {}
  int mark() { return 4; }
};
int literal() {
  Holder holder{"x"};
  return holder.mark();
}
int wideLiteral() {
  Holder holder{L"x"};
  return holder.mark();
}
int allocated() {
  auto* pointer = new Box{42};
  Holder holder{pointer};
  delete pointer;
  return holder.mark();
}
int automatic() {
  Box box{42};
  Holder holder{box};
  return holder.mark();
}
