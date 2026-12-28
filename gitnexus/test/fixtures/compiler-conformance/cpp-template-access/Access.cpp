template<auto N> struct Size { constexpr int read() const { return 0; } };
template<> struct Size<0x80000000> { constexpr int read() const { return 1; } };
template<> struct Size<65536> { constexpr int read() const { return 2; } };
constexpr int uppercase(Size<0X80000000> v) { return v.read(); }
constexpr int grouped(Size<0x8000'0000> v) { return v.read(); }
constexpr int decimal(Size<2147483648> v) { return v.read(); }
constexpr int largeOctal(Size<020000000000> v) { return v.read(); }
constexpr int explicitUnsigned(Size<2147483648u> v) { return v.read(); }
constexpr int stillSigned(Size<0x1'0000> v) { return v.read(); }
static_assert(explicitUnsigned({}) == 1 && stillSigned({}) == 2 && decimal({}) == 0);
static_assert(uppercase({}) == 1 && grouped({}) == 1 && largeOctal({}) == 1);
struct Hex : Size<0x8000'0000> {};
int sameHex(Hex& v) { return v.Size<0X80000000>::read(); }
struct Dec : Size<2147483648> {};
int decimalBase(Dec& v) { return v.Size<2147483648>::read(); }
struct Signed : Size<-0x8000'0000LL> {};
int wideSigned(Signed& v) { return v.Size<-2147483648LL>::read(); }

template<class T, class U = int> struct Select { int read(); };
template<> struct Select<int, int> { int read(); };
template<class T> struct Select<T*, int> { int read(); };
template<class T> struct Select<const T*, int> { int read(); };
using Int = int;
struct Full : Select<int> {};
struct Partial : Select<int*> {};
struct ReadOnly : Select<const int*> {};
struct Primary : Select<float> {};
int defaultFull(Full& v) { return v.Select<int>::read(); }
int writtenFull(Full& v) { return v.Select<int, int>::read(); }
int aliasFull(Full& v) { return v.Select<Int, int>::read(); }
int qualifiedPartial(Partial& v) { return v.Select<int*>::read(); }
int bestPartial(ReadOnly& v) { return v.Select<const Int*>::read(); }
int primary(Primary& v) { return v.Select<float>::read(); }

template<class> struct Base { int read(); };
using Row = int[4];
using Plane = Row[3];
struct Grid : Base<Row[3]> {};
struct Plain : Base<int[3][4]> {};
struct Cube : Base<Plane[2]> {};
struct Fixed : Base<const Row[3]> {};
int direct(Grid& v) { return v.Base<int[3][4]>::read(); }
int back(Plain& v) { return v.Base<Row[3]>::read(); }
int three(Cube& v) { return v.Base<int[2][3][4]>::read(); }
int cvArray(Fixed& v) { return v.Base<const int[3][4]>::read(); }

template<class> using I = int;
template<class T> using Keep = T;
template<class T> using Pointer = T*;
template<class T> struct Wrap {};
template<class T> using Wrapped = Wrap<T>;
template<int N> using Buffer = int[N];
template<class T = int> using Defaulted = T;
int templateFull(Full& v) { return v.Select<Keep<int>, int>::read(); }
int templatePartial(Partial& v) { return v.Select<Pointer<int>>::read(); }
template<class> struct Alone { int read(); };
template<> struct Alone<int> { int read(); };
struct Single : Alone<int> {};
struct Private : private Alone<int> { friend int permitted(Private&); };
int onlyAlias(Single& v) { return v.Alone<Int>::read(); }
int onlyTemplate(Single& v) { return v.Alone<Keep<int>>::read(); }
int permitted(Private& v) { return v.Alone<int>::read(); }
struct Ignore : Base<I<float>> {};
struct Retain : Base<Keep<int>> {};
struct Indirect : Base<Pointer<const int>> {};
struct Holder : Base<Wrapped<int>> {};
struct Sized : Base<Buffer<4>> {};
struct Fallback : Base<Defaulted<>> {};
int unused(Ignore& v) { return v.Base<int>::read(); }
int changed(Ignore& v) { return v.Base<I<double>>::read(); }
int retained(Retain& v) { return v.Base<int>::read(); }
int ptr(Indirect& v) { return v.Base<const int*>::read(); }
int wrapped(Holder& v) { return v.Base<Wrap<int>>::read(); }
int buffer(Sized& v) { return v.Base<int[4]>::read(); }
int defaults(Fallback& v) { return v.Base<int>::read(); }
template<class T, class U = T> using Last = U;
template<class A, class B> struct Pair {};
struct Nested : Base<Pointer<Keep<int>>> {};
struct Twice : Base<Pair<Keep<int>, Keep<float>>> {};
struct Dependent : Base<Last<double>> {};
int nested(Nested& v) { return v.Base<int*>::read(); }
int twice(Twice& v) { return v.Base<Pair<int, float>>::read(); }
int dependent(Dependent& v) { return v.Base<double>::read(); }

struct Parent { protected: int read(); };
struct Derived : Parent {
    friend int allowed(Derived&);
    friend struct Inspector;
};
struct Further : Derived {};
int allowed(Derived& v) { return v.read(); }
struct Inspector {
    int own(Derived& v) { return v.read(); }
    int qualified(Derived& v) { return v.Parent::read(); }
    int child(Further& v) { return v.read(); }
};
struct Public { int read(); };
struct Middle : protected Public {};
struct Final : Middle {
    friend int inherited(Final&);
    friend int explicitBase(Final&);
    friend struct Visitor;
};
int inherited(Final& v) { return v.read(); }
int explicitBase(Final& v) { return v.Public::read(); }
struct Visitor {
    int through(Final& v) { return v.Public::read(); }
};
struct StaticBase { protected: static int read(); };
struct StaticChild : StaticBase { friend int staticAccess(StaticChild&); };
int staticAccess(StaticChild& v) { return v.read(); }
