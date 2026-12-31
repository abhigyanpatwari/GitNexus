// [lex.icon] In these non-decimal forms, long long is too small.
template<auto N> struct Count { int read(); };
template<> struct Count<0x8000000000000000LL> { int read(); };
template<> struct Count<18446744073709551615ULL> { int read(); };
int hexLimit(Count<9223372036854775808ull> v) { return v.read(); }
int negatedLimit(Count<-0x8000'0000'0000'0000ll> v) { return v.read(); }
int octalMax(Count<01777777777777777777777LL> v) { return v.read(); }
int signedLimit(Count<0x7fff'ffff'ffff'ffffLL> v) { return v.read(); }
struct High : Count<0x8000'0000'0000'0000LL> {};
int highQualified(High& v) { return v.Count<9223372036854775808ull>::read(); }
struct Maximum : Count<18446744073709551615ull> {};
int maxQualified(Maximum& v) { return v.Count<0xffffffffffffffffll>::read(); }
template<unsigned long long N> struct Number { int read(); };
struct Wrapped : Number<-0xffffffffffffffffLL> {};
int negatedMax(Wrapped& v) { return v.Number<1>::read(); }

// A converted non-type argument keeps its type when forwarded to auto.
template<auto N> struct Tag { int read(); };
template<> struct Tag<1> { int read(); };
template<> struct Tag<1u> { int read(); };
template<> struct Tag<-1> { int read(); };
template<short N> using Small = Tag<N>;
template<short signed int N> using Signed = Tag<N>;
template<unsigned short N> using Unsigned = Tag<N>;
template<short unsigned int N> using Positive = Tag<N>;
template<int N> using Widen = Tag<N>;
template<short N> using Promote = Widen<N>;
int small(Small<1> v) { return v.read(); }
int smallNegative(Signed<-1> v) { return v.read(); }
int smallUnsigned(Unsigned<1u> v) { return v.read(); }
int positive(Positive<1> v) { return v.read(); }
int promoted(Promote<1> v) { return v.read(); }
template<signed char N> using Byte = Tag<N>;
template<unsigned char N> using Octet = Tag<N>;
int tiny(Byte<1> v) { return v.read(); }
int octet(Octet<1u> v) { return v.read(); }

// A token separator in a fundamental type does not change its size.
template<int N> struct Size {};
template<int N = sizeof(long  long)> using Default = Size<N>;
template<class T> struct Holder { int read(); };
struct Sized : Holder<Default<>> {};
int spacing(Sized& v) { return v.Holder<Size<sizeof(long long)>>::read(); }
int explicitSize(Sized& v) { return v.Holder<Default<sizeof(long    long)>>::read(); }
int signedSize(Sized& v) { return v.Holder<Size<sizeof(signed long long int)>>::read(); }
struct SizedOther : Holder<Size<sizeof(unsigned int)>> {};
int unsignedSize(SizedOther& v) { return v.Holder<Size<sizeof(unsigned)>>::read(); }

// An introduced method belongs to a particular base subobject.
template<class T> struct Source { int read(); };
struct Choice : Source<int>, Source<float> { using Source<int>::read; };
int chosen(Choice& v) { return v.read(); }
struct Other : Source<int>, Source<float> { using Source<float>::read; };
int reverse(Other& v) { return v.read(); }
struct Leaf : Other {};
int inherited(Leaf& v) { return v.read(); }
struct Via : Source<int> {};
struct Far : Source<double>, Via { using Source<int>::read; };
int indirect(Far& v) { return v.read(); }
struct V1 : virtual Source<int> {};
struct V2 : virtual Source<int> {};
struct Both : V1, Source<char>, V2 { using Source<int>::read; };
int virtualChoice(Both& v) { return v.read(); }
struct Restricted : private Source<int>, Source<double> { using Source<int>::read; };
int publicChoice(Restricted& v) { return v.read(); }
using Key = int;
struct Named : Source<Key>, Source<char> { using Source<int>::read; };
int aliased(Named& v) { return v.read(); }
template<class T> struct Adapter : Source<T>, Source<char> { using Source<T>::read; };
int instantiated(Adapter<int>& v) { return v.read(); }

// Importing the template makes this dependent base unambiguous.
namespace A { template<class> struct Base { int read(); }; }
namespace B::inner { template<class> struct Base { int read(); }; }
using A::Base;
template<class T> struct Derived : Base<T> {};
int imported(Derived<int>& v) { return v.read(); }
namespace C {
  using B::inner::Base;
  template<class T> struct Inner : Base<T> {};
  int deep(Inner<int>& v) { return v.read(); }
}

// Select the declaration in the nominated specialization.
template<class T> struct Specialized { int read(); };
template<> struct Specialized<int> { int read(); };
struct Specific : Specialized<int>, Specialized<float> { using Specialized<int>::read; };
int explicitSpecialization(Specific& v) { return v.read(); }
struct Generic : Specialized<int>, Specialized<float> { using Specialized<float>::read; };
int primarySpecialization(Generic& v) { return v.read(); }
struct Forwarded : Adapter<int> {};
int forwarded(Forwarded& v) { return v.read(); }
struct WithAlias : Source<int>, Source<char> { using Source<Key>::read; };
int aliasUsing(WithAlias& v) { return v.read(); }
struct Leaf2 : Via, Source<float> { using Via::read; };
int byIntermediate(Leaf2& v) { return v.read(); }
template<class X> struct Static { static int read(); };
struct StaticInt : Static<int>, Static<float> { using Static<int>::read; };
int staticMember(StaticInt& v) { return v.read(); }
template<short N> struct Arg { int read(); };
template<> struct Arg<1> { int read(); };
int typedShort(Arg<1u>& v) { return v.read(); }
template<short N> using Extent = Holder<int[N]>;
struct Sequence : Holder<int[3]> {};
int elements(Sequence& v) { return v.Extent<3>::read(); }
template<short N> using Indirect = Small<N>;
int chained(Indirect<1> v) { return v.read(); }
template<auto N> using Relay = Tag<N>;
template<unsigned short N> using AsIs = Relay<N>;
int autoRelay(AsIs<1> v) { return v.read(); }
template<wchar_t N> using Wide = Tag<N>;
int wide(Wide<1> v) { return v.read(); }
template<char16_t N> using UTF16 = Tag<N>;
int utf(UTF16<1> v) { return v.read(); }

template<class T> struct Selector : Specialized<T>, Specialized<char> { using Specialized<T>::read; };
int firstChoice(Selector<int>& v) { return v.read(); }
int secondChoice(Selector<float>& v) { return v.read(); }
int again(Selector<int>& v) { return v.read(); }
template<class T> struct Empty {};
template<> struct Empty<int> { int read(); };
struct Introducer : Empty<int>, Empty<float> { using Empty<int>::read; };
int onlySpecialization(Introducer& v) { return v.read(); }
template<class> struct Unnamed { int read(); };
struct BothKinds : Unnamed<float>, Unnamed<int> { using Unnamed<float>::read; };
int unnamed(BothKinds& v) { return v.read(); }
template<class T> struct Overloaded { int read(); int read(int); };
template<> struct Overloaded<int> { int read(int); };
struct Mixed : Overloaded<float>, Overloaded<int> {
  using Overloaded<int>::read;
  using Overloaded<float>::read;
};
int soleViable(Mixed& v) { return v.read(); }
