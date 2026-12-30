// [lex.icon], [expr.unary.op] Negation uses the literal's unsigned type.
template<unsigned long long N> struct Count { int read(); };
template<> struct Count<18446744069414584320ull> { int read(); };
template<> struct Count<1ull> { int read(); };
template<> struct Count<0ull> { int read(); };
int decimal(Count<-4294967296u>& v) { return v.read(); }
int hex(Count<-0x1'0000'0000U>& v) { return v.read(); }
int octal(Count<-040000000000u>& v) { return v.read(); }
int largeLong(Count<-4294967296ul>& v) { return v.read(); }
int smaller(Count<-4294967295u>& v) { return v.read(); }
int upper(Count<-18446744073709551615u>& v) { return v.read(); }
int primary(Count<-4294967297u>& v) { return v.read(); }
struct Wide : Count<-4294967296u> {};
int direct(Wide& v) { return v.Count<18446744069414584320ull>::read(); }
struct Reverse : Count<18446744069414584320ull> {};
int reverse(Reverse& v) { return v.Count<-4294967296u>::read(); }
template<unsigned long long N> using Slot = Count<N>;
int forwarded(Slot<-4294967296u> v) { return v.read(); }
int viaAlias(Wide& v) { return v.Slot<18446744069414584320ull>::read(); }
template<auto N> using Relay = Count<N>;
int relay(Relay<-4294967296u> v) { return v.read(); }
int relaySmall(Relay<-18446744073709551615u> v) { return v.read(); }
template<auto N> struct Auto { int read(); };
template<> struct Auto<1u> { int read(); };
template<> struct Auto<18446744069414584320u> { int read(); };
int keepsType(Auto<-18446744073709551615u>& v) { return v.read(); }
int wrappedAuto(Auto<-4294967296u>& v) { return v.read(); }

// [temp.spec.partial] Substitution through an alias keeps the parameter kind.
template<int N> struct Value {};
template<int N> using Alias = Value<N>;
template<class T> struct Base { int read(); };
template<int N> struct Base<Alias<N>> { int read(); };
struct Tagged : Base<Value<1>> {};
int byBase(Tagged& v) { return v.Base<Value<1>>::read(); }
int byPattern(Tagged& v) { return v.Base<Alias<1>>::read(); }
int byInstance(Base<Value<1>>& v) { return v.read(); }
using Selected = Base<Value<1>>;
int byAlias(Selected& v) { return v.read(); }
int qualified(Tagged& v) { return v.Selected::read(); }
using Fallback = Base<int>;
int fallback(Fallback& v) { return v.read(); }
template<class T> using Applied = Base<T>;
int chained(Applied<Alias<2>> v) { return v.read(); }
template<int N> using Rebound = Base<Alias<N>>;
int rebound(Rebound<3> v) { return v.read(); }

template<class T, unsigned N> struct Pair {};
template<unsigned N, class T> using Flip = Pair<T, N>;
template<class T> struct Family { int read(); };
template<unsigned N, class T> struct Family<Flip<N, T>> { int read(); };
using Mixed = Family<Pair<int, 2>>;
int mixed(Mixed& v) { return v.read(); }
struct Child : Family<Pair<int, 2>> {};
int mixedBase(Child& v) { return v.Mixed::read(); }
template<auto N> struct Item {};
template<auto N> using Any = Item<N>;
template<class> struct Result { int read(); };
template<auto N> struct Result<Any<N>> { int read(); };
using Deduced = Result<Item<1u>>;
int deduced(Deduced& v) { return v.read(); }
template<int N> using Again = Alias<N>;
template<class T> struct Nested { int read(); };
template<int N> struct Nested<Again<N>> { int read(); };
using Twice = Nested<Value<2>>;
int chainedPattern(Twice& v) { return v.read(); }


int directAlias(Base<Alias<4>>& v) { return v.read(); }
int directMixed(Family<Pair<int, 2>>& v) { return v.read(); }
int directFlip(Family<Flip<5, int>>& v) { return v.read(); }
int directDeduced(Result<Item<1u>>& v) { return v.read(); }
int directChained(Nested<Value<2>>& v) { return v.read(); }
int other(Base<double>& v) { return v.read(); }

template<> struct Base<Value<9>> { int read(); };
int exact(Base<Alias<9>>& v) { return v.read(); }
using Nine = Base<Alias<9>>;
int aliasedExact(Nine& v) { return v.read(); }
int post(Base<Value<10>>& v) { return v.read(); }

template<class T> struct Pick { int read(); };
template<int N> struct Pick<Value<N>> { int read(); };
int argument(Pick<Alias<0>>& v) { return v.read(); }
int argumentChain(Pick<Again<12>>& v) { return v.read(); }

namespace left {
template<int N> using Bind = Value<N>;
template<class T> struct Select { int read(); };
template<int N> struct Select<Bind<N>> { int read(); };
}
namespace right {
template<int N> struct Dummy {};
template<int N> using Bind = Dummy<N>;
int selectsLeft(left::Select<Value<1>>& v) { return v.read(); }
int selectsPrimary(left::Select<Bind<1>>& v) { return v.read(); }
}

int longAuto(Auto<-4294967296ul>& v) { return v.read(); }
int upperLimit(Auto<-18446744073709551615ul>& v) { return v.read(); }
int positiveWidth(Auto<18446744069414584320ul>& v) { return v.read(); }
using Promoted = Auto<-4294967296u>;
int wideAlias(Promoted& v) { return v.read(); }
struct PromotedBase : Auto<-4294967296u> {};
int wideBase(PromotedBase& v) { return v.Auto<18446744069414584320ul>::read(); }
template<auto N> using WideAlias = Auto<N>;
int autoRelay(WideAlias<-18446744073709551615u> v) { return v.read(); }

// [lex.icon] The non-decimal candidate list also includes unsigned types.
int noSuffix(Count<-0xffffffffffffffff>& v) { return v.read(); }
int longHex(Count<-0xffffffffffffffffL>& v) { return v.read(); }
int promotedHex(Auto<-0x1'0000'0000u>& v) { return v.read(); }
int positiveHex(Auto<0xffffffff00000000>& v) { return v.read(); }
int positiveLongHex(Auto<0xffffffff00000000L>& v) { return v.read(); }
int wrapsToOne(Auto<-0xffffffffffffffff>& v) { return v.read(); }
