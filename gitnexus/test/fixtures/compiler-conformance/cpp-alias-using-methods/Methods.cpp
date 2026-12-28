struct A { constexpr int run(int) const { return 1; } };
struct B : A {};
struct C : B {};
struct D : C {
    using B::run;
    constexpr int run(double) const { return 2; }
};
struct E : D {};
struct F : D {
    using D::run;
    constexpr int run(char) const { return 3; }
};
struct G : C {
    using B::run;
    constexpr int run(int) const { return 4; }
};
using Alias = D;

constexpr int integer(D d) { return d.run(1); }
constexpr int floating(D d) { return d.run(1.2); }
constexpr int inherited(E e) { return e.run(1); }
constexpr int reexport(F f) { return f.run(1); }
constexpr int character(F f) { return f.run('x'); }
constexpr int hidden(G g) { return g.run(1); }
constexpr int indirect(Alias d) { return d.run(2); }

static_assert(integer({}) == 1 && floating({}) == 2 && inherited({}) == 1);
static_assert(reexport({}) == 1 && character({}) == 3 && hidden({}) == 4 && indirect({}) == 1);
