template<class T> struct Base {
    constexpr int read() const { return 1; }
};
struct Array : Base<int[4]> {};
constexpr int hex(const Array& a) { return a.Base<int[0x4]>::read(); }
constexpr int octal(const Array& a) { return a.Base<int[04]>::read(); }
constexpr int binary(const Array& a) { return a.Base<int[0b100]>::read(); }
constexpr int positive(const Array& a) { return a.Base<int[+4]>::read(); }
struct Single : Base<int[1]> {};
constexpr int boolean(const Single& a) { return a.Base<int[true]>::read(); }
static_assert(hex({}) + octal({}) + binary({}) + positive({}) + boolean({}) == 5);

template<int N> struct Number {
    constexpr int read() const { return N; }
};
template<bool Flag> struct Boolean {
    constexpr int read() const { return Flag; }
};
template<auto N> struct Deduced {
    constexpr int read() const { return N; }
};
struct Small : Number<true> {};
struct Clear : Boolean<false> {};
struct Flag : Deduced<true> {};
constexpr int one(const Small& a) { return a.Number<1>::read(); }
constexpr int zero(const Clear& a) { return a.Boolean<0>::read(); }
constexpr int deduced(const Flag& a) { return a.Deduced<true>::read(); }
static_assert(one({}) == 1 && zero({}) == 0 && deduced({}) == 1);

struct Wrap : Base<Number<4>> {};
struct Unit : Base<Number<1>> {};
constexpr int nested(const Wrap& a) { return a.Base<Number<0b100>>::read(); }
constexpr int separated(const Wrap& a) { return a.Base<Number<0B1'00>>::read(); }
constexpr int suffix(const Wrap& a) { return a.Base<Number<4u>>::read(); }
constexpr int truth(const Unit& a) { return a.Base<Number<true>>::read(); }
static_assert(nested({}) + separated({}) + suffix({}) + truth({}) == 4);

template<class T> struct Box {
    static constexpr int count() { return 2; }
    constexpr int read() const { return 3; }
};
using IntBox = Box<int>;
typedef Box<double> RealBox;
using Chain = IntBox;
using Frozen = const Chain;
using Ptr = Box<int>*;
struct Derived : Box<int> {};
constexpr int stat() { return IntBox::count(); }
constexpr int direct(const IntBox& b) { return b.read(); }
constexpr int real(const RealBox& b) { return b.read(); }
constexpr int chain() { return Chain::count(); }
constexpr int onBase(const Derived& d) { return d.IntBox::read(); }
constexpr int qualified(const Chain& b) { return b.Box<int>::read(); }
constexpr int cv(Frozen& b) { return b.IntBox::read(); }
constexpr int pointer(Ptr b) { return b->IntBox::read(); }
static_assert(stat() + direct({}) + real({}) + chain() == 10);
static_assert(onBase({}) + qualified({}) + cv({}) == 9);

namespace api {
    template<class T = int> struct Box {
        static constexpr int count() { return 4; }
    };
}
using Defaulted = api::Box<>;
using Explicit = api::Box<long>;
constexpr int defaulted() { return Defaulted::count(); }
constexpr int named() { return Explicit::count(); }
static_assert(defaulted() == 4 && named() == 4);

struct A {
    constexpr int read() const { return 5; }
    static constexpr int count() { return 6; }
};
struct L : A {};
struct R : A {};
struct Twin : L, R {};
using Two = Twin;
constexpr int throughLeft(const Twin& t) { return t.L::read(); }
constexpr int throughRight(const Two& t) { return t.R::read(); }
constexpr int sharedStatic(const Two& t) { return t.count(); }
static_assert(throughLeft({}) + throughRight({}) + sharedStatic({}) == 16);
struct VL : virtual A {};
struct VR : virtual A {};
struct Shared : VL, VR {};
int virtualBase(const Shared& s) { return s.read(); }
