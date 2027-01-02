import { it } from '../../../support/fixtures.js';
import { assertMarkedCalls } from '../../../support/marked-calls.js';

it('C++ definitions that spell a type without its namespace', () =>
  assertMarkedCalls(
    {
      'api.h': `#pragma once
#include <string>
#include <vector>
namespace m { struct Value {}; }
int text(const std::string& s);
int list(const std::vector<int>& s);
int item(const m::Value& s);`,
      'api.cpp': `#include "api.h"
using namespace std;
using namespace m;
int text(const string& s) { return 1; } // text
int list(const vector<int>& s) { return 1; } // list
int item(const Value& s) { return 1; } // item
int callText(const string& s) { return text(s); }
int callList(const vector<int>& s) { return list(s); }
int callItem(const Value& s) { return item(s); }
int callQualified(const m::Value& s) { return item(s); }`,
    },
    ['callItem -> item', 'callList -> list', 'callQualified -> item', 'callText -> text'],
  ));

it('C++ calls between a declaration and its definition', () =>
  assertMarkedCalls(
    {
      'api.def': 'namespace n { int included(int); }',
      'main.cpp': `#include "api.def"
#define DECLARE(x) int x(int)
#define API
struct Status {
  void run() {} // status
};
struct Named {};
namespace n {
class Late;
Late* late(int);
DECLARE(macro);
API Status* open(int);
struct Tag* tag(int);
struct Named* named(int);
int (parens)(int);
}
namespace n {
class Late {
public:
  void run() {} // late run
};
}
void lateMember() { n::late(1)->run(); }
int viaMacro() { return n::macro(1); }
void openMember() { n::open(1)->run(); }
void viaTag() { n::tag(1); }
void viaNamed() { n::named(1); }
int viaParens() { return n::parens(1); }
int viaInclude() { return n::included(1); }
namespace n {
Late* late(int) { return nullptr; } // late function
int macro(int) { return 1; } // macro
Status* open(int) { return nullptr; } // open
struct Tag {};
Tag* tag(int) { return nullptr; } // tag
Named* named(int) { return nullptr; } // named
int parens(int) { return 1; } // parens
int included(int) { return 1; } // included
}`,
    },
    [
      'lateMember -> late',
      'lateMember -> late run',
      'openMember -> open',
      'openMember -> status',
      'viaInclude -> included',
      'viaMacro -> macro',
      'viaNamed -> named',
      'viaParens -> parens',
      'viaTag -> tag',
    ],
  ));

it('C++ definitions that leave out typename', () =>
  assertMarkedCalls(
    {
      'main.cpp': `namespace n {
template <class T> struct Same { using type = T; };
template <class T> typename Same<T>::type pass(T);
template <class T> Same<T>::type pass(T value) { return value; } // pass
}
int call() { return n::pass(1); }`,
    },
    ['call -> pass'],
  ));

