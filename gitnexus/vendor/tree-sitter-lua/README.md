# tree-sitter-lua (vendored)

Vendored copy of [tree-sitter-lua](https://github.com/tree-sitter-grammars/tree-sitter-lua) (v2.1.3, MIT).

## Why vendored

The upstream npm package ships `nan`-based node bindings that are ABI-incompatible with the `tree-sitter@0.25.1` runtime GitNexus pins (`setLanguage` rejects with "Invalid language object"). The grammar C sources (`src/parser.c`, `src/scanner.c`) are vendored here (with small scanner fixes for 32-bit long-bracket depth serialization, escaped LF/CRLF short-string continuations, and CR line endings) and built against a Napi `binding.cc` adapted from `tree-sitter-c`'s vendored binding, so the grammar loads under the pinned runtime.

## Files

- `src/` — upstream grammar sources (`parser.c` unmodified; `scanner.c` carries the scanner fixes noted above)
- `bindings/node/binding.cc` — Napi binding (adapted from `tree-sitter-c`)
- `bindings/node/index.js`, `index.d.ts` — node entry + types (adapted from `tree-sitter-c`)
- `binding.gyp`, `package.json` — build config
- `prebuilds/` — committed N-API prebuilds for all 6 platform tuples + `SHA256SUMS`

Loaded directly from `prebuilds/` at runtime via `node-gyp-build`; `scripts/build-tree-sitter-grammars.cjs` falls back to a source build on toolchain hosts lacking a matching prebuild (`build/` artifacts are gitignored).
