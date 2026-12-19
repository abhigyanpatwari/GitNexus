/**
 * C++ range-for loop variable bindings (`populateCppRangeBindings`).
 *
 * The loop variable is typed from the element type of the range source's
 * declared type and bound in the loop's own block scope:
 *
 * - the binding must not land in a function that starts on the line above the
 *   loop's function (0-based tree-sitter rows vs 1-based scope lines), nor in
 *   the module scope where it retypes same-named identifiers elsewhere;
 * - the parameter type is read from the loop's own enclosing function, so two
 *   functions with a same-named container parameter do not share one type;
 * - a loop variable that shadows a parameter is scoped to the loop, and two
 *   loops may reuse one name over different element types;
 * - the parameter is found through any declarator shape, including a function
 *   returning a reference;
 * - the range source is its nearest declaration, as in C++ name lookup: a
 *   local declared before the loop, a parameter, a data member of the
 *   enclosing class (also for an out-of-line definition written as
 *   `ns::Repo::run` or `Box<T>::run`), or a namespace-scope variable. A nearer declaration whose
 *   type is not written out (`auto`, an enclosing loop variable) gives no
 *   binding; an outer same-named declaration is never used in its place;
 * - the class of an out-of-line definition is the one its qualifier names
 *   from the definition's namespace, never a same-named class in another
 *   namespace or class, and a specialization keeps its own members;
 * - a declaration in an if, switch, while, for or range-for header (an
 *   init-statement or a condition declaration) is the nearest one inside that
 *   statement and is not in effect after it;
 * - a type written on the loop variable is used when the source gives none;
 * - an element or loop variable type that names a template parameter in scope
 *   where it is written gives no binding, even when a class shares its name.
 *
 * User, Address and Order share member names, so a wrong element type shows up
 * as a wrong target instead of a silent miss.
 */
import { describe, it, expect, getRelationships, useFixture } from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const MODELS = `#pragma once

class User {
public:
    void save() {}
    void append() {}
    void before() {}
    void after() {}
};

class Address {
public:
    void save() {}
    void append() {}
    void before() {}
    void after() {}
};

class Order {
public:
    void save() {}
    void append() {}
};
`;

// (a) loopy starts on the line right after victim, at the same column.
const ADJACENT = `#include "models.h"
#include <vector>

void victim(Address l) { l.append(); }
void loopy(std::vector<User> xs) { for (auto l : xs) { l.save(); } }
`;

// (b) No function starts on the line above; the module-level \`w\` must keep
// its own type.
const MODULE_LEAK = `#include "models.h"
#include <vector>

Address w;

void useGlobal() { w.append(); }

void loopGlobal(std::vector<User> ws) {
    for (auto& w : ws) { w.save(); }
}
`;

// (c) Same parameter name, different element types.
const SAME_PARAM = `#include "models.h"
#include <vector>

void usersLoop(std::vector<User> items) {
    for (auto& it : items) { it.save(); }
}

void ordersLoop(std::vector<Order> items) {
    for (auto& it : items) { it.save(); }
}
`;

// (d) The loop variable shadows a parameter only inside the loop.
const SHADOW = `#include "models.h"
#include <vector>

void shadowing(Address l, std::vector<User> xs) {
    l.before();
    for (auto& l : xs) { l.save(); }
    l.after();
}
`;

// (e) Inline and out-of-line member functions, and a lambda.
const METHODS = `#include "models.h"
#include <vector>

class Repo {
public:
    void inlineLoop(std::vector<User> rs) {
        for (auto& r : rs) { r.save(); }
    }
    void run(std::vector<Order> xs);
};

void Repo::run(std::vector<Order> xs) {
    for (auto& x : xs) { x.save(); }
}

void withLambda(std::vector<Order> vs) {
    auto fn = [&](std::vector<User> vs) { for (auto& v : vs) { v.append(); } };
    for (auto& v : vs) { v.save(); }
}
`;

// (f) Structured binding, (g) plain range-for.
const EXISTING = `#include "models.h"
#include <map>
#include <string>
#include <vector>

void structured(std::map<std::string, User> m) {
    for (auto& [k, u] : m) { u.save(); }
}

void plain(std::vector<Address> users) {
    for (auto& u : users) { u.save(); }
}
`;