it('C++ definitions with other spaces in the return type', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <type_traits>
template <class T> std::enable_if_t<std::is_integral_v<T>, int> pick(T); // integral
template <class T> std::enable_if_t<!std::is_integral_v<T>, int> pick(T); // other
void first() {}
void second() {}
template <class T> std::enable_if_t<std::is_integral_v<T>,int> pick(T) { first(); return 1; }
template <class T> std::enable_if_t<!std::is_integral_v<T>,int> pick(T) { second(); return 1; }
void whole() { pick(1); }
void fraction() { pick(1.5); }`,
    },
    ['fraction -> other', 'integral -> first', 'other -> second', 'whole -> integral'],
  ));

it('C++ prototypes behind a macro that do not declare another overload', () =>
  assertMarkedCalls(
    {
      'api.h': `#pragma once
#include "export.h"
struct Status {};
namespace n {
API Status open(const char*);
void open(double);
void close(double);
inline void local() { API Status close(int); }
}`,
      'main.cpp': `#include "api.h"
void viaOpen() { n::open(1); }
void viaClose() { n::close(1); }`,
      'api.cpp': `#include "api.h"
namespace n {
Status open(int) { return {}; } // open int
void open(double) {} // open double
Status close(int) { return {}; } // close int
void close(double) {} // close double
}`,
    },
    ['viaClose -> close double', 'viaOpen -> open double'],
  ));

it('C++ templates with unnamed parameters', () =>
  assertMarkedCalls(
    {
      'main.cpp': `namespace n {
template <class T, class> int make(T); // two
template <class T> int make(T); // one
void first() {}
void second() {}
template <class T, class> int make(T) { first(); return 1; }
template <class T> int make(T) { second(); return 2; }
}
void both() { n::make<int, int>(1); }`,
    },
    // The two templates share a graph node, which has the position of the first.
    ['both -> two', 'two -> first', 'two -> second'],
  ));

it('C++ templates with a requires expression in front', () =>
  assertMarkedCalls(
    {
      'main.cpp': `namespace n {
template <class T> requires requires(T v) { v.draw(); } void show(T v);
template <class T> requires requires(T v) { v.fill(); } void show(T v);
void first() {}
void second() {}
template <class U> requires requires(U v) { v.draw(); } void show(U v) { first(); }
template <class U> requires requires(U v) { v.fill(); } void show(U v) { second(); }
}`,
    },
    ['show -> first', 'show -> second'],
  ));

it('C++ return types declared in a linkage block', () =>
  assertMarkedCalls(
    {
      'main.cpp': `extern "C++" {
struct Item {};
template <class T> Item make(T, int);
}
struct Item;
template <class T> T make(T, int);
void first() {}
void second() {}
template <class T> Item make(T, int) { first(); return {}; }
template <class T> T make(T value, int) { second(); return value; }`,
    },
    ['make -> first', 'make -> second'],
  ));

it('C++ return types declared again in an inline namespace', () =>
  assertMarkedCalls(
    {
      'main.cpp': `inline namespace v {
extern "C++" { using Number = int; }
}
template <class T> Number make(T, int); // number
template <class T> T make(T, int); // same
inline namespace v { using Number = int; }
void first() {}
void second() {}
template <class T> int make(T, int) { first(); return 1; }
template <class T> T make(T value, int) { second(); return value; }`,
    },
    ['number -> first', 'same -> second'],
  ));

it('C++ prototypes behind a macro that no function here matches', () =>
  assertMarkedCalls(
    {
      'api.h': `#pragma once
#include "export.h"
struct Status {};
namespace n {
API Status open(const int*);
API Status shut(long);
API Status same(unsigned long int, char const*);
}`,
      'main.cpp': `#include "api.h"
void viaOpen(int* p) { n::open(p); }
void viaShut() { n::shut(1); }
void viaSame() { n::same(1, ""); }
namespace n {
Status open(int*) { return {}; }
Status shut(int) { return {}; }
Status same(unsigned long, const char*) { return {}; }
}`,
    },
    ['viaSame -> same'],
  ));

it('C++ return types that only the prototype spells with an alias', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Item {};
namespace n { using Thing = Item; }
template <class T> n::Thing make(T, int); // item
template <class T> T make(T, int); // same
void first() {}
void second() {}
template <class T> Item make(T, int) { first(); return {}; }
template <class T> T make(T value, int) { second(); return value; }`,
    },
    ['item -> first', 'same -> second'],
  ));

it('C++ prototypes behind a macro that take another kind of pointer', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#define API
using Status = int;
API Status open(const int** p);
API Status shut(int* const* p);
API Status wait(int* p);
int first(const int** p) { return open(p); }
int second(int* const* p) { return shut(p); }
int third(int* p) { return ::wait(p); }
Status open(int* const* p) { return 0; } // constant level
Status open(const int** p) { return 1; } // constant number
Status shut(const int** p) { return 0; } // other
Status shut(int* const* p) { return 1; } // shut
Status wait(int*& p) { return 0; } // reference`,
    },
    ['first -> constant number', 'second -> shut'],
  ));

