// An unnamed non-type parameter still occupies a class argument position.
namespace ns { using Int = int; }
struct Widget {};
struct Other {};
template<class T> struct B { constexpr int read() const { return 1; } };
template<ns::Int, class T> struct D : B<T> {};
template<class T, ns::Int, class U = T> struct Middle : B<U> {};
template<void (*)(int), class T> struct Pointer : D<2, T> {};

constexpr int first(D<1, Widget> d) { return d.B<Widget>::read(); }
constexpr int middle(Middle<Widget, 1, Other> d) { return d.B<Other>::read(); }
constexpr int omitted(Middle<Other, 1> d) { return d.B<Other>::read(); }
constexpr int pointer(Pointer<nullptr, Widget> d) { return d.B<Widget>::read(); }
static_assert(first({}) == 1 && middle({}) == 1 && omitted({}) == 1 && pointer({}) == 1);

// Class arguments reached via a dependent alias have the same positions.
template<class T> using Through = D<1, T>;
template<ns::Int, class T> using Alias = T;
constexpr int through(Through<Widget> d) { return d.B<Widget>::read(); }
constexpr int direct(Alias<1, B<Widget>> b) { return b.read(); }
static_assert(through({}) == 1 && direct({}) == 1);

// Conditional wrappers introduce no class or namespace scope.
#define FEATURE 1
namespace api {
class Host {
#ifdef FEATURE
#if 1
  friend class Client;
#endif
#endif
  constexpr int read() const { return 2; }
};
struct Client {
  static constexpr int access(Host h) { return h.read(); }
};
static_assert(Client::access({}) == 2);

class Vault;
struct Peer { static constexpr int inspect(const Vault&); };
class Vault {
#if 0
  friend class Unrelated;
#elif 1
  friend constexpr int Peer::inspect(const Vault&);
#endif
  constexpr int read() const { return 3; }
};
constexpr int Peer::inspect(const Vault& v) { return v.read(); }
static_assert(Peer::inspect({}) == 3);
}

class Outer {
public:
  struct Visitor;
  class Inner {
#ifndef FEATURE
    friend class Unrelated;
#else
    friend class Visitor;
#endif
    constexpr int read() const { return 4; }
  };
  struct Visitor {
    static constexpr int visit(Inner i) { return i.read(); }
  };
};
static_assert(Outer::Visitor::visit({}) == 4);
