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
spelling. Argument-aware inherited-overload selection and associated/generic type
handling remain bounded follow-up work.

An index on a type the program declares (SWIFT-06) reads that type's own
`subscript` instead: `l[0].save()` on `l: Array<User>`, where the module declares
`class Array<T> { subscript(i: Int) -> Address }`, resolves to `Address.save`.

Sources: [receiver baseline](../../gitnexus/bench/receiver-resolution/BASELINE.md),
[Swift resolver](../../gitnexus/src/core/ingestion/languages/swift/scope-resolver.ts),
[override replay tests](../../gitnexus/test/integration/swift-parameterized-override-replay.test.ts).

## Planning candidates

| ID       | Evidence           | Gap or boundary                                                                                                          | Next planning step and acceptance                                                                                                           |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| SWIFT-01 | Fixed              | `indexElement` was visible but Swift had no elementTypeOf hook. `swiftElementType` now answers array sugar; the [walker spelling rows](../../gitnexus/test/integration/resolvers/receiver-chain-walker-spellings.test.ts) assert exact `User.save` / `Address.save` owners and keep dictionary and partial `[[User]]` indexes unresolved. Only a single integer-literal operand counts as an element: ranges (inline, grouped or held in a variable) and other operands (`repos[i]`) mint no receiver chain and stay unresolved. | Done. |
| SWIFT-04 | Fixed              | `repos[0].save()` on `repos: Array<User>` stayed unresolved because parameter capture kept only `Array`. The parameter binding now carries its written spelling as `declaredSpelling`, and `swiftElementType` answers `Array<T>` (and `Swift.Array<T>`); walker rows assert `User.save`, an `Array<Address>` decoy and an optional `Array<User>?`, while `Dictionary<Int, User>` stays unresolved. A module-declared `Array` takes SWIFT-06's subscript route first, so the spelling answers only for the standard type. | Done. |
| SWIFT-05 | Fixed              | `holder.users[0].save()` on a `[User]` field stayed unresolved: a property typed with array sugar produced no type binding at all, so the field step had no spelling to hand the index step. The property query now binds `[T]` and `[T]?` annotations (fields and locals) with their written spelling; walker rows assert `User.save`, an `[Address]` decoy, an optional field and a local, and a range on a field stays unresolved. `Array<T>` properties still bind only `Array` (follow-up once SWIFT-04's written spelling lands). | Done. |
| SWIFT-06 | Fixed (#4461)      | An index on a module-declared type that shares a standard container's name read the element off the spelling. Captures now record each `subscript` one plain operand can select (instance, one unlabeled parameter, in a class, struct, enum, actor or extension body; never a protocol requirement) as a `subscript` method with its concrete element type, an extension subscript is stamped onto the extended type so it counts as an overload, and `indexedTypeName` sends the index step to it whenever `Array` names a type the file can see (same module, or an imported one). Rows in [swift-shadowed-container-subscript.test.ts](../../gitnexus/test/integration/resolvers/swift-shadowed-container-subscript.test.ts). | Bounded, all left unresolved: a subscript returning a generic parameter, one declared in an `extension` (including a type whose body subscript an extension overloads, and every type conforming to a protocol whose extension declares a subscript, even where Swift would pick the type's own subscript), overloads (own or inherited) with different elements, two visible modules that both declare the name, and a module-qualified parameter type (`Coll.Array<User>`, whose binding keeps only `Coll`). An extension subscript is stamped onto the unique type its extension can name: in its own module first, otherwise among the modules its file imports and what they `@_exported import` (an extension in a dependent target still counts; a namesake in a module the file does not import is no candidate), with the written header choosing between `extension Bar`, `extension Foo.Bar` and `extension Coll.Array`. It stays ownerless, so a body subscript can still answer, when two visible types fit (swiftc rejects that) or when two types declared under extensions share the name; a header that cannot be read (escaped `` `Array` ``) falls back to the trailing name, as for extension methods. A one-file or non-importable module counts as visible, since discovery may have missed what imports it. Once stamped it counts wherever the type is indexed, including modules that do not import the extension, where the step declines although Swift would not see the overload. The index step's visibility follows `swiftIsGlobalNameFallbackPlausible` (owner stamping also follows `@_exported import`), so a file whose module identity is unknown still sees the type, and `private` / `fileprivate` are not modeled. |
| SWIFT-02 | Recorded boundary  | Inherited overload selection is bounded; fixed/variadic positives do not prove argument-label or generic-aware dispatch. | Specify one callable identity rule at a time and retain the current override replay positives and owner-mismatch negatives.                 |
| SWIFT-03 | Historical reports | The extraction, inheritance and module items below have not all been revalidated.                                        | Reproduce each item on a pinned base before assigning implementation priority. Record both reference resolution and extraction evidence.    |

## Code and regression entry points

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/swift/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/swift/scope-resolver.ts).
- [swift-hoisted-return-ownership.test.ts](../../gitnexus/test/integration/swift-hoisted-return-ownership.test.ts).
- [swift-parameterized-override-replay.test.ts](../../gitnexus/test/integration/swift-parameterized-override-replay.test.ts).
- [swift.test.ts](../../gitnexus/test/integration/resolvers/swift.test.ts).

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

| Gap                                   | Description                                          | Impact                          |
| ------------------------------------- | ---------------------------------------------------- | ------------------------------- |
| `switch` / `case` pattern binding     | `case let x as Foo:` not tracked                     | Enum pattern matching           |
| Tuple destructuring                   | `let (a, b) = fn()` not handled                      | Uncommon pattern                |
| `@Environment` / `@EnvironmentObject` | SwiftUI dependency injection — no AST representation | Would need heuristic resolution |
| `@Query` (SwiftData)                  | Property wrapper types not inferrable from AST       | SwiftData-specific              |
| `#if canImport(...)`                  | Conditional compilation not evaluated                | Cross-platform projects         |

## ✅ Historical extraction fixes

These entries record earlier fixes. They are not proof that every corresponding
receiver or cross-file form is covered by the current pipeline.

| Gap                               | Resolution                                                                                               | Commit    |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- | --------- |
| Cross-chunk implicit imports      | `addSwiftImplicitImports` now uses `allFileList` instead of chunk-only `files`                           | `956dfd0` |
| `private(set)` false positive     | Regex excludes `private(set)` / `fileprivate(set)` from unexported check                                 | `0a3cdce` |
| `if let` / `guard let` binding    | `extractIfGuardBinding` handles optional bindings                                                        | `16b1a63` |
| `await` / `try` unwrapping        | `unwrapSwiftExpression` strips wrappers before RHS analysis                                              | `16b1a63` |
| For-loop element type extraction  | `extractForLoopBinding` + `extractSwiftElementTypeFromTypeNode` + type_annotation population in type-env | `956dfd0` |
| `self` / `super` resolution       | `lookupInEnv` handles `self`/`super` via AST walk                                                        | `16b1a63` |
| Optional chaining `obj?.method()` | Handled via `optional_chaining_expression`                                                               | `16b1a63` |
| Initial inheritance capture       | First-specifier capture was added; this does not establish complete protocol-list coverage               | `16b1a63` |

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
