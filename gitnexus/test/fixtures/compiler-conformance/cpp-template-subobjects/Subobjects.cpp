template<class T> struct Base {
    constexpr int read() const { return 1; }
    static constexpr int count() { return 2; }
};
template<class T> struct Middle : Base<T> {};
struct L : Middle<int> {};
struct R : Middle<float> {};
struct D : L, R {};
constexpr int throughLeft(const D& d) { return d.Base<int>::read(); }
constexpr int throughRight(const D& d) { return d.Base<float>::read(); }
constexpr int staticRight(const D& d) { return d.Base<float>::count(); }
struct Pair : Base<int>, Base<float> {};
constexpr int directLeft(const Pair& p) { return p.Base<int>::read(); }
constexpr int directRight(const Pair& p) { return p.Base<float>::read(); }
static_assert(throughLeft({}) == 1 && throughRight({}) == 1 && staticRight({}) == 2);
static_assert(directLeft({}) == 1 && directRight({}) == 1);

struct V1 : virtual Base<int> {};
struct V2 : virtual Base<int> {};
struct Shared : V1, V2 {};
int oneVirtual(const Shared& v) { return v.Base<int>::read(); }
struct V3 : virtual Base<float> {};
struct Unique : V1, V3 {};
int distinctVirtual(const Unique& v) { return v.Base<float>::read(); }
struct Public : Base<int> {};
struct Hidden : private Base<float> {};
struct Allowed : Public, Hidden {};
constexpr int accessible(const Allowed& a) { return a.Base<int>::read(); }
static_assert(accessible({}) == 1);

using P = int*;
typedef const int* CP;
template<class T> struct Group {};
using Nested = Group<P>;
struct Ptr : Base<P> {};
struct Rev : Base<int*> {};
struct Complex : Base<Nested> {};
struct ConstPtr : Base<CP> {};
struct Fixed : Base<const P> {};
constexpr int pointer(const Ptr& p) { return p.Base<int*>::read(); }
constexpr int reverse(const Rev& p) { return p.Base<P>::read(); }
constexpr int wrapper(const Complex& p) { return p.Base<Group<int*>>::read(); }
constexpr int constant(const ConstPtr& p) { return p.Base<const int*>::read(); }
constexpr int fixed(const Fixed& p) { return p.Base<int* const>::read(); }
static_assert(pointer({}) == 1 && reverse({}) == 1 && wrapper({}) == 1);
static_assert(constant({}) == 1 && fixed({}) == 1);

template<class T> struct Ref : Base<const T> {};
int ignoredConst(Ref<int&>& p) { return p.Base<int&>::read(); }
using RR = int&&;
struct Reference : Base<RR> {};
constexpr int reference(const Reference& r) { return r.Base<int&&>::read(); }
static_assert(reference({}) == 1);

namespace api { struct Thing {}; using Pointer = Thing*; }
struct Thing {};
struct Foreign : Base<api::Pointer> {};
int qualified(const Foreign& p) { return p.Base<api::Thing*>::read(); }
