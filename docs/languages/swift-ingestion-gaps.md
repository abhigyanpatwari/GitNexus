# Swift Ingestion Gaps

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

| Shape                   | Recorded state | Expression or exclusion                                                                    |
| ----------------------- | -------------- | ------------------------------------------------------------------------------------------ |
| `plainChain`            | RESOLVES       | `svc.getUser().save()`                                                                     |
| `plainDeepChain`        | RESOLVES       | `svc.getUser().address.save()`                                                             |
| `optionalChain`         | RESOLVES       | `svc.getUser().optionalAddress?.save()`                                                    |
| `nonNullAssert`         | RESOLVES       | `svc.getUser().optionalAddress!.save()`                                                    |
| `awaitParen`            | RESOLVES       | `(await svc.getUserAsync()).save()`                                                        |
| `explicitTypeArgs`      | N/A            | Swift infers generic parameters; there is no call-site type-argument spelling on a method. |
| `indexElement`          | RESOLVES       | `repos[0].save()`                                                                          |
| `fieldReceiverCall`     | RESOLVES       | `self.repo.save()`                                                                         |
| `decoratedReceiverBase` | N/A            | Swift `self` carries no type decoration.                                                   |
| `decoratedFieldType`    | RESOLVES       | `self.repo?.save()`                                                                        |

## Verified receiver coverage

Swift is registered in `SCOPE_RESOLVERS`. Optional grammar availability is an
environment condition, not a global Node 22 blocker.

The combined #3666/#3667 implementation resolves the typed Swift benchmark cells
`plainChain`, `plainDeepChain`, `optionalChain`, `nonNullAssert` and `awaitParen`,
and `indexElement` resolves through the provider's `elementTypeOf` (SWIFT-01).
Hoisted return lookup checks declaration ownership. Exact captured fixed/variadic
Swift override replay has positive regression controls; this does not establish
argument-label or generic-aware overload completeness.

`swiftElementType` reads the element out of array sugar (`[User]`, also through
`?[` / `![` on an optional array) and declines dictionaries and every other
spelling. The overload checks below cover written argument types. Associated types
and generic substitutions remain follow-up work.

An index on a type the program declares (SWIFT-06) reads that type's own
`subscript` instead: `l[0].save()` on `l: Array<User>`, where the module declares
`class Array<T> { subscript(i: Int) -> Address }`, resolves to `Address.save`.

Sources: [receiver baseline](../../gitnexus/bench/receiver-resolution/BASELINE.md),
[Swift resolver](../../gitnexus/src/core/ingestion/languages/swift/scope-resolver.ts),
[override replay tests](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-parameterized-override-replay.test.ts).

## Planning candidates

