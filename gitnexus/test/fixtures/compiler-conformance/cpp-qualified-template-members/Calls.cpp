// [temp.arg.nontype] The parameter's type is bound at its declaration.
// A later auto default observes the converted value.
namespace sizes {
using Size = unsigned;
typedef Size Index;
template<Size N, auto M = N> struct Slots { int read(); };
struct Table : Slots<1> {};
int defaulted(Table& v) { return v.Slots<1, 1u>::read(); }
struct Other : Slots<2, 2u> {};
int supplied(Other& v) { return v.Slots<2>::read(); }
}

namespace widths {
using Size = long;
template<Size N, auto M = N> struct Words { int read(); };
struct Line : Words<1> {};
int local(Line& v) { return v.Words<1, 1L>::read(); }
template<::sizes::Index N, auto M = N> struct Rows { int read(); };
struct Grid : Rows<2> {};
int qualified(Grid& v) { return v.Rows<2, 2u>::read(); }
}

// [temp.alias] Select the enclosing specialization before looking up
// its member. Neither alias denotes the namespace-level Inner.
namespace nested {
template<class> struct Outer {
    struct Inner { static constexpr int run() { return 4; } };
    struct Middle { struct Leaf { static constexpr int run() { return 7; } }; };
};
template<> struct Outer<long> {
    struct Inner { static constexpr int run() { return 5; } };
};
struct Inner { static constexpr int run() { return 6; } };
using First = Outer<int>::Inner;
using Second = Outer<long>::Inner;
using Deep = Outer<int>::Middle::Leaf;
constexpr int primary() { return First::run(); }
constexpr int specialized() { return Second::run(); }
constexpr int deep() { return Deep::run(); }
static_assert(primary() == 4 && specialized() == 5 && deep() == 7);

template<class T> struct Box { static constexpr int run() { return 3; } };
template<class T = int> using View = Box<T>;
constexpr int spaced() { return View< >::run(); }
static_assert(spaced() == 3);
}
