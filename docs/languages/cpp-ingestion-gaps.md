# C++ Ingestion Gaps

Audited on 2026-10-23 with freshly built production sources at `c35806d24` and
the accompanying benchmark changes. See the [measurement audit](receiver-resolution-audit.md)
for commands, target checks, exclusions and test limits. Historical reports below
remain separate from freshly measured receiver cases; broader ingestion is not
exhaustively assessed.

## Receiver shape snapshot

States below come from [baseline.json](../../gitnexus/bench/receiver-resolution/baseline.json).
The [harness](../../gitnexus/bench/receiver-resolution/measure.mjs) defines each
spelling and its N/A reason. RESOLVES requires the exact expected declaration ID
and no same-named call to a different owner. WRONG-TARGET records incorrect edges.

| Shape                   | Recorded state | Expression or exclusion                                                                                           |
| ----------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `pointerArrowChain`     | RESOLVES       | `svc->getUser()->save();`                                                                                         |
| `valueDotChain`         | RESOLVES       | `svc2.getUser()->save();`                                                                                         |
| `plainChain`            | RESOLVES       | `svc->getUser()->save();`                                                                                         |
| `plainDeepChain`        | RESOLVES       | `svc->getUser()->addr.save();`                                                                                    |
| `optionalChain`         | N/A            | C++ has no optional-chaining operator.                                                                            |
| `nonNullAssert`         | N/A            | C++ has no non-null assertion operator.                                                                           |
| `awaitParen`            | VISIBLE-GAP    | `(co_await getUserAsync()).save();`                                                                               |
| `explicitTypeArgs`      | VISIBLE-GAP    | `svc->getTyped<User>()->save();`                                                                                  |
| `indexElement`          | RESOLVES       | `repos[0].save();`                                                                                                |
| `fieldReceiverCall`     | RESOLVES       | `this->repo.save();`                                                                                              |
| `decoratedReceiverBase` | N/A            | C++ `this` is implicitly a pointer with no written decoration; the pointer base is measured by pointerArrowChain. |
| `decoratedFieldType`    | RESOLVES       | `this->repo->save();`                                                                                             |

The canonical `plainChain` now executes `svc->getUser()->save()` and resolves to `User.save`; the separate pointer-arrow and value-dot controls also resolve. The old N/A meant duplicate coverage, not a failed plain chain. Deep-chain, indexed and field-receiver cases also reach their exact expected owners. `explicitTypeArgs` remains a visible gap: reading `getTyped<User>()` does not generally substitute its declared return type `T` with `User`.

## Planning candidates

| ID     | Evidence       | Gap or boundary                                                                                       | Next planning step and acceptance                                                                                                                                        |
| ------ | -------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CPP-01 | Measured gap   | `explicitTypeArgs` has no call edge and records a receiver drop.                                      | Tie substitutions to the selected declaration and explicit arguments. Test exact owners, ambiguous overloads and unknown mappings; preserve conversion-only suppression. |
| CPP-02 | Boundary audit | Qualified factories, aliases and headers have dedicated regression suites beyond this matrix.         | Retain namespace and alias ownership checks while extending templates. Evaluate header classification jointly with C rather than treating the C all-N/A row as success.  |
| CPP-03 | Measured gap   | `(co_await getUserAsync()).save()` is VISIBLE-GAP despite an awaiter declaring `User await_resume()`. | Trace coroutine result typing; require User.save and retain an unknown awaiter negative. The minimal C++20 probe passed a compiler syntax check.                         |

## Code and regression entry points

Run `npm run test:conformance:cpp` from a built `gitnexus/` checkout.

