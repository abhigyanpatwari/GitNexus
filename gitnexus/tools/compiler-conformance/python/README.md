# Python compiler conformance

The Python provider checks GitNexus call resolution against the callable CPython selects at each source site. Running the command also checks fixture ownership and the Python graph products, including imports, captures, `ACCESSES`, value references, framework dependencies and MCP tool detection.

## Run

Build `gitnexus/` and run the conformance command there. CI uses CPython 3.13. The reporter uses the standard library, ignores Python environment variables and disables site-package imports. `PYTHON_BIN` selects the interpreter executable.

```sh
npm run build
PYTHON_BIN=python3.13 npm run test:conformance:python
```

To run just the reporter and comparison controls, use `PYTHON_BIN=python3.13 node --test tools/compiler-conformance/python/python-report.test.mjs`.

The full comparison runs on Linux. Release CI also runs `node tools/compiler-conformance/python/check-products.mjs --platform` on Windows and macOS for the native filesystem import and path-order cases. Other migrated resolver cases execute on Linux. Product checks use the built CLI so V8 counters can be mapped to the original TypeScript files.

The shared fixture-ownership check rejects Vitest access to registered on-disk and inline Python projects in any suite. New inline resolver projects belong to the same command. The Python ownership rule lists seven existing shared resolver suites which own independent programs for generic receiver matrices, library boundaries, framework routes, notebook extraction and parse-cache persistence. References to registered projects are checked in those suites too. Independent parser and scope-unit snippets run in Vitest.

## What the comparison checks

`python-report.py` uses `sys.monitoring.CALL` to observe the actual callable. An AST inventory maps CPython instruction offsets to full source ranges. A fact identifies the caller file, half-open UTF-16 range, owning declaration and target declaration. The unique caller/target pairs also have to match the published graph. A single expression that dispatches to several targets has one site record per observed target. Repeated executions of the same target at the same site contribute one record.

The reporter follows aliases, bound methods, decorators, callable objects, and fixture class construction. A decorator factory and the application of its return value have separate source ranges. The synthetic entry snippet drives execution from outside the fixture. A call to a builtin or an external dependency has no source target in the fixture. A lookup or argument list that raises before the callee starts records the exception at that site. A callee that enters and then raises still has a call edge.

CPython 3.12 inlined list, set and dict comprehensions. The paired fixtures and bytecode controls use 3.13. Generator and coroutine creation occur at the written call site, independently of later iteration or resumption. A property getter or callback invoked inside a builtin has no explicit caller-to-callback site there. The reporter rejects thread creation and runs each fixture in its own interpreter process.

Use UTF-8 for paired fixture sources. The standalone interpreter reporter also honors a UTF-8 BOM and Python source encoding declarations. Its controls cover Latin-1, CRLF and non-BMP characters.

For GitNexus, a ranged `CALLS` must match at its own range. For a collapsed caller/target edge, the runner uses the optional `onFreeCallSite` observer to collect the caller, target and source range at emission. This distinguishes an invoked constructor from a class merely named at another site in the same caller. Provider decisions and published guesses retain their existing resolution outcomes. A second published target, wrong owner, duplicate publication or unexecuted positive site fails even when another occurrence already published the same pair. The comparison inspects every Python-origin call, including calls to targets that are absent from the CPython report.

## Fixture manifest

`fixtures.json` inventories fixed fixture projects and the `inline/` projects built by product checks. Each runnable project supplies an `entry` snippet or a file under `drivers/`, with pinned `sites` and `edges` counts. Dates, installed third-party libraries and the developer's checkout path should have no effect on a driver. The conformance command requires a completion receipt from every inline project.

The same manifest can pin site-specific boundaries when CPython and GitNexus expose different facts.

- `negativeSites` names an executed expression that reached an external callable or raised. Each such observation must be pinned. The checker verifies the exact range and the exception class for raises. An extra in-project edge there fails.
- `declines` names an observed runtime target at an exact site where the index lacks enough evidence to publish it. A dynamic call with several such targets can list their declaration locations in `targets`. Each listed declaration must be observed at that expression. The comparison checks the absence of each specified edge and requires every other observed target at the site.
- `unexecuted` identifies an AST call the driver cannot reach, with its reason and a product check. Every source call must be exercised or listed here. Its optional `targets` pins the exact static publications. The exception becomes stale if the site executes.
- `productCalls` identifies a passed callable that a framework registers as a dependency. Its exact source operand, framework caller, target and native product check must agree. These records account for dependencies such as FastAPI's `Depends(get_db)`.
- `compilerExclusion` names a project that cannot run, with its reason and compensating product checks. Product assertions execute through `npm run test:conformance:python`.
