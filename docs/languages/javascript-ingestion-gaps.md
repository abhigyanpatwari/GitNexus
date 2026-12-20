# JavaScript Ingestion Gaps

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
