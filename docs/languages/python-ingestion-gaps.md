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

## Containers and loop variables

A standard container annotation types the container, not its items. With
`jobs: list[Job]` or `jobs: dict[str, Job]`, `jobs.remove(...)` and `jobs.clear()`
add no `CALLS` edge to `Job`'s methods (#4803). A generic class from the project
still names the receiver: `repo.save()` on `Repo[Job]` resolves to `Repo.save`.

A loop variable takes the item type of the container it reads. A loop over a
mapping gives its keys. `.values()` and the second target of `.items()` give its
values, and `enumerate()` passes the item type through. The iterable can be a
variable or parameter, an annotated field (`self.jobs`), a call to a function, or
a variable assigned from a function or method result, including an awaited one.

These loops leave the variable untyped, so calls on it add no edge:

- Loops written directly over another object's member or a method call:
  `for job in board.jobs`, `for job in queue.pending()`. Assigning the method
  result to a variable first resolves.
- Other loops over a field: `enumerate(self.jobs)`, `self.jobs.values()`,
  `self.jobs.items()`, and a loop over a variable assigned from the field
  (`jobs = self.jobs`).
- Loops over a project class. The return annotation of `__iter__` is not read, so
  a tree node that yields its own type has no edge from `for child in node`.
- Loops over a tuple with several item types (`tuple[Job, Queue]`), a container
  without an annotation (`jobs = [Job()]`), or a wrapper such as `sorted(jobs)`.
- Comprehension variables.

The [container receiver tests](../../gitnexus/tools/compiler-conformance/python/product/container-receivers.ts)
cover the container calls and the loops that resolve, and are compared with CPython.

## Planning candidates

| ID        | Evidence       | Gap or boundary                                                                                    | Next planning step and acceptance                                                                                                                                                                       |
| --------- | -------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PYTHON-01 | Coverage audit | No failing cell is recorded; constructor-field receivers and module semantics have separate tests. | Map those suites to the language inventory, then add any missing exact-owner and import-shadowing cases. Require a current reproduction before labeling dynamic or cross-module behavior a product gap. |
| PYTHON-02 | Source probe   | Loops over a project class ignore `__iter__`, so self-iterating tree nodes have no item type.      | Read the item type from the return annotation of `__iter__`. Require the exact owner when a class yields itself or another class, and no edge without an annotation.                                    |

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