// (h) Functions returning a reference (the declarator wraps the function
// declarator in a field-less reference_declarator), a dereferenced range, and
// two loops in one function reusing a name over different element types.
const SHAPES = `#include "models.h"
#include <vector>

class Holder {
public:
    const User& first(std::vector<User> fs) {
        for (auto& f : fs) { f.append(); }
        return fs[0];
    }
    std::vector<Order>& all(std::vector<Order> os);
};

std::vector<Order>& Holder::all(std::vector<Order> os) {
    for (auto& q : os) { q.save(); }
    static std::vector<Order> kept;
    return kept;
}

void deref(std::vector<User>* dp) {
    for (auto& d : *dp) { d.save(); }
}

void seq(std::vector<User> a, std::vector<Order> b) {
    for (auto& s : a) { s.before(); }
    for (auto& s : b) { s.append(); }
}
`;

// (i) Range sources that are not parameters: a data member (in-class and
// out-of-line member functions), a local, a namespace-scope variable, and a
// loop variable with a written type over a source whose type is not written.
const DECLARED = `#include "models.h"
#include <vector>

std::vector<Address> g_addresses;

std::vector<User> loadUsers();

class Team {
public:
    std::vector<Order> orders;
    std::vector<User> members;
    void inClass() {
        for (auto& o : orders) { o.save(); }
    }
    void outOfLine();
};

void Team::outOfLine() {
    for (auto& mem : members) { mem.append(); }
}

void localSource() {
    std::vector<User> locals;
    for (auto& u : locals) { u.save(); }
}

void globalSource() {
    for (auto& a : g_addresses) { a.save(); }
}

void explicitType() {
    auto loaded = loadUsers();
    for (User& u : loaded) { u.before(); }
}
`;

// (j) The nearest declaration of the source wins over an outer one with the
// same name. Where the nearest one has no written container type, the loop
// variable stays untyped: g++ binds Order's member in loopVariable and
// untypedLocal, so an edge to User's would be wrong.
const NEAREST = `#include "models.h"
#include <vector>

std::vector<Order> loadOrders();

void innerLocal(std::vector<User> xs) {
    if (xs.empty()) {
        std::vector<Order> xs;
        for (auto& x : xs) { x.save(); }
    }
}

void loopVariable(std::vector<User> row, std::vector<std::vector<Order>> grid) {
    for (auto& row : grid) {
        for (auto& cell : row) { cell.append(); }
    }
}

void untypedLocal(std::vector<User> ys) {
    {
        auto ys = loadOrders();
        for (auto& y : ys) { y.save(); }
    }
}

std::vector<User> items;

void declaredLater() {
    for (auto& first : items) { first.before(); }
    std::vector<Order> items;
    for (auto& second : items) { second.append(); }
}
`;

// (k) A statement header declares the source for that statement only: an if
// or switch init-statement, an if or while condition declaration (then and
// else branches), a for init-statement and a range-for init-statement. Each
// hides an outer same-named declaration of another element type; an \`auto\`
// header declaration gives no binding; a header declaration in an earlier
// sibling statement is not in effect for a later loop.
const HEADERS = `#include "models.h"
#include <vector>

std::vector<User> makeUsers();
std::vector<Order> makeOrders();
std::vector<User>* findUsers();
std::vector<User>* nextUsers();

void ifInit(std::vector<Order> xs) {
    if (std::vector<User> xs = makeUsers(); !xs.empty()) {
        for (auto& x : xs) { x.save(); }
    }
}

void ifInitElse(std::vector<Order> xs) {
    if (std::vector<User> xs = makeUsers(); xs.empty()) {
    } else {
        for (auto& x : xs) { x.append(); }
    }
}

void ifCondition(std::vector<Order>* xs) {
    if (std::vector<User>* xs = findUsers()) {
        for (auto& x : *xs) { x.save(); }
    }
}

void ifConditionElse(std::vector<Order>* xs) {
    if (std::vector<User>* xs = findUsers()) {
    } else {
        for (auto& x : *xs) { x.append(); }
    }
}

void switchInit(std::vector<Order> xs) {
    switch (std::vector<User> xs = makeUsers(); xs.size()) {
    case 0:
        break;
    default:
        for (auto& x : xs) { x.save(); }
    }
}

void whileCondition(std::vector<Order>* xs) {
    while (std::vector<User>* xs = nextUsers()) {
        for (auto& x : *xs) { x.save(); }
    }
}

void forInit(std::vector<Order> xs) {
    for (std::vector<User> xs = makeUsers(); !xs.empty(); xs.pop_back()) {
        for (auto& x : xs) { x.save(); }
    }
}

void rangeForInit(std::vector<Order> xs) {
    for (std::vector<User> xs = makeUsers(); auto& x : xs) { x.save(); }
}

void autoInit(std::vector<User> xs) {
    if (auto xs = makeOrders(); !xs.empty()) {
        for (auto& x : xs) { x.save(); }
    }
}

void notAfter(std::vector<Order> xs) {
    if (std::vector<User> xs = makeUsers(); !xs.empty()) {
        if (std::vector<Order> xs = makeOrders(); xs.empty()) {}
        for (std::vector<Order> xs = makeOrders(); !xs.empty(); xs.pop_back()) {}
        for (std::vector<Order> xs = makeOrders(); auto& o : xs) {}
        for (auto& x : xs) { x.save(); }
    }
}
`;

