struct Item {
  void read();
};
namespace other {
struct Item {
  void read();
};
} // namespace other

namespace api {
using other::Item;
template <class T> Item make(T value);
template <class T> other::Item make(T value) { return {}; }
template <class T> ::Item make(T value, int count) { return {}; }
} // namespace api

void sameClass() { api::make(1).read(); }
void otherClass() { api::make(1, 2).read(); }
