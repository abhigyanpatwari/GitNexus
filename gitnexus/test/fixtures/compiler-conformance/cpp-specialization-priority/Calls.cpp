// Compare the same written sizeof expression without assuming a target ABI.
namespace sizes {
template<unsigned N> struct Tag {};
template<class T> struct Base { constexpr int read() const { return 0; } };
template<> struct Base<Tag<sizeof(int)>> { constexpr int read() const { return 1; } };
struct Numeric : Base<Tag<sizeof(int)>> {};
constexpr int direct(Numeric v) { return v.Base<Tag<sizeof(int)>>::read(); }
using SizeBase = Base<Tag<sizeof(int)>>;
constexpr int aliased(SizeBase v) { return v.read(); }
template<class T, unsigned N> struct Match { constexpr int read() const { return 2; } };
template<class T> struct Match<T, sizeof(int)> { constexpr int read() const { return 3; } };
struct Fixed : Match<short, sizeof(int)> {};
constexpr int partial(Fixed v) { return v.Match<short, sizeof(int)>::read(); }
static_assert(direct({}) == 1 && aliased({}) == 1 && partial({}) == 3);
}

// [temp.expl.spec] The explicit match wins even when sizeof(T) also matches.
namespace exact {
template<class T, unsigned N> struct Select { constexpr int read() const { return 4; } };
template<class T> struct Select<T, sizeof(T)> { constexpr int read() const { return 5; } };
template<> struct Select<int, 1> { constexpr int read() const { return 6; } };
template<> struct Select<char, 1> { constexpr int read() const { return 7; } };
struct First : Select<int, 1> {};
struct Both : Select<char, 1> {};
constexpr int distinct(First v) { return v.Select<int, 1>::read(); }
constexpr int overlap(Both v) { return v.Select<char, 1>::read(); }
using Pick = Select<char, 1>;
constexpr int alias(Pick v) { return v.read(); }
static_assert(distinct({}) == 6 && overlap({}) == 7 && alias({}) == 7);
}

// An unnamed non-type parameter introduces no name into the class scope.
namespace qualified {
namespace types { enum Kind { first }; }
struct Kind { constexpr int read() const { return 8; } };
template<types::Kind> struct Record {
    Kind member;
    constexpr int get() const { return member.read(); }
};
static_assert(Record<types::first>{}.get() == 8);
}