// (l) Out-of-line member functions whose class is written qualified: through
// a namespace, from the global namespace, and as a class template.
const QUALIFIED = `#include "models.h"
#include <vector>

namespace store {
class Shelf {
public:
    std::vector<User> users;
    void nsQualified();
    void globalQualified();
};
}

void store::Shelf::nsQualified() {
    for (auto& u : users) { u.save(); }
}

void ::store::Shelf::globalQualified() {
    for (auto& u : users) { u.append(); }
}

template <typename T>
class Box {
public:
    std::vector<Order> orders;
    T item;
    void templated();
};

template <typename T>
void Box<T>::templated() {
    for (auto& o : orders) { o.save(); }
}

template <>
class Box<int> {
public:
    std::vector<User> orders;
    void specialized();
};

void Box<int>::specialized() {
    for (auto& o : orders) { o.append(); }
}

template <typename T>
class Box<T*> {
public:
    std::vector<Address> orders;
    void partial();
};

template <typename T>
void Box<T*>::partial() {
    for (auto& o : orders) { o.save(); }
}
`;

// (m) The class of an out-of-line definition is the one its qualifier names
// from the definition's own namespace, not any class with that bare name: a
// same-named class in another namespace, in the global namespace or nested in
// no class is placed first each time and has a different member type. A
// specialization of Box above has its own members, apart from the primary
// template's.
const SCOPED = `#include "models.h"
#include <vector>

namespace A {
class Repo {
public:
    std::vector<Order> items;
    void sibling();
};
}

namespace B {
class Repo {
public:
    std::vector<User> items;
    void sibling();
    void inside();
};
}

void B::Repo::sibling() {
    for (auto& x : items) { x.save(); }
}

namespace B {
void Repo::inside() {
    for (auto& x : items) { x.append(); }
}
}

class Desk {
public:
    std::vector<Order> items;
    void within();
};

namespace B {
class Desk {
public:
    std::vector<User> items;
    void within();
};

void Desk::within() {
    for (auto& d : items) { d.save(); }
}
}

namespace outer {
namespace other {
class Crate {
public:
    std::vector<User> items;
    void nested();
    void reopened();
};
}
}

namespace outer::inner {
class Crate {
public:
    std::vector<Address> items;
    void nested();
    void reopened();
};
}

void outer::inner::Crate::nested() {
    for (auto& c : items) { c.before(); }
}

namespace outer {
namespace inner {
void Crate::reopened() {
    for (auto& c : items) { c.after(); }
}
}
}

namespace other {
class Bin {
public:
    std::vector<Address> items;
    void viaInline();
};
}

namespace lib {
inline namespace v1 {
class Bin {
public:
    std::vector<User> items;
    void viaInline();
};
}
}

void lib::Bin::viaInline() {
    for (auto& b : items) { b.before(); }
}

namespace elsewhere {
class Tray {
public:
    std::vector<Address> items;
    void anonymous();
};
}

namespace {
class Tray {
public:
    std::vector<User> items;
    void anonymous();
};
}

void Tray::anonymous() {
    for (auto& t : items) { t.after(); }
}

class Drawer {
public:
    std::vector<User> items;
    void drawerLoop();
};

class Cabinet {
public:
    class Drawer {
    public:
        std::vector<Address> items;
        void drawerLoop();
    };
};

void Cabinet::Drawer::drawerLoop() {
    for (auto& d : items) { d.append(); }
}
`;

