// Apply each conversion before a later default reads the parameter.
template<unsigned N, auto M = N> struct Count { int read(); };
struct Implicit : Count<1> {};
int fromDefault(Implicit& v) { return v.Count<1, 1u>::read(); }
struct Explicit : Count<2, 2u> {};
int toDefault(Explicit& v) { return v.Count<2>::read(); }
struct Introduced : Count<3> { using Count<3, 3u>::read; };
int usingDefault(Introduced& v) { return v.read(); }
template<int A, unsigned B = A, auto C = B> struct Series { int read(); };
struct Chain : Series<4> {};
int chained(Chain& v) { return v.Series<4, 4u, 4u>::read(); }
struct Given : Series<4, 4, 4u> {};
int explicitChain(Given& v) { return v.Series<4>::read(); }
template<bool Flag, auto Saved = Flag> struct Gate { int read(); };
struct Open : Gate<1> {};
int boolean(Open& v) { return v.Gate<true, true>::read(); }
template<char C, auto Saved = C> struct Mark { int read(); };
struct Marked : Mark<65> {};
int character(Marked& v) { return v.Mark<'\x41', '\x41'>::read(); }
struct Letter : Mark<'A'> {};
int spelled(Letter& v) { return v.Mark<'A', 'A'>::read(); }
template<long N, auto M = N> struct Offset { int read(); };
struct Negative : Offset<-7> {};
int negative(Negative& v) { return v.Offset<-7, -7L>::read(); }
template<unsigned N, auto M = N> struct Range { int read(); };
template<> struct Range<1, 1u> { int read(); };
int specialized(Range<1>& v) { return v.read(); }
struct WithRange : Range<1> {};
int specializedBase(WithRange& v) { return v.Range<1, 1u>::read(); }
template<unsigned A = 4, auto B = A> struct Preset { int read(); };
template<> struct Preset<4, 4u> { int read(); };
struct Empty : Preset<> {};
int allDefault(Empty& v) { return v.Preset<4, 4u>::read(); }
int allDirect(Preset<>& v) { return v.read(); }
template<unsigned A, auto B = A> using Alias = Preset<A,B>;
int defaultAlias(Alias<4> v) { return v.read(); }
int specializedAlias(Alias<4, 4> v) { return v.read(); }

