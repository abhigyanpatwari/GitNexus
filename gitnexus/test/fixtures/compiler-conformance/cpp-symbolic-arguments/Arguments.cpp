// [temp.type] Conversion of a symbolic argument changes the deduced type.
namespace Values {
template<auto N> struct Tag {};
template<int N> using A = Tag<N>;
template<class T> struct Base { void read() {} };
struct Pair : Base<A<sizeof(int)>>, Base<Tag<sizeof(int)>> {};
void converted(Pair& d) { d.Base<A<sizeof(int)>>::read(); }
void original(Pair& d) { d.Base<Tag<sizeof(int)>>::read(); }
struct Both : Base<Tag<sizeof(int)>>, Base<A<sizeof(int)>> {};
void reverse(Both& d) { d.Base<Tag<sizeof(int)>>::read(); }
template<short N> using Short = Tag<N>;
struct Triple : Base<Short<sizeof(int)>>, Base<A<sizeof(int)>>, Base<Tag<sizeof(int)>> {};
void asShort(Triple& d) { d.Base<Short<sizeof(int)>>::read(); }
void asInt(Triple& d) { d.Base<A<sizeof(int)>>::read(); }
void asSize(Triple& d) { d.Base<Tag<sizeof(int)>>::read(); }

template<auto N> using Forward = Tag<N>;
template<int N> using Convert = Forward<N>;
template<short N> using Narrow = Convert<N>;
void rebind(Pair& d) { d.Base<Narrow<sizeof(int)>>::read(); }
void preserve(Pair& d) { d.Base<Forward<sizeof(int)>>::read(); }
template<int N, auto M = N> using Dflt = Tag<M>;
void convertedDefault(Pair& d) { d.Base<Dflt<sizeof(int)>>::read(); }
template<int N> struct Count { void read() {} };
struct Parent : Count<sizeof(int)> {};
void sameKind(Parent& d) { d.Count<sizeof(signed int)>::read(); }
}

// Keep the deduced width even if negation yields a small result.
namespace Wide {
template<auto N> struct Base { void read() {} };
struct Huge : Base<4294967296u> {};
void positive(Huge& d) { d.Base<0x100000000UL>::read(); }
struct Small : Base<-0xffffffffffffffffu> {};
void wrapped(Small& d) { d.Base<-18446744073709551615ul>::read(); }
struct Distinct : Base<1u>, Base<-0xffffffffffffffffu> {};
void unsignedInt(Distinct& d) { d.Base<1u>::read(); }
void unsignedWide(Distinct& d) { d.Base<-18446744073709551615u>::read(); }
}
