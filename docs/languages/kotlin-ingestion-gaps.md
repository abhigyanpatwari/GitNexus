# Kotlin Ingestion Gaps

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

| Shape                   | Recorded state | Expression or exclusion                   |
| ----------------------- | -------------- | ----------------------------------------- |
| `plainChain`            | RESOLVES       | `svc.getUser().save()`                    |
| `plainDeepChain`        | RESOLVES       | `svc.getUser().address.save()`            |
| `optionalChain`         | RESOLVES       | `svc?.getUser()?.save()`                  |
| `nonNullAssert`         | RESOLVES       | `svc!!.getUser().save()`                  |
| `awaitParen`            | RESOLVES       | `(svc.getUserAsync()).save()`             |
| `explicitTypeArgs`      | RESOLVES       | `svc.getTyped<User>().save()`             |
| `indexElement`          | RESOLVES       | `repos[0].save()`                         |
| `fieldReceiverCall`     | RESOLVES       | `this.repo.save()`                        |
| `decoratedReceiverBase` | N/A            | Kotlin `this` carries no type decoration. |
| `decoratedFieldType`    | RESOLVES       | `this.repo?.save()`                       |

Every applicable shape in this row resolves. Separate qualified-factory controls retain conservative ownership boundaries: inherited receivers need re-established bases and canonical MRO evidence; companion fallback requires captured proof that the companion header has no supertype. This is not a complete build-system classpath model.

## Planning candidates

| ID        | Evidence            | Gap or boundary                                                               | Next planning step and acceptance                                                                                                                                    |
| --------- | ------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KOTLIN-01 | Documented boundary | Complete companion inheritance is outside the delivered factory fallback.     | Reproduce a bounded inherited-companion case before extending it. Keep unknown bases and shadowed factories unresolved and preserve worker/cache ownership evidence. |
| KOTLIN-02 | Coverage audit      | The passing matrix does not measure every package-qualified factory spelling. | Retain the identifier, implicit-receiver and shadow-boundary suites; identify a concrete missing case before proposing broader inference.                            |

## Code and regression entry points

Run `npm run test:conformance:kotlin` from a built `gitnexus/` checkout.

The [indexing tests](../../gitnexus/tools/compiler-conformance/kotlin/test/resolution/kotlin-shadowed-container-index.test.ts) cover a program-defined
`List<User>` whose `get(Int)` returns `Address` (#4685). Here `list[0].save()`
calls `Address.save`. An inherited `get(Int)` can also outrank a local `get(Number)`.
An unrelated package's `List` leaves the standard `List<User>` intact. Kotlin's
default `List` also wins over a star import, while a named import can replace it.
If the only member accepts `Int`, a `String` index can select an extension.
For a user-defined key, the resolver compares the operand's class with the
parameter's class in the scope that declares `get`. An import alias can refer
to the same class. A different class with the same name does not match.
For `BagList<User>` with `get(Int): T`, the type argument resolves where the
container type was written. A concrete return resolves where `get` was declared.
That lookup uses the written import alias when the return type has one.
The [classifier tests](../../gitnexus/test/unit/scope-resolution/kotlin-indexed-type-name.test.ts)
read `Outer<pkg.Arg>.Inner<User>` as `Outer.Inner`.
Without a known return type the resolver leaves the receiver unresolved.
The [callable reference tests](../../gitnexus/tools/compiler-conformance/kotlin/test/resolution/callable-value-flow.test.ts) follow a copy of `::target` through a callback.

- [Kotlin compiler fixtures](../../gitnexus/tools/compiler-conformance/kotlin/fixtures.json) and [package visibility checks](../../gitnexus/tools/compiler-conformance/kotlin/test/resolution/kotlin-package-functions.test.ts).
- [Language provider directory](../../gitnexus/src/core/ingestion/languages/kotlin/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/kotlin/scope-resolver.ts).
- [kotlin-qualified-factory-implicit-receivers.test.ts](../../gitnexus/tools/compiler-conformance/kotlin/test/resolution/kotlin-qualified-factory-implicit-receivers.test.ts).
- [kotlin-qualified-factory-type-ownership.test.ts](../../gitnexus/tools/compiler-conformance/kotlin/test/resolution/kotlin-qualified-factory-type-ownership.test.ts).
- [kotlin-qualified-factory-identifier-review.test.ts](../../gitnexus/tools/compiler-conformance/kotlin/test/resolution/kotlin-qualified-factory-identifier-review.test.ts).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
