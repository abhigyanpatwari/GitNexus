import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { assertMarkedCalls } from '../../../support/marked-calls.js';

const FORWARD = 'namespace n { template <class T> struct Box; }\n';
const BOX = `namespace n {
template <class T> struct Box {
  void run() {} // run
  static void make() {} // make
};
}`;
const MAIN = `#include "box.h"
using namespace n;
void local() { Box<int> b; b.run(); }
void qualified(n::Box<int>& b) { b.run(); }
template <class T> void dependent(Box<T>& b) { b.run(); }
void fixed() { Box<int>::make(); }
struct Field { Box<int> box; void field() { box.run(); } };
struct Derived : n::Box<int> { void inherited() { this->run(); } };
template <class T> struct Open : n::Box<T> { void open() { this->run(); } };
void base(Derived& d, Open<int>& o) { d.run(); o.run(); }
using Alias = Box<char>;
void alias(Alias& a) { a.run(); }`;
const CALLS = [
  'alias -> run',
  'base -> run',
  'base -> run',
  'dependent -> run',
  'field -> run',
  'fixed -> make',
  'inherited -> run',
  'local -> run',
  'open -> run',
  'qualified -> run',
];

const RUN = 'Method:box.h:n.Box.run#0~c:16619u1';

/** The same calls, with the template also declared somewhere without a body. */
const PROJECTS: Record<string, Record<string, string>> = {
  'nowhere else': { 'box.h': BOX, 'main.cpp': MAIN },
  'in an earlier header': {
    'afwd.h': FORWARD,
    'box.h': '#include "afwd.h"\n' + BOX,
    'main.cpp': MAIN,
  },
  'in a later header': {
    'zfwd.h': FORWARD,
    'box.h': '#include "zfwd.h"\n' + BOX,
    'main.cpp': MAIN,
  },
  'before the calls': { 'box.h': BOX, 'main.cpp': FORWARD + MAIN },
  'in an unrelated file': {
    'afwd.h': FORWARD,
    'box.h': BOX,
    'main.cpp': MAIN,
    'use.cpp': '#include "afwd.h"\nvoid use(n::Box<int>& box);',
  },
  'in another namespace': {
    'afwd.h': 'namespace m { template <class T> struct Box; }',
    'box.h': BOX,
    'main.cpp': MAIN,
  },
};

for (const [place, files] of Object.entries(PROJECTS)) {
  it('C++ template also declared ' + place, () => assertMarkedCalls(files, CALLS));
}

it('C++ templates of two namespaces, one without a body', () =>
  assertMarkedCalls(
    {
      'main.cpp': `namespace a {
template <class T> class Box;
void own(Box<int>& box) { box.run(); }
}
namespace b {
template <class T> class Box {
public:
  void run() {} // b
};
void sibling(Box<int>& box) { box.run(); }
}
void qualified(b::Box<int>& box) { box.run(); }
using namespace b;
void directive(Box<int>& box) { box.run(); }`,
    },
    ['directive -> b', 'qualified -> b', 'sibling -> b'],
  ));

it('C++ templates of which only specializations have a body', () =>
  assertMarkedCalls(
    {
      'traits.h': `template <class T> struct Traits;
template <> struct Traits<int> {
  void run() {} // int
};
template <class T> struct Traits<T*> {
  void run() {} // pointer
};`,
      'main.cpp': `#include "traits.h"
struct Whole : Traits<int> {};
struct Pointer : Traits<char*> {};
void whole(Whole& d) { d.run(); }
void pointer(Pointer& d) { d.run(); }
void direct(Traits<int>& t) { t.run(); }`,
    },
    ['direct -> int', 'pointer -> pointer', 'whole -> int'],
  ));

it('C++ defaults that only the forward declaration has', () =>
  assertMarkedCalls(
    {
      'fwd.h': `#pragma once
template <class T, class A = int> class List;`,
      'list.h': `#pragma once
#include "fwd.h"
template <class T, class A> class List {
public:
  void run() {} // primary
};
template <class T> class List<T, int> {
public:
  void run() {} // specialized
};`,
      'main.cpp': `#include "list.h"
void omitted(List<char>& l) { l.run(); }
void given(List<char, long>& l) { l.run(); }`,
    },
    ['given -> primary', 'omitted -> specialized'],
  ));

it('keeps forward declarations apart in the parse cache', () =>
  assertCachedCalls(
    {
      'fwd.h': `#pragma once
namespace n { template <class T> class Box; }`,
      'box.h': `#pragma once
#include "fwd.h"
namespace n {
template <class T> class Box {
public:
  void run() {} // run
};
}`,
      'main.cpp': `#include "box.h"
using n::Box;
template <class T> struct Open : Box<T> {};
void open(Open<int>& o) { o.run(); }
void direct(Box<int>& b) { b.run(); }`,
    },
    [
      'Function:main.cpp:direct#1~Box~shape:Box:none:lvalue-ref:0 -> ' + RUN,
      'Function:main.cpp:open#1~Open~shape:Open:none:lvalue-ref:0 -> ' + RUN,
    ],
  ));
