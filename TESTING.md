# Testing — GitNexus

How we structure tests and which commands to run locally and in CI.

## Packages

| Package        | Path            | Runner     | Notes                      |
| -------------- | --------------- | ---------- | -------------------------- |
| CLI + MCP core | `gitnexus/`     | Vitest     | Primary test surface in CI |
| Web UI         | `gitnexus-web/` | Vitest     | Unit/component tests       |
| Web UI E2E     | `gitnexus-web/` | Playwright | Run when changing UI flows |

## Test lanes

### `gitnexus/` commands

From `gitnexus/`:

| Command                         | What it runs                                       | When to use                           |
| ------------------------------- | -------------------------------------------------- | ------------------------------------- |
| `npm test`                      | All three Vitest projects                          | Before opening a PR                   |
| `npm run typecheck:tests`       | TypeScript checks for source, tests, and helpers   | Before opening a PR                   |
| `npm run test:unit`             | Unit tests only (`test/unit/`)                     | Tight development loop                |
| `npm run test:integration`      | Integration tests under `test/integration/` | After changing pipelines, DB, workers |
| `npm run test:conformance:java` | javac comparisons and GitNexus product checks      | After building the CLI (JDK 21)       |
| `npm run test:conformance:typescript` | TypeScript compiler, module and resolver checks | After building the CLI |
| `npm run test:conformance:javascript` | JavaScript call targets, JSDoc and resolver checks | After building the CLI |
| `npm run test:conformance:php` | PHP lint, runtime dispatch and resolver checks | After building the CLI (PHP CLI 8.2+) |
| `npm run test:conformance:go` | `go/types` comparisons and Go resolver, worker and persistence checks | After building the CLI (Go 1.23+) |
| `npm run test:conformance:python` | CPython call comparisons and GitNexus product checks | After building the CLI (CPython 3.13) |
| `npm run test:conformance:c` | C17 call resolution and linkage | After building the CLI (Clang) |
| `npm run test:conformance:cpp` | C++20 overloads, conversions and member resolution | After building the CLI (Clang++ and G++) |
| `npm run test:conformance:csharp` | C# 12 constructor, extension and member resolution | After building the CLI (.NET SDK 8+) |
| `npm run test:conformance:swift` | Swift calls, subscripts and imports | After building the CLI (Swift 6.4.3) |
| `npm run test:conformance:rust` | Rust compiler and graph comparisons | After building the CLI (rustc) |
| `npm run test:conformance:kotlin` | Kotlin package visibility, extensions and overload selection | After building the CLI (JDK 21, Kotlin 2.2.21) |
| `npm run test:conformance:dart` | Dart analyzer bindings, imports and typed receivers | After building the CLI (Dart SDK 3.10.7) |
| `npm run test:conformance:objective-c` | Clang message sends, selectors and call edges | After building the CLI (Clang and libclang headers) |
| `npm run test:coverage`         | Full suite + v8 coverage with thresholds           | Checking coverage impact              |
| `node tools/compiler-conformance/check-fixture-ownership.mjs --all` | Check Vitest fixture ownership for every provider | After moving or adding fixtures |
| `npm run test:cross-platform`   | Platform-sensitive subset only                     | Debugging a Windows/macOS issue       |
| `npm run test:watch`            | Vitest in watch mode                               | Active development                    |
| `npm run test:dupes`            | Duplicate-test scan of lines changed vs `main`     | Before adding tests or benchmarks     |

Vitest transpiles TypeScript without checking types. Run `npm run typecheck:tests`
in `gitnexus/` to check test code and helpers against the production types. This
uses `tsc --noEmit -p tsconfig.test.json`; parser input files under `test/fixtures/`
are excluded because they are sample source code, not part of the test program.

### `gitnexus-web/` commands

From `gitnexus-web/`:

| Command                 | What it runs                  | When to use                                                         |
| ----------------------- | ----------------------------- | ------------------------------------------------------------------- |
| `npm test`              | Unit/component tests (vitest) | After changing web code                                             |
| `npm run test:coverage` | Unit tests + coverage         | Checking coverage impact                                            |
| `npm run test:e2e`      | Playwright browser tests      | After changing UI flows (requires `gitnexus serve` + `npm run dev`) |

