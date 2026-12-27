namespace N { template<class T> struct Base { int read() const; }; }
#include "Use.hpp"
#include "Later.hpp"

// The later reopening of A cannot rebind the earlier using-declaration.
namespace A {
template<class T> struct Derived : Base<T> {};
int inherited(const Derived<int>& d) { return d.read(); }
int qualified(const Derived<int>& d) { return d.Base<int>::read(); }
}

template<class T> struct Counter { static int read(); };
struct Left : Counter<int> {};
struct Right : Counter<int> {};
struct Same : Left, Right {};
struct Selected : Counter<int>, Counter<float> { using Counter<int>::read; };
int shared(Same& s) { return s.read(); }
int selected(Selected& s) { return s.read(); }

template<class T> struct Path : virtual N::Base<T> {};
struct Other : virtual N::Base<int> {};
template<class T> struct Joint : Path<T>, Other {};
int oneObject(Joint<int>& d) { return d.read(); }

#define FLAG 1
#pragma push_macro(/* save */ "FLAG")
#undef FLAG /* disabled */
class Disabled {
#ifndef FLAG
  friend class Client;
#endif
  int read() const;
};
#pragma pop_macro("FLAG" /* restore */)
class Restored {
#ifdef FLAG
  friend class Client;
#endif
  int read() const;
};
struct Client {
  static int disabled(Disabled d) { return d.read(); }
  static int restored(Restored r) { return r.read(); }
};
