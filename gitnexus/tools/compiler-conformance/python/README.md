# Python compiler conformance

Compares GitNexus Python call resolution against CPython runtime call tracing (`sys.setprofile` and PEP 657 bytecode positions) and AST source spans using `../compare.mjs`.

## Requirements

- Built `gitnexus/` checkout (`npm run build`)
- CPython 3.11+ (`python3`, stdlib only, with `PYTHON_BIN` to override the binary)

## Run

Run from `gitnexus/` after building:

```sh
npm run test:conformance:python
node --test tools/compiler-conformance/python/python-report.test.mjs
```

The command runs the CPython call comparisons and the [product tests](../../../test/conformance/python/). The product tests
cover graph behavior such as imports, value references, parser captures, and MCP tool detection.
They also run in the standard Vitest suite, which requires no Python interpreter.

## Notes

- `fixtures.json` pins runnable fixtures under `test/fixtures/` with explicit `entry` snippets and `names` selectors. Every selected name must produce an in-fixture call site. Calls from the entry snippet drive the fixture and are outside the comparison.
- Select explicit function or method calls whose call expression uses the selected name. The reporter rejects selected calls that require tracing an anonymous caller, implicit dispatch such as property access or construction, or generator or coroutine resumption.
- Run fixture code in the reporter's main thread and process. Thread creation via `threading` or `_thread` fails the fixture. Child processes are outside the comparison.
- CPython 3.11 runs list, set, and dict comprehensions in anonymous frames. A fixture that selects calls inside those comprehensions requires CPython 3.12 or later, which inlines them. Generator expressions run in anonymous frames on all supported versions.
- Select module and function or method bodies as callers. Calls from class bodies require class declaration coordinates that the GitNexus report may lack.
- Use UTF-8 fixtures for the paired comparison. The CPython reporter also honors source encoding declarations and UTF-8 BOMs.
- Static-only fixtures that intentionally raise runtime errors (e.g. stub classes) or free-call fixtures whose edges currently collapse without `resolutionOutcomes` sites (`collapsedIdentity`) are excluded from this initial manifest until free-call site spans are emitted.
