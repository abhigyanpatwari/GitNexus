struct Target {
    static constexpr int run() { return 1; }
    constexpr int read() const { return 2; }
};

namespace lib {
struct Target {
    static constexpr int run() { return 3; }
    constexpr int read() const { return 4; }
};
template<int> using Scoped = Target;
}

template<int N> using Fixed = Target;
template<class, bool Flag> using Mixed = lib::Target;
template<auto> using Deduced = Target;
template<int N = 4> using Defaulted = lib::Target;
template<int, class = void> using Partial = ::Target;

constexpr int direct() { return Fixed<1>::run(); }
constexpr int qualified() { return ::lib :: Scoped < 7 >::run(); }
constexpr int shift() { return Fixed<(1 << 2)>::run(); }
constexpr int ungrouped() { return Fixed<1 << 2>::run(); }
constexpr int compact(Deduced<1<<2> v) { return v.read(); }
constexpr int comparison() { return Fixed<(3 > 1)>::run(); }
constexpr int less() { return Fixed<1 < 2>::run(); }
constexpr int byReference(const Fixed<-1>& v) { return v.read(); }
constexpr int mixed() { return Mixed<int, true>::run(); }
constexpr int byValue(Mixed <char, false> v) { return v.read(); }
constexpr int unnamed() { return Deduced<7>::run(); }
constexpr int omitted() { return Defaulted<>::run(); }
constexpr int commented() { return Defaulted< /* default */ >::run(); }
constexpr int supplied() { return Defaulted<9>::run(); }
constexpr int partial() { return Partial<5>::run(); }

static_assert(direct() == 1);
static_assert(qualified() == 3);
static_assert(shift() == 1);
static_assert(ungrouped() == 1);
static_assert(compact({}) == 2);
static_assert(comparison() == 1);
static_assert(less() == 1);
static_assert(byReference({}) == 2);
static_assert(mixed() == 3);
static_assert(byValue({}) == 4);
static_assert(unnamed() == 1);
static_assert(omitted() == 3);
static_assert(commented() == 3);
static_assert(supplied() == 3);
static_assert(partial() == 1);

using Chosen = Fixed<1>;
using Selected = lib::Scoped<2>;
using Nested = Selected;
typedef Fixed<1 << 2> Shifted;
using Short = Defaulted<>;
template<int N> using Forward = Fixed<N>;
using ViaForward = Forward<1>;

constexpr int chained() { return Chosen::run(); }
constexpr int instance(Chosen v) { return v.read(); }
constexpr int scoped() { return Selected::run(); }
constexpr int nested(Nested& v) { return v.read(); }
constexpr int shifted() { return Shifted::run(); }
constexpr int shortened() { return Short::run(); }
constexpr int forwarded() { return ViaForward::run(); }

static_assert(chained() == 1);
static_assert(instance({}) == 2);
static_assert(scoped() == 3);
static_assert(shifted() == 1);
static_assert(shortened() == 3);
static_assert(forwarded() == 1);

extern Fixed<1>& ref;
Fixed<1>* ptr;
int readRef() { return ref.read(); }
int readPtr() { return ptr->read(); }
int readLocal() {
    const Fixed<1>* local = ptr;
    return local->read();
}

template<class T = int> struct Base {
    constexpr int read() const { return 5; }
};
struct Derived : Base<int> {
    constexpr int read() const { return 6; }
};
struct Further : Derived {};
struct DefaultBase : Base<> {};
using Object = Derived;
constexpr int directBase(const Derived& d) { return d.Base<int>::read(); }
constexpr int throughObject(const Object& d) { return d.Base<int>::read(); }
constexpr int throughAncestor(const Further& d) { return d.Base<int>::read(); }
constexpr int sameObject(const Base<int>& b) { return b.Base<int>::read(); }
constexpr int defaultBase(const DefaultBase& d) { return d.Base<>::read(); }
static_assert(directBase({}) == 5 && throughObject({}) == 5);
static_assert(throughAncestor({}) == 5 && sameObject({}) == 5);
static_assert(defaultBase({}) == 5);

namespace backend {
template<class T> struct Source { constexpr int read() const { return 7; } };
}
struct Stream : backend::Source<long> {};
constexpr int injectedBase(const Stream& s) { return s.Source<long>::read(); }
constexpr int qualifiedBase(const Stream& s) { return s.backend::Source<long>::read(); }
static_assert(injectedBase({}) == 7 && qualifiedBase({}) == 7);

template<char C> struct Symbol {
    constexpr int read() const { return C; }
};
struct Letter : Symbol<'x'> {
    constexpr int read() const { return 0; }
};
using Glyph = Letter;
constexpr int literalBase(const Glyph& g) { return g.Symbol< 'x' >::read(); }
constexpr int literalSelf(const Symbol<'x'>& s) { return s.Symbol< /* marker */ 'x' >::read(); }
static_assert(literalBase({}) == 'x' && literalSelf({}) == 'x');

template<int N> struct Sized {
    constexpr int read() const { return N; }
};
struct Message : Sized<sizeof("a :: b")> {};
constexpr int literalSize(const Message& m) { return m.Sized< sizeof("a :: b") >::read(); }
static_assert(literalSize({}) == 7);