it('C++ templates defined in a header that only its includer completes', () =>
  assertMarkedCalls(
    {
      'vec.hpp': `#pragma once
namespace v {
struct Item {
  void go(); // go
};
Item make(); // make
template <class T> struct Traits {
  static void name(); // primary
};
template <> struct Traits<int> {
  static void name(); // int
};
void log(int); // log
template <class T> struct Vec { void name(); void item(); void note(); };
}
#include "vec_impl.hpp"`,
      'vec_impl.hpp': `namespace v { inline void log(const char*, int) {} }
template <class T> void v::Vec<T>::name() { v::Traits<int>::name(); } // Vec::name
template <class T> void v::Vec<T>::item() { v::make().go(); } // Vec::item
template <class T> void v::Vec<T>::note() { v::log(1); } // Vec::note`,
      'main.cpp': '#include "vec.hpp"',
    },
    ['Vec::item -> go', 'Vec::item -> make', 'Vec::name -> int', 'Vec::note -> log'],
  ));

// std::chrono is not the namespace chrono of a header that main.cpp does not include.
it('C++ namespaces of a library and of another header', () =>
  assertMarkedCalls(
    {
      'clock.hpp': `#pragma once
namespace chrono {
struct steady_clock { static int now(); }; // project
}`,
      'main.cpp': `#include <chrono>
using namespace std;
void standard() { chrono::steady_clock::now(); }`,
      'other.cpp': `#include "clock.hpp"
void project() { chrono::steady_clock::now(); }`,
    },
    ['project -> project'],
  ));

// The analyzer does not compute these values. Each can select the specialization.
it('C++ specializations selected by a value that is not known', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#define TWO 2
template <int N> struct Number {
  struct In { static void run(); }; // primary
};
template <> struct Number<2> {
  struct In { static void run(); }; // two
};
constexpr int two = 2;
void literal() { Number<2>::In::run(); }
void constant() { Number<two>::In::run(); }
void other() { Number<3>::In::run(); }
void macro() { Number<TWO>::In::run(); }
void sum() { Number<1 + 1>::In::run(); }
void cast() { Number<static_cast<int>(2)>::In::run(); }
void parentheses() { Number<(2)>::In::run(); }`,
    },
    ['constant -> two', 'literal -> two', 'other -> primary'],
  ));

// Nothing here tells what ext::R is. Only the prototype in a.h is visible at the calls.
it('C++ prototypes that could declare one of two functions', () =>
  assertMarkedCalls(
    {
      'a.h': `#pragma once
#include <library.h>
namespace n {
template <class T> ext::R make(T); // visible
}`,
      'b.h': `#pragma once
namespace n {
template <class T> int make(T); // int
}`,
      'c.h': `#pragma once
namespace n {
template <class T> double make(T); // double
}`,
      'main.cpp': `#include "a.h"
void qualified() { n::make(1); }
namespace n {
void unqualified() { make(1); }
}`,
    },
    ['qualified -> visible', 'unqualified -> visible'],
  ));

// The project has no file "vector", so the global std exists, and std is not lib::std.
it('C++ standard headers in quotes', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include "vector"
namespace lib {
namespace std {
void sort(int) {} // project
}
}
using namespace lib;
namespace api = ::std;
void standard() { api::sort(1); }
void project() { lib::std::sort(1); }`,
    },
    ['project -> project'],
  ));

// At early() only the prototype for Box<int> is visible, and a Box<double> converts to it.
it('C++ prototypes behind a macro with other template arguments', () =>
  assertMarkedCalls(
    {
      'api.h': `#pragma once
#define API __attribute__((visibility("default")))
struct Status {};
template <class T> struct Box {
  Box() {}
  template <class U> Box(const Box<U>&) {} // convert
};
namespace app {
API Status open(Box<int>);
API Status shut(Box<int>);
}`,
      'main.cpp': `#include "api.h"
void early(Box<double> box) { app::open(box); }
void same(Box<int> box) { app::shut(box); }
namespace app {
Status open(Box<double>) { return {}; } // open
Status shut(Box<int>) { return {}; } // shut
}
void late(Box<double> box) { app::open(box); }`,
    },
    ['late -> open', 'same -> shut'],
  ));
