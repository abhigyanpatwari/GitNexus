template<class T> struct Base {
    constexpr int read() const { return 1; }
};
template<class T> struct Derived : Base<T> {
    constexpr int read() const { return 2; }
};
template<class Left, class Right> struct Middle : Derived<Right> {};
struct Concrete : Middle<int, char> {};
using Object = Concrete;

constexpr int direct() {
    Derived<int> d{};
    return d.Base<int>::read();
}
constexpr int pointer(const Derived<float>* d) { return d->Base<float>::read(); }
constexpr int transitive(const Middle<int, char>& d) { return d.Base<char>::read(); }
constexpr int throughAlias(const Object& d) { return d.Base<char>::read(); }
constexpr Derived<float> sample{};
static_assert(direct() == 1 && pointer(&sample) == 1);
static_assert(transitive({}) == 1 && throughAlias({}) == 1);

template<class T> struct Box {};
template<class U> struct Wrapped : Base<Box<const U*>> {};
constexpr int nested(const Wrapped<long>& w) { return w.Base<Box<const long*>>::read(); }
static_assert(nested({}) == 1);

template<int N> struct Size {
    constexpr int read() const { return N; }
};
template<int Count> struct Buffer : Size<Count> {};
constexpr int nonType(const Buffer<4>& b) { return b.Size<4>::read(); }
static_assert(nonType({}) == 4);

namespace api {
struct Key {};
struct Item : Base<Key> {};
constexpr int local(const Item& item) { return item.Base<Key>::read(); }
}
struct Key {};
constexpr int qualified(const api::Item& item) { return item.Base<api::Key>::read(); }
static_assert(api::local({}) == 1 && qualified({}) == 1);

using KeyAlias = api::Key;
using Integer = signed int;
constexpr int aliasArgument(const api::Item& item) { return item.Base<KeyAlias>::read(); }
constexpr int fundamental(const Derived<int>& item) { return item.Base<Integer>::read(); }
static_assert(aliasArgument({}) == 1 && fundamental({}) == 1);

template<class T, char C> struct Code {
    constexpr int read() const { return C; }
};
template<class T> struct Tagged : Code<T, ','> {};
constexpr int mixed(const Tagged<int>& t) { return t.Code<int, ','>::read(); }
struct Sized : Size<sizeof(int)> {};
constexpr int expression(const Sized& s) { return s.Size<sizeof(int)>::read(); }
template<class U = int, class V = U> struct Defaulted : Base<V> {};
constexpr int omitted(const Defaulted<>& d) { return d.Base<int>::read(); }
static_assert(mixed({}) == ',' && expression({}) == sizeof(int) && omitted({}) == 1);
