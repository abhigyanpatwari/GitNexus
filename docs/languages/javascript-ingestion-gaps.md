# JavaScript Ingestion Gaps

The project audit compares `ea43438b3` and `d9febe8ef` on the same inputs. The [receiver snapshot](receiver-resolution-audit.md) uses the earlier `c35806d24` benchmark. Both measurements cover specific fixtures.

## ECMAScript audit

The [project matrix and Test262 audit](../../gitnexus/tools/compiler-conformance/README.md#javascript-and-typescript-audit) measure separate contracts. The project audit compares call sites, rejected members and the identities of published callers and targets against TypeScript with `checkJs`. It covers only the declaration families in the [fixture manifest](../../gitnexus/tools/compiler-conformance/javascript/fixtures.json).

On 16 JavaScript projects the graph matched the compiler in 6 at baseline and all 16 after the changes. The provider parsed all 16. The strict audit passed 15 because the installed grammar still needs recovery for `javascript-keyword-exports`.

With TypeScript 7.1.2 and `checkJs`, all 205 distinct compiler calls matched the published caller and target, up from 84 at the same sites on `ea43438b3`. The comparison uses the project, file and full call span. An aggregate edge needs a matching source binding at each call. The [worker tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/constructor-assertions.test.ts) also check that adding an unrelated assignment leaves both branches of a JavaScript receiver call unchanged after cache replay.

The [JSDoc tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/jsdoc-member-result.test.ts) check the declaration that owns each nested type reference. The [generator tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/generator-results.test.ts) check saved iterators, writes to `next` and the two branches of `IteratorResult` on cold indexing and replay. For a fresh call such as `const step = seq().next()`, a declared `next` result can also identify `step.value.save()` when the arguments satisfy the signature and the result stays private.

The [Test262 run at `3bdf15a`](https://github.com/tc39/test262/tree/3bdf15a6e251c469fea90cc613486b84272785a7) covers 25,062 files and 46,370 mode variants, including both script modes of a metadata-bearing source without a `.js` suffix. Each row separates the installed grammar from the provider and the independent Babel span comparison on valid inputs. Groups follow this checkout's feature catalogue. Recovery means an error or missing token. It says nothing about which early error the parser recognized.

| Test262 group | Valid raw parses | Valid provider parses | Valid inputs with matching spans | Parse negatives with recovery | Parse negatives accepted |
| --- | ---: | ---: | ---: | ---: | ---: |
| Language | 35,903 / 36,012 | 36,012 / 36,012 | 36,012 / 36,012 | 1,945 / 8,098 | 6,153 |
| Legacy script syntax | 1,280 / 1,287 | 1,287 / 1,287 | 1,287 / 1,287 | 6 / 12 | 6 |
| Proposal flags | 108 / 505 | 108 / 505 | 108 / 505 | 456 / 456 | 0 |

On the same inputs at `ea43438b3`, 36,836 of 37,299 valid language and legacy script variants matched Babel. Tree-sitter reported syntax errors or missing tokens in 116. A further 347 had clean trees with different spans. These include [contextual keywords](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/contextual-keywords.test.ts), [resource bindings](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/resource-bindings.test.ts) and [labelled blocks](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/statement-blocks.test.ts). For example, `{length: 3000}[42]` contains a block and an array expression. Reading it as a property lookup would invent a receiver.

The variants with exact agreement contain 1,416,858 checked spans, up from 1,405,605 in the variants that matched at baseline. No syntax-negative inputs were rewritten. The tolerant parser still accepts strict-mode constructs such as `with`. These totals measure source ranges. The separate compiler fixtures check declaration ownership and graph edges.

[Legacy script syntax](../../gitnexus/src/core/ingestion/languages/javascript/legacy-script-syntax.ts) covers HTML-like comments and non-strict call assignment targets. The [tests](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/legacy-script-syntax.test.ts) check the source boundaries and distinguish assignments from ordinary calls, loops and comparisons. The Test262 group name `annexB` follows the [specification](https://tc39.es/ecma262/2026/#sec-additional-ecmascript-features-for-web-browsers).

[Babel's proposal plugins](https://babeljs.io/docs/babel-parser#plugins) parse all 505 valid proposal variants when enabled by the corresponding Test262 feature tags. The provider still needs error recovery on 205 deferred imports, 176 source-phase imports and 16 decorator cases. These 397 variants have reference spans, but the recovered trees cannot prove a match.

The [package tests](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/conditional-modules.test.ts) distinguish an explicit CommonJS package from an unspecified format, an unnamed package boundary from its parent, and Node ESM lookup from compiler-assisted mixed projects. The [member tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/class-value-members.test.ts) check both grammars and disk replay. Fields named `static` or `readonly` remain ordinary properties. Opposite-side fields of the same name have position-qualified IDs.

Separate [object method tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/direct-literal-calls.test.ts) and [nested call tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/nested-literal-calls.test.ts) check which function runs before and after a write, including calls through a saved method. In `button.setup().click()`, a copied `setup` can return the new button even though the original object owns the method declaration. The tests check the owner of each call and the callback selected after a write on fresh and replayed indexes. For repeated calls such as `run(button.click = save)` followed by `run(button.click = print)`, the helper’s call to `button.click()` can reach both functions. A direct click between those calls reaches only `save`. The fixtures check both languages, block shadowing and intervening setters. Conditional returns and copies made after writes still need broader verification.

## Receiver shape snapshot

States below come from [baseline.json](../../gitnexus/bench/receiver-resolution/baseline.json).
The [harness](../../gitnexus/bench/receiver-resolution/measure.mjs) defines each
spelling and its N/A reason. RESOLVES requires the exact expected declaration ID
and no same-named call to a different owner. WRONG-TARGET records incorrect edges.

| Shape                   | Recorded state | Expression or exclusion                                                       |
| ----------------------- | -------------- | ----------------------------------------------------------------------------- |
| `plainChain`            | RESOLVES       | `svc.getUser().save();`                                                       |
| `untypedChain`          | VISIBLE-GAP    | `svc.getUser().save();` (intentional untyped control)                         |
| `plainDeepChain`        | RESOLVES       | `svc.getUser().address.save();`                                               |
| `optionalChain`         | RESOLVES       | `svc?.getUser().save();`                                                      |
| `nonNullAssert`         | N/A            | JavaScript has no non-null assertion operator.                                |
| `awaitParen`            | RESOLVES       | `(await svc.getUserAsync()).save();`                                          |
| `explicitTypeArgs`      | N/A            | JavaScript has no type-argument syntax.                                       |
| `indexElement`          | RESOLVES       | `repos[0].save();`                                                            |
| `fieldReceiverCall`     | RESOLVES       | `this.repo.save();`                                                           |
| `decoratedReceiverBase` | N/A            | JavaScript method receivers carry no type decoration.                         |
| `decoratedFieldType`    | N/A            | JavaScript fields carry no declared type, so there is no decoration to strip. |

JSDoc supplies the types in the passing plain, deep, optional, awaited and indexed chains. `indexElement` resolves with `@param {User[]} repos` through the provider's array-only `elementTypeOf` hook. `untypedChain` is an intentional negative control, not a request to guess a target from its method name.

## Planning candidates

| ID            | Evidence         | Gap or boundary                                                           | Next planning step and acceptance                                                                                                                                             |
| ------------- | ---------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JAVASCRIPT-01 | Fixed            | A typed array did not establish the receiver type for `repos[0].save()`. | The provider now answers the index route for array spellings only (`jsArrayElementType`). [The typed-array fixture](../../gitnexus/test/fixtures/lang-resolution/javascript-typed-array-index/) requires the exact `User.save` for `{User[]}`, `{Array<User>}` and `@type` locals, `Decoy.save` for a `Decoy[]` decoy, and no target for a partial `User[][]` index, an untyped receiver, an indexed `Map<string, User>` / `Promise<User>`, a named bracket property (`repos['extra']`) or a non-literal key (`repos[k]`). Element dispatch requires a JavaScript Number literal with an integral value from 0 through 4,294,967,294 and a concrete element type. A local `Array` or `ReadonlyArray` declaration can shadow the container. A JSDoc template parameter or local typedef can shadow the element name. A JSDoc import can supply a type or only a value. The provider leaves the call unresolved when the local import cannot distinguish these cases. |
| JAVASCRIPT-02 | Negative control | `untypedChain` remains VISIBLE-GAP by design.                             | Keep the untyped receiver unresolved while adding typed coverage; resolving a same-named method elsewhere is a precision regression.                                          |

## Code and regression entry points

The [class field tests](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/closure-binding-labels.test.ts)
check calls into and out of a field initialized with an arrow, function
expression or generator (#4709). A literal computed key supplies a stable
name. A parenthesized function keeps the field as its caller. An arbitrary
factory call around a callback provides no such guarantee.

The [checkJs fixture](../../gitnexus/test/fixtures/compiler-conformance/javascript-callable-fields/)
compares the function positions selected by the TypeScript compiler with
the published method positions. It covers both the caller and the callee
for computed, generator and private fields. Element calls such as
`this[1]()`, `this[-1]()` and `this["confirm"]()` use the same literal keys
as the fields. A hexadecimal field key `[0x10]` matches `this[16]()`.
Ordinary methods follow the same rule. The checker pairs `["run"]()`
with `this["run"]()`, `[0x20]()` with `this[32]()` and `[48]()` with
`this[0x30]()`. A computed
symbol such as `[Symbol.iterator]` keeps its expression spelling.
The [parser tests](../../gitnexus/test/unit/tree-sitter-queries.test.ts)
check that scope extraction keeps one method for the callable field and
one property for the computed data field.

Run `npm run test:conformance:javascript` from a built `gitnexus/` checkout.

JavaScript shares the project configuration loader with TypeScript and Vue.
The [incremental checks](../../gitnexus/test/unit/incremental-resolution-groups.test.ts)
cover alias changes inherited from an installed preset (#4544). Each active
language rechecks its consumers even if the preset is outside the source scan.
The [package format test](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/incremental-resolution-config.test.ts)
switches an ignored manifest to ES modules at the same commit and checks
that the published graph drops the stale CommonJS call. Package settings
also include the Express major version used for route resolution.

The [reassignment tests](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/callable-value-flow.test.ts) retain the original declaration and any known
replacement. An oversized target set must never produce a partial result.

The optional `GITNEXUS_MAX_PROPERTY_DISPATCH_EDGES_PER_KEY` limit (#4167)
counts distinct targets per eligible call. [Dispatch tests](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/property-dispatch-edge-budget.test.ts)
check that an over-budget key loses all synthesized calls while direct calls and
registration `USES` remain. [Incremental tests](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/property-dispatch-budget-incremental.test.ts)
recheck unchanged callers when a key crosses the limit.
The warning distinguishes a registration limit reached on an unused key from
calls omitted on a key with eligible receivers.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/javascript/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/javascript/scope-resolver.ts).
- [javascript.test.ts](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/javascript.test.ts).
- [javascript-object-properties.test.ts](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/javascript-object-properties.test.ts).
- [javascript-captures.test.ts](../../gitnexus/test/unit/scope-resolution/javascript/javascript-captures.test.ts).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
