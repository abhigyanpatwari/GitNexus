// A nested declaration beats a namespace friend with the same name.
struct F;
struct Outer {
    class F;
    class X { friend class F; int read() const { return 1; } };
    class F { int nested(const X& x) { return x.read(); } };
};
struct Container {
    class X { friend class Inspector; int read() const { return 2; } };
};
struct Inspector { int inspect(const Container::X& x) { return x.read(); } };

// Partial ordering must compare the argument after conversion to int.
template<class T, int N> struct Pick { constexpr int read() const { return 0; } };
template<class T, int N> struct Pick<T*, N> { constexpr int read() const { return 1; } };
template<class T> struct Pick<T*, 4> { constexpr int read() const { return 2; } };
template<> struct Pick<char*, 0x4> { constexpr int read() const { return 3; } };
constexpr int binary(Pick<int*, 0b100> x) { return x.read(); }
constexpr int digits(Pick<int*, 0b1'00> x) { return x.read(); }
constexpr int plus(Pick<int*, +4> x) { return x.read(); }
constexpr int hex(Pick<int*, 0x4> x) { return x.read(); }
constexpr int suffix(Pick<int*, 4u> x) { return x.read(); }
constexpr int exact(Pick<char*, 4> x) { return x.read(); }
constexpr int other(Pick<int*, 5> x) { return x.read(); }
static_assert(binary({}) == 2 && digits({}) == 2 && plus({}) == 2);
static_assert(hex({}) == 2 && suffix({}) == 2 && exact({}) == 3 && other({}) == 1);

template<class T, auto N> struct Tag { constexpr int read() const { return 1; } };
template<> struct Tag<int*, 4> { constexpr int read() const { return 2; } };
constexpr int deduced(Tag<int*, 0b100> x) { return x.read(); }
constexpr int different(Tag<int*, 4u> x) { return x.read(); }
static_assert(deduced({}) == 2 && different({}) == 1);

template<class T> struct Size { constexpr int read() const { return 0; } };
template<class T> struct Size<T[4]> { constexpr int read() const { return 4; } };
constexpr int extent(Size<int[0b100]> x) { return x.read(); }
constexpr int changed(Size<int[5]> x) { return x.read(); }
static_assert(extent({}) == 4 && changed({}) == 0);

// An array has the cv-qualification of its elements.
template<class T> struct Parent { int read() const { return 1; } };
template<class T> struct Child : Parent<const T> {};
using Seq = int[4];
using Var = volatile int[4];
using Ptr = int*[4];
int direct(Child<int[4]>& x) { return x.Parent<const int[4]>::read(); }
int alias(Child<Seq>& x) { return x.Parent<const int[4]>::read(); }
int both(Child<Var>& x) { return x.Parent<const volatile int[4]>::read(); }
int pointer(Child<Ptr>& x) { return x.Parent<int* const[4]>::read(); }
int matrix(Child<int[4][2]>& x) { return x.Parent<const int[4][2]>::read(); }
int named(Child<int[4]>& x) { return x.Parent<const Seq>::read(); }

struct Owner { static constexpr int value = 4; using Inner = int; };
Owner obj;
struct Target { static int read() { return 4; } };
template<int> using Fixed = Target;
template<class> using Typed = Target;
int byValue() { return Fixed<decltype(obj)::value>::read(); }
int byExpr() { return Fixed<decltype(0)(4)>::read(); }
int byType() { return Typed<decltype(obj)>::read(); }
int byMemberType() { return Typed<decltype(obj)::Inner>::read(); }

// Only the second X derives from a dependent base.
namespace A {
    struct Base { int read() { return 1; } };
    template<class T> struct X : Base {
        int known() { return this->read(); }
    };
}
namespace B {
    template<class T> struct Base { int read() { return 2; } };
    template<class T> struct X : B::Base<T> {
        int dependent() { return this->read(); }
    };
}
template struct A::X<int>;
template struct B::X<int>;