### Before opening a PR

```bash
# gitnexus-shared/dist must exist first. `npm install` / `npm run build` in
# gitnexus/ compiles it via parent `lib/tsc.js` (do not npm ci gitnexus-shared).
cd gitnexus && npx tsc --noEmit && npm run typecheck:tests && npm test
# Build the CLI before running the compiler checks for the affected language.
npm run build
# Java checks require JAVA_HOME to point at JDK 21.
npm run test:conformance:java
# TypeScript checks use the compiler installed with the CLI.
npm run test:conformance:typescript
# JavaScript uses the same compiler with checkJs enabled.
npm run test:conformance:javascript
# Use a PHP CLI 8.2+ installation on PATH or set PHP_BIN.
npm run test:conformance:php
# Go checks require the `go` toolchain on PATH (or GO pointing to the binary).
npm run test:conformance:go
# Python resolver and graph checks use CPython 3.13.
PYTHON_BIN=python3.13 npm run test:conformance:python
# Run the affected provider with its native toolchain.
npm run test:conformance:c
npm run test:conformance:cpp
npm run test:conformance:csharp
npm run test:conformance:swift
npm run test:conformance:rust
npm run test:conformance:kotlin
npm run test:conformance:dart
npm run test:conformance:objective-c
cd ../gitnexus-web && npx tsc -b --noEmit && npm test
```

## Pre-commit hook

With Husky installed, [the pre-commit hook](.husky/pre-commit) runs `lint-staged` using the [root configuration](package.json), then checks the affected packages.

1. ESLint and Prettier run on matching staged TypeScript files. Prettier also runs on other configured file types.
2. Staged `gitnexus-web/` paths trigger `tsc -b --noEmit` in the web package.
3. Staged `gitnexus/` paths trigger `tsc --noEmit` in the CLI package.

