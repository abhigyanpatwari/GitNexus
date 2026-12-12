# Go compiler conformance

This suite compares GitNexus Go ingestion with Go's parser and type checker. The oracle builds with Go 1.23 or newer. It supplies each module's `go` directive to `go/types` and uses the installed toolchain's default language version for sources outside a module. For external imports it obtains export data and import diagnostics from `go list` in read-only module mode with network downloads disabled.

## Running

From a built `gitnexus/` checkout with Go 1.23+ on `PATH` (or `GO` pointing to `go`):

```sh
npm run test:conformance:go
```

Set `GITNEXUS_BENCH=1` to include the Go pipeline timing checks. CI runs these measurements in a separate process with V8 coverage disabled.

To check specific fixture directories after running controls:

```sh
node tools/compiler-conformance/go/check.mjs test/fixtures/compiler-conformance/go-promoted-methods
```

To emit the standalone `compare.mjs`-compatible JSON call report for any Go directory:

```sh
node tools/compiler-conformance/go/go-report.mjs path/to/fixture > compiler.json
node tools/compiler-conformance/compare.mjs compiler.json analyzer.json
```

Pass `--full` to include declarations, diagnostics, heritage, `METHOD_IMPLEMENTS`, imports, and field read/write accesses, or `--no-tests` to exclude `*_test.go` files.

## What is checked

Three fixtures pair compiler checks with regression coverage from the Go PRs.

- `go-indexed-pointer-arrays` checks calls through indexed array pointers and pins compiler errors for invalid slice, map and double-pointer indexing (#4583).
- `go-callback-ownership` checks identical declarations in two packages. The product test verifies each callback stays in its own package. The [scaling benchmark](../../../bench/go-resolution-scaling/README.md) runs the same pattern through 8,192 files (#4032).
- `go-kratos-mini-program` type-checks handler registrations against a local HTTP stub. The product test adds the JavaScript client and checks the request method, handler and page caller (#4419).

The runner discovers `go-*` directories under `test/fixtures/compiler-conformance/`, `test/fixtures/lang-resolution/` and `test/fixtures/cross-file-binding/`. Each project has a compiler site count in [projects.json](projects.json).

- **Compiler diagnostics.** The checker compares file, 1-based line, 0-based UTF-16 column, code and message to [diagnostics.json](diagnostics.json). An empty pin means the project's packages type-check. Some older snippets declare `package main` without a linker entry point. Intentional compiler-negative projects keep their diagnostics and still run the graph comparison, including the calls that remain valid.
- **Declarations and export visibility.** The checker compares `Struct`, `Interface`, `Function` and `Method` start positions (UTF-16 code units), names and exported flags. For a method, it compares the compiler's receiver declaration with the owner reached through GitNexus's `HAS_METHOD` edge. The product checks cover the graph's edge counts and metadata.
- **Direct `CALLS` & composite literal constructors**: Static call targets (`CallExpr`) and non-elided struct composite literals (`CompositeLit`) resolved by `go/types` (with `.Origin()` normalization for generic declarations), excluding runtime `interface-dispatch` edges and comparing both span-bearing sites and edges via `compareReports`.
- **Imports (`IMPORTS`)**: Directory-scoped non-test package file imports across single modules, multi-module workspaces without `go.work`, nested `go.mod` subtrees, `go.work` workspaces, and non-module layouts (excluding blank `_ "pkg"` imports per V1 unit tests).
- **Heritage & structural interface satisfaction (`EXTENDS`, `IMPLEMENTS`, `METHOD_IMPLEMENTS`)**: Embedded struct `EXTENDS`, embedded interface `IMPLEMENTS`, and structural `go/types.Implements` satisfaction + concrete-to-interface `METHOD_IMPLEMENTS` pairs (guarded against `types.Invalid` conflation across distinct unresolved external packages or dot imports).

The [product checks](product) exercise GitNexus access edges, counts, resolution reasons, interface dispatch, worker caches, framework routes and incremental state through the built CLI. For an interface call, the direct edge points to the statically selected method. Edges with reason `interface-dispatch` represent possible concrete implementations at run time and have separate product assertions. Release CI runs the worker and persistence subset on Windows and macOS with `node tools/compiler-conformance/go/check-products.mjs --platform`.

The shared [ownership check](../check-fixture-ownership.mjs) scans Vitest for Go compiler projects on disk or supplied to the resolver fixture helpers. It also checks inline Go sources and local writers in resolver integration suites. It follows file paths through imports, Node path helpers and local assignments. The dedicated Go capture goldens and scope-resolution units still run under Vitest.