| ID       | Evidence           | Gap or boundary                                                                                                          | Next planning step and acceptance                                                                                                           |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| SWIFT-01 | Fixed              | `indexElement` was visible but Swift had no elementTypeOf hook. `swiftElementType` now answers array sugar; the [walker spelling rows](../../gitnexus/tools/compiler-conformance/swift/test/resolution/receiver-chain-walker-spellings.test.ts) assert exact `User.save` / `Address.save` owners and keep dictionary and partial `[[User]]` indexes unresolved. Only a single integer-literal operand counts as an element: ranges (inline, grouped or held in a variable) and other operands (`repos[i]`) mint no receiver chain and stay unresolved. | Done. |
| SWIFT-04 | Fixed | A named array parameter supplies its element after Swift name lookup establishes the standard array in the declaring scope. The resolver checks local and imported declarations, package and file access, and re-exports. Variadics retain their outer array. Optional containers and elements require a valid unwrap at the index or member access. A rebound name, generic parameter, or ambiguous array declaration can leave the call unresolved. | Done. |
| SWIFT-05 | Fixed              | `holder.users[0].save()` on a `[User]` field stayed unresolved: a property typed with array sugar produced no type binding at all, so the field step had no spelling to hand the index step. The property query now binds `[T]` and `[T]?` annotations (fields and locals) with their written spelling; walker rows assert `User.save`, an `[Address]` decoy, an optional field and a local, and a range on a field stays unresolved. `Array<T>` properties still bind only `Array` (follow-up once SWIFT-04's written spelling lands). | Done. |
| SWIFT-06 | Fixed (#4461)      | An index on a module-declared type that shares a standard container's name read the element off the spelling. Captures now record each `subscript` one plain operand can select (an instance subscript callable with one unlabeled argument, including defaulted and variadic parameters, in a class, struct, enum, actor or extension body; never a protocol requirement) as a `subscript` method with its concrete element type, an extension subscript is stamped onto the extended type so it counts as an overload, and `indexedTypeName` sends the index step to it whenever `Array` names a type the file can see (same module, or an imported one). Rows in [swift-shadowed-container-subscript.test.ts](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-shadowed-container-subscript.test.ts). | Generic or aliased results, unknown access or isolation, effectful getters, conditions and ambiguous overloads can leave the call unresolved. The Swift resolver checks integer-literal fit and preference. Each viable result is looked up in its declaration's scope, including for inherited overloads. An extension subscript is stamped onto the unique type its extension can name: in its own module first, otherwise among the modules its file imports and what they `@_exported import` (an extension in a dependent target still counts; a namesake in a module the file does not import is no candidate), with the written header choosing between `extension Bar`, `extension Foo.Bar` and `extension Coll.Array`. A nested declaration under an extension takes its enclosing path from that extension’s header. If multiple visible declarations still match the full name, the extension stays ownerless. Escaped names in extension headers and owner declarations use the same canonical spelling. A one-file or non-importable module counts as potentially visible, since discovery may have missed what imports it. An extension with uncertain import visibility can still prevent the body subscript from answering. |
| SWIFT-02 | Partially covered | Unqualified lookup considers inherited methods. Written argument types can distinguish some same-label member overloads. | Keep ambiguous calls unresolved until the resolver can prove visibility, generic substitutions and associated types. |
| SWIFT-03 | Historical reports | The extraction, inheritance and module items below have not all been revalidated.                                        | Reproduce each item on a pinned base before assigning implementation priority. Record both reference resolution and extraction evidence.    |

## Code and regression entry points

Run `npm run test:conformance:swift` from a built `gitnexus/` checkout.

The [configuration tests](../../gitnexus/tools/compiler-conformance/swift/test/resolution/incremental-resolution-config.test.ts)
move a library target in a tracked or Git-ignored `Package.swift`. When
`Package@swift-6.4.swift` overrides the base manifest, editing only the
versioned file also redirects the unchanged client's import. Each case
compares an ordinary analysis with a fresh index (#4544).

The [result-context fixture](../../gitnexus/test/fixtures/compiler-conformance/swift-result-context/)
checks helpers on a concrete enum and a test suite across files (#3426).
After owner and argument-label lookup, a direct return or a typed initializer
can distinguish overloads with the same inputs and different results. Only
the whole expression receives that expected type, including a call wrapped
in `try`, `try!`, or `await`. An async overload needs an explicit `await`.
`try?` changes optionality and does not pass the expected type through.
Nested calls, generic substitutions and unproven aliases can still leave a tie. The
[implicit call tests](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-top-level-overloads.test.ts)
place an unrelated overload before the pair to check that registration
order cannot hide a result-only tie.

The [visibility fixture](../../gitnexus/test/fixtures/compiler-conformance/swift-return-visibility/)
checks that the declaring type and its extensions in the same file can call
a private method. A free function or unrelated type in that file can only
select an accessible overload. This also applies to an implicit call in a
subclass or its extension. The compiler can select an accessible method
returning a subtype even when a private method returns the exact expected
type. If both a base result and a subclass
result can satisfy the context, the call can remain ambiguous.
An unrelated macro can disable overload ranking without changing an
explicitly private method's visibility. A private extension still supplies
a file-level default for its members.
Explicit returns preserve the expected result inside conditions, loops
and switch cases. When an `if` or `switch` supplies the value, its
single-expression branches inherit that result. Conditions, switch subjects,
closures and nested functions have their own contexts.

When input lists differ, literal arguments can exclude incompatible
standard scalar parameters. Unknown arguments, shadowed types, added
conformances and competing literal conversions can leave several input
lists. The expected result never chooses between those lists.

The [label fixture](../../gitnexus/test/fixtures/compiler-conformance/swift-inherited-labels/) checks that `step(base:)` reaches
the parent and `step(child:)` reaches the child in both type bodies and extensions
(#4664). In the [inherited overload tests](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-inherited-overloads.test.ts),
both `choose("x")` and `chooser.choose("x")` stay ambiguous when the resolver
lacks the argument types to distinguish an inherited `String` parameter from
a local `Any`. When the labels and parameter types match, the override wins.

For [member calls with matching labels and arity](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-overload-argument-types.test.ts),
written argument types can identify one visible overload (#4688). A nested
type can call its enclosing type's private overload. In the same file, an
unrelated type can only call the accessible overload taking the protocol.
An inherited method with different labels does not compete. Multiple visible owners with
matching labels or ambiguous type names can still prevent selection.
The [top-level overload tests](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-top-level-overloads.test.ts)
distinguish uppercase functions under `#if` from initializers and check argument
labels across files. Import paths and compilation conditions do not declare
types. For example, `import Foundation` leaves a project type named `Foundation`
available to distinguish overloads.
The [identifier tests](../../gitnexus/test/unit/scope-resolution/swift/overload-type-facts.test.ts)
check those declaration counts and the first Unicode code point of a name,
including lowercase `ß`, uppercase `ẞ` and backtick-escaped names.
The [callback tests](../../gitnexus/tools/compiler-conformance/swift/test/resolution/callable-value-flow.test.ts) cover a copied function passed to `invoke`.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/swift/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/swift/scope-resolver.ts).
- [swift-hoisted-return-ownership.test.ts](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-hoisted-return-ownership.test.ts).
- [swift-parameterized-override-replay.test.ts](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift-parameterized-override-replay.test.ts).
- [swift.test.ts](../../gitnexus/tools/compiler-conformance/swift/test/resolution/swift.test.ts).

## Historical reports requiring revalidation

The older backlog below is not a fresh feature matrix. Reproduce each item through
the current scope-resolution pipeline before treating it as open or resolved.
TypeEnv extraction support alone does not prove reference resolution.

## 🔴 High Priority

### Type Inference

| Gap                                      | Description                                                                                                    | Impact                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Optional bindings inside for-loop bodies | Re-test capture ownership and scope type bindings; the old call-processor re-parse diagnosis no longer applies | Requires a current positive/negative fixture |
| `while let` binding                      | `while let x = iter.next()` not in `DECLARATION_NODE_TYPES`                                                    | Uncommon but valid Swift pattern             |

### Call Resolution

| Gap                                        | Description                                                                                                                                                               | Impact                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `await expr` / `try expr` as call wrappers | `await_expression` and `try_expression` wrap `call_expression` — call extraction queries match but the outer wrapper can interfere with receiver resolution in some paths | Most cases work via `unwrapSwiftExpression` but edge cases remain |
| Trailing closures                          | `items.map { $0.save() }` — `$0` type not inferrable                                                                                                                      | Functional-style Swift code                                       |

## 🟡 Medium Priority

### Symbol Extraction

| Gap                     | Description                                                             | Impact                                |
| ----------------------- | ----------------------------------------------------------------------- | ------------------------------------- |
| Enum `case` as callable | `MyEnum.case` calls are member-form, not caught by constructor fallback | Enum-heavy code (Result, State enums) |
| Subscript declarations  | Only scope-level `subscript` defs for the index step (SWIFT-06); no graph nodes | Protocol conformance tracking         |
| Operator overloads      | `static func + (lhs:, rhs:)` not captured                               | Mathematical types                    |
| `deinit`                | `deinit {}` not captured                                                | Minor — rarely called explicitly      |
| Macro declarations      | `@macro` / `#macro` (Swift 5.9+) not captured                           | Swift macro ecosystem is growing      |

### Heritage / Inheritance

| Gap                             | Description                                                                                                | Impact                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Multiple inheritance specifiers | Verify all parent/protocol captures and emitted edges for `class Foo: Bar, P1, P2` on the current provider | Historical first-specifier report needs revalidation |
| Generic constraints             | `class Foo<T: Equatable>` — bounds not tracked                                                             | Advanced generics                                    |
| Conditional conformance         | `extension Array: P where Element: Q` — `where` clause not processed                                       | Cross-platform code                                  |
| Protocol composition            | `typealias Codable = Encodable & Decodable` — not expanded                                                 | Type alias resolution                                |

### Export / Visibility

| Gap                          | Description                                         | Impact                                               |
| ---------------------------- | --------------------------------------------------- | ---------------------------------------------------- |
| Nested function declarations | Inner `func` marked as exported — should be private | Conservative resolution still correct (over-exports) |

### Module / Import

| Gap                       | Description                           | Impact                           |
| ------------------------- | ------------------------------------- | -------------------------------- |
| `@testable import`        | Test target imports treated as opaque | Test file cross-references       |
| Cross-package SPM imports | External package symbols not resolved | Only affects multi-package repos |
| `@_exported import`       | Module re-exports not tracked         | Framework wrapper patterns       |

## 🟢 Low Priority

### Type Inference

| Gap                                | Description                                                                                 | Impact                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------- |
| `switch` / `case` pattern binding  | `case let x as Foo:` not tracked                                                            | Enum pattern matching   |
| Tuple destructuring                | `let (a, b) = fn()` not handled                                                             | Uncommon pattern        |
| `@Query` without a type annotation | `@Query(FetchDescriptor<T>()) var items` names `T` only in the initializer, so no USES edge | SwiftData-specific      |
| `@Model` / `@Relationship`         | `@Relationship(deleteRule: .cascade) var entries: [T]` gets no edge from the model to `T`   | SwiftData model graph   |
| `#if canImport(...)`               | Conditional compilation not evaluated                                                       | Cross-platform projects |

## ✅ Historical extraction fixes

These entries record earlier fixes. They are not proof that every corresponding
receiver or cross-file form is covered by the current pipeline.

| Gap                                   | Resolution                                                                                                                                                                                                                                       | Commit    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| Cross-chunk implicit imports          | `addSwiftImplicitImports` now uses `allFileList` instead of chunk-only `files`                                                                                                                                                                   | `956dfd0` |
| `private(set)` false positive         | Regex excludes `private(set)` / `fileprivate(set)` from unexported check                                                                                                                                                                         | `0a3cdce` |
| `if let` / `guard let` binding        | `extractIfGuardBinding` handles optional bindings                                                                                                                                                                                                | `16b1a63` |
| `await` / `try` unwrapping            | `unwrapSwiftExpression` strips wrappers before RHS analysis                                                                                                                                                                                      | `16b1a63` |
| For-loop element type extraction      | `extractForLoopBinding` + `extractSwiftElementTypeFromTypeNode` + type_annotation population in type-env                                                                                                                                         | `956dfd0` |
| `self` / `super` resolution           | `lookupInEnv` handles `self`/`super` via AST walk                                                                                                                                                                                                | `16b1a63` |
| Optional chaining `obj?.method()`     | Handled via `optional_chaining_expression`                                                                                                                                                                                                       | `16b1a63` |
| Initial inheritance capture           | First-specifier capture was added; this does not establish complete protocol-list coverage                                                                                                                                                       | `16b1a63` |
| SwiftUI / SwiftData property wrappers | Framework `@Environment(T.self)`, annotated object wrappers and array `@Query` refer to the visible model declaration. Resolution preserves owners and generic arguments. Unproven imports, wrapper identity or operands produce a type-reference refusal. | #4561 |

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
