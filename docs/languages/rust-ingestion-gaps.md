# Rust Ingestion Gaps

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

| Shape                   | Recorded state | Expression or exclusion                                             |
| ----------------------- | -------------- | ------------------------------------------------------------------- |
| `plainChain`            | RESOLVES       | `svc.get_user().save();`                                            |
| `plainDeepChain`        | RESOLVES       | `svc.get_user().address.save();`                                    |
| `optionalChain`         | N/A            | Rust `?` is error propagation, not optional chaining on a receiver. |
| `nonNullAssert`         | N/A            | Rust has no non-null assertion operator.                            |
| `awaitParen`            | RESOLVES       | `(svc.get_user_async().await).save();`                              |
| `explicitTypeArgs`      | RESOLVES       | `svc.get_typed::<User>().save();`                                   |
| `indexElement`          | RESOLVES       | `repos[0].save();`                                                  |
| `fieldReceiverCall`     | RESOLVES       | `self.repo.save();`                                                 |
| `decoratedReceiverBase` | RESOLVES       | `self.repo.save();`                                                 |
| `decoratedFieldType`    | RESOLVES       | `self.repo.save();`                                                 |

Every applicable shape resolves, including the bounded Box/Rc/Arc field case and the newly executed `(svc.get_user_async().await).save()` fixture. The prior await N/A was an untested exclusion, not a syntax restriction. The delivered pointer normalization is conservative: local pointer/trait methods, qualified pointees and opaque implementations can prevent unwrapping. The baseline also records workspace-wide suppression for unresolved non-standard imports or macro_rules definitions.

## Planning candidates

| ID      | Evidence            | Gap or boundary                                                                                                    | Next planning step and acceptance                                                                                                                         |
| ------- | ------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RUST-01 | Documented boundary | A conservative dispatch guard can suppress otherwise useful pointer-field resolution in another file.              | Measure recall on a fixed crate and identify the exact missing proof before narrowing the guard. Preserve pointer-owned and local-trait method negatives. |
| RUST-02 | Documented boundary | Qualified pointees, projections and opaque/macro-generated dispatch are outside the proven field-unwrapping slice. | Take one owner-provable form at a time with exact targets; do not infer full Rust autoderef or macro expansion from the passing decoratedFieldType cell.  |
| RUST-03 | Documented boundary | Macro argument calls require a known standard macro or a resolved workspace rule that evaluates the matched expression (#1388). Unexpanded item macros can introduce competing bindings and make macro identity uncertain across a crate. CFG block callee IDs cover ordinary source calls. | Extend supported matcher and transcriber forms with compiler-checked positive and negative examples. |

## Code and regression entry points

Run `npm run test:conformance:rust` from a built `gitnexus/` checkout.

The [shadowed Vec fixture](../../gitnexus/test/fixtures/compiler-conformance/rust-shadowed-vec/)
compares `xs[0].save()` with rustc for a local `Vec<User>` and for
`std::vec::Vec<User>` (#4461). The local type's `Index::Output` is `Address`
even when the caller imports only `User` and `Vec`. The resolver pairs an
unconditional implementation with the declaration of its receiver and
requires one provable key match. In the same fixture, a child module
imports `Row` and implements `Index` for it. The type of `xs[0]` comes
from the associated output in that module.
For a non-generic `Slot`, the same comparison follows its declared
`Index<usize>::Output` to `Address.save` without any type arguments.
The [renamed import](../../gitnexus/test/fixtures/compiler-conformance/rust-shadowed-vec/src/renamed.rs)
also verifies that `Store as Vec` uses the implementation for `Store` when
the same module declares an unrelated `Vec`.
For a local `HashMap<K, V>` implementing `Index<K>`, a key of type `K`
selects `V`. The [declared key tests](../../gitnexus/tools/compiler-conformance/rust/product/declared-index-keys.ts)
also check that an unrelated type parameter `L` leaves the call unresolved.
An unsupported output such as `[T]` for a different key no longer blocks
that match. When the selected implementation returns a slice, the resolver
does not infer a method of `T` from the container's type argument.
The [key fixture](../../gitnexus/test/fixtures/compiler-conformance/rust-shadowed-vec/src/keys.rs)
checks that `0usize` and `0i32` select different `Index` implementations
on the same local `HashMap`. Both `crate::keys::HashMap` and
`self::HashMap` select the first type argument for `0usize`. An unresolved
qualified path cannot justify using the last argument as the output.
An unsuffixed integer can still match several integer keys.
The [subscript tests](../../gitnexus/tools/compiler-conformance/rust/test/resolution/collection-index-operands.test.ts)
distinguish `0usize` from `0` on replay while retaining the value for array
bounds checks.
An unknown key or a conflicting output name can leave the call unresolved.
The [glob tests](../../gitnexus/tools/compiler-conformance/rust/product/index-globs.ts)
check sibling modules exporting their own `Vec`. Importing `std::ops::Index`
in one module does not establish which trait another module implements.
The prelude remains visible outside.

The [manifest tests](../../gitnexus/tools/compiler-conformance/rust/test/resolution/incremental-resolution-config.test.ts) compare incremental
and fresh graphs after changing only `Cargo.toml` (#4686). A renamed dependency,
path change, workspace dependency or library path can redirect a call in an
unchanged source file. The renamed dependency case also covers an ignored
manifest with no new commit (#4544). The [callable tests](../../gitnexus/tools/compiler-conformance/rust/test/resolution/callable-value-flow.test.ts) also check that a unit enum
variant cannot supply a function target.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/rust/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/rust/scope-resolver.ts).
- [pointer-expansion-dispatch.ts](../../gitnexus/tools/compiler-conformance/rust/product/pointer-expansion-dispatch.ts).
- [pointer-opaque-dispatch.ts](../../gitnexus/tools/compiler-conformance/rust/product/pointer-opaque-dispatch.ts).
- [qualified-factory-boundaries.ts](../../gitnexus/tools/compiler-conformance/rust/product/qualified-factory-boundaries.ts).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