// (n) An element type that names a template parameter in scope where it is
// written is no class, even when a class shares its name: Bin<Order> would
// call Order::save, not User::save. A member's type is read under its class's
// own parameters (Rack<User>::definitionParam reads the class User).
const TEMPLATE_PARAMS = `#include "models.h"
#include <vector>

template <class User> struct Bin {
    std::vector<User> items;
    void binInClass() { for (auto& i : items) { i.save(); } }
    void binOutOfLine();
};

template <class T> void Bin<T>::binOutOfLine() {
    for (auto& i : items) { i.append(); }
}

template <class Item> struct Rack {
    std::vector<User> items;
    void definitionParam();
};

template <class User> void Rack<User>::definitionParam() {
    for (auto& i : items) { i.before(); }
}

template <class User> void eachParam(std::vector<User> xs) {
    for (auto& x : xs) { x.save(); }
}

template <class Order, class Range> void typedParam(Range xs) {
    for (Order& o : xs) { o.append(); }
}

template <class Item> void realElement(std::vector<Order> xs) {
    for (auto& x : xs) { x.save(); }
}
`;

interface Row {
  readonly source: string;
  readonly member: string;
  /** Every CALLS target id of `member` from `source`, sorted. Empty = no edge. */
  readonly targets: readonly string[];
}

const m = (owner: string, member: string) => `Method:models.h:${owner}.${member}#0`;

