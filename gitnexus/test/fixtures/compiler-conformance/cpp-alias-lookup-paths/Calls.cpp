namespace a::b { void process() {} }
namespace x = a::b;
void aliased() { x::process(); }
void direct() { a::b::process(); }

template<class T> struct Plain { void read() {} };
using Concrete = Plain<int>;
struct Single : Concrete {};
struct Direct : Plain<int> {};
void fromAlias(Single& d) { d.read(); }
void fromDirect(Direct& d) { d.read(); }
void fromObject(Concrete& d) { d.read(); }

namespace lib {
struct S { void m() {} };
S make() { return {}; }
}
namespace handle = lib;
void chained() { handle::make().m(); }
void inferred() { auto x = handle::make(); x.m(); }
void declared() { lib::S x; x.m(); }
