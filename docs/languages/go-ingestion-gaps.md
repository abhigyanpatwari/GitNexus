# Go Ingestion Gaps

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

| Shape                   | Recorded state | Expression or exclusion                                                                                 |
| ----------------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| `plainChain`            | RESOLVES       | `svc.GetUser().Save()`                                                                                  |
| `plainDeepChain`        | RESOLVES       | `svc.GetUser().Address.Save()`                                                                          |
| `optionalChain`         | N/A            | Go has no optional-chaining operator.                                                                   |
| `nonNullAssert`         | N/A            | Go has no non-null assertion operator.                                                                  |
| `awaitParen`            | N/A            | Go has no await expression; concurrency is channel-based.                                               |
| `explicitTypeArgs`      | N/A            | Go methods cannot declare type parameters, so there is no call-site type-argument spelling on a method. |
| `indexElement`          | RESOLVES       | `repos[0].Save()`                                                                                       |
| `fieldReceiverCall`     | RESOLVES       | `h.f.ValM()`                                                                                            |
| `decoratedReceiverBase` | RESOLVES       | `h.f.ValM()`                                                                                            |
| `decoratedFieldType`    | RESOLVES       | `h.f.PtrM()`                                                                                            |

Every applicable cell in the checked-in row resolves, including slice indexing and decorated receiver/field types. This is a bounded receiver snapshot, not proof that every package, build variant or import-qualified spelling resolves.

## Planning candidates

| ID    | Evidence       | Gap or boundary                                                                             | Next planning step and acceptance                                                                                                                                                                                        |
| ----- | -------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GO-01 | Coverage audit | Fixtures cover inferred import names, package functions beside file-local bindings, external test packages, cross-file struct ownership and build variants. | Verify exact ownership across independent modules that declare types with matching names. |

## Code and regression entry points

Run `npm run test:conformance:go` from a built `gitnexus/` checkout.

The [import fixture](../../gitnexus/test/fixtures/compiler-conformance/go-import-assumed-package-names/) checks the `goimports`
conventions that map `go-sqlite` to `sqlite` and `nats.go` to `nats` (#4640, #4692).
An explicit alias takes precedence. Invalid inferred names are discarded.
The Go oracle counts the two local constructors in `types.go`. The two
qualified literals in `clients.go` refer to declarations in dependencies
outside the fixture, so they must not link to the local types.
The [local name tests](../../gitnexus/tools/compiler-conformance/go/product/function-local-names.ts) compare call targets with
`go/types` when a sibling file declares a local function with the same name as
a package function (#4680). [Import visibility tests](../../gitnexus/test/unit/scope-resolution/go/go-package-siblings.test.ts)
keep unexported names available to package siblings. Qualified and dot imports
expose package declarations with a Unicode uppercase initial. Receiver methods,
interface methods, fields and function locals stay out of the package namespace,
even when a method shares a name with a package function.
The [callback tests](../../gitnexus/tools/compiler-conformance/go/test/resolution/callable-value-flow.test.ts) check method parameters
and multi-value assignments by position.
The [generic call fixture](../../gitnexus/test/fixtures/compiler-conformance/go-generic-sibling-calls/) checks calls with written type
arguments, such as `Convert[int](v)`, to functions in other files of the package. If several build variants declare the
function, such a call has no edge.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/go/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/go/scope-resolver.ts).
- [build-variant-owners.ts](../../gitnexus/tools/compiler-conformance/go/product/build-variant-owners.ts).
- [cross-file-struct-owner.ts](../../gitnexus/tools/compiler-conformance/go/product/cross-file-struct-owner.ts).
- [External test packages in visibility-and-values.ts](../../gitnexus/tools/compiler-conformance/go/product/visibility-and-values.ts).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
