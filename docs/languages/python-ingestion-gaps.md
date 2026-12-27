# Python Ingestion Gaps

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

| Shape                   | Recorded state | Expression or exclusion                       |
| ----------------------- | -------------- | --------------------------------------------- |
| `plainChain`            | RESOLVES       | `svc.get_user().save()`                       |
| `plainDeepChain`        | RESOLVES       | `svc.get_user().address.save()`               |
| `optionalChain`         | N/A            | Python has no optional-chaining operator.     |
| `nonNullAssert`         | N/A            | Python has no non-null assertion operator.    |
| `awaitParen`            | RESOLVES       | `(await svc.get_user_async()).save()`         |
| `explicitTypeArgs`      | N/A            | Python has no call-site type-argument syntax. |
| `indexElement`          | RESOLVES       | `repos[0].save()`                             |
| `fieldReceiverCall`     | RESOLVES       | `self.repo.save()`                            |
| `decoratedReceiverBase` | N/A            | Python `self` carries no type decoration.     |
| `decoratedFieldType`    | RESOLVES       | `self.repo.save()`                            |

All applicable measured cells resolve, including awaited, indexed and decorated-field receivers. The row does not establish support for every dynamic Python expression or every cross-module binding.

## Context manager targets

`with EXPR as x` types `x` by what `EXPR.__enter__()` returns, and `async with`
by what awaiting `EXPR.__aenter__()` returns. The return annotation decides. An
unannotated entry method is typed only when it returns its own receiver.
A function decorated with `contextlib.contextmanager` or `asynccontextmanager`
types `x` by the first argument of its `Iterator` or `Generator` annotation.

When a `with` target reuses a local variable's name, each call reads the binding
that precedes it. A reuse inside one branch does not affect the other branches.
After the branches join, the name stays untyped, since it can hold either value.

`x` stays untyped when the entry method returns anything else without an
annotation, and when a decorated generator has no annotation. The entry call
itself adds no `CALLS` edge.
[Context manager regressions](../../gitnexus/tools/compiler-conformance/python/product/context-managers.ts)
cover these forms.

## Value reads and callable arguments

Bare names produce `ACCESSES` edges in binary, comparison and boolean expressions,
returns, assignment right-hand sides, parameter defaults, and direct positional or
keyword call arguments. Defaults belong to the enclosing definition scope. Type
annotations are excluded, and method reads use lexical bindings rather than
implicitly reading a same-named class field.

A function passed directly as a bare-name call argument produces a `USES` edge,
including imported aliases and nested functions. Passing a function does not add
a `CALLS` edge. Existing FastAPI `Depends` default invocations retain their call
edges without extra value-reference edges.

Bare reads are not captured in conditions, iterables, subscripts, augmented
assignments, f-strings, collection literals, conditional expressions, starred
arguments or attribute receivers. Callable value references do not cover attribute
arguments (`mod.helper`, `self.method`), collection entries, local aliases,
parameter defaults or classes passed as callables.

A `global` write in a function or class body names the module variable, so
same-file reads still resolve, including reads in the writing function. Such a
write is not assumed to have run: a name that only a `global` write introduces
stays unresolved. Types inferred from assignments to the name are withheld,
so receiver calls on it resolve only through a declared annotation.

An imported module variable assigned more than once, including through a
`global` write, still does not resolve. Same-file reads of that reassigned
variable still resolve.
[Value-reference regressions](../../gitnexus/tools/compiler-conformance/python/product/value-references.ts)
cover these limits, scope ownership, shadowing and callable arguments.

## Planning candidates

| ID        | Evidence       | Gap or boundary                                                                                    | Next planning step and acceptance                                                                                                                                                                       |
| --------- | -------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PYTHON-01 | Coverage audit | No failing cell is recorded; constructor-field receivers and module semantics have separate tests. | Map those suites to the language inventory, then add any missing exact-owner and import-shadowing cases. Require a current reproduction before labeling dynamic or cross-module behavior a product gap. |

## Code and regression entry points

Run `npm run test:conformance:python` from a built `gitnexus/` checkout.

The [shadowed list fixture](../../gitnexus/test/fixtures/compiler-conformance/python-shadowed-list/)
compares local and imported `list` classes with `builtins.list` and `typing.List`
under CPython (#4461). It also checks a local `OrderedDict` and a subclass
that inherits its indexer. For a workspace class, indexing uses the return
annotation of an applicable `__getitem__` in its declaration scope.
The [qualified imports](../../gitnexus/test/fixtures/compiler-conformance/python-shadowed-list/qualified.py)
cover `module.list[User]` and module aliases. For `Box[User]`, the local,
imported and module-qualified forms all return `Address` through
`Box.__getitem__`. External imports of `builtins` and `typing` keep
their standard interpretation under an alias, including `from typing import List as Rows`.
An unknown module's `List` or an unrelated imported `Sequence` supplies no
evidence about the indexed result.
The [indexed receiver tests](../../gitnexus/tools/compiler-conformance/python/product/indexed-receivers.ts)
check that a missing class or a class without an indexer gives no evidence
of a call on `User`. The CPython comparison also checks that `Sequence[User]`
supports indexing. Iterables, iterators, generators and sets alone provide
no such guarantee.

The [descriptor fixture](../../gitnexus/test/fixtures/compiler-conformance/python-shadowed-list/descriptors.py)
checks the key alone for a static method and the bound class plus key for
a class method. CPython raises `TypeError` for a static method requiring
an extra argument, so the chained call has no target. A class in
an unrelated module cannot shadow the built-in by name alone.

The [callback tests](../../gitnexus/tools/compiler-conformance/python/product/callable-value-flow.ts) cover local copies, assignments
inside nested blocks and call spans in the original source. A `CALLS` edge belongs
to the invocation of the parameter. The bare-name `USES` rules above still apply
at the argument site.

- [Language provider directory](../../gitnexus/src/core/ingestion/languages/python/).
- [Scope resolver](../../gitnexus/src/core/ingestion/languages/python/scope-resolver.ts).
- [constructor-field-receiver.ts](../../gitnexus/tools/compiler-conformance/python/product/constructor-field-receiver.ts).
- [namespace-semantics.ts](../../gitnexus/tools/compiler-conformance/python/product/namespace-semantics.ts).
- [python-module-accessors.test.ts](../../gitnexus/test/unit/scope-resolution/python/python-module-accessors.test.ts).

Evidence details: [receiver baseline notes](../../gitnexus/bench/receiver-resolution/BASELINE.md) and
[current roadmap](../../type-resolution-roadmap.md#current-backlog).
