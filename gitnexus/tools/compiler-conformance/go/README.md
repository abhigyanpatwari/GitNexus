# Go compiler conformance

This suite compares GitNexus Go ingestion against Go's standard library compiler (`go/parser`, `go/types`, `go/build`) without requiring external network downloads.

## Running

From a built `gitnexus/` checkout with Go 1.23+ on `PATH` (or `GO` pointing to `go`):

```sh
npm run test:conformance:go
```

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

For every discovered `test/fixtures/compiler-conformance/go-*` and `test/fixtures/lang-resolution/go-*` directory:

- **Compiler diagnostics (`diagnostics.json`)**: Parse and `go/types` errors must match exact file, 1-based line, 0-based UTF-16 column, code, and message pins. The default `[]` verifies `go/types` type-checking is clean rather than `go build` (older `lang-resolution/go-*` fixtures are library/snippet packages that omit `func main()`), while `test/fixtures/compiler-conformance/go-*` fixtures build or test cleanly with the Go toolchain (`go build` / `go test ./...`).
- **Declarations & export visibility**: `Struct`, `Interface`, `Function`, and `Method` start positions (UTF-16 code units), simple names, `isExported` flags (`ast.IsExported`), and `HAS_METHOD` owners.
- **Direct `CALLS` & composite literal constructors**: Static call targets (`CallExpr`) and non-elided struct composite literals (`CompositeLit`) resolved by `go/types` (with `.Origin()` normalization for generic declarations), excluding runtime `interface-dispatch` edges and comparing both span-bearing sites and edges via `compareReports`.
- **Imports (`IMPORTS`)**: Directory-scoped non-test package file imports across single modules, multi-module workspaces without `go.work`, nested `go.mod` subtrees, `go.work` workspaces, and non-module layouts (excluding blank `_ "pkg"` imports per V1 unit tests).
- **Heritage & structural interface satisfaction (`EXTENDS`, `IMPLEMENTS`, `METHOD_IMPLEMENTS`)**: Embedded struct `EXTENDS`, embedded interface `IMPLEMENTS`, and structural `go/types.Implements` satisfaction + concrete-to-interface `METHOD_IMPLEMENTS` pairs (guarded against `types.Invalid` conflation across distinct unresolved external packages or dot imports).

Fixtures that intentionally diverge from compiler output or module-mode resolution are listed in `projects.json` under `diagnosticsOnly` (verifying `go/types` diagnostics in `diagnostics.json` while skipping graph comparison during default discovery, e.g., `go-make-builtin`) or `compilerExclusions` (each mapped to an explicit reason string, e.g., legacy GOPATH layouts without `go.mod` or concrete assignment narrowing covered by `test/integration/resolvers/go.test.ts`). Unknown or stale fixture names in `projects.json` and `diagnostics.json` fail the runner immediately, and passing a fixture directory explicitly on the command line runs its full comparison.