Run [the relevant tests](#test-lanes) separately. The hook runs neither tests nor `typecheck:tests`. A shared-only change triggers neither package typecheck, so rebuild shared and verify both consumers. Inspect any automatic fixes before treating previous results as current.

## Vitest projects

`gitnexus/vitest.config.ts` defines three projects for safety isolation:

| Project   | Files                                              | Parallelism | Purpose                                             |
| --------- | -------------------------------------------------- | ----------- | --------------------------------------------------- |
| `lbug-db` | Native LadybugDB integration tests (explicit list) | Sequential  | Prevents file-lock conflicts from native mmap addon |
| `cli-e2e` | `skills-e2e.test.ts`                               | Sequential  | CLI process spawning requires serial execution      |
| `default` | Everything else                                    | Parallel    | Fast execution for pure logic and parser tests      |

When adding a new test that uses native LadybugDB (`@ladybugdb/core`), add it once to `LBUG_DB_TESTS` in `gitnexus/vitest.config.ts`: the `lbug-db` project includes that list and the `default` project excludes it.

Every run gets a temporary `GITNEXUS_HOME` and `GITNEXUS_EMBEDDING_RUNTIME_DIR` from `test/helpers/isolated-gitnexus-home.ts`, so tests never write to the developer's `~/.gitnexus`. A test that checks the `~/.gitnexus` fallback deletes the variable itself.

## Test categories

- **Unit** — Pure logic, parsers, graph/query helpers; fast; no network.
- **Integration** — Real combinations (filesystem, MCP wiring, larger pipelines) as already organized under `gitnexus/test/integration`.
- **Resolver / parity** — Use the [compiler conformance guide](gitnexus/tools/compiler-conformance/README.md#resolution-suites) for Java, Go, TypeScript, JavaScript, PHP, Python, C, C++, C#, Swift, Rust, Kotlin, Dart and Objective-C. Keep provider-specific resolution cases in the owning conformance job, including rows of shared test matrices. Other languages continue to use `test/integration/resolvers/`.
- **E2E (web)** — Critical user paths only; prefer `data-testid` attributes for stable selectors. Tests run against real backend (`gitnexus serve`) and Vite dev server.

## Scope-resolution tests

Run `npm run test:conformance:java` from a built `gitnexus/` checkout with JDK 21 to compare call targets, ambiguity, source declarations, and inheritance with javac. Add a self-contained `test/fixtures/compiler-conformance/java-<case>/` directory to register a new compiler case. The runner discovers it automatically. Other compilers and analyzers can use the same standalone comparison command by emitting JSON reports. See the [call-resolution conformance guide](gitnexus/tools/compiler-conformance/README.md).

The same command runs product checks for Spring, persistence, rename, and fixtures that exercise Java alongside other languages. These checks verify behavior specific to GitNexus after the compiler comparisons. The Java job also runs the fixture benchmarks. For a clean checkout, `npm run test:java` builds the CLI before invoking the conformance command.

From a built `gitnexus/` checkout, run `npm run test:conformance:typescript` to compare declaration locations and graph edges with the pinned TypeScript compiler. The suite also checks ESM and CommonJS behavior against Node.

For JavaScript, run `npm run test:conformance:javascript`. The [JavaScript fixtures](gitnexus/tools/compiler-conformance/README.md#javascript-fixtures) use TypeScript's `checkJs` to compare individual calls, their target declarations and rejected members.

The [JavaScript and TypeScript audit](gitnexus/tools/compiler-conformance/README.md#javascript-and-typescript-audit) checks registered projects and a pinned Test262 corpus. Run `node tools/compiler-conformance/js-ts-matrix.mjs /tmp/projects.json /tmp/products.json` to compare the compiler and graph and collect fresh evidence from both conformance commands. The strict comparison includes diagnostics-only projects. The reports distinguish raw grammar errors, provider recovery, missing test evidence and incorrect graph targets. The separate Test262 report compares source spans with Babel and records parse-phase negatives. A matching span alone supplies no evidence for a graph edge.

For PHP, run `npm run test:conformance:php`. The [PHP reporter](gitnexus/tools/compiler-conformance/README.md#php-fixtures) checks syntax and executes a fixed dispatch fixture with the PHP CLI. Both commands also run the provider's resolution tests.

Run `npm run test:conformance:python` from a built checkout for CPython 3.13 comparisons and the resolver graph, parser, and MCP tool checks. Vitest runs the Python scope-resolution unit suites and capture golden. Add each resolver fixture and its driver to the [Python manifest](gitnexus/tools/compiler-conformance/python/fixtures.json).

The full Python resolver corpus runs on Linux. On release builds, the first Windows and macOS shards also run `node tools/compiler-conformance/python/check-products.mjs --platform`. Those checks exercise ancestor and source-root imports, path ordering and directory selection on the native filesystem. The remaining resolver cases have Linux coverage. Production modules load from `dist/` so their source-mapped coverage can contribute to the changed-line gate. Vitest still enforces the CLI package thresholds.

From a built `gitnexus/` checkout, run `npm run test:conformance:go` for Go resolver changes. Add compiler cases to `test/fixtures/compiler-conformance/go-<case>/` and pin their compiler site counts in `tools/compiler-conformance/go/projects.json`. The runner compares declarations, exports, direct calls, composite literals, imports, inheritance and method implementations. It also checks the existing `lang-resolution/go-*` and `cross-file-binding/go-*` projects. Keep intentional compiler errors in the fixture and pin their diagnostics.

Put Go-specific graph assertions in `tools/compiler-conformance/go/product/`. These check access edges, graph metadata, refusal reasons, runtime interface dispatch and worker or incremental behavior against the built CLI. The conformance command checks that Vitest leaves the Go compiler projects to their owner. On CLI-only test changes, the CLI typecheck job runs the same ownership check. Focused Go unit tests and capture goldens still run in Vitest.

Register a new language's `ScopeResolver` in `scope-resolution/pipeline/registry.ts` (`SCOPE_RESOLVERS`). Languages with a Vitest resolver suite add their tests in `test/integration/resolvers/`. A new compiler runner also needs its CI provider and coverage artifact registered. See [coverage credit and adding a provider](gitnexus/tools/compiler-conformance/README.md#coverage-credit-and-adding-a-provider).

## Cross-platform testing

### Windows checkouts

Git for Windows can report `Filename too long` when a deeply nested checkout
contains the Java conformance fixtures. Use a shorter checkout path or enable
`core.longpaths` for the checkout command without changing global Git settings.
For example, from an existing checkout:

```powershell
git -c core.longpaths=true worktree add --detach C:/src/gitnexus-java HEAD
```

### CI coverage

Release CI runs the platform-sensitive subset on Windows and macOS. PRs that select the CLI suite run sharded coverage on Ubuntu.

The subset is defined in `gitnexus/scripts/cross-platform-tests.ts` and includes:

- **Platform-specific logic** — tests with `process.platform` guards, path.sep behavior, EPERM/EBUSY error classification
- **Native LadybugDB** — all `lbug-*` integration tests (N-API addon with known platform-varying behavior)
- **Process spawning / CLI** — tests using real `child_process.spawn`, shell quoting, CLI invocations
- **Worker threads** — tests spawning real `worker_threads`
- **Native addon loading** — tree-sitter grammar loading smoke tests
- **Filesystem behavior** — CRLF handling, directory walking, symlinks

When adding a platform-sensitive Vitest case, add it to the appropriate section in `scripts/cross-platform-tests.ts`. On releases the same two hosts run the native Go and Java product checks, Dart package resolution and selected Swift, TypeScript, JavaScript and PHP worker and storage cases. From `gitnexus/`, use `node tools/compiler-conformance/go/check-products.mjs --platform` for Go's build variants and persisted incremental state, and `node tools/compiler-conformance/check-resolution.mjs --platform` for Dart, Swift, TypeScript, JavaScript and PHP.

### Automatic shard balancing

CI uses `vitest-shard-balancer` to distribute test files by measured duration.
Timing history lives in GitHub Actions storage; adding a test does not require
editing a weight table. The release-only Windows and macOS shards and Ubuntu coverage each have their own
profile because native startup and coverage costs differ.

The `shard-plan` job restores history once and uploads `shard-timing-input`.
Every shard and report merge downloads that same snapshot. Retries reuse it,
so a newly published history cannot change the partition halfway through a run.
Fork approval can increment the attempt number before any job executes. Attempt
2 initializes a snapshot only when GitHub confirms attempt 1 required approval
and ran zero jobs. Later retries always require the frozen snapshot.

If the snapshot cannot be restored, the retry fails. If it was never uploaded,
deleted, or expired, trigger a fresh workflow run with a new commit; rerunning
the old run must not replace its timing input.
With no usable history, the sequencer spreads sequential/native work using
generic estimates; new files in an established profile use the package's median.

The merge reporter includes setup, collection, and test execution costs and
smooths new measurements with previous ones. It rejects missing, duplicate, or
unexpected modules and unsuccessful runs, and retains prior costs for skipped
modules. Native blobs are merged on their originating OS. Manual RC runs on `main` publish the updated
history to the Actions cache after the execution audit passes. Cache expiry affects balance, not test discovery or completeness.

To reproduce a native shard, use a release run. For coverage, use the release or PR run that executed it. Download its `shard-timing-input` artifact into
`gitnexus/.vitest/timings/` and set `GITNEXUS_SHARD_PROFILE` to `windows-latest`,
`macos-26`, or `coverage` (the default). Then use the same `--shard=i/n`
argument with `npm run test:cross-platform -- --shard=i/n` or `npm test -- --shard=i/n`.
Keep `.vitest/` untracked. Bump the workflow's timing-cache schema key when a
runner/measurement change makes the stored profiles incompatible.

### Confirming no tests are orphaned

Every test file matches one of the three vitest projects. To verify:

```bash
cd gitnexus
npx vitest list 2>/dev/null | wc -l  # should match total test count
```

To check the cross-platform list is up to date, run `npm run test:cross-platform` — it fails fast if any listed file is missing.

## CI integration

PRs compare the checked-out merge commit with its first parent. The `Select CI checks` job lists the suites selected by the diff. A move between packages selects both packages. An unknown build or CI input selects every PR suite.

| Change | PR checks |
| --- | --- |
| CLI | CLI and test typechecks, sharded Linux Vitest coverage, all [registered compiler conformance jobs](.github/scripts/conformance-providers.cjs) for runtime source changes |
| Web | Web typecheck, unit tests with coverage, Chromium E2E |
| Shared package | CLI, web, compiler conformance, and Chromium |
| Eval | Locked pytest suite and workflow evidence preflight |
| Docker server | Docker-server integration tests |
| Documentation alone | CI status, CodeQL check names, SonarQube Cloud and Java static analysis |

Code PRs also run formatting, lint, and the shared language-boundary check. Changes to root agent instructions and package configuration select the tests that read those files. Parser, ingestion, package and backend changes select additional ABI, conformance or browser checks as applicable. SonarQube Cloud and the SpotBugs check for the Java conformance tools run on every PR, including forks. The `CI Gate` requires the selected jobs, the Java check, and Sonar's check on the PR head commit to succeed.

At the end of testing, Vitest enforces each selected package's configured thresholds. On PRs that change at least 20 lines in eligible CLI and web sources, Actions also requires 80% of the changed executable lines and branch outcomes, counted together, to be covered. Vitest supplies the items to cover. Compiler-conformance runs (Go, Java, TypeScript, and Python) can also cover a Vitest item when the source line or the unique branch kind and source start positions match. This evidence skips modules whose emitted import paths were rewritten after source-map generation.

The `lcov` PR artifact contains each selected package's `coverage/lcov.info`, even after a threshold failure when the reports are available. On PRs that run compiler conformance, `gitnexus/coverage/lcov.info` also includes those compiler runs. On those PRs the 80% check uses `gitnexus/coverage/vitest-lcov.info` as the CLI baseline and matches each provider's `source-coverage.json` (Go, Java, TypeScript, and Python) against Vitest’s source locations. Native conformance checks earn this credit by loading the product from `dist/`. The Vitest package thresholds use only the remaining Vitest executions. Releases publish package reports in `coverage-reports`.

Release CI starts when a maintainer requests an RC with `gh workflow run publish.yml --ref main` or pushes a stable `vX.Y.Z` tag. Publish runs the native Windows and macOS shards, packaged installs, containment tests, benchmarks, tool accuracy and the full execution audit. It also runs any PR suites missing for that commit. To reuse a check, Publish verifies a merged same-repository PR, the successful CI jobs, and the tree and parents of the merge revision GitHub recorded for the reusable workflow. A squash merge can qualify even though its commit SHA changed. A different base, a direct push without matching CI, or an unavailable lookup triggers fresh checks. Publish reruns a suite when its receipt is missing, has an unreadable expiry, or has less than 24 hours left. If a delayed release loses a receipt after planning, use **Re-run all jobs** to select fresh checks. **Re-run failed jobs** keeps the original plan.

Paired benchmarks compare against the nearest earlier first-parent RC marker with a successful main Publish run that passed all seven benchmark jobs. Stable Docker images build after npm publication for the same commit.

Reused package reports and eval receipts feed the same release audit as fresh results. GitHub Actions scans pushes to `main` for SonarQube Cloud. The six legacy three-shard platform check names summarize the full native matrix on releases.

### Complete execution, including platform and benchmark tests

On releases, the `every test executed` job reconciles Vitest execution receipts from Ubuntu
coverage, every Windows/macOS shard, the serial benchmark runs, and the real Python
workflow preflight. A failed conformance fixture fails the job for its provider.
The Vitest audit requires a recorded pass for every collected test. A skip
on Linux is satisfied only by a pass of that exact test in another required job.
Test identities include the file, suite/title and source location. Ambiguous
parameterized cases must have unique titles. Missing receipts, missing test files,
unhandled runner errors, failed hooks, failed assertions, and tests with no pass
all fail the gate. Web PRs check their test inventory and require a pass for every web test before uploading the execution report. The release audit applies the same rules to that report.

The locked pytest suite and Linux/Windows containment jobs also upload JUnit
receipts. The same gate checks every Python test file was collected and every
case passed in at least one job, while preserving failures from any job. The
Linux containment job supplies Bubblewrap, the pinned CLI, and built Vitest
dependencies for tests that cannot run in the basic Python job. The combined
results are available in the release run's `test-reports` artifact.

### Duplicate-test scan (advisory)

The `Duplicate test scan` job in `ci.yml` runs `npm run test:dupes` on the changed lines when a PR selects CLI coverage, and the PR report lists what it finds under **Possible duplicate tests**. It
never fails a build. It reports:

| Kind                 | Meaning                                                                     |
| -------------------- | --------------------------------------------------------------------------- |
| `same-test`          | Same body and same setup as an existing test                                |
| `assertions-pinned`  | Every assertion is a literal `fn(...)` → matcher another test already makes |
| `same-fixture-setup` | A `before*` hook builds a fixture another describe already builds           |
| `copied-helper`      | A top-level helper identical to one in another file or `test/helpers`       |
| `orphan-bench-gate`  | A bench script with `--check` that no workflow or npm script runs           |

"Same setup" includes enclosing hooks, describe-level statements, wrapper arguments,
loop heads, `each` tables, referenced file-local declarations and resolved imports, so
identical bodies that run against different fixtures are not reported. Mark an
intentional repeat with `// dupe-ok: <reason>` on the reported line or the line above.
Locally, `npm run test:dupes` compares against `origin/main`; pass `--base <ref>` to
change that, or `--all` to scan every test. Python tests are not scanned.

`npm run test:benchmarks` discovers Vitest suites gated by `GITNEXUS_BENCH` and
runs them serially. The Go compiler job runs its pipeline timing checks with
`GITNEXUS_BENCH=1 npm run test:conformance:go`, in a process with V8 coverage disabled.
Keep timing measurements out of parallel coverage workers. The
`eval-tests` job installs the locked Python dependencies and runs the workflow
preflight Vitest tests as well as pytest; those tests must exercise real Python
validation, never a stubbed success.

## Mutation testing tooling

`gitnexus/tools/mutation/` holds a Stryker test runner for Vitest 5 (`vitest5`) and the tools
that validate it. The runner supports Vitest `5.0.x` only and refuses any other version. Its
validated scope is the pure-JS category: 251 unit test files (4,667 tests) that load no native
code, workers or child processes and read no fixtures. The gates stay out of the main suite
(only the tools' unit tests in `test/unit/mutation/` run there), and nothing ships in the npm
package.

Every run works in a prepared copy outside the checkout (`--out`/`--work` must lie outside it).
The copy blanks each `as` type assertion in the mutated files with spaces of equal length,
because Stryker never mutates code under one, and relocates `gitnexus-shared/src` into the
package. From `gitnexus/` (each tool documents its options in its file header):

| Command                                | What it does                                                          |
| -------------------------------------- | --------------------------------------------------------------------- |
| `npm run test:mutation:run`            | One Stryker run over a scope file with the `vitest5` runner           |
| `npm run test:mutation:classify`       | Lists the pure-JS unit test files                                     |
| `npm run test:mutation:fidelity`       | Gate 1: the unmutated run matches plain Vitest; records the envelope  |
| `npm run test:mutation:conformance`    | Gate 2: pinned outcomes of the conformance fixture project            |
| `npm run test:mutation:oracle`         | Gate 3: compares runner runs with the frozen oracle manifests         |
| `npm run test:mutation:oracle:freeze`  | Freezes (or re-freezes) one oracle manifest                           |
| `npm run test:mutation:oracle:command` | The oracle's own Stryker run, with Stryker's `command` runner         |
| `npm run test:mutation:controls`       | Gate 4: planted positive controls and determinism across two profiles |
| `npm run test:mutation:bench`          | Oracle cost benchmark                                                 |
| `npm run test:mutation:prepare`        | Builds a prepared copy on its own                                     |

Frozen artifacts live in `gitnexus/test/fixtures/`: `mutation-conformance/` (the gate 2
fixture project and `expected.json`), `mutation-oracle/` (the gate 1 envelope and one gate 3
manifest per oracle scope: `shared`, `schema-constants`, `middleware`) and
`mutation-controls/planted.json` (gate 4).

Re-freeze a manifest when gate 3 reports "re-freeze required", that is after a change to a
scope's tests or their imports, the Vitest configs, the prepare tool, or the Stryker, Vitest or
Node major version. Use the `refreeze` command recorded in the manifest, with a new seed.
Re-select the controls when gate 4 reports "re-select required". After a Vitest, Stryker or Node
upgrade, re-run all four gates. Refresh `expected.json` from the conformance `observed.json`
only for an intended change.

`.github/workflows/mutation-runner-validation.yml` runs gate 2 on PRs that touch the tooling,
its fixtures, `gitnexus/package.json`, the lockfile or `gitnexus/vitest.config.ts`. A manual
dispatch also runs gates 1, 3 and 4 and the benchmark, or re-freezes oracle manifests sharded
by scope and uploads them for a maintainer to commit. The workflow is advisory.

### Test Scenario Map

`gitnexus/tools/scenario-map/` builds a report on the eligible pure-JS tests: tests that repeat
a scenario, tests that kill no evaluated mutant, and per-file gaps. It runs Layers 0–3 of the
design (`docs/plans/2026-10-23-test-scenario-map-design.md`) on the `vitest5` runner. It only
reports. It never edits, deletes or folds a test.

From `gitnexus/`, run `npm run test:scenario-map -- <stage> --work <dir>`. The work directory
must lie outside the checkout. Every stage reads and writes JSON there, so a local `all` run and
CI produce the same report. `value-flow`, `all` and `controls` need a built `dist/`
(`npm run build`). The CLI header (`tools/scenario-map/scenario-map.ts`) documents every flag
and file.

| Stage        | What it does                                                         | Writes (under `--work`)                                                                    |
| ------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `plan`       | Eligibility, Layers 0–2, the run manifest, candidates, shard plan    | `plan.json`, `scenario-run-manifest.json`, `layer0.json`, `layer2.json`, `coverage/`       |
| `value-flow` | PDG index, static value-flow check, trace run, final shard plan      | `value-flow.json`                                                                          |
| `shards`     | Prints the final shard count (the CI matrix size)                    | Nothing                                                                                    |
| `shard`      | `--index <i> --of <n>`: Layer 3 runs, row deletion, isolation pass   | `observations/`, `batches/`, `isolation/`, `row-deletion-shard-<i>.json`, `shard-<i>.json` |
| `merge`      | Merges every result, computes verdicts, compares with `--baseline`   | `scenario-map-report.json`, `scenario-map-report.md`, `issue-body.md`                      |
| `all`        | `plan` (one shard), `value-flow`, `shard` 0 of 1 and `merge`         | All of the above                                                                           |
| `controls`   | `all` over the controls fixture, then compares every expected result | All of the above                                                                           |

Exit code 0 means complete results. Exit code 1 means the stage finished with incomplete results,
or a controls verdict differs. Exit code 2 is a usage or setup error.

The controls fixture is `gitnexus/test/fixtures/mutation-scenario-map/`: one pair per
`*.case.ts` file (16 pairs). It holds the pure-JS adversarial pairs of design §8, an
order-dependent pair, an object-key row and positive controls. `expected.json` was written from
the design before any pipeline run. Never regenerate it from observed output: a mismatch is a
finding. The fixture has its own Vitest config and tsconfig, and no repo project collects it.
The `scenario-map-controls` job in `.github/workflows/mutation-runner-validation.yml` runs
`controls` on the same PRs as gate 2.

**Supported matchers** (`SUPPORTED_MATCHERS` in `tools/scenario-map/facet/checks.ts`), after
`expect(…)` or `expect.soft(…)` and an optional `.not`, `.resolves` or `.rejects`:
`toBe`, `toEqual`, `toStrictEqual`, `toMatchObject`, `toBeTruthy`, `toBeFalsy`, `toBeNull`,
`toBeUndefined`, `toBeDefined`, `toBeNaN`, `toBeNullable`, `toBeTypeOf`, `toBeInstanceOf`,
`toBeGreaterThan`, `toBeGreaterThanOrEqual`, `toBeLessThan`, `toBeLessThanOrEqual`,
`toBeCloseTo`, `toBeOneOf`, `toContain`, `toContainEqual`, `toHaveLength`, `toHaveProperty`,
`toMatch`, `toThrow`, `toThrowError`, `toHaveBeenCalled`, `toHaveBeenCalledOnce`,
`toHaveBeenCalledTimes`, `toHaveBeenCalledWith`, `toHaveBeenCalledExactlyOnceWith`,
`toHaveBeenLastCalledWith`, `toHaveBeenNthCalledWith`, `toHaveBeenCalledBefore`,
`toHaveBeenCalledAfter`, `toBeCalled`, `toBeCalledTimes`, `toBeCalledWith`, `toHaveReturned`,
`toHaveReturnedTimes`, `toHaveReturnedWith`, `toHaveLastReturnedWith`, `toHaveNthReturnedWith`,
`toReturn`, `toReturnTimes`, `toReturnWith`, `toHaveResolved`, `toHaveResolvedTimes`,
`toHaveResolvedWith`, `toHaveLastResolvedWith`, `toHaveNthResolvedWith`, and the snapshot
matchers `toMatchSnapshot`, `toMatchInlineSnapshot`, `toMatchFileSnapshot`,
`toThrowErrorMatchingSnapshot`, `toThrowErrorMatchingInlineSnapshot`. `expect.assertions(n)` and
`expect.hasAssertions()` count as checks. Any other form is unsupported and blocks strong
evidence: `assert.*`, chai-style chains, custom matchers, `toSatisfy`, and an `expect` inside a
loop, a conditional, a catch clause, a nested function or a helper.

**Wrapped built-ins** of the trace run (`BASE_WRAP_LIST` in
`tools/scenario-map/value-flow/builtins.ts`), by group:

- `math`: every `Math` function except `random`.
- `string`: `String.prototype` `toUpperCase`, `toLowerCase`, `toLocaleUpperCase`,
  `toLocaleLowerCase`, `normalize`, `localeCompare`, `trim`, `trimStart`, `trimEnd`, `padStart`,
  `padEnd`, `slice`, `substring`, `substr`, `replace`, `replaceAll`, `split`, `at`, `charAt`,
  `charCodeAt`, `codePointAt`, `startsWith`, `endsWith`, `includes`, `indexOf`, `lastIndexOf`,
  `repeat`.
- `regexp`: `RegExp.prototype.test` and `exec`; `String.prototype.match`, `matchAll` and
  `search`.
- `number`: `parseInt`, `parseFloat`, the `Number` constructor, and `Number.prototype.toFixed`,
  `toPrecision`, `toExponential`, `toString`, `toLocaleString`.
- `json`: `JSON.parse`, `JSON.stringify`.
- `intl`: the `Intl` constructors `Collator`, `DateTimeFormat`, `NumberFormat`, `PluralRules`,
  `RelativeTimeFormat`, `ListFormat`, `Segmenter`, `DisplayNames`; `Collator.prototype.compare`,
  `DateTimeFormat.prototype.format` and `NumberFormat.prototype.format`; and the methods
  `formatToParts`, `formatRange`, `formatRangeToParts`, `select`, `selectRange`, `segment` and
  `of`.
- `date`: the `Date` constructor, `Date.UTC`, `Date.parse`, every `Date.prototype` getter and
  setter, and its formatters.
- `sort`: `Array.prototype.sort` and `toSorted`, recorded with the receiver and the comparator.

The trace also wraps the opaque callees that the static value-flow check finds. Storage and
table reads stay unwrapped: array `push` and `unshift`, and every method of `Map`, `Set`,
`WeakMap` and `WeakSet`.

`.github/workflows/test-scenario-map.yml` runs the pipeline every Monday and on manual dispatch
(inputs `seed` and `shards`). Its jobs are `plan`, `value-flow`, `shards`, a `shard` matrix,
`merge` and `upsert-issue`. Every job is advisory (`continue-on-error`). Only a complete run from
the default branch uploads the `scenario-map-baseline` artifact and replaces the body of the
tracking issue (label `test-scenario-map`), unless the issue already records a newer run. A
partial run adds a comment and leaves the body alone. The workflow never closes the issue.

Mark a human keep with `// dupe-ok: <reason>` on either test of a pair, on the test call's line
or the line above. The report then lists the pair as kept, with its evidence.

## Regression testing

Re-run the full relevant suite when:

- Prompt or agent-behavior documentation changes (if tests encode behavior)
- Model or embedding-related code paths change
- Graph schema, query contracts, or MCP tool shapes change
- Dependencies with parsing or runtime impact upgrade

## User acceptance / beta (optional)

For staged releases or UI betas: deploy to a staging environment, collect structured feedback, watch errors and latency, then iterate before a wider release.