const ROWS: readonly Row[] = [
  // (a)
  { source: 'victim', member: 'append', targets: [m('Address', 'append')] },
  { source: 'loopy', member: 'save', targets: [m('User', 'save')] },
  // (b)
  { source: 'useGlobal', member: 'append', targets: [m('Address', 'append')] },
  { source: 'loopGlobal', member: 'save', targets: [m('User', 'save')] },
  // (c)
  { source: 'usersLoop', member: 'save', targets: [m('User', 'save')] },
  { source: 'ordersLoop', member: 'save', targets: [m('Order', 'save')] },
  // (d)
  { source: 'shadowing', member: 'before', targets: [m('Address', 'before')] },
  { source: 'shadowing', member: 'save', targets: [m('User', 'save')] },
  { source: 'shadowing', member: 'after', targets: [m('Address', 'after')] },
  // (e)
  { source: 'inlineLoop', member: 'save', targets: [m('User', 'save')] },
  { source: 'run', member: 'save', targets: [m('Order', 'save')] },
  { source: 'fn', member: 'append', targets: [m('User', 'append')] },
  { source: 'withLambda', member: 'save', targets: [m('Order', 'save')] },
  // (f), (g)
  { source: 'structured', member: 'save', targets: [m('User', 'save')] },
  { source: 'plain', member: 'save', targets: [m('Address', 'save')] },
  // (h)
  { source: 'first', member: 'append', targets: [m('User', 'append')] },
  { source: 'all', member: 'save', targets: [m('Order', 'save')] },
  { source: 'deref', member: 'save', targets: [m('User', 'save')] },
  { source: 'seq', member: 'before', targets: [m('User', 'before')] },
  { source: 'seq', member: 'append', targets: [m('Order', 'append')] },
  // (i)
  { source: 'inClass', member: 'save', targets: [m('Order', 'save')] },
  { source: 'outOfLine', member: 'append', targets: [m('User', 'append')] },
  { source: 'localSource', member: 'save', targets: [m('User', 'save')] },
  { source: 'globalSource', member: 'save', targets: [m('Address', 'save')] },
  { source: 'explicitType', member: 'before', targets: [m('User', 'before')] },
  // (j)
  { source: 'innerLocal', member: 'save', targets: [m('Order', 'save')] },
  { source: 'loopVariable', member: 'append', targets: [] },
  { source: 'untypedLocal', member: 'save', targets: [] },
  { source: 'declaredLater', member: 'before', targets: [m('User', 'before')] },
  { source: 'declaredLater', member: 'append', targets: [m('Order', 'append')] },
  // (k)
  { source: 'ifInit', member: 'save', targets: [m('User', 'save')] },
  { source: 'ifInitElse', member: 'append', targets: [m('User', 'append')] },
  { source: 'ifCondition', member: 'save', targets: [m('User', 'save')] },
  { source: 'ifConditionElse', member: 'append', targets: [m('User', 'append')] },
  { source: 'switchInit', member: 'save', targets: [m('User', 'save')] },
  { source: 'whileCondition', member: 'save', targets: [m('User', 'save')] },
  { source: 'forInit', member: 'save', targets: [m('User', 'save')] },
  { source: 'rangeForInit', member: 'save', targets: [m('User', 'save')] },
  { source: 'autoInit', member: 'save', targets: [] },
  { source: 'notAfter', member: 'save', targets: [m('User', 'save')] },
  // (l)
  { source: 'nsQualified', member: 'save', targets: [m('User', 'save')] },
  { source: 'globalQualified', member: 'append', targets: [m('User', 'append')] },
  { source: 'templated', member: 'save', targets: [m('Order', 'save')] },
  { source: 'specialized', member: 'append', targets: [m('User', 'append')] },
  { source: 'partial', member: 'save', targets: [m('Address', 'save')] },
  // (m)
  { source: 'sibling', member: 'save', targets: [m('User', 'save')] },
  { source: 'inside', member: 'append', targets: [m('User', 'append')] },
  { source: 'within', member: 'save', targets: [m('User', 'save')] },
  { source: 'nested', member: 'before', targets: [m('Address', 'before')] },
  { source: 'reopened', member: 'after', targets: [m('Address', 'after')] },
  { source: 'viaInline', member: 'before', targets: [m('User', 'before')] },
  { source: 'anonymous', member: 'after', targets: [m('User', 'after')] },
  { source: 'drawerLoop', member: 'append', targets: [m('Address', 'append')] },
  // (n)
  { source: 'binInClass', member: 'save', targets: [] },
  { source: 'binOutOfLine', member: 'append', targets: [] },
  { source: 'definitionParam', member: 'before', targets: [m('User', 'before')] },
  { source: 'eachParam', member: 'save', targets: [] },
  { source: 'typedParam', member: 'append', targets: [] },
  { source: 'realElement', member: 'save', targets: [m('Order', 'save')] },
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CPlusPlus))(
  'C++ range-for loop variable bindings',
  () => {
    const result = useFixture('cpp-range-for-bindings', {
      'models.h': MODELS,
      'adjacent.cpp': ADJACENT,
      'module_leak.cpp': MODULE_LEAK,
      'same_param.cpp': SAME_PARAM,
      'shadow.cpp': SHADOW,
      'methods.cpp': METHODS,
      'existing.cpp': EXISTING,
      'shapes.cpp': SHAPES,
      'declared.cpp': DECLARED,
      'nearest.cpp': NEAREST,
      'headers.cpp': HEADERS,
      'qualified.cpp': QUALIFIED,
      'scoped.cpp': SCOPED,
      'template_params.cpp': TEMPLATE_PARAMS,
    });

    it.each(ROWS)('$member called from $source reaches $targets', ({ source, member, targets }) => {
      const reached = getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === source && edge.target === member)
        .map((edge) => edge.rel.targetId)
        .sort();
      expect(reached).toEqual(targets);
    });
  },
);

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CPlusPlus))(
  'C++ range-for explicit types and structured-binding shadows',
  () => {
    const result = useFixture('cpp-range-shadow-types', {
      'range.cpp': `#include <tuple>
#include <vector>
struct User { void save() {} };
struct Order : User { void save() {} };
void explicitType(std::vector<Order>& xs) {
  for (User& item : xs) { item.save(); }
}
void autoType(std::vector<Order>& xs) {
  for (auto& item : xs) { item.save(); }
}
void valueBinding(std::vector<User>& xs, std::tuple<std::vector<Order>>& row) {
  {
    auto [xs] = row;
    for (auto& item : xs) { item.save(); }
  }
}
void referenceBinding(std::vector<User>& xs, std::tuple<std::vector<Order>>& row) {
  {
    auto& [xs] = row;
    for (auto& item : xs) { item.save(); }
  }
}
void otherBinding(std::vector<User>& xs, std::tuple<std::vector<Order>>& row) {
  auto& [other] = row;
  for (auto& item : xs) { item.save(); }
}
`,
    });

    it.each([
      ['explicitType', ['Method:range.cpp:User.save#0']],
      ['autoType', ['Method:range.cpp:Order.save#0']],
      ['valueBinding', []],
      ['referenceBinding', []],
      ['otherBinding', ['Method:range.cpp:User.save#0']],
    ] as const)('%s resolves only supported save targets', (source, targets) => {
      const edges = getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === source && edge.target === 'save')
        .map((edge) => edge.rel.targetId)
        .sort();
      expect(edges).toEqual(targets);
    });
  },
);
