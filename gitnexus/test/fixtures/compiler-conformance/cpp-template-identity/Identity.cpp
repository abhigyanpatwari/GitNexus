// CV after the pointee qualifies the object. CV after * qualifies the pointer.
struct Widget {
    int read() { return 0; }
    int read() const { return 1; }
    int read() volatile { return 2; }
    int read() const volatile { return 3; }
};
using A = Widget;
using Pointer = A*;
using Frozen = A const;
int trailing(A const* p) { return p->read(); }
int varying(A volatile* p) { return p->read(); }
int both(A const volatile* p) { return p->read(); }
int split(const A volatile* p) { return p->read(); }
int leading(volatile A* p) { return p->read(); }
int ordinary(A* p) { return p->read(); }
int top(A* const p) { return p->read(); }
int bothLevels(A const* const p) { return p->read(); }
int pointerAlias(Pointer const p) { return p->read(); }
int objectAlias(Frozen* p) { return p->read(); }
int objectRef(A const& v) { return v.read(); }
struct Holder {
    A const* item;
    int field() { return item->read(); }
};

template<class T> struct Base { int read() { return 4; } };
struct constint {};
struct volatileint {};
struct intconst {};
struct Named : Base<constint> {};
struct Qualified : Base<const int> {};
struct Suffix : Base<intconst> {};
int asName(Named& v) { return v.Base<constint>::read(); }
int asType(Qualified& v) { return v.Base<int const>::read(); }
int asSuffix(Suffix& v) { return v.Base<intconst>::read(); }
template<class T> struct Wrap {};
struct Nested : Base<Wrap<constint>> {};
int asArgument(Nested& v) { return v.Base<Wrap<constint>>::read(); }

template<unsigned N> struct Tag {};
template<class, class> struct Pair { constexpr int read() const { return 0; } };
template<unsigned N> struct Pair<Tag<N>, int[N]> { constexpr int read() const { return 1; } };
template<unsigned N> struct Pair<int[N], Tag<N>> { constexpr int read() const { return 2; } };
constexpr int numeric(Pair<Tag<'\1'>, int[1]> v) { return v.read(); }
constexpr int charSecond(Pair<int[2], Tag<'\x02'>> v) { return v.read(); }
constexpr int different(Pair<Tag<'\3'>, int[4]> v) { return v.read(); }
constexpr int escapeBound(Pair<Tag<3>, int['\3']> v) { return v.read(); }
static_assert(escapeBound({}) == 1);
static_assert(numeric({}) == 1 && charSecond({}) == 2 && different({}) == 0);

template<long long N> struct Number { constexpr int read() const { return 0; } };
template<> struct Number<-4294967295LL> { constexpr int read() const { return 1; } };
// On the conformance targets, 0xffffffff has type unsigned int and -0xffffffff is 1.
constexpr int negHex(Number<-0xffffffff> v) { return v.read(); }
constexpr int negOctal(Number<-037777777777> v) { return v.read(); }
constexpr int negDecimal(Number<-4294967295> v) { return v.read(); }
constexpr int signedSmall(Number<-0x10> v) { return v.read(); }
static_assert(negHex({}) == 0 && negOctal({}) == 0 && negDecimal({}) == 1);
struct SameValue : Number<-0xFFFF'FFFF> {};
int sameOperand(SameValue& v) { return v.Number<-037777777777>::read(); }

namespace first {
    struct Outer { template<class> struct Inner { int read() { return 5; } }; };
}
namespace second {
    struct Outer { template<class> struct Inner { int read() { return 6; } }; };
}
template<class T> struct Left : first::Outer::Inner<T> {
    int pick() { return this->read(); }
};
template<class T> struct Right : ::second::Outer::Inner<T> {
    int pick() { return this->read(); }
};
template struct Left<int>;
template struct Right<int>;

namespace only {
    struct Outer { template<class> struct Single { int read() { return 8; } }; };
}
template<class T> struct Lone : only::Outer::Single<T> {
    int single() { return this->read(); }
};
template struct Lone<int>;

namespace host {
    struct F;
    namespace detail {
        class Safe { friend class F; int read() { return 7; } };
        struct F { int authorized(Safe& v) { return v.read(); } };
    }
}
