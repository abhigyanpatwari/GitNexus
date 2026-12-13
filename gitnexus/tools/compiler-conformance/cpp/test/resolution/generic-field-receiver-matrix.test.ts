import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'cpp',
    file: 'a.cpp',
    source: `
struct User {};
template <class T> struct Repo { void save(User x) {} };
struct Plain { void save(User x) {} };
struct GenericSvc {
  Repo<User> repo;
  void runGeneric(User u) { repo.save(u); }
};
struct ControlSvc {
  Plain plain;
  void runControl(User u) { plain.save(u); }
};
`,
    rows: [
      {
        caller: 'runControl',
        targets: ['Method:a.cpp:Plain.save#1'],
        note: 'control',
      },
      {
        caller: 'runGeneric',
        targets: ['Method:a.cpp:Repo.save#1~c:16619u1'],
        note: '#2833: fixed by the new template_type field_declaration captures — a C++ member whose type carried template arguments previously bound nothing at all',
        pairsWith: 'runControl',
      },
    ],
  },
  {
    name: 'neg-cpp-specialization',
    file: 'a.cpp',
    source: `
template <class T> struct Vec { void save() {} };
template <> struct Vec<bool> { void save() {} };
struct Svc {
  Vec<bool> vb;
  Vec<int> vi;
  void runBool() { vb.save(); }
  void runInt() { vi.save(); }
};
`,
    rows: [
      {
        caller: 'runBool',
        targets: ['Method:a.cpp:Vec<bool>.save#0'],
        note: 'NEGATIVE: lands on the SPECIALIZATION, not the primary template. Asserted by node id because both members are named `save` — the ids differ (`Vec<bool>.save` vs `Vec.save~c:…`), which is exactly what would collapse if a naive strip ran before the arity/token match.',
      },
      {
        caller: 'runInt',
        targets: ['Method:a.cpp:Vec.save#0~c:16619u1'],
        note: 'the primary template instantiation — distinct target id from the specialization above',
      },
    ],
    unpaired:
      "both rows are generic instantiations and the claim is WHICH declaration each lands on, not how many targets it emits; C++'s control/generic pair is the `cpp` case",
  },
  // ── C++ specialization must not depend on SOURCE ORDER ────────────────────
  // The two cases below are byte-identical except for the order of the two
  // `Vec` declarations, and both are asserted to the SAME target ids. That is
  // the property, and it was measured false before the fix: with the
  // specialization written first, `Vec<int> vi` bound `Vec<bool>`, because the
  // base-name walk returned whichever declaration it reached first and
  // `Vec<bool>` had pinned arguments the instantiation never wrote. A wrong
  // edge, not a missing one — which is why the base-name route now refuses a
  // declaration that carries its own template arguments and re-decides over the
  // parameterized ones.
  //
  // The forward declaration is what makes the specialization-first arrangement
  // legal C++ rather than merely parseable; it registers no definition of its
  // own (the C++ scope extractor records only class specifiers WITH bodies), so
  // it does not itself change what is visible.
  {
    name: 'cpp-spec-order-specialization-first',
    file: 'a.cpp',
    source: `
template <class T> struct Vec;
template <> struct Vec<bool> { void save() {} };
template <class T> struct Vec { void save() {} };
struct Svc {
  Vec<bool> vb;
  Vec<int> vi;
  void runBool() { vb.save(); }
  void runInt() { vi.save(); }
};
`,
    rows: [
      {
        caller: 'runBool',
        targets: ['Method:a.cpp:Vec<bool>.save#0'],
        note: 'the exact-argument match still wins when the specialization is declared FIRST',
      },
      {
        caller: 'runInt',
        targets: ['Method:a.cpp:Vec.save#0~c:16619u1'],
        note: 'THE ORDER BUG: `Vec<int>` bound the `Vec<bool>` specialization in this arrangement before the fix, purely because that declaration was written above the primary. Must be the primary.',
      },
    ],
    unpaired:
      'both rows are generic instantiations, and the property these order fixtures carry is the cross-fixture EQUALITY asserted in its own test below, not a count against a control',
  },
  {
    name: 'cpp-spec-order-primary-first',
    file: 'a.cpp',
    source: `
template <class T> struct Vec;
template <class T> struct Vec { void save() {} };
template <> struct Vec<bool> { void save() {} };
struct Svc {
  Vec<bool> vb;
  Vec<int> vi;
  void runBool() { vb.save(); }
  void runInt() { vi.save(); }
};
`,
    rows: [
      {
        caller: 'runBool',
        targets: ['Method:a.cpp:Vec<bool>.save#0'],
        note: 'mirror arrangement — same answer as specialization-first',
      },
      {
        caller: 'runInt',
        targets: ['Method:a.cpp:Vec.save#0~c:16619u1'],
        note: 'mirror arrangement — same answer as specialization-first. Asserted as an equality between the two cases as well, below.',
      },
    ],
    unpaired:
      'both rows are generic instantiations, and the property these order fixtures carry is the cross-fixture EQUALITY asserted in its own test below, not a count against a control',
  },
  // ── Partial specialization: DETERMINISM, not deduction ────────────────────
  // `Vec<int*>` against `template<class T> struct Vec<T*>` would need
  // template-argument DEDUCTION to select the partial specialization, and
  // deduction was ruled out of scope for #2833. So the answer these two rows
  // pin is deliberately the PRIMARY template, and the point of pinning it is
  // that it is the same in both declaration orders instead of whichever
  // declaration the walk happened to reach first.
  //
  // If deduction is ever implemented, these rows SHOULD change to
  // `Vec<T*>.save` — that is a deliberate semantics expansion, not a
  // regression. Do not "fix" them by accident in the other direction.
  {
    name: 'cpp-partial-spec-primary-first',
    file: 'a.cpp',
    source: `
template <class T> struct Vec;
template <class T> struct Vec { void save() {} };
template <class T> struct Vec<T*> { void save() {} };
struct Svc {
  Vec<int*> vp;
  void runPtrArg() { vp.save(); }
};
`,
    rows: [
      {
        caller: 'runPtrArg',
        targets: ['Method:a.cpp:Vec.save#0~c:16619u1'],
        note: 'primary template — `Vec<T*>` would require deduction (out of scope)',
      },
    ],
    unpaired:
      'a single generic row, whose property is the cross-fixture EQUALITY with `cpp-partial-spec-partial-first` asserted below',
  },
  {
    name: 'cpp-partial-spec-partial-first',
    file: 'a.cpp',
    source: `
template <class T> struct Vec;
template <class T> struct Vec<T*> { void save() {} };
template <class T> struct Vec { void save() {} };
struct Svc {
  Vec<int*> vp;
  void runPtrArg() { vp.save(); }
};
`,
    rows: [
      {
        caller: 'runPtrArg',
        targets: ['Method:a.cpp:Vec.save#0~c:16619u1'],
        note: 'same target as primary-first: the partial specialization pins `T*`, which is not the `int*` written, so it cannot win the exact match and is excluded from the base-name re-decision',
      },
    ],
    unpaired:
      'a single generic row, whose property is the cross-fixture EQUALITY with `cpp-partial-spec-primary-first` asserted below',
  },
  {
    name: 'cpp-spec-lexical-shadowing',
    file: 'global.cpp',
    source: `
template <class T> struct Box { void save() {} };
template <> struct Box<bool> { void save() {} };
struct OuterSvc {
  Box<bool> b;
  void runOuter() { b.save(); }
};
`,
    extraFiles: {
      'ns.cpp': `
namespace N {
template <class T> struct Box { void save() {} };
template <> struct Box<bool> { void save() {} };
struct InnerSvc {
  Box<bool> b;
  void runInner() { b.save(); }
};
}
`,
    },
    rows: [
      {
        caller: 'runOuter',
        targets: ['Method:global.cpp:Box<bool>.save#0'],
        note: 'the GLOBAL specialization, from a field declared at global scope',
      },
      {
        caller: 'runInner',
        targets: ['Method:ns.cpp:N.Box<bool>.save#0'],
        note: 'LEXICAL SHADOWING: the namespace-local `N::Box<bool>` wins for a field inside `N`. Before the #2833 fix the workspace-wide index was consulted first: it offered two `Box<bool>` matches, declined, and fell through to the base-name walk — landing on a PRIMARY template for both services.',
      },
    ],
    unpaired:
      'both rows are the same generic spelling resolved from two different scopes; the claim is which declaration wins, and neither row is a control for the other',
  },
  {
    name: 'cpp-spec-cross-file',
    file: 'vec_primary.cpp',
    source: `
template <class T> struct Vec { void save() {} };
`,
    extraFiles: {
      'vec_bool.cpp': `
template <class T> struct Vec;
template <> struct Vec<bool> { void save() {} };
`,
      'svc.cpp': `
template <class T> struct Vec;
struct Svc {
  Vec<bool> vb;
  Vec<int> vi;
  void runBoolCrossFile() { vb.save(); }
  void runIntCrossFile() { vi.save(); }
};
`,
    },
    rows: [
      {
        caller: 'runBoolCrossFile',
        targets: ['Method:vec_bool.cpp:Vec<bool>.save#0'],
        note: 'NON-REGRESSION: a specialization declared in a DIFFERENT file than the instantiation binds through the workspace-wide index. This is the row that ruled out narrowing the exact-argument match to lexically visible candidates only — the scope chain of `svc.cpp` offers no `Vec` at all.',
      },
      {
        caller: 'runIntCrossFile',
        targets: ['Method:vec_primary.cpp:Vec.save#0~c:16619u1'],
        note: 'the PRIMARY template now binds cross-file too. Nothing matches `int` exactly and two workspace defs are registered under `Vec`, which used to be a flat decline; the base-name route now re-decides over the declarations that pin NO template arguments of their own, and exactly one of the two does — the primary. `Vec<bool>` is excluded by the same rule that keeps the sibling row above landing on it.',
      },
    ],
    unpaired:
      'both rows are generic instantiations reached across files; the claim is which declaration each binds, not a count against a non-generic control',
  },
  // ── C++ field DECORATION and QUALIFICATION ────────────────────────────────
  // The bare `Repo<User> repo;` rule was only one of the three the fix added;
  // the pointer and reference forms had no row at all until now, and the
  // qualified forms (three further rules, one per declarator shape and
  // depth-agnostic) none either. `cpp-qualified-non-generic-field` below pins
  // the half of that second group which is not about generics at all.
  {
    name: 'cpp-pointer-reference-generic-field',
    file: 'a.cpp',
    source: `
struct User {};
template <class T> struct Repo { void save(User x) {} };
struct Plain { void save(User x) {} };
struct Svc {
  Repo<User>* gp;
  Repo<User>& gr;
  Repo<Repo<User>> gn;
  Plain* cp;
  Plain& cr;
  void runGenericPtr(User u) { gp->save(u); }
  void runGenericRef(User u) { gr.save(u); }
  void runGenericNested(User u) { gn.save(u); }
  void runControlPtr(User u) { cp->save(u); }
  void runControlRef(User u) { cr.save(u); }
};
`,
    rows: [
      { caller: 'runControlPtr', targets: ['Method:a.cpp:Plain.save#1'], note: 'control, pointer' },
      {
        caller: 'runControlRef',
        targets: ['Method:a.cpp:Plain.save#1'],
        note: 'control, reference',
      },
      {
        caller: 'runGenericPtr',
        targets: ['Method:a.cpp:Repo.save#1~c:16619u1'],
        note: 'the `pointer_declarator` rule of the three the fix added — previously untested',
        pairsWith: 'runControlPtr',
      },
      {
        caller: 'runGenericRef',
        targets: ['Method:a.cpp:Repo.save#1~c:16619u1'],
        note: 'the `reference_declarator` rule — previously untested',
        pairsWith: 'runControlRef',
      },
      {
        caller: 'runGenericNested',
        targets: ['Method:a.cpp:Repo.save#1~c:16619u1'],
        note: 'nested `Repo<Repo<User>>` — the depth-aware argument scan must not stop at the inner `>`',
        pairsWith: 'runControlRef',
      },
    ],
  },
  {
    name: 'cpp-qualified-generic-field',
    file: 'a.cpp',
    source: `
struct Item {};
struct User {};
struct Payload { void reset() {} };
struct Plain { void save(User x) {} };
namespace std {
template <class T> struct vector { void push_back(Item x) {} };
template <class T> struct unique_ptr { void reset() {} };
}
namespace ns {
template <class T> struct Repo { void save(User x) {} };
}
namespace a { namespace b {
template <class T> struct Deep { void go(User x) {} };
} }
namespace a { namespace b { namespace c {
template <class T> struct Deeper { void go3(User x) {} };
} } }
namespace a { namespace b { namespace c { namespace d {
template <class T> struct Deepest { void go4(User x) {} };
} } } }
struct Svc {
  std::vector<Item> items;
  ns::Repo<User> r;
  a::b::Deep<User> d;
  std::vector<Item>* pitems;
  ns::Repo<User>& rr;
  std::unique_ptr<Payload> up;
  a::b::c::Deeper<User> deep3;
  a::b::c::d::Deepest<User> deep4;
  Plain plain;
  void runQualStd(Item i) { items.push_back(i); }
  void runQualNs(User u) { r.save(u); }
  void runQualDeep(User u) { d.go(u); }
  void runQualPtr(Item i) { pitems->push_back(i); }
  void runQualRef(User u) { rr.save(u); }
  void runQualUnique() { up.reset(); }
  void runQualDepth3(User u) { deep3.go3(u); }
  void runQualDepth4(User u) { deep4.go4(u); }
  void runQualControl(User u) { plain.save(u); }
};
`,
    rows: [
      {
        caller: 'runQualControl',
        targets: ['Method:a.cpp:Plain.save#1'],
        note: 'control: unqualified, non-generic field in the same struct',
      },
      {
        caller: 'runQualStd',
        targets: ['Method:a.cpp:std.vector.push_back#1~c:16619u1'],
        note: 'depth-1 qualifier, `std::vector<Item>` — the commonest real spelling of a generic member and the one the qualified rules exist for',
      },
      {
        caller: 'runQualNs',
        targets: ['Method:a.cpp:ns.Repo.save#1~c:16619u1'],
        note: 'depth-1 qualifier, user namespace `ns::Repo<User>`',
        pairsWith: 'runQualControl',
      },
      {
        caller: 'runQualPtr',
        targets: ['Method:a.cpp:std.vector.push_back#1~c:16619u1'],
        note: 'depth-1 qualifier, pointer form',
      },
      {
        caller: 'runQualRef',
        targets: ['Method:a.cpp:ns.Repo.save#1~c:16619u1'],
        note: 'depth-1 qualifier, reference form',
      },
      {
        caller: 'runQualDeep',
        targets: ['Method:a.cpp:a.b.Deep.go#1~c:16619u1'],
        note: 'depth-2 qualifier, `a::b::Deep<User>`',
        pairsWith: 'runQualControl',
      },
      {
        caller: 'runQualUnique',
        targets: ['Method:a.cpp:std.unique_ptr.reset#0~c:16619u1'],
        note: 'DELIBERATE LIMIT, measured: `std::unique_ptr<Payload>` types to `unique_ptr`, NOT deref-stripped to `Payload` — `Payload` also declares `reset()` and does not receive the edge. The qualifier is dropped and the template head kept, so smart-pointer transparency is not applied on this path. Flipping this row means implementing that transparency, which is a semantics expansion.',
      },
      {
        caller: 'runQualDepth3',
        targets: ['Method:a.cpp:a.b.c.Deeper.go3#1~c:16619u1'],
        note: 'depth 3 (`a::b::c::Deeper<User>`) was the DOCUMENTED BOUNDARY this file used to pin at empty, because the rules enumerated the INNER node and each level cost three more patterns. The rules now match the outer `qualified_identifier` instead, which is one node type whatever the depth, so the boundary is gone rather than moved.',
        // Was a PINNED NON-MATCH while qualifier depth 3 was uncaptured. The
        // depth-agnostic rules removed the boundary, so it is an ordinary pair.
        pairsWith: 'runQualControl',
      },
      {
        caller: 'runQualDepth4',
        targets: ['Method:a.cpp:a.b.c.d.Deepest.go4#1~c:16619u1'],
        note: 'depth 4, and the row that says the boundary was REMOVED and not merely raised by one: if depth were still enumerated per level, closing depth 3 would have left this one empty. Nothing in the query mentions a depth, so there is no next boundary to find.',
        pairsWith: 'runQualControl',
      },
    ],
  },
  {
    name: 'cpp-csharp-index-channel',
    file: 'a.cpp',
    source: `
#include "repo.h"
void runCppIncluded(User u) { Repo<User> r; r.save(u); }
`,
    extraFiles: {
      'repo.h': `
class User {};
template <class T> struct Repo { void save(T x) {} };
`,
      'Repo.cs': `
namespace Data {
  class Repo<T> { public void Save(T x) {} }
}
`,
      'A.cs': `
namespace App {
  class User {}
  class Svc {
    public void RunCsNoUsing(User u) { Repo<User> r = null; r.Save(u); }
    public void RunCsQualified(Data.Repo<User> r, User u) { r.Save(u); }
  }
}
`,
    },
    rows: [
      {
        caller: 'runCppIncluded',
        targets: ['Method:repo.h:Repo.save#1~c:132qlr3'],
        note: 'MIRROR: a C++ `#include` binds no name lexically — it is a textual include, not an import — so the workspace-wide index is the ONLY channel this site has. A grounding rule that required a lexical binding would delete this edge for every C++ program.',
      },
      {
        caller: 'RunCsNoUsing',
        targets: [],
        note: 'Roslyn reports CS0246 for Repo<User> in App without a namespace import.',
      },
      {
        caller: 'RunCsQualified',
        targets: ['Method:Repo.cs:Repo.Save#1'],
        note: 'The qualified parameter type binds Data.Repo<User>.Save(User).',
      },
    ],
    unpaired:
      'the C++ include and the two C# namespace spellings exercise visibility of constructed receiver types',
  },
  // ── C++ qualified fields that are not generic at all ──────────────────────
  // The qualified rules were written for `std::vector<Item>`, but the node they
  // match is the outer `qualified_identifier` — which is also what wraps a
  // PLAIN `ns::Address`. So the same three rules closed a much larger miss
  // than the generic one, and the rows below are that half.
  {
    name: 'cpp-qualified-non-generic-field',
    file: 'a.cpp',
    source: `
struct User {};
struct Other { void ping() {} };
struct Plain { void save(User x) {} };
namespace std {
struct string { void size() {} };
}
namespace ns {
struct Address { void city() {} };
}
struct Svc {
  std::string name;
  ns::Address addr;
  ns::Address* paddr;
  std::mutex mu;
  Plain plain;
  void runQualStdString() { name.size(); }
  void runQualNsStruct() { addr.city(); }
  void runQualNsPtr() { paddr->city(); }
  void runQualAbsent() { mu.ping(); }
  void runQualNonGenericControl(User u) { plain.save(u); }
};
`,
    rows: [
      {
        caller: 'runQualNonGenericControl',
        targets: ['Method:a.cpp:Plain.save#1'],
        note: 'control: unqualified, non-generic field in the same struct',
      },
      {
        caller: 'runQualStdString',
        targets: ['Method:a.cpp:std.string.size#0'],
        note: 'INTENDED, and the same accepted policy as `container-name-collision`, stated in C++: the qualifier is dropped and the tail `string` names a class this workspace really declares, so it binds. The annotation names `string`, so naming `string` is the right answer — a resolver that refused it would have to know which names are "someone else\'s", and this pipeline deliberately does not. Where the workspace does NOT declare the tail, the binding is simply absent (`runQualAbsent`), so the policy closes misses without minting edges.',
      },
      {
        caller: 'runQualNsStruct',
        targets: ['Method:a.cpp:ns.Address.city#0'],
        note: 'a plain `ns::Address addr;` — no template arguments anywhere. This member had no type binding at all before the qualified rules, which is why the fix is not describable as a generics fix.',
        // The one pair on a different axis: QUALIFIED against UNQUALIFIED rather
        // than generic against plain. It belongs in this sweep because the rules
        // that closed the qualified generic field closed this one with it, so a
        // narrowing of them has to fail here too.
        pairsWith: 'runQualNonGenericControl',
      },
      {
        caller: 'runQualNsPtr',
        targets: ['Method:a.cpp:ns.Address.city#0'],
        note: 'the `pointer_declarator` shape of the same thing, reached through `->`',
      },
      {
        caller: 'runQualAbsent',
        targets: [],
        note: 'THE OTHER HALF OF THE POLICY, pinned: `std::mutex mu;` reduces to `mutex`, which this workspace declares nowhere, so the field binds nothing and the call emits nothing. `struct Other` declares a `ping()` and does NOT receive the edge — dropping the qualifier widens what can MATCH, it does not invent a match.',
      },
    ],
  },
  // ── C++ `this->field.m()` ─────────────────────────────────────────────────
  // A `this`-head seed gap, not a generics one: the fold reads `this` out of a
  // per-function-scope typeBinding, and C++ deliberately synthesizes none
  // because it declares `this` to BE the enclosing class
  // (`resolveThisViaEnclosingClass`). So every `this->x.m()` chain folded to
  // nothing, for a generic member and a plain one alike.
  {
    name: 'cpp-this-head-field',
    file: 'a.cpp',
    source: `
struct User {};
template <class T> struct Repo { void save(User x) {} };
struct Plain { void save(User x) {} };
struct Svc {
  Repo<User> repo;
  Plain plain;
  void runThisGeneric(User u) { this->repo.save(u); }
  void runThisControl(User u) { this->plain.save(u); }
  void runBareGeneric(User u) { repo.save(u); }
  void runBareControl(User u) { plain.save(u); }
};
`,
    rows: [
      {
        caller: 'runBareControl',
        targets: ['Method:a.cpp:Plain.save#1'],
        note: 'BARE-RECEIVER CONTROL, non-generic: the spelling that always worked, so the two `this->` rows can be read as a statement about the HEAD and not about the member',
      },
      {
        caller: 'runBareGeneric',
        targets: ['Method:a.cpp:Repo.save#1~c:16619u1'],
        note: 'BARE-RECEIVER CONTROL, generic: same member as `runThisGeneric`, same target, different receiver spelling',
      },
      {
        caller: 'runThisControl',
        targets: ['Method:a.cpp:Plain.save#1'],
        note: 'THE CLASSIFYING ROW: `this->plain.save(u)` names no generic anywhere and emitted nothing either. Fixing it required seeding the chain head from the enclosing class for languages that declare `this` that way — the same provider flag Case 0.5 already used for a BARE `this` receiver.',
      },
      {
        caller: 'runThisGeneric',
        targets: ['Method:a.cpp:Repo.save#1~c:16619u1'],
        note: '`this->repo.save(u)` now matches both its non-generic sibling and its bare-receiver twin, which is the definition of fixed for this file',
        pairsWith: 'runThisControl',
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields(
  { ...matrixApi, register: ({ title, run }) => it(title, run) },
  CASES,
  (callTargets) => {
    const { expect } = matrixApi;
    // Which target a C++ instantiation lands on must be a function of the
    // arguments written, never of which declaration the file happens to write
    // first. Asserted as an EQUALITY between two independently-built fixtures
    // rather than against literals, so it states the property; the literals are
    // pinned by the four rows those fixtures already own.
    it('C++ specialization selection does not depend on declaration order', () => {
      expect({
        explicitBool: callTargets('cpp-spec-order-primary-first', 'runBool'),
        explicitInt: callTargets('cpp-spec-order-primary-first', 'runInt'),
        partial: callTargets('cpp-partial-spec-primary-first', 'runPtrArg'),
      }).toEqual({
        explicitBool: callTargets('cpp-spec-order-specialization-first', 'runBool'),
        explicitInt: callTargets('cpp-spec-order-specialization-first', 'runInt'),
        partial: callTargets('cpp-partial-spec-partial-first', 'runPtrArg'),
      });
    });
  },
);
