import { checkCalls } from '../../../support/marked-calls.js';

checkCalls(
  'C++ definitions that spell a type without its namespace',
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
);

checkCalls(
  'C++ calls between a declaration and its definition',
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
);

checkCalls(
  'C++ definitions that leave out typename',
  {
    'main.cpp': `namespace n {
template <class T> struct Same { using type = T; };
template <class T> typename Same<T>::type pass(T);
template <class T> Same<T>::type pass(T value) { return value; } // pass
}
int call() { return n::pass(1); }`,
  },
  ['call -> pass'],
);
