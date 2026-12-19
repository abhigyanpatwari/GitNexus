template<class T> concept Integral = requires(T a) { a % 2; };
template<class T> concept Small = sizeof(T) <= 4;

template<class T> requires Integral<T>
constexpr int pick(T) { return 1; }
template<class U> requires Integral<U> && Small<U>
constexpr int pick(U) { return 2; }
constexpr int selected() { return pick(42); }
static_assert(selected() == 2);

template<class T> requires Integral<T>
int cross(T) { return 1; }
template<class T> requires Small<T>
int cross(T) { return 2; }
// First of two expected Clang ambiguities in cpp/fixtures.json. Neither concept subsumes the other.
int ambiguous() { return cross(42); }

namespace lib {
template<class T> requires Integral<T>
constexpr int nested(T) { return 1; }
template<class T> requires Integral<T> && Small<T>
constexpr int nested(T) { return 2; }
}
struct Box {
  template<class T> requires Integral<T>
  constexpr int away(T) { return 1; }
  template<class T> requires Integral<T> && Small<T>
  constexpr int away(T) { return 2; }
};
constexpr int qualified() { return lib::nested(1); }
constexpr int member(Box box) { return box.away(1); }
static_assert(qualified() == 2 && member({}) == 2);

template<class T> concept HasSize = requires(T a) { a.size(); };
namespace pkg {
struct Tag { int size() const { return 1; } };
template<class T, class N> requires HasSize<T>
constexpr int adlpick(T, N) { return 1; }
template<class T, class N> requires HasSize<T> && Small<N>
constexpr int adlpick(T, N) { return 2; }
}
constexpr int callByType(pkg::Tag t) { return adlpick(t, 1); }
constexpr int wideByType(pkg::Tag t, long long n) { return adlpick(t, n); }
static_assert(callByType({}) == 2 && wideByType({}, 1) == 1);

// Ordering can break a tie only between viable overloads.
constexpr int wide(long long value) { return pick(value); }
static_assert(wide(3) == 1);
template<class T> concept Disabled = false;
template<class T> constexpr int enabled(T) requires Integral<T> { return 1; }
template<class T> constexpr int enabled(T) requires Integral<T> && Disabled<T> { return 2; }
constexpr int available() { return enabled(2); }
static_assert(available() == 1);
// The non-type parameter prevents ordering, but the false concept still
// makes this candidate ineligible.
template<class T, int N = 0> constexpr int mixed(T) requires Disabled<T> { return 1; }
template<class T> constexpr int mixed(T) { return 2; }
constexpr int mixedCall() { return mixed(3); }
static_assert(mixedCall() == 2);
constexpr int qualifiedWide(long long n) { return lib::nested(n); }
constexpr int memberWide(Box box, long long n) { return box.away(n); }
static_assert(qualifiedWide(3) == 1 && memberWide({}, 3) == 1);

// Repeating a variable template does not name a common atomic constraint.
template<class T> constexpr bool Ready = true;
template<class T> requires Ready<T> int variable(T) { return 1; }
template<class T> requires Ready<T> && Small<T> int variable(T) { return 2; }
// Second expected ambiguity. The graph must omit both rejected calls.
int ambiguousVariable() { return variable(2); }

template<class T, class N = void> requires Integral<T>
constexpr int defaulted(T, N) { return 1; }
template<class T, class N = void> requires Integral<T> && Small<N>
constexpr int defaulted(T, N) { return 2; }
constexpr int selectedDefault() try { return defaulted(4, 5); } catch (...) { return -1; }
static_assert(selectedDefault() == 2);

template<class T> concept Allowed = false;
namespace inner {
template<class T> requires Allowed<T> constexpr int visible(T) { return 1; }
template<class T> constexpr int visible(T) { return 2; }
// Both declarations follow the requires clause, where only the outer concept is visible.
template<class T> constexpr bool Allowed = true;
template<> constexpr bool Allowed<int> = false;
constexpr int beforeDeclaration() { return visible(2); }
}
static_assert(inner::beforeDeclaration() == 2);

template<class T> concept Always = true;
template<class T> requires Integral<T>
constexpr int alternative(T) { return 1; }
template<class T> requires Integral<T> && (Small<T> || Always<T>)
constexpr int alternative(T) { return 2; }
constexpr int byLong(long n) { return alternative(n); }
static_assert(byLong(1) == 2);

template<class T> concept Compact_v = sizeof(T) <= 4;
template<class T> requires Always<T>
constexpr int compact(T) { return 1; }
template<class T> requires Always<T> && Compact_v<T>
constexpr int compact(T) { return 2; }
constexpr int signedInt(signed int n) { return compact(n); }
constexpr int signedShort(signed short n) { return compact(n); }
constexpr int signedWide(signed long long int n) { return compact(n); }
static_assert(signedInt(1) == 2 && signedShort(2) == 2 && signedWide(3) == 1);

template<class T, class... Args> requires Always<T>
constexpr int packed(T, Args...) { return 1; }
template<class U, class... Rest> requires Always<U> && Small<U>
constexpr int packed(U, Rest... rest) { return 2; }
constexpr int noRest() { return packed(1); }
constexpr int oneRest() { return packed(2, true); }
constexpr int mixedRest() { return packed(3, 1.5, false); }
static_assert(noRest() == 2 && oneRest() == 2 && mixedRest() == 2);
