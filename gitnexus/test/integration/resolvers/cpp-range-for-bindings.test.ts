/**
 * C++ range-for loop variable bindings (`populateCppRangeBindings`).
 *
 * The loop variable is typed from the element type of the range source's
 * parameter type and bound in the loop's own block scope:
 *
 * - the binding must not land in a function that starts on the line above the
 *   loop's function (0-based tree-sitter rows vs 1-based scope lines), nor in
 *   the module scope where it retypes same-named identifiers elsewhere;
 * - the parameter type is read from the loop's own enclosing function, so two
 *   functions with a same-named container parameter do not share one type;
 * - a loop variable that shadows a parameter is scoped to the loop, and two
 *   loops may reuse one name over different element types;
 * - the parameter is found through any declarator shape, including a function
 *   returning a reference.
 *
 * User, Address and Order share member names, so a wrong element type shows up
 * as a wrong target instead of a silent miss.
 */
import { describe, it, expect } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';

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
