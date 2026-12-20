# C# Ingestion Gaps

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

| Shape                   | Recorded state | Expression or exclusion               |
| ----------------------- | -------------- | ------------------------------------- |
| `plainChain`            | RESOLVES       | `svc.GetUser().Save();`               |
| `plainDeepChain`        | RESOLVES       | `svc.GetUser().Address.Save();`       |
| `optionalChain`         | RESOLVES       | `svc?.GetUser().Save();`              |
| `nonNullAssert`         | RESOLVES       | `svc!.GetUser().Save();`              |
| `awaitParen`            | RESOLVES       | `(await svc.GetUserAsync()).Save();`  |
| `explicitTypeArgs`      | RESOLVES       | `svc.GetTyped<User>().Save();`        |
| `indexElement`          | RESOLVES       | `repos[0].Save();`                    |
| `fieldReceiverCall`     | RESOLVES       | `this.repo.Save();`                   |
| `decoratedReceiverBase` | N/A            | C# `this` carries no type decoration. |
| `decoratedFieldType`    | RESOLVES       | `this.repo.Save();`                   |

The matrix resolves local nullable fields, the tested chain wrappers and, since #4098, `repos[0].Save()` with a `User[]` parameter. The lost evidence was the parameter binding: the C# query had no `array_type` parameter pattern, while the `elementTypeOf` index route already peeled `User[]` to `User`. The new binding is limited to scoped owners and to identifier or predefined-type elements; see CSHARP-01 for the shapes that remain open.

## Planning candidates

| ID        | Evidence            | Gap or boundary                                                                                                 | Next planning step and acceptance                                                                                                                                       |
| --------- | ------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CSHARP-01 | Resolved in #4099   | `indexElement` RESOLVES for a `User[]` parameter of a method, constructor, local function or operator. Still open: `params T[]`, qualified (`Ns.User[]`) and nullable (`User[]?`, `User?[]`) element spellings, jagged and rank arrays, generic elements, array locals and fields, and lambda, delegate and primary-constructor parameters. | Each remaining shape needs its own binding plus a no-target row in [csharp-array-parameter-binding.test.ts](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/csharp-array-parameter-binding.test.ts), which pins the exact target against a same-name decoy and the unsupported and leaking negatives. |
| CSHARP-02 | Documented boundary | Qualified nullable fields, including `Custom.List<User>?`, are refused until their written owner can be proven. | Establish namespace-aware ownership before adding support. Keep wrapper types distinct from element types and preserve external and workspace-tail collision negatives. |

## Code and regression entry points

Run `npm run test:conformance:csharp` from a built `gitnexus/` checkout.

The [indexer tests](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/typed-subscript-operands.test.ts)
check that a local `List<User>` can return `Address` from its integer indexer
while `System.Collections.Generic.List<User>` still returns `User` (#4461).

The [configuration tests](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/incremental-resolution-config.test.ts)
verify constructor targets after an aliased project reference switches
libraries in a tracked or Git-ignored `.csproj`. They also check that removing a global using from
`Directory.Build.props` removes the call that depended on it (#4544).
On Windows the project scan and change detector both ignore case in
project file extensions and the detector accepts the on-disk spelling
of MSBuild directory files. Other platforms retain exact case matching.

The [delegate tests](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/callable-value-flow.test.ts) follow a copied `Action` into its invocation.
The [conversion tests](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/csharp-call-conversions.test.ts) check signed constants (#4651).
`Bar(-1)` fits the instance method’s `sbyte` parameter. `Bar(-200)` and
`Bar(-0xC8)` select the `int` extension method, including when parentheses
surround the decimal value. The [capture tests](../../gitnexus/test/unit/scope-resolution/csharp/csharp-captures.test.ts)
check that a nested call such as `Pick(Inner(0))` retains the zero as text.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/csharp/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/csharp/scope-resolver.ts).
- [csharp-nullable-field-isolated-ownership.test.ts](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/csharp-nullable-field-isolated-ownership.test.ts).
- [csharp-nullable-field-generic-arguments.test.ts](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/csharp-nullable-field-generic-arguments.test.ts).
- [csharp-namespace-precedence-boundaries.test.ts](../../gitnexus/tools/compiler-conformance/csharp/test/resolution/csharp-namespace-precedence-boundaries.test.ts).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
