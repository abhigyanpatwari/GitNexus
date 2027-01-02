#include <variant>

namespace lib {
struct Wide {
  Wide(int value);
};
struct monostate {};
namespace detail {
struct Input {
  Input(int value);
};
struct Point {};
struct Pixel : Point {};
} // namespace detail
struct Foo {};
struct Other {};

// The parameter names only a part of the qualified class name.
void read(detail::Input value);
void read(const char *value);
void move(detail::Point value);
void move(const char *value);
void visit(const detail::Point *value);
void visit(const char *value);

// std::monostate is not lib::monostate.
void accept(std::monostate value);
void accept(Wide value);
void store(std::monostate value, int count = 0);
void store(monostate value);

void fill(Foo (&value)[2]) {}
void fill(const Other &value) {}
void link(Foo *(&value)[2]) {}
void link(int value) {}
} // namespace lib

template <class T, int N> int length(T (&value)[N]) { return N; }
int length(const char *text) { return 0; }

template <class T> struct Box {};
template <> struct Box<char> {};
template <> struct Box<int> : Box<char> {};
template <int N> struct Rank : Rank<N - 1> {};
template <> struct Rank<0> {};
void take(Box<char> value);
void take(int value);
void tag(Rank<0> value);

void converted() { lib::read(1); }
void derivedValue(lib::detail::Pixel &pixel) { lib::move(pixel); }
void derivedPointer(lib::detail::Pixel *pixel) { lib::visit(pixel); }
void otherNamespace() { lib::accept(1); }
void sameName() { lib::accept(std::monostate{}); }
void projectName() { lib::store(lib::monostate{}); }
void standardName() { lib::store(std::monostate{}); }
void classArray() {
  lib::Foo values[2];
  lib::fill(values);
}
void pointerArray() {
  lib::Foo *values[2];
  lib::link(values);
}
void textLength(const char *text) { length(text); }
void specializedBase() { take(Box<int>{}); }
void specializedVariable(Box<int> &box) { take(box); }
void specializedNumber() { take(1); }
void recursiveBase() { tag(Rank<2>{}); }

template <class T> struct Wrapper {
  operator int() const;
};
void count(int value);
void count(...);

void wrappedNumber(Wrapper<char> &wrapper) { count(wrapper); }
