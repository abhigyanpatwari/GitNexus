// Negate at the operand width before converting to a declared parameter.
template<auto N> struct Tag { constexpr int read() const { return 0; } };
template<> struct Tag<1u> { constexpr int read() const { return 1; } };
template<> struct Tag<1> { constexpr int read() const { return 2; } };
template<> struct Tag<0xffffffffu> { constexpr int read() const { return 3; } };
constexpr int negExplicit(Tag<-0xffffffffu> v) { return v.read(); }
constexpr int negImplicit(Tag<-0xffff'ffff> v) { return v.read(); }
constexpr int negOne(Tag<-1U> v) { return v.read(); }
constexpr int stillDistinct(Tag<1> v) { return v.read(); }
static_assert(negExplicit({}) == 1 && negImplicit({}) == 1 && negOne({}) == 3 && stillDistinct({}) == 2);
struct One : Tag<-0xffffffffu> {};
int throughUnsigned(One& v) { return v.Tag<1u>::read(); }
struct All : Tag<0xffffffffu> {};
int throughMinus(All& v) { return v.Tag<-1u>::read(); }
template<long long N> struct Long { int read(); };
template<> struct Long<1> { int read(); };
int converted(Long<-0xffffffffu> v) { return v.read(); }
struct Converted : Long<-0xffffffff> {};
int convertedBase(Converted& v) { return v.Long<1>::read(); }

// Compare the same constant in a default and in an explicit argument.
template<int N> struct Inner {};
template<int N = sizeof(int)> using Sized = Inner<N>;
template<class T> struct Base { int read(); };
struct Derived : Base<Sized<>> {};
int sizedDefault(Derived& v) { return v.Base<Inner<sizeof(int)>>::read(); }
struct Other : Base<Inner<sizeof(int)>> {};
int sizedName(Other& v) { return v.Base<Sized<>>::read(); }
int sizedExplicit(Other& v) { return v.Base<Sized<sizeof(int)>>::read(); }
template<int N = sizeof(int)> using Pass = Sized<N>;
int sizedChain(Other& v) { return v.Base<Pass<>>::read(); }

// The parameter T hides this class. Each application has its own target.
struct T { static int read(); };
struct Future { static int read(); };
struct Second { static int read(); };
template<class T> using Select = T;
template<class T, int N> using Mixed = T;
using Dependent = Select<Future>;
int direct() { return Select<Future>::read(); }
int chain() { return Dependent::read(); }
int mixed() { return Mixed<Future, 1>::read(); }
int distinct() { return Select<Second>::read(); }
int again() { return Select<Future>::read(); }
using OtherName = Second;
int aliasParam() { return Select<OtherName>::read(); }
template<class A, class B> using Right = B;
int second() { return Right<Future, Second>::read(); }

// Static and object calls must agree on the primary, partial or explicit specialization.
template<class T> struct Box { static int read(); };
template<> struct Box<int> { static int read(); };
template<class T> struct Box<T*> { static int read(); };
template<class T> using View = Box<T>;
int selected() { return View<int>::read(); }
int partial() { return View<int*>::read(); }
int primary() { return View<long>::read(); }
using Concrete = View<int>;
int concrete() { return Concrete::read(); }
int object(View<int>& v) { return v.read(); }
int partialObject(View<double*>& v) { return v.read(); }
int ordinary(View<char>& v) { return v.read(); }
template<class T> using Reverse = Box<T*>;
int compound() { return Reverse<int>::read(); }
template<class U> using Direct = Box<int>;
int directFixed() { return Direct<int>::read(); }

template<class T = Future> using Default = Select<T>;
int omitted() { return Default<>::read(); }
template<class T> using Relay = View<T>;
int forwarded() { return Relay<int>::read(); }
int pointed() { return Relay<int*>::read(); }
template<class T> using ConstBox = Box<const T*>;
int pointedCV() { return ConstBox<Second>::read(); }
struct DerivedBox : Box<int> {};
int throughView(DerivedBox& v) { return v.View<int>::read(); }
struct DoubleBox : Box<int>, Box<long> {};
int throughLong(DoubleBox& v) { return v.View<long>::read(); }
using Bound = View<long>;
int throughBound(DoubleBox& v) { return v.Bound::read(); }
using Third = Dependent;
int deep() { return Third::read(); }
using Selected = Select<Future>;
int selectedObject(Selected& v) { return v.read(); }
namespace lib {
struct Future { static int read(); };
using Pick = Select<Future>;
}
int scoped() { return lib::Pick::read(); }
int qualified() { return Select<lib::Future>::read(); }
template<class T> struct Later { static int read(); };
template<class T> using LateView = Later<T>;
using Before = LateView<int>;
template<> struct Later<int> { static int read(); };
int afterSpecialization() { return Before::read(); }
template<unsigned int N> using Choose = Tag<N>;
int throughValue(Choose<-0xffffffffu>& v) { return v.read(); }
template<class T, class U = T> using Echo = U;
int echo() { return Echo<Future>::read(); }
template<class T> struct Array { int read(); };
struct Row : Array<int[-0xffffffffu]> {};
int unaryBound(Row& v) { return v.Array<int[1]>::read(); }

// Forwarding to template<auto> preserves the declared parameter's type.
template<> struct Tag<1L> { int read(); };
template<> struct Tag<1UL> { int read(); };
template<> struct Tag<1LL> { int read(); };
template<> struct Tag<1ULL> { int read(); };
template<> struct Tag<true> { int read(); };
template<> struct Tag<'\1'> { int read(); };
template<long N> using AsLong = Tag<N>;
template<long unsigned int N> using AsULong = Tag<N>;
template<signed long long N> using AsWide = Tag<N>;
template<unsigned long long N> using AsUWide = Tag<N>;
template<bool Flag> using AsBool = Tag<Flag>;
template<char Ch> using AsChar = Tag<Ch>;
int throughLongValue(AsLong<1>& v) { return v.read(); }
int throughULong(AsULong<1>& v) { return v.read(); }
int throughWide(AsWide<1>& v) { return v.read(); }
int throughUWide(AsUWide<1>& v) { return v.read(); }
int throughBool(AsBool<1>& v) { return v.read(); }
int throughChar(AsChar<1>& v) { return v.read(); }
int negWide(Tag<-0xffff'ffff'ffff'ffffULL> v) { return v.read(); }
int implicitWide(Tag<-1ULL> v) { return v.read(); }

// Address means Box<int*>. The same object also has a Box<int> subobject.
using Address = Reverse<int>;
using AddressAlias = Address;
struct Multiple : Box<int>, Box<int*> {};
int transformed(Multiple& v) { return v.Address::read(); }
int transformedChain(Multiple& v) { return v.AddressAlias::read(); }
int transformedDirect(Multiple& v) { return v.Reverse<int>::read(); }
struct Single : Box<int*> {};
int single(Single& v) { return v.Address::read(); }
struct OtherItem { static int read(); };
template<class T> using Ignore = OtherItem;
int ignored() { return Ignore<int>::read(); }
int checked(View<int>& v) { return v.read(); }

// The receiver alias also determines which base subobject exists.
template<class X> struct Carrier : Base<X> {};
template<class T> using Transform = Carrier<T*>;
using Fixed = Transform<int>;
template<class T> using Rebind = Transform<T>;
template<class A, class B> using FromSecond = Carrier<B>;
int adjustedReceiver(Transform<int>& v) { return v.Base<int*>::read(); }
int fixedReceiver(Fixed& v) { return v.Base<int*>::read(); }
int chainedReceiver(Rebind<int>& v) { return v.Base<int*>::read(); }
int secondReceiver(FromSecond<int, long>& v) { return v.Base<long>::read(); }
