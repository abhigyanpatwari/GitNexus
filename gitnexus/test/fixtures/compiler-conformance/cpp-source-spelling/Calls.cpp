// These are single identifiers. Only the third call adds a cv-qualifier.
using constInt = int;
using volatileLong = long;
template<class T> struct S { static constexpr int read() { return 0; } };
template<> struct S<int> { static constexpr int read() { return 1; } };
template<> struct S<long> { static constexpr int read() { return 2; } };
template<> struct S<const int> { static constexpr int read() { return 3; } };
constexpr int prefix() { return S<constInt>::read(); }
constexpr int otherPrefix() { return S<volatileLong>::read(); }
constexpr int qualified() { return S<const constInt>::read(); }
static_assert(prefix() == 1 && otherPrefix() == 2 && qualified() == 3);

template<class T> struct R { static constexpr int read() { return 0; } };
template<> struct R<constInt> { static constexpr int read() { return 6; } };
template<> struct R<const volatileLong> { static constexpr int read() { return 7; } };
constexpr int declared() { return R<int>::read(); }
constexpr int declaredCv() { return R<const long>::read(); }
static_assert(declared() == 6 && declaredCv() == 7);

#define FLAG 1
#pragma push_macro("FLAG")
#undef FLAG
#pragma push_macro("FLAG")
#define FLAG 0
#pragma pop_macro("FLAG")
class Inner {
#ifndef FLAG
  friend class Client;
#endif
  constexpr int read() const { return 4; }
};
#pragma pop_macro("FLAG")
class Outer {
#if FLAG
  friend class Client;
#endif
  constexpr int read() const { return 5; }
};
struct Client {
  static constexpr int inner(Inner i) { return i.read(); }
  static constexpr int outer(Outer o) { return o.read(); }
};
static_assert(Client::inner({}) == 4 && Client::outer({}) == 5);
