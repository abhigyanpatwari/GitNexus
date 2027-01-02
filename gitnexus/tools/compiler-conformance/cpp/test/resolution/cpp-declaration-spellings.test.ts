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