// [lex.icon] These pairs select the same type on LP64 and LLP64.
template<auto N> struct Number { int read(); };
template<> struct Number<2147483648L> { int read(); };
template<> struct Number<4294967296L> { int read(); };
template<> struct Number<-2147483648L> { int read(); };
template<> struct Number<9223372036854775807L> { int read(); };
int decimal(Number<2147483648>& v) { return v.read(); }
int negativeWide(Number<-2147483648>& v) { return v.read(); }
int grouped(Number<2'147'483'648>& v) { return v.read(); }
int highest(Number<9223372036854775807>& v) { return v.read(); }
int hexWide(Number<0x1'0000'0000>& v) { return v.read(); }
int hexLong(Number<0x1'0000'0000L>& v) { return v.read(); }
int octalWide(Number<040000000000>& v) { return v.read(); }
int hexUnsigned(Number<0x80000000>& v) { return v.read(); }
int separateUnsigned(Number<2147483648u>& v) { return v.read(); }
struct Large : Number<2147483648> {};
int positiveBase(Large& v) { return v.Number<2147483648L>::read(); }
struct High : Number<2147483648L> {};
int reverseBase(High& v) { return v.Number<2147483648>::read(); }
using Selected = Number<2147483648>;
int byName(Selected& v) { return v.read(); }
template<auto X> struct Tag { int read(); };
template<> struct Tag<4294967295L> { int read(); };
template<> struct Tag<0x80000000u> { int read(); };
template<> struct Tag<0xffffffffu> { int read(); };
int last32(Tag<4294967295>& v) { return v.read(); }
int firstUnsigned(Tag<0x80000000>& v) { return v.read(); }
int lastUnsigned(Tag<0xffff'ffff>& v) { return v.read(); }

// A named reference and a dereferenced pointer are lvalues.
struct Widget { int read() &; int read() const &; int read() &&; };
template<class T> using Ref = T&;
template<class T> using Rvalue = T&&;
template<class T> using Ptr = T*;
template<class T> using CRef = const T&;
template<class T> using CPtr = const T*;
int ref(Ref<Widget> v) { return v.read(); }
int ptr(Ptr<Widget> v) { return v->read(); }
int rvalue(Rvalue<Widget> v) { return v.read(); }
int constRef(CRef<Widget> v) { return v.read(); }
int constPtr(CPtr<Widget> v) { return v->read(); }
int constParam(Ref<const Widget> v) { return v.read(); }
int constTarget(Ptr<const Widget> v) { return v->read(); }
int constPointer(const Ptr<Widget> v) { return v->read(); }
template<class T> using Link = Ptr<T>;
template<class T> using View = Ref<T>;
int linked(Link<Widget> v) { return v->read(); }
int viewed(View<Widget> v) { return v.read(); }
using FixedPtr = Ptr<Widget>;
using FixedRef = Ref<Widget>;
int fixedPointer(FixedPtr v) { return v->read(); }
int fixedReference(FixedRef v) { return v.read(); }
template<class T> struct Box { int read(); };
template<> struct Box<int> { int read(); };
template<class T> using BoxPtr = Box<T>*;
template<class T> using BoxRef = Box<T>&;
int primary(BoxPtr<char> v) { return v->read(); }
int indirection(BoxPtr<int> v) { return v->read(); }
int reference(BoxRef<int> v) { return v.read(); }
int nested(Ptr<Box<int>> v) { return v->read(); }
int nestedRef(Ref<Box<int>> v) { return v.read(); }

// [dcl.ref] Reference collapsing and member access through an alias.
template<class T> using Identity = T;
template<class T> using PtrRef = T*&;
template<class T> using ConstPointer = T* const;
template<class T> using Delegate = Identity<T*>;
template<class T> using VolatilePointer = volatile T*;
struct Item { int read() &; int read() const &; int read() volatile &; int read() &&; };
int pointerRef(PtrRef<Item> v) { return v->read(); }
int refPtr(Ref<Ptr<Item>> v) { return v->read(); }
int pointerCV(ConstPointer<Item> v) { return v->read(); }
int linkedPointer(Delegate<Item> v) { return v->read(); }
int refCV(CRef<Ref<Item>> v) { return v.read(); }
int collapsed(Rvalue<Ref<Item>> v) { return v.read(); }
int collapsedRv(Ref<Rvalue<Item>> v) { return v.read(); }
int volatileTarget(VolatilePointer<Item> v) { return v->read(); }
int pointerToConst(Ptr<const Item>& v) { return v->read(); }
int namedPtr(Ptr<Item>&& v) { return v->read(); }
struct Holder { Ref<Item> obj; Ptr<Item> ptr; };
int field(Holder& v) { return v.obj.read(); }
int arrow(Holder& v) { return v.ptr->read(); }

// The base argument list belongs to the terminal template name.
template<class T> struct Outer {
  template<class U> struct Base { int read(); };
};
struct Leaf : Outer<int>::Base<float> {};
int shortName(Leaf& v) { return v.Base<float>::read(); }
int fullName(Leaf& v) { return v.Outer<int>::Base<float>::read(); }
struct Import : Outer<int>::Base<float> { using Outer<int>::Base<float>::read; };
int viaUsing(Import& v) { return v.read(); }
struct Deep : Outer<Box<int>>::Base<Box<float>> {};
int innerArgument(Deep& v) { return v.Base<Box<float>>::read(); }
int outerArgument(Deep& v) { return v.Outer<Box<int>>::Base<Box<float>>::read(); }
using Arg = int;
struct Named : Outer<Arg>::Base<float> {};
int equivalent(Named& v) { return v.Outer<int>::Base<float>::read(); }
struct Derived : Named {};
int ancestor(Derived& v) { return v.Outer<int>::Base<float>::read(); }
struct Pair : Outer<int>::Base<float>, Outer<char>::Base<float> {};
int bothFirst(Pair& v) { return v.Outer<int>::Base<float>::read(); }
int bothSecond(Pair& v) { return v.Outer<char>::Base<float>::read(); }
struct Mixed : Outer<int>::Base<float>, Outer<char>::Base<double> {};
int qualifiedMixed(Mixed& v) { return v.Outer<int>::Base<float>::read(); }
struct Same : Outer<int>::Base<float>, Outer<int>::Base<double> {};
int sibling(Same& v) { return v.Outer<int>::Base<float>::read(); }

namespace ns {
struct X {};
template<class T> struct Outside {
  template<class U> struct B { int read(); };
};
}
struct Qualified : ns::Outside<ns::X>::B<int> {};
int qualified(Qualified& v) { return v.ns::Outside<ns::X>::B<int>::read(); }
int shortQualified(Qualified& v) { return v.B<int>::read(); }
struct BroughtIn : ns::Outside<ns::X>::B<int> { using ns::Outside<ns::X>::B<int>::read; };
int introduced(BroughtIn& v) { return v.read(); }
template<char C> struct Literal { template<class T> struct Digit { int read(); }; };
struct Punctuation : Literal<'<'>::Digit<int> {};
struct Punctuation2 : Literal<'>'>::Digit<int> {};
int quote(Punctuation& v) { return v.Literal<'<'>::Digit<int>::read(); }
int quoteMore(Punctuation2& v) { return v.Literal<'>'>::Digit<int>::read(); }

// [dcl.type.elab] Unqualified friend lookup stops at the nearest namespace.
namespace A {
struct F;
namespace B {
class Host { friend class F; int read(); };
struct F { int accepted(Host& h) { return h.read(); } };
}
}
