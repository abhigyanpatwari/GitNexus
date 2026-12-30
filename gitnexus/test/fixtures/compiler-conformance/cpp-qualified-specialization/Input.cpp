namespace ns {
template<class T> class Box;
template<> struct Box<bool> {
  int mark() { return 1; }
};
}

int readBool() {
  ns::Box<bool> item;
  return item.mark();
}
