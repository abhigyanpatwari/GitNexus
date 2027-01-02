# Audited npm prebuild repairs

Each entry in `manifest.json` replaces one `<package>/prebuilds/<tuple>` binary.

## Grammars

C++ 0.23.4, Java 0.23.5, Ruby 0.23.1 and JavaScript 0.23.1 (the TypeScript
dependency) ship x86-64 binaries in their `linux-arm64` prebuild directories.
See GitNexus issue #3599. The `tree-sitter-typescript` dependency now aliases
`tree-sitter-typescript-next@0.25.7` for modern TypeScript syntax. It ships
native TypeScript and TSX support for all six targets, including Linux ARM64.

`manifest.json` records each immutable npm tarball URL, SHA-512 integrity,
SHA-256, upstream commit, unchanged source-file hashes, replacement SHA-256,
and build inputs. The Linux architecture repairs use unchanged upstream
parser C and scanner sources.

The committed replacements were cross-built using GCC/G++ 13.3.0, binutils
2.42, node-gyp 11.5.0, node-addon-api 8.9.2 and Node 22.23.1 headers. Although
the build sysroot contains glibc 2.39, `readelf` confirms the outputs require
only GLIBC 2.17, GLIBCXX 3.4.21 and CXXABI 1.3.9, with a non-executable stack.
The repaired grammars loaded and parsed using tree-sitter 0.25.1 under ARM64
Node 22.18.0, 22.23.1 and 24.19.0 via QEMU 8.2.2 user emulation. This is emulated
execution evidence; the packaged-install CI job supplies native ARM64 evidence.

## JavaScript module exports

The direct `tree-sitter-javascript@0.25.0` grammar rejects reserved words as
module export names, for example `export * as class from './api.js'`. Its six
prebuilds add the grammar's reserved words as explicit identifier alternatives
in `_module_export_name`. A reserved word imported as a local binding still
requires an alias. The scanner, node types and TypeScript dependency's private
JavaScript grammar are unchanged by this correction.

The lockfile pins the original npm tarball. The rebuild script checks the
original grammar and generated sources, then builds the parser with a small
Node-API 8 binding using the upstream language type tag. It compares each
build against the committed binary. Bundle preparation checks all six SHA-256
digests before writing any dependency. The upstream MIT license accompanies
the binaries.

To reproduce on Linux with the development dependencies installed, use
Node 22.23.3 with its headers under `include/node`, tree-sitter CLI 0.25.10
and Zig 0.13.0. From `gitnexus/` pass the absolute paths of the two tools.

```sh
node tools/javascript-grammar/rebuild.mjs /path/to/zig /path/to/tree-sitter
```

Only the maintainer rebuild needs those compilers. Remove this correction when an upstream release
passes the JavaScript keyword-export cases without parser recovery.

## Runtime

Upstream compiles the `tree-sitter@0.25.1` Linux prebuilds as C++20 with GCC 13.
In that mode libstdc++ makes callers import `std::string::_M_replace_cold`, which
needs `GLIBCXX_3.4.31`. Ubuntu 22.04 and Debian 12 stop at 3.4.30, so the prebuild
does not load and installation falls back to a source build (GitNexus issue #4165).

The replacements are the unchanged upstream sources compiled as C++17, which
upstream's `binding.gyp` already selects for Node versions before 22. In C++17 the
call stays inside libstdc++ and the same compiler produces binaries that need at
most GLIBCXX 3.4.29, GLIBC 2.17 and CXXABI 1.3.9. `gypArgs` in the manifest records
the option. GCC 14 adds a `CXXABI_1.3.15` import, which the rebuild script rejects.

Both were built with Ubuntu 24.04's GCC 13.3.0, x64 natively and ARM64 with the
cross compiler. Each loaded and parsed on an Ubuntu 22.04 userland, ARM64 under
QEMU. Delete these two entries once upstream publishes binaries that load there
(tree-sitter/node-tree-sitter#295).

## Regeneration

On Ubuntu 24.04, x64 or ARM64, with Node, npm, Python, make, GCC/G++, tar and
readelf installed:

```sh
cd gitnexus
node scripts/rebuild-bundled-grammar-prebuilds.cjs # or name packages, e.g. tree-sitter
node scripts/prepare-tree-sitter-bundle.cjs --for-publication
npx vitest run test/unit/prepare-tree-sitter-bundle.test.ts test/unit/prebuild-coverage.test.ts test/unit/parser-loader-abi.test.ts
```

The script rebuilds the entries for the current architecture. It downloads the
recorded tarballs and headers, verifies their hashes, installs the pinned build helpers with lifecycle scripts disabled, and builds
packages serially in a temporary tree. Builds use `gcc` and `g++` from `PATH`,
preserving only `PATH` and `HOME` from the caller's environment. Compiler,
make, and gyp overrides (including `CC`, `CXX`, and flags) are ignored so the
recorded toolchain matches the build. It checks unchanged source bytes, ELF
architecture, N-API, dynamic dependency baselines, and real native parsing
before replacing any committed output. Compiler changes can change the binary
hashes; review the updated binaries and provenance together. This is a bounded
npm-package overlay rebuild, separate from the source-vendored grammar matrix.

## Packaging behavior

Bundle preparation validates every repair before writing peer manifests or
binary files. `prepack` supplies `--for-publication` to remove local
`build/Release/*.node` and `build/Debug/*.node` outputs from repaired packages,
which would otherwise shadow their platform prebuilds. Normal consumer
postinstall keeps legitimate source-built fallbacks intact. Repair assets are
included in the npm package so postinstall remains self-contained.

Corrected bytes must exist before consumer child install scripts run. The
upstream TypeScript and nested JavaScript builds share node-addon-api Makefile
outputs; configuring them at different dependency depths can overwrite those
outputs with conflicting relative stamp paths. Repairing this upstream build
behavior for explicit `--build-from-source` or raw source-checkout installation
is outside this fix. Ordinary supported Linux ARM64 glibc tarball installation
uses the corrected prebuilds and does not require compilation.