The [configuration tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/incremental-resolution-config.test.ts)
verify the published `IMPORTS` edge when `compile_flags.txt` redirects an
unchanged include to a same-named header in another directory (#4544).
The analyzer compares effective search paths even when Git ignores the
flags file or the compilation database lives under `build/`.

The [shadowed vector fixture](../../gitnexus/test/fixtures/compiler-conformance/cpp-shadowed-vector/)
checks a workspace `vector<User>` whose `constexpr operator[]` returns `Address` (#4461).
Lookup starts where the container type was written. An exact subscript can
return a known class or one of the template arguments. Built-in `int`
offsets such as `i + 1` retain the exact key when `i` is a direct function
parameter. Private operators, specializations and keys with unknown types
may leave the receiver unresolved.
The [operand tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/collection-index-operands.test.ts)
also check member reads and `using std::vector`.

The [subscript qualifier fixture](../../gitnexus/test/fixtures/compiler-conformance/cpp-subscript-qualifiers/)
distinguishes a mutable container of `const User` from a const container of
`User`. The container's qualifiers determine which `operator[]` applies.
The returned object's qualifiers and value category then determine which
method it can call. For example, `xs[0].save()` selects the const overload
when a by-value subscript returns `T` and `T` is `User const`.
The fixture also distinguishes `const char*` and `const wchar_t*` keys
when the two operators return different classes.

The [namespace tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-namespace-order-boundaries.test.ts)
check that `detail::run()` inside an out-of-line `api::Task::resume()`
finds `api::detail` first, while `::detail::run()` starts at global scope.

The [function pointer tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/callable-value-flow.test.ts) use a written signature to select an overload
and leave untyped overload sets unresolved. The [C++20 tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-trailing-requires.test.ts)
keep declarations with different trailing `requires` clauses distinct (#4691).
The identity includes namespace qualifiers and argument tokens even for known
predicates. `alpha::enabled_v<T>`, `beta::enabled_v<T>` and `alpha::enabled_v<T*>`
stay distinct. Spacing and comments between tokens do not affect the identity.
An opaque trailing predicate still carries no satisfaction verdict.

The [redeclaration fixture](../../gitnexus/test/fixtures/compiler-conformance/cpp-redeclarations/)
checks that a visible prototype and its definition contribute one candidate
(#4500). The definition keeps defaults from the header. With only prototypes,
the fixture checks both header orders against Clang for ordinary calls,
qualified names and argument-dependent lookup. The last visible declaration
is the target. Defaults from earlier declarations remain available. A typed
parameter contributes its namespace to lookup just like a local variable.
The name of a function pointer declared with `using` or `typedef` does
not associate an unrelated class of the same name. A namespace function
can still be reached through a using declaration or a reopened namespace.
The [callback tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-toplevel-const-redeclarations.test.ts)
also distinguish pointer aliases for `void()` and `void(int)` when the
visible function takes a callback. They repeat the check with an alias
from a forwarding header on both a fresh parse and a cache hit.
If `api::v3` is inline, a caller in a reopened `api` can use `take`
after including the header that declares it. A call before the include
or outside `api` still needs its own visible declaration. A member
defined outside its class retains access to its enclosing namespace.
The [dependent-base fixture](../../gitnexus/test/fixtures/lang-resolution/cpp-two-phase-dependent-base-ns/derived.h)
checks that `compute()` finds the free function in the included namespace.
An explicit `this->compute()` selects the base method. A bare call to a
member found only in the dependent base stays unresolved.
The [default argument tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-toplevel-const-redeclarations.test.ts)
exclude defaults from an unseen header, with and without an indexed body.
Top-level `const` on a by-value argument or on a pointer leaves the
signature unchanged.
The pointee's `const` still distinguishes overloads. Ordinary, qualified and
argument-dependent lookup use the same rule. Multiple bodies and separate
file-local functions remain distinct. A qualified factory call targets the
body, while its return type can use a declaration in a visible header,
including one reached through a forwarding header.

The [C++ query tests](../../gitnexus/test/unit/tree-sitter-queries.test.ts)
check out-of-line member definitions at different namespace depths (#4500).
The provider reads the terminal name from the qualified declarator. The
tests cover destructors, conversion and arithmetic operators, and methods
returning pointers or references.

The [Clang fixture](../../gitnexus/test/fixtures/compiler-conformance/cpp-constraint-order/)
checks the conservative ordering rule from #1897 for free functions,
argument-dependent lookup, qualified calls and member templates. For otherwise equivalent
parameter shapes, an extra qualified or externally defined concept needs
evidence of satisfaction before it can break a tie. One combination of named concepts must strictly imply
every alternative. The [ordering tests](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-constrained-overloads.test.ts)
cover conjunction, disjunction and incomparable candidates. They also check
that a member overload with an unproven extra concept cannot win.
A qualified call with a single constrained candidate still checks the
requirements. For instance, a floating-point argument rules out a template
that requires an integral type.
Templates with non-type parameters keep their parameter list in the
declaration identity. For example, `int N` and `long N` distinguish two
overloads even when both also take a type parameter. The Clang fixture
checks a named concept ending in `_v` with signed integer spellings.
Templates with the same plain trailing type pack can compare constraints on
the fixed arguments, even if the pack is empty or heterogeneous. Constraints
on pack elements and fold expressions still require substitution.
A defaulted type
parameter can participate when the arguments deduce it. Dependent defaults
and simple, type, compound and nested requirements retain their identity.
Before ordering, a false concept can rule out a declaration. In the Clang
fixture, a non-type parameter prevents ordering, yet the trailing
`requires Disabled<T>` still rules out one overload of `mixed`. An unknown
alternative in a disjunction keeps the declaration in play. The provider
recognizes preceding unary concepts in enclosing scopes defined by a boolean literal,
a known standard type trait or a direct comparison of `sizeof(T)` with an
integer. An inner variable template and its specializations hide an outer
concept only after the primary declaration, even if the call comes later.
Deducing `T` from `T&` or `T*` retains the scalar width. The size of
`long`, a pointer or a class remains undecided and cannot break a tie.
For `Small<T> || Integral<T>`, a proven integral trait suffices even when
the size of `T` is unknown.
For a single by-value parameter `T`, deduction drops references and top-level
`const` and `volatile`. A parameter `T&` preserves the qualifiers. The
[trait fixture](../../gitnexus/test/fixtures/compiler-conformance/cpp-deduced-traits/Traits.cpp)
checks deduced and explicit template arguments and two rejected calls against Clang.
A requirement which cannot be evaluated must be common to every alternative
unless another branch proves the winning constraint. For example, `A<T>`
subsumes `A<T> || B<T>`, but a call might satisfy only `B<T>`.
Repeating a boolean variable template does not imply subsumption.
Local variable templates can shadow standard
trait names. Explicit specializations leave the predicate undecided.
The provider skips general concept expansion, arbitrary substitution
and ordering beyond the normalization limits.
CPP-01 and CPP-03 remain open.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/cpp/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/cpp/scope-resolver.ts).
- [cpp-qualified-template-review.test.ts](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-qualified-template-review.test.ts).
- [cpp-qualified-factory-review.test.ts](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-qualified-factory-review.test.ts).
- [cpp-qualified-receiver-boundaries.test.ts](../../gitnexus/tools/compiler-conformance/cpp/test/resolution/cpp-qualified-receiver-boundaries.test.ts).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
