// An explicit qualifier can name two classes with the same tail.
namespace detail {
    template<class T> struct Base { int read() { return 1; } };
}
namespace A {
    namespace detail {
        template<class T> struct Base { int read() { return 2; } };
    }
    template<class T> struct Local : detail::Base<T> {
        int nearby() { return this->read(); }
    };
    template<class T> struct Global : ::detail::Base<T> {
        int rooted() { return this->read(); }
    };
    namespace x { namespace y {
        template<class T> struct Base { int read() { return 3; } };
    }}
    template<class T> struct Deep : x::y::Base<T> {
        int nested() { return this->read(); }
    };
}
template struct A::Local<int>;
template struct A::Global<int>;
template struct A::Deep<int>;

namespace {
    struct Inspector;
    class Vault { friend class Inspector; int read() const { return 4; } };
    struct Inspector { int inside(const Vault& v) { return v.read(); } };
}

template<unsigned N> struct Tag {};
template<class, class> struct Pair { constexpr int read() const { return 0; } };
template<unsigned N> struct Pair<Tag<N>, int[N]> { constexpr int read() const { return 1; } };
constexpr int repeated(Pair<Tag<2u>, int[2u]> v) { return v.read(); }
constexpr int changed(Pair<Tag<2u>, int[3u]> v) { return v.read(); }
static_assert(repeated({}) == 1 && changed({}) == 0);

template<auto V> struct Number { constexpr int read() const { return 0; } };
template<> struct Number<-1u> { constexpr int read() const { return 1; } };
template<> struct Number<2147483648u> { constexpr int read() const { return 2; } };
template<> struct Number<65> { constexpr int read() const { return 3; } };
constexpr int neg(Number<-0x1U> v) { return v.read(); }
constexpr int signedOne(Number<-1> v) { return v.read(); }
constexpr int wider(Number<-1ull> v) { return v.read(); }
constexpr int high(Number<0x80000000U> v) { return v.read(); }
constexpr int distinct(Number<'\x41'> v) { return v.read(); }
static_assert(neg({}) == 1 && signedOne({}) == 0 && wider({}) == 0);
static_assert(high({}) == 2 && distinct({}) == 0);

template<unsigned> struct Code { int read() { return 5; } };
struct Negative : Code<-1u> {};
struct Letter : Code<'\x41'> {};
int magnitude(Negative& v) { return v.Code<-0x1U>::read(); }
int numeric(Letter& v) { return v.Code<65>::read(); }
int octal(Letter& v) { return v.Code<'\101'>::read(); }

template<class T> struct Box { static int read() { return 6; } };
template<> struct Box<float> {};
using Key = Box<int>;
using Copy = Key;
int unrelated() { return Key::read(); }
int throughCopy() { return Copy::read(); }

struct Target { static int read() { return 7; } };
template<bool> using Flag = Target;
constexpr int count = 1;
constexpr int bound = 3;
int comparison() { return Flag<count < 3>::read(); }
int operands() { return Flag<count < bound>::read(); }
int grouped() { return Flag<(count < bound)>::read(); }

// Reverse the deductions. An extent alone carries no suffix.
template<unsigned N> struct Pair<int[N], Tag<N>> { constexpr int read() const { return 2; } };
constexpr int reversed(Pair<int[02], Tag<2u>> v) { return v.read(); }
constexpr int mismatch(Pair<int[3u], Tag<2u>> v) { return v.read(); }
static_assert(reversed({}) == 2 && mismatch({}) == 0);

template<> struct Number<'\x42'> { constexpr int read() const { return 4; } };
constexpr int sameChar(Number<'\102'> v) { return v.read(); }
constexpr int asInteger(Number<66> v) { return v.read(); }
constexpr int integral(Number<65> v) { return v.read(); }
static_assert(sameChar({}) == 4 && asInteger({}) == 0 && integral({}) == 3);

template<class V> struct Later { static int read() { return 8; } };
using Before = Later<short>;
template<> struct Later<double> {};
int declaredFirst() { return Before::read(); }

template<int> struct Limit { static int read() { return 9; } };
bool realComparison(int Flag) { return Flag < Limit<bound>::read(); }
template<bool, class> using Choice = Target;
int twoArguments() { return Choice<count < bound, Limit<1>>::read(); }
int nestedValue() { return Flag<count < sizeof(int)>::read(); }
int shifted() { return Flag<(count << 1) != 0>::read(); }
