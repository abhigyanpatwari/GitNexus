# TypeScript Ingestion Gaps

The project audit compares `ea43438b3` and `d9febe8ef` on the same inputs. The [receiver snapshot](receiver-resolution-audit.md) uses the earlier `c35806d24` benchmark. Both measurements cover specific fixtures.

## Static-analysis audit

The [project matrix](../../gitnexus/tools/compiler-conformance/README.md#javascript-and-typescript-audit) checks the CLI parser and graph against the locked compiler. Each fixture identifies the source ranges and declaration owners covered. TypeScript-specific contracts come from the compiler, including [module resolution](https://www.typescriptlang.org/docs/handbook/modules/reference.html), [narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing.html) and [project references](https://www.typescriptlang.org/docs/handbook/project-references.html).

The provider parsed all 205 TypeScript projects and the graph satisfied all 205 contracts, up from 152 at baseline. The strict audit, which also requires a clean parse by the installed grammar, passed 200 projects, up from 151. The five projects requiring recovery are listed below.

Grouping TypeScript 7.1.2 calls by project, file and full span gives 2,672 distinct sites. Of these, 2,645 matched both the caller and target. Ten had a different published caller, 13 had different or multiple targets and four had no matching target. Eight other graph sites fall outside this compiler count. Five resolve constructors with erased types and three call parameter values supplied by their callers. An aggregate edge counts only with source evidence for its individual sites.

On the 2,392 calls with unchanged source, caller and expected target, exact matches rose from 1,240 on `ea43438b3` to 2,380. Seven baseline projects lacked complete call reports. The [assigned function tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/generic-results.test.ts) check public signatures, aliases, tuple arguments and cache replay independently of these project totals.

- [Member identities](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/class-value-members.test.ts) cover inherited static getters, class and instance fields of the same name, same-line declarations and unrelated receivers. The compiler fixture also checks a consumer in another file.
- [Configuration changes](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/conditional-modules.test.ts) exercise ordered package conditions, inherited module suffixes and resolution after edits. A suffix list without an empty string does not implicitly search the plain file.
- [Installed workspace entries](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/conditional-modules.test.ts) distinguish files beside a package link from physical siblings of its source directory. A file link must resolve to an indexed project file. The compiler follows the physical package directory. Native scripts follow the indexing host’s link order. [Node 26.14](https://nodejs.org/en/blog/release/v26.14.0) changed how POSIX hosts resolve parent segments after a link. When these lead to different owners, only verified targets can be used. A selected excluded file or a nearer installation outside the declared workspace leaves the call unresolved. Linked installation directories and package scopes must lead to an installation seen in the repository. An external, cyclic or unreadable parent can hide even a link back to project source. Closer verified entries remain eligible. Package contents under `node_modules` stay excluded.
- [Versioned package declarations](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/conditional-modules.test.ts) use TypeScript 7.1.2 for compiler-mode `typesVersions` lookup. The installed conformance compiler supplies the fixture’s exact version key, so a dependency upgrade requires checking the modeled version. Indexing reads no installed compiler. A nearer consumer manifest whose TypeScript dependency excludes this version or has an unreadable range leaves the version-dependent target unresolved. Native scripts and active `exports` maps keep their own resolution rules. If subpath substitutions require more than 256 nested index alternatives, resolution stops without selecting a lower priority file.
- [Generic results](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/generic-results.test.ts) exercise explicit substitutions, identity functions and constructor arguments. These cases give no general guarantee for structural inference or competing overloads.
- [Tuple and index signatures](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/tuple-bindings.test.ts) distinguish numeric and string keys, static and instance members, and imported and local element types on cold indexing and disk replay.
- [Type projections](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/type-projections.test.ts) check inline import types and the true branch that owns an inferred type parameter in nested conditionals.
- [Guard limits](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/guard-size.test.ts) bound the evidence stored for deferred narrowing. A path requiring more than 32 distinct pending tests loses that refinement. Repeated identical checks must not grow the stored data quadratically.
- [Generator results](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/generator-results.test.ts) distinguish yields from final returns. A `done` guard selects one declaration. A nullish guard selects a declaration only if it excludes the competing arm.

The installed grammar needs recovery for [type-only star exports](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/type-star-exports.test.ts), [deferred namespace imports](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/deferred-import.test.ts), [static index signatures](../../gitnexus/test/fixtures/compiler-conformance/typescript-indexed-owners/static-catalog.ts), [static accessors](../../gitnexus/test/fixtures/compiler-conformance/typescript-property-access/ts/static-accessor.ts) and [nested conditional types with `infer`](../../gitnexus/test/fixtures/compiler-conformance/typescript-type-projections/app.ts). The provider preserves source positions for graph resolution. The matrix keeps both parser observations. The [resource tests](../../gitnexus/tools/compiler-conformance/javascript/test/resolution/resource-bindings.test.ts) also check the receiver of a `for (using item of items)` loop.

[Local type identities](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/same-line-types.test.ts) distinguish same-line declarations and namespace-private types. [Reopened namespaces](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/merged-namespace-types.test.ts) check the opposite requirement for exported interfaces and enums. [Configuration replay](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/incremental-resolution-config.test.ts) compares resolved targets after changing project inputs.

Three callback contracts distinguish the compiler’s selected signature from executable targets. Counting only exact matches to the raw signature and caller gives 4 of 9 sites for `typescript-callable-alternatives`, 45 of 60 for `typescript-hoc-wrapped` and 13 of 20 for `typescript-hof-callbacks`. The [callback tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/callback-contract.test.ts) independently verify the executable targets, callers and aggregated sites on cold indexing and replay. A signature alone cannot establish an executable declaration.

The [assignment tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/qualified-callable-writes.test.ts) and [nested call tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/nested-literal-calls.test.ts) separately check saved callbacks and method replacement on fresh and replayed indexes. The [chained call tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/direct-literal-calls.test.ts) compare both call spans with the compiler. If `button.click = save` precedes `button.setup().click()` and `setup` returns the button, the signature can still name the original method. The expected graph target is `save`. A conditional assignment alone cannot prove that target. The tests also compare the compiler’s signature at 36 call sites in each language with the implementations installed by repeated helper calls. Calls in an unused closure do not count as writes in the caller. A conditional write does not prove which callback a later invocation uses. The project totals above exclude these tests. Copies made after a method changes still need broader verification.

## Receiver shape snapshot

States below come from [baseline.json](../../gitnexus/bench/receiver-resolution/baseline.json).
The [harness](../../gitnexus/bench/receiver-resolution/measure.mjs) defines each
spelling and its N/A reason. RESOLVES requires the exact expected declaration ID
and no same-named call to a different owner. WRONG-TARGET records incorrect edges.

| Shape                   | Recorded state | Expression or exclusion                                                                                     |
| ----------------------- | -------------- | ----------------------------------------------------------------------------------------------------------- |
| `plainChain`            | RESOLVES       | `svc.getUser().save();`                                                                                     |
| `plainDeepChain`        | RESOLVES       | `svc.getUser().address.save();`                                                                             |
| `optionalChain`         | RESOLVES       | `svc?.getUser().save();`                                                                                    |
| `nonNullAssert`         | RESOLVES       | `svc!.getUser().save();`                                                                                    |
| `awaitParen`            | RESOLVES       | `(await svc.getUserAsync()).save();`                                                                        |
| `explicitTypeArgs`      | RESOLVES       | `svc.getTyped<User>().save();`                                                                              |
| `indexElement`          | RESOLVES       | `repos[0].save();`                                                                                          |
| `fourHopChain`          | RESOLVES       | `root.getSvc().getUser().address.getCity().save();`                                                         |
| `fieldReceiverCall`     | RESOLVES       | `this.repo.save();`                                                                                         |
| `decoratedReceiverBase` | N/A            | TypeScript `this` carries no type decoration — there is no pointer/reference spelling on a method receiver. |
| `decoratedFieldType`    | RESOLVES       | `this.repo!.save();`                                                                                        |

Every applicable shape resolves, including four-hop chains, indexed receivers and explicit type arguments. These are fixed examples, not a complete type-checker contract. The roadmap still lists type predicates, positional destructuring and discriminated-union narrowing as historical candidates requiring current reproductions.

## Planning candidates

| ID            | Evidence           | Gap or boundary                                                                            | Next planning step and acceptance                                                                                                                                |
| ------------- | ------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TYPESCRIPT-01 | Historical reports | The deferred narrowing/destructuring items are not marked complete by the receiver series. | Audit each against current tests and pin a failing example before planning code. Define what metadata crosses extraction, ParsedFile and scope resolution.       |
| TYPESCRIPT-02 | Coverage audit     | Passing fixed shapes do not prove complete generic substitution or callable ownership.     | Retain type-parameter, callable-alternative and workspace-package boundaries. Require full target identities and ambiguous/shadowed negatives for new inference. |

## Code and regression entry points

The [class field tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/closure-binding-labels.test.ts)
check that a call in a function-valued field belongs to the field's
`Method` (#4709). The name may be private or a computed literal.
Direct and indexed calls use the field's written function type for argument
counts, even when the body ignores those arguments. Parentheses around
a function type in a field annotation or an `as` assertion preserve its
signature. Rest parameters allow
extra arguments while preserving the required prefix. An unannotated field
uses the initializer's signature. An unresolved type assertion keeps the
bounds unknown. The tests repeat these checks after cache replay.
They also distinguish the single bare parameter in `n => n` from a
parenthesized list such as `(n: number, m: number) => n + m`.
An ordinary initializer such as `title = load()` runs on the class.

The [compiler fixture](../../gitnexus/test/fixtures/compiler-conformance/typescript-callable-fields/)
checks both directions of the call graph for a computed field with
`satisfies`, a private function expression, an angle-bracket assertion
and two classes with a same-named field. When a type alias or callable
interface supplies the signature, the field initializer identifies the callable
body. For a generator field, `this.changes()` targets the field and
`yield save()` records a call from that field. The owning class and field
name identify the published method.
The [parser tests](../../gitnexus/test/unit/tree-sitter-queries.test.ts)
check that an ordinary generic call or a JSX element stays a data initializer.

Run `npm run test:conformance:typescript` from a built `gitnexus/` checkout.

The [index signature tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/typed-subscript-operands.test.ts)
compare an `Array<User>` declared inside a module with a native `User[]`.
Only the module's own index signature returns `Address` (#4461).

The [configuration tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/incremental-resolution-config.test.ts)
compare persisted imports and calls with a fresh index after a project, alias
or Vite entry changes (#4544). An installed preset can change without a Git
commit. The analyzer checks the effective project options, references and
workspace source entries before reusing the graph. This includes inherited
settings and the entry selected by an ignored Vite config.
TypeScript also checks Nuxt client and Nitro server auto-imports separately.
Regenerating `.nuxt/imports.d.ts` can redirect both `IMPORTS` and `CALLS`
at the same commit, even when Git ignores the generated file.
This check does not install packages or evaluate configuration scripts.

The [solution fixture](../../gitnexus/test/fixtures/compiler-conformance/typescript-solution-sibling-projects/) checks that
`@/lib/format` uses the project that includes the importing file (#4617).
A solution with an empty `files` or `include` list delegates to its references
when neither list selects files. Omitting both lists enables the project's
default recursive selection.
Without `exclude`, the resolver omits the effective `outDir` and
`declarationDir` after applying `extends`. An explicit `exclude` replaces
those defaults. Files listed in `files` still belong to the project.
An include such as `src/*/entry.ts` matches files one directory below `src`.
For a dotted directory, `src/v1.0` matches the literal path. Use
`src/v1.0/**/*` to include descendants. If `tsconfig.json` lives in `v1.0`
and omits both `include` and `files`, the default still includes its subdirectories.
If multiple projects include the file, the resolver uses their settings only when
the [relevant options agree](../../gitnexus/test/unit/tsconfig-index.test.ts). Otherwise it keeps
the solution’s settings.
The [callback tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/callable-value-flow.test.ts) follow an imported function through a wrapper in another file.

With `GITNEXUS_MAX_PROPERTY_DISPATCH_EDGES_PER_KEY` enabled (#4167),
[dispatch tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/property-dispatch-edge-budget.test.ts) count a target shared by
receiver-specific and generic registrations once per call. [Incremental tests](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/property-dispatch-budget-incremental.test.ts)
compare results with a fresh graph when the effective limit changes.
The fan-out warning reports zero dropped pairs if no eligible calls use the key.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/typescript/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/typescript/scope-resolver.ts).
- [typescript-callable-alternatives.test.ts](../../gitnexus/tools/compiler-conformance/typescript/test/resolution/typescript-callable-alternatives.test.ts).
- Compiler conformance fixtures: [type parameters](../../gitnexus/test/fixtures/lang-resolution/typescript-type-parameters/) and [pnpm workspace imports](../../gitnexus/test/fixtures/lang-resolution/typescript-pnpm-workspace-imports/).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
