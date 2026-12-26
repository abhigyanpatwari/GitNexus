// [lex.icon] A non-decimal z literal can have the unsigned size type.
// [expr.unary.op] Unary minus is evaluated before conversion to Count's type.
template<unsigned long long N> struct Count { void read() {} };
template<> struct Count<1ULL> { void read() {} };
struct Max : Count<-0xffffffffffffffffz> {};
void fromMax(Max& d) { d.Count<1ull>::read(); }
struct One : Count<1ull> {};
void asHex(One& d) { d.Count<-0xffffffffffffffffz>::read(); }
void asUpper(One& d) { d.Count<-0XFFFF'FFFF'FFFF'FFFFZ>::read(); }
void asOctal(One& d) { d.Count<-01777777777777777777777Z>::read(); }
void asZU(One& d) { d.Count<-0xffffffffffffffffZU>::read(); }
void asUZ(One& d) { d.Count<-0xffffffffffffffffuz>::read(); }
void asDecimal(One& d) { d.Count<-18446744073709551615uz>::read(); }
void direct(Count<-0xffffffffffffffffz>& d) { d.read(); }
template<auto N> struct Deduced { void read() {} };
template<> struct Deduced<1uz> { void read() {} };
struct AutoMax : Deduced<-0xffffffffffffffffuz> {};
void inferred(AutoMax& d) { d.Deduced<1uz>::read(); }
void inferredDirect(Deduced<-0xffffffffffffffffuz>& d) { d.read(); }
struct Limit : Count<0x8000000000000000ull> {};
void boundary(Limit& d) { d.Count<-0x8000000000000000uz>::read(); }
struct Signed : Deduced<-9223372036854775807z> {};
void stillSigned(Signed& d) { d.Deduced<-0x7fffffffffffffffz>::read(); }
struct Difference : Count<2> {};
void notMax(Difference& d) { d.Count<-0xfffffffffffffffez>::read(); }
