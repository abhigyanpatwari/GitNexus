# Compare call resolution across tools

Use `compare.mjs` to check whether two tools agree on the declarations selected by calls in the same source fixture. Copy this single file into a checkout with Node.js to use the standalone command. One producer might use a compiler API and the other a language server, an indexer, or a static analyzer.

Generate one JSON report per tool for the same fixture and run the following command. It exits with status 0 on a match and prints missing and unexpected results on a mismatch.

```sh
node compare.mjs compiler.json analyzer.json
```

JavaScript integrations can import `compareReports(expected, actual)` from the same file. It throws on a mismatch or malformed input.

## Report format

For example, save this fixture as `main.py`.

```python
class Greeter:
    def greet(self):
        return 42

    def entry(self):
        return self.greet()
```

An execution trace of `Greeter().entry()` can record the following call to `greet`. An analyzer can produce the same record by inspecting the source.

```json
{
  "producer": "Example analyzer",
  "sites": [
    {
      "file": "main.py",
      "start": "6:15",
      "end": "6:27",
      "status": "resolved",
      "target": "main.py#2:4"
    }
  ],
  "edges": [{ "from": "main.py#5:4", "to": "main.py#2:4" }]
}
```

- **Source range.** Use fixture-relative paths with forward slashes. Compare the entire call expression unless the provider documents a more specific range. Dart compares the invoked method name. Lines start at 1. Columns count UTF-16 code units from 0. The end is exclusive. Convert byte offsets or tab-expanded columns in the producer.
- **Outcome.** A resolved record requires a target. Use a record such as `{"file":"main.py","start":"5:11","end":"5:18","status":"ambiguous"}` for an explicit ambiguity. Producers can agree on additional status strings. For multiple observed targets, emit one record per target at the same range.
- **Declaration identity.** Both producers must use the same string for a declaration. The Java adapter uses the fixture-relative declaration file and start position. A fully qualified symbol and signature also work. Optional `description` text gives a human-readable target in diagnostics.
- **Graph edges.** Include `edges` in both reports to compare the published caller-to-callee pairs. Use `[]` for an observed empty graph. Omit the field from both reports to compare sites alone.

Site records and edges are sets. Order and repeated identical observations have no effect. The reference needs at least one site or edge. Each producer should enumerate its own results over the same fixture and selection rule so missing and unexpected calls remain visible.

The GitNexus adapters read source bindings, resolution outcomes and published call edges. A caller-to-callee edge without a span contributes to the edge comparison. To match individual calls on that edge, the adapter must obtain their ranges independently from the analyzer.

## Add a producer

1. Choose what the tools can independently observe, such as compile-time overload selection or runtime dispatch on a fixed input. Use the same source snapshot and scope on each side.
2. Translate the native source ranges, declarations, and outcomes into reports. A command-line producer can write JSON using its language's standard library.
3. Run the comparison and verify that changing one selected target produces a mismatch at the correct source range.

## Compiler selection

Providers that launch a compiler use the `compilerPath` helper in [toolchain.mjs](toolchain.mjs). It resolves only the requested driver, so each job can run with just its own SDK. The JavaScript reporter uses the installed TypeScript compiler API directly. Each provider owns its compiler flags, project layout and interpretation of the results.

| Provider | What selects the compiler |
| --- | --- |
| Java | `JAVA_HOME` must point to a JDK 21 installation. The Java launcher runs the javac reporter. |
| TypeScript | The CLI comes from the same installed `typescript` package as the compiler API. |
| JavaScript | The installed TypeScript compiler runs with `allowJs`, `checkJs` and `strict` enabled. |
| PHP | `PHP_BIN` or `php` on `PATH` (PHP CLI 8.2 or newer) |
| Ruby | `RUBY_BIN` or `ruby` on `PATH` (Ruby 3.2 or newer) |
| R | `RSCRIPT_BIN` or `Rscript` on `PATH` (R 4.3 or newer) |
| Python | `PYTHON_BIN` or `python3` |
| Go | `GO` or `go` |
| Rust | `RUSTC_BIN` or `rustc`, and `CARGO` or `cargo` |
| C and C++ | `clang`, `clang++` and `g++` on `PATH` |
| C# | `GITNEXUS_CONFORMANCE_DOTNET` or `dotnet` |
| Swift | `GITNEXUS_CONFORMANCE_SWIFTC` or `swiftc` |
| Kotlin | Standalone `kotlinc` 2.2.21 (`kotlinc.bat` on Windows) on `PATH`, with `JAVA_HOME` pointing to JDK 21 |
| Dart | Dart SDK 3.10.7 on `PATH`. The reporter locks `analyzer` to 8.4.1. |
| Objective-C | `clang` on `PATH` and the matching libclang headers and library under the same LLVM prefix |

Use an absolute path for a trusted installation outside the checkout. Go, Rust, PHP, Ruby, R and Python also accept an executable name on `PATH`. Automatic lookup skips relative directories, `node_modules` and, on Unix, world-writable tool directories and executables. Explicit paths allow hosted SDKs with permissive file modes. Both lookup modes check the launcher and its resolved symlink target and preserve the requested driver name, which matters for `clang++`, `swiftc` and Rustup. Run `node --test tools/compiler-conformance/toolchain.test.mjs` from `gitnexus/` to verify selection without installing every compiler.

## Adding a provider

Keep compiler flags, runtime startup options, diagnostic rules and source coordinates in the provider. Register the driver in [toolchain.mjs](toolchain.mjs) and choose the parts of the harness it needs.

- [The native runner](native/runner.mjs) reads the fixture manifest, compares reports and runs resolution tests. Supply a `report(project)` callback for a compiler invocation per project or a `build(directory)` callback that returns a reporter for the suite. The runner removes the temporary build directory even if compilation or comparison fails.
- [The LLVM helper](native/llvm.mjs) reads a JSON syntax tree and the original source bytes. Clang and Swift each supply their own diagnostic parser.
- [The TypeScript helper](native/typescript.mjs) collects compiler diagnostics and formats source ranges for TypeScript and JavaScript with `checkJs`. Each provider decides which diagnostics explain a rejected call.
- [The dispatch helper](native/dispatch.mjs) compares calls observed by a runtime on fixed, checked-in examples. Ruby and R each own the trace script and the rules for locating declarations and calls.
- [The Node test runner](test-runner.mjs) runs selected product and resolution files and checks that each actually ran tests. Pass a fixed list to `productFiles` for platform jobs. A full run discovers all product and provider tests.

## Resolution suites

Build the CLI with `npm run build` from `gitnexus/`, then run `npm run test:conformance:<provider>`. Each command owns its compiler comparisons and its GitNexus resolution regressions. Compiler comparisons establish which declaration the compiler selects. The accompanying graph tests check evidence such as emitted edges, refusal reasons, worker parity and incremental results.

- Add a compiler-comparable project to the provider's fixture manifest. Keep diagnostics and ambiguous or invalid calls explicit.
- For C, C++, C#, Swift, Rust, Go, TypeScript, JavaScript, PHP, Ruby, R, Kotlin, Dart and Objective-C, put graph regressions in `tools/compiler-conformance/<provider>/test/resolution/*.test.ts`. The [shared runner](check-resolution.mjs) discovers them on a full provider run and checks that every file executes tests. Use [the fixture helpers](support/fixtures.ts) to run the built CLI. Java uses [its resolution runner](java/check-resolution.mjs) and Python uses [its product checks](python/check-products.mjs).
- For a cross-language matrix, share the assertions under `test/helpers/` and register each provider's rows once in its own job. Keep rows for languages without a compiler job in Vitest. Independent API, storage and framework integration tests can still use application files.

To run one graph suite during development and then check fixture ownership, use these commands from `gitnexus/`.

```sh
node --import tsx --experimental-test-module-mocks --test tools/compiler-conformance/cpp/test/resolution/cpp-declared-index-shapes.test.ts
node tools/compiler-conformance/check-fixture-ownership.mjs --all
```

The ownership scan also runs in CI when a Vitest change skips compiler jobs. On release builds, Windows and macOS exercise Dart package resolution and selected Swift, TypeScript, JavaScript and PHP worker and persistence regressions via `node tools/compiler-conformance/check-resolution.mjs --platform`.

## Static compiler fixtures

Build the CLI with `npm run build` from `gitnexus/`. Run any provider independently. CI runs each in the compiler conformance matrix and includes its source coverage in the CLI report.

| Command | Compiler and language version | What the compiler supplies |
| --- | --- | --- |
| `npm run test:conformance:c` | Clang with C17 | Declaration IDs, file-local or external linkage, calls through prototypes and argument-count diagnostics |
| `npm run test:conformance:cpp` | Clang++ with C++20 and C++23, G++ with C++20 | Overload and member selections, ambiguity, and a cross-compiler check for braced zero. Only `cpp-template-size-literals` uses C++23. |
| `npm run test:conformance:csharp` | .NET SDK 8 or newer with C# 12 | Roslyn symbols for calls, reduced extension methods, explicit constructors and compiler diagnostics |
| `npm run test:conformance:swift` | Swift 6.4.3 with JSON AST output | Declaration identities and calls after type checking, including subscripts, shadowed bindings and imports between source modules |
| `npm run test:conformance:kotlin` | Kotlin 2.2.21 and JDK 21 | K2 front-end symbols, overload selection and diagnostics |
| `npm run test:conformance:dart` | Dart SDK 3.10.7 | Resolved analyzer elements for method and function invocations |
| `npm run test:conformance:objective-c` | Clang with libclang | Full selectors, referenced method identities and receiver diagnostics |

These runners analyze the fixture sources without executing them. C and C++ require Clang JSON AST dumps. The C# runner builds the reporter in a temporary directory, using Roslyn from the installed SDK with package sources disabled. Swift compiles any listed modules in order in a temporary directory. The Swift package manifest is input to GitNexus and is never run.

### Add a case

1. Create a self-contained source directory under `test/fixtures/compiler-conformance/` named `<provider>-<case>`. Use the provider directory name, including the hyphen in `objective-c`.
2. Register it in the provider's `fixtures.json`. Pick callable families by source name. Include every declaration and call of a selected name in the project. Give each call an enclosing named function or method. For example, [the C++ overload fixture](../../test/fixtures/compiler-conformance/cpp-overloads) has four calls and three distinct caller-to-callee pairs.
3. Run the provider command. Compare the compiler's selected declarations with the expected language behavior before changing counts. Counts guard against silently losing cases. Each target comes from the compiler on every run.
4. Run `node --test tools/compiler-conformance/native/controls.test.mjs` when changing the comparison. These tests deliberately swap overloads, remove calls and change a rejection to an ambiguity.

```json
{ "project": "cpp-overloads", "families": ["pick"], "sites": 4, "edges": 3 }
```

Both tools enumerate the selected families independently. The comparison checks declaration locations, full call ranges, outcomes, target declarations and the published `CALLS` pairs. Two calls on the same line can have different targets. Two calls with the same caller and target have distinct ranges and share one edge. Columns count UTF-16 code units. A missing tool, missing project, unexpected diagnostic or disagreement fails the run.

For negative cases, `diagnostics` lists the expected diagnostics including repetitions. C and C++ use Clang's recovery expressions for too few arguments, too many arguments and ambiguous calls. C# uses Roslyn diagnostic codes. Swift uses the compiler’s diagnostic identifiers. Each negative Swift call must contain exactly one recognized error in its source range. The runner distinguishes ambiguous references from rejected calls, including argument mismatches, unwrapped optionals, inaccessible subscripts and missing subscripts. The [Swift extension fixture](../../test/fixtures/compiler-conformance/swift-extension-access) checks private access in same-file extensions and shadowed nested types. Projects without `diagnostics` must typecheck without errors. For a Swift package, list each module name in `modules` in dependency order and place its files in `Sources/<name>/`. The Swift collector currently selects parenthesized calls to source functions and methods. The C and C++ collectors use direct calls and source declarations, with function bodies in translation units and prototypes allowed in headers.

In [the C++ disagreement fixture](../../test/fixtures/compiler-conformance/cpp-compiler-disagreement), GCC and Clang choose different overloads for `address(int{})`. Each compiler evaluates a separate `static_assert`. GitNexus must leave the call unresolved and publish no edge. A change in either compiler's answer requires revisiting that case.

### Kotlin

Use the standalone [Kotlin 2.2.21 compiler](https://github.com/JetBrains/kotlin/releases/tag/v2.2.21). The runner builds a temporary [K2 compiler plugin](kotlin/Reporter.kt) against its bundled compiler API. Each [project](kotlin/fixtures.json) is one compilation of all its `.kt` files. The reporter matches calls to declaration symbols before lowering and distinguishes overloads in both caller and callee positions. Invalid calls require a compiler diagnostic in the source range. The graph tests cover visibility across conventional JVM source sets, declaration shadowing and cache replay.

The [overload fixture](../../test/fixtures/compiler-conformance/kotlin-overloads) includes a deprecated factory named `Box`. Kotlin warns on `Box()` and selects the overload for its return type. `Box(1)` constructs the class. Only compiler errors count toward rejected calls.

The fixtures also check overload selection before, inside and after an `is` check, writes to a narrowed local, nullable arguments, nested classes and extensions on `Any`. In [Safe.kt](../../test/fixtures/compiler-conformance/kotlin-members/Safe.kt), a null check selects the member `Ticket.stamp`. After a write of `null`, the same expression selects the nullable extension. The graph tests cover named and spread arguments, trailing lambdas and wildcard imports.

In [Companions.kt](../../test/fixtures/compiler-conformance/kotlin-overloads/Companions.kt), `Tint(2)` calls an imported factory because an enum constructor is only available to its entries. The annotation constructor `Badge(id = 1)` is callable. Passing `label` instead selects the imported factory.

In [Calls.kt](../../test/fixtures/compiler-conformance/kotlin-members/Calls.kt), `Envelope.Part(1)` constructs a part. Both `Envelope.Part()` and `Envelope.Part("blue")` call a companion method that returns a `Product`. The following `kindOfPart()` must resolve on the selected result.

In [Sam.kt](../../test/fixtures/compiler-conformance/kotlin-overloads/Sam.kt), the synthetic constructor of the single abstract method (SAM) interface `Format` expects a function. A `StringBuilder` or `Request` argument selects the imported factory instead.

In [NullableAlias.kt](../../test/fixtures/compiler-conformance/kotlin-overloads/NullableAlias.kt), `Int` means `String?`. A value of that type can call the `Any?` overload. In [NullableWidth.kt](../../test/fixtures/compiler-conformance/kotlin-overloads/NullableWidth.kt), `Int?` means `Long?`. The literal `1` selects the non-null `Long` overload.

In [Arguments.kt](../../test/fixtures/compiler-conformance/kotlin-overloads/Arguments.kt), a successful `input as Refined` makes the next `select(input)` choose `select(Refined)`. With `input as? Refined` the same call chooses `select(Input)`. The compound conditions check which branch guarantees a refinement and whether it survives an early return.

For `internal` functions, the resolver infers a module boundary from conventional Kotlin and Java source sets or the nearest `src` directory. With custom layouts, it groups files by top-level directory. Root-level files can share internal declarations with nested files unless the indexed paths show a separate build, for example `nested/build.gradle.kts`. The resolver follows the default Kotlin Multiplatform source-set hierarchy without evaluating build scripts. Custom builds and unindexed build files can leave module boundaries uncertain. The sibling limit applies separately to types and functions, and every overload of a given function is admitted together.

In `schedule(1) {}`, both overloads expect the same `() -> Unit` callback, so the integer literal decides the call. The provider checks the lambda's parameter count for simple `Unit` callbacks. Different callback signatures and explicitly typed lambda parameters stay unresolved when compatibility is uncertain. A generic parameter named `Int` supplies no evidence for the integer overload.

### Dart

Install the [Dart SDK](https://dart.dev/get-dart/archive) and put `dart` on `PATH`. The runner copies the [reporter](dart/report.dart) and its package lock to a temporary directory, then runs `dart pub get --enforce-lockfile`. The first run needs access to pub.dev or a populated package cache. Each [project](dart/fixtures.json) uses self-contained libraries. The analyzer supplies the declaration behind each instantiated member. The comparison uses the invoked name's span, matching the provider's reference sites. Rejected invocations require a matching diagnostic code and location.

The analyzer can still identify a method after rejecting the preceding list index or the [call arguments](../../test/fixtures/compiler-conformance/dart-rejected/arguments.dart). The reporter matches diagnostics to the index, argument, label or missing argument location for that invocation. Parentheses and a null assertion on the element do not hide an invalid subscript in `(writers[key][0])!.write(1)`. An asserted `int?` key is valid. A `String?` key with the same assertion and a `Future<int>` key both fail.

The analyzer [rejects a callback](../../test/fixtures/compiler-conformance/dart-rejected/callbacks.dart) as an index even when the callback returns an integer. In [list_alias.dart](../../test/fixtures/compiler-conformance/dart-receivers/list_alias.dart), the local alias `List<T>` means `int` for every `T`, including `int Function()`. That key is valid.

In [guard.dart](../../test/fixtures/compiler-conformance/dart-receivers/guard.dart), `key is int` promotes a `num` or `Object` key inside the branch. In [shadow.dart](../../test/fixtures/compiler-conformance/dart-receivers/shadow.dart), a local class named `List` leaves the SDK's `sdk.List<User>` accessible through its import prefix.

For `List<User?>`, both `users[0]!.save()` and `users[0]?.save()` can reach `User.save`. For `List<User?>?`, `users?[0]` checks the list. The element needs its own check, as in `users?[0]?.save()` or `users?[0]!.save()`. The [rejected fixture](../../test/fixtures/compiler-conformance/dart-rejected/app.dart) requires an `UNCHECKED_USE_OF_NULLABLE_VALUE` diagnostic on the unguarded method call in `writers?[0].write()`.

The [valid alias](../../test/fixtures/compiler-conformance/dart-receivers/alias.dart) and [invalid alias](../../test/fixtures/compiler-conformance/dart-rejected/alias.dart) both declare a type named `String`. One refers to `int` and the other to `double`. Only the first can index a list.

### Objective-C

On Ubuntu, install `clang` and `libclang-dev` together and put the matching LLVM `bin` directory first on `PATH`. The [Clang visitor](objective-c/report.c) needs no Apple SDK. Each [project](objective-c/fixtures.json) has one `.m` or `.mm` translation unit plus any imported headers. List full selectors including colons. Clang supplies a unique symbol reference (USR) for each method. Each physical declaration is checked, while a declared method and its implementation share one graph endpoint.

The [graph adapter](objective-c/graph.mjs) compares bracketed sends inside methods and functions. It checks the pipeline's published `CALLS` pairs separately. Multiple sends can share a pair. A protocol receiver selects the protocol declaration. Dynamic dispatch, category collisions and candidate evidence are covered by the provider's resolution tests.

The [nested-send fixture](../../test/fixtures/compiler-conformance/objective-c-nested/Client.mm) checks that the diagnostic for `[reader read]` belongs to that send alone. The enclosing `consume:` still resolves. Both reports exclude the file-scope initializer because it has no caller. The `ping` inside `exercise` still contributes a call site and an edge.

## Java fixtures

To add a call-resolution case, put a self-contained Java project under `gitnexus/test/fixtures/compiler-conformance/java-<case>/`. Write the Java source exactly as it should be analyzed. The runner discovers the directory and sends the same source to JDK 21 and the production GitNexus ingestion pipeline. Each project gets an isolated javac task in one JVM. A single project can exercise several distinct calls on the same line.

Set `JAVA_HOME` to the absolute path of your JDK 21 installation and run the command from a built `gitnexus/` checkout.

```sh
npm run test:conformance:java
```

For example, a fixture can declare `pick(Object)` and `pick(String)` and call `pick("x")`. Javac supplies the selected declaration and source range. CI detects a missing call, an extra call, a different target, or a disagreement about ambiguity or applicability. It compares direct call edges as well. Set `implementations` to the expected number of class-to-interface method pairs to compare every published `METHOD_IMPLEMENTS` edge with javac's `Elements.overrides` result.

The runner also compares source type identities, ordinary method names and counts per file, and direct inheritance between source types. For method references such as `User::getName`, javac records the source range and selected declaration. GitNexus publishes the caller and target as an aggregate edge, so CI compares those declarations. Projects with `constructors: true` also check constructor edges, including `Type::new`, `super(...)` and `this(...)`. Put explicit constructor overloads on different declaration lines in those projects so each edge has an unambiguous target.

[The fixture manifest](java/fixtures.json) reuses projects outside the discovery directory and pins the number of compiler sites for migrated tests. A fixture can select method families or compare only type declarations when collapsed overloads give GitNexus a different method inventory. The manifest explains which projects require compiler recovery or product checks because they contain incomplete Java, invalid source layouts, or duplicate types across module boundaries. The runner automatically includes new `lang-resolution/java-*` source projects. The [generated matrix](java/conversion-matrix.mjs) independently pins all 100 argument ranges across 20 overload pairs.

All Java source fixtures run through this command, including inline snippets and virtual projects. Add a Java resolution case as a fixture project so javac supplies its expected target. The [resolution checks](java/check-resolution.mjs) also handle partially invalid projects, cold and warm parses, and import storage. The [provider checks](java/test/provider) cover parser captures and other GitNexus-specific results. The [Spring checks](java/spring-check.mjs) and [product checks](java/product) cover framework behavior, rename, graph persistence, and mixed-language analysis. The conformance command scans Vitest source for Java fixture paths and virtual source maps. It follows literals, aliases and direct local assignments. Vitest also detects Java parsing in process and Java files submitted to the shared worker helper, including those with dynamically computed paths.

For a project with unresolved dependencies, the manifest can specify the exact javac diagnostic codes and counts in `diagnostics`. The comparison still checks every source declaration and source inheritance edge that javac can attribute. An added or missing diagnostic fails the run.

The Java compiler comparison is strict by default. A difference in a source range, target, rejection, or published edge fails the job and prints the fixture and the two observations. When a fixture selects method families, javac reports overload rejections for those families. Other compilation errors, such as an ambiguous type declaration, still need an exact diagnostic entry.

Each javac task uses the fixture sources, the JDK 21 platform, and an empty application classpath. GitNexus resolves wildcard imports against indexed source packages and known platform types. Adding a dependency JAR to javac's classpath can introduce another type of the same name and change its answer.

The comparison also covers calls in the selected method families that resolve to library code. For example, javac and GitNexus report `java.lang.Iterable#forEach(java.util.function.Consumer)` at the call site when a JDK list supplies the receiver. Source implementations of `forEach` contribute their declaration and a call graph edge.

Windows and macOS run `node tools/compiler-conformance/java/check-products.mjs --platform` from the GitNexus package. This checks rename, worker-cache persistence, the parser ABI, and projects with non-ASCII paths on each platform. The native runner fails if a selected file has no passing tests or contains a skipped case, a todo, or an empty suite.

To compare another analyzer against javac, run the following from this directory. With no method names, the standalone command includes source and library methods. Pass `'*' '<init>'` to include constructors. In the fixture manifest, omitting `families` compares method names declared by the fixture, including calls of those names on library types. Set `"families": ["*"]` to include every library method.

```sh
node java/javac-report.mjs /path/to/fixture find resolve count > compiler.json
node compare.mjs compiler.json analyzer.json
```

The standalone comparator reads `sites` and `edges`. The Java report also exposes `constructors`, `heritage`, and `implementations` for consumers that compare those relationships. The Java conformance job compares them with the published graph.

Each `methodAccess` entry identifies a source method by file, line, and column. Its `isPublic` field includes methods that Java makes implicitly public. Projects that compare method declarations check this flag against the graph's `isExported` property.

## Python fixtures

From a built `gitnexus/` checkout, run `npm run test:conformance:python` with CPython 3.13. The runner compares observed calls with the published graph and then checks product-specific results such as imports, value references, parser captures, and MCP tools. Drivers, trace counts, and interpreter requirements are documented in the [Python conformance guide](python/README.md).

## JavaScript and TypeScript audit

Build the CLI first. Run these commands from `gitnexus/`. Both write a complete report before returning a nonzero status on a disagreement.

```sh
node tools/compiler-conformance/js-ts-matrix.mjs /tmp/js-ts-projects.json /tmp/js-ts-products.json /tmp/project-forms.json
node tools/compiler-conformance/javascript/test262.mjs /path/to/test262 /tmp/test262-syntax.json /tmp/test262-forms.json
```

The last path on each line is optional. It records the first example of each named grammar node, its half-open UTF-16 range in the source, whether the provider reparsed it and the node kinds still unseen. The Test262 examples come from positive syntax cases and carry the verdict of their source variant. These counts describe syntax diversity. Use the project reports for declaration identity and graph accuracy. To collect grammar examples without rerunning the product suites, pass `''` as the second argument to `js-ts-matrix.mjs`.

For a reproducible Test262 comparison, append `--spans` to include both parsers' complete occurrence lists even for matching spans. The report records tool versions and a SHA-256 fingerprint of the parsed input. The digest covers the UTF-8 encoding of consecutive JSON pairs `[relativePath, source]`, starting with `features.txt` and then the selected files in sorted order with slash-separated paths. A change to a source or the feature catalogue changes the fingerprint.

**Audit scope.** [The inventory](js-ts-matrix.json) links each registered project to a contract, reference and required observations. Register new projects there and in the provider runner. The report records sources, diagnostic and recovery locations, expected relationships and graph observations. A row passes when raw parsing, provider parsing and all checked relationships agree. Strict comparison also runs on the three diagnostics-only projects below. Differences between a signature, a concrete implementation and the graph's enclosing caller stay visible. On a project failure, inspect `graphErrors` for independent differences in published calls, lexical bindings and other relationships.

**Implementation scope.** Use a failing observation to isolate an incorrect or missing relationship. Check the fix with the production worker, same-name or ambiguous controls and cache replay. A corrected graph can coexist with a raw grammar failure. Keep the raw observation in the report. Dynamic targets without a unique declaration need a negative control.

The optional second path runs the existing JavaScript and TypeScript conformance commands. The reporter records the test names and counts for each file. Each product contract lists the suites it needs and names representative cases. A missing file or named case leaves its contract `BLOCKED`. Failed, skipped, empty, cancelled and pending tests fail the check. The product report cannot override a failed compiler comparison.

For repeated free calls, the graph stores one edge per caller and target. Compare the pre-aggregation site observations with the compiler ranges and check that the corresponding pair exists exactly once on the graph. A stored call with a range must match the compiler at that range. The JS oracle covers the declaration families in [fixtures.json](javascript/fixtures.json). Unchecked receivers and untested relations provide no positive evidence.

For syntax, use [Test262 at `3bdf15a`](https://github.com/tc39/test262/tree/3bdf15a6e251c469fea90cc613486b84272785a7) with its `features.txt`, `test/language` and `test/annexB`. The audit includes sources with Test262 metadata even when the filename lacks a `.js` extension. It excludes `_FIXTURE` support files. The runner applies [Test262 modes](https://github.com/tc39/test262/blob/3bdf15a6e251c469fea90cc613486b84272785a7/INTERPRETING.md) and never executes a test. Only parse-phase negatives expect rejection. Tree-sitter recovery includes missing tokens. For every valid variant the audit compares the original source spans of calls, constructor calls, tagged templates and `await`, `yield` and `of` identifiers against Babel. It also compares bindings for variables, functions, classes, parameters and catch clauses, whole patterns where supported, and local and public import or export names. The expression checks distinguish labels from object properties, computed from named access and ordinary calls from optional calls. They also compare literal objects and arrays, class fields, methods, static blocks, function forms, `this`, `super` and `yield`. It records counts for matches, full spans for reparsed trees and differences, and `BLOCKED` where either parser lacks an intact tree. Babel enables deferred import evaluation, source-phase imports and decorators only for matching proposal tags in the metadata. Error lines are one-based in the original file and columns are zero-based. Proposal flags come from that checkout's catalogue and do not determine the edition in which a feature was standardized.

Use [ECMA-262, 17th edition](https://tc39.es/ecma262/2026/) for JavaScript, [finished proposals](https://github.com/tc39/proposals/blob/main/finished-proposals.md) for subsequent changes, the installed TypeScript compiler for type semantics and [Node](https://nodejs.org/api/packages.html) for native package resolution. See the [JavaScript](../../../docs/languages/javascript-ingestion-gaps.md) and [TypeScript](../../../docs/languages/typescript-ingestion-gaps.md) inventories for measured limits. Runtime behavior, test pass rates and covered source lines have separate denominators.

## TypeScript fixtures

After `npm run build`, run `node tools/compiler-conformance/typescript/check.mjs` from `gitnexus/`. It runs the native controls, then compares every registered project. Pass a project directory to run the controls and compare just that project. CI invokes the same command through `npm run test:conformance:typescript`. Add new source projects under `test/fixtures/compiler-conformance/typescript-<case>/`. The runner also compares existing projects listed in `typescript/projects.json`.

The oracle uses the TypeScript compiler installed by the package lock. It reads the fixture's tsconfig when present. Projects without a config use strict checking and bundler module resolution. The compiler and GitNexus read the same source. For npm workspaces, the compiler gets a temporary copy with the local packages linked.

For generic classes, the runner compares each type parameter's name, constraint, and default in declaration order. It joins the parameters from GitNexus scope resolution to the published class by source location.

Each call comparison checks the source range and the selected declaration, including overloads. The runner separately compares published calls by caller, stored range and target. A class method's published identity encodes its owner, staticness and complete property name as a JSON tuple. The [TypeScript resolution suite](typescript/test/resolution/typescript.test.ts) checks runtime interface-dispatch edges. The runner also compares graph edges for imports, named types, inheritance, overrides, and interface implementations. The declaration inventory compares named functions, classes, interfaces, and their methods in the projects listed for that check. Negative controls deliberately swap same-named targets and verify that the comparison fails.

Fixtures that exercise compiler recovery declare their expected diagnostics in `typescript/diagnostics.json`. For example, TypeScript 7 reports two configuration errors in the legacy baseUrl fixture. Unlisted or missing diagnostics fail the job. For a type-only import used as a constructor, the runner checks that GitNexus leaves the call unbound. Annotated receivers still have compiler-selected methods.

Three projects listed under `diagnosticsOnly` also pin compiler diagnostics. Their runtime graphs have separate [resolution suites](typescript/test/resolution). `typescript-callable-alternatives` follows possible runtime callees, `typescript-hof-callbacks` attributes callbacks passed to higher-order functions, and `typescript-hoc-wrapped` publishes wrapper-bound functions. The default command labels these projects separately. Passing one of their directories explicitly runs the full graph comparison and reports the differences.

The matrix always checks publication for these three projects. It reports additional runtime targets and differences in callback ownership as graph failures even when their diagnostics agree.

For a call through an identifier with an inline function-type annotation, the compiler report records the parameter declaration and its annotated signature. Calls on an unchecked receiver can have no compiler-selected declaration. The comparison records those locations separately.

To use the TypeScript producer with another analyzer, run the following from `gitnexus/` using a project that passes type checking. Both reports use the format described above.

```sh
node tools/compiler-conformance/typescript/compiler-report.mjs path/to/project CALLS > compiler.json
node tools/compiler-conformance/compare.mjs compiler.json analyzer.json
```

## JavaScript fixtures

Run `npm run test:conformance:javascript` from a built `gitnexus/` checkout. The [reporter](javascript/compiler-report.mjs) reads each project as JavaScript and queries the locked TypeScript compiler for the declaration selected at each call. The source files stay on disk for GitNexus to index with the JavaScript grammar. The compiler uses a virtual `jsconfig.json` and emits no code.

The default runner and the matrix both check which caller published each call to the selected declaration. Member calls carry their own source ranges. For free calls that share a graph edge, each contributing range must have a matching publication record.

Add a `javascript-*` folder under [compiler-conformance](../../test/fixtures/compiler-conformance/) and register it in [fixtures.json](javascript/fixtures.json). List the function or method names to compare, the call and edge counts and any expected diagnostics. Use one entry per declaration family, including brackets for a computed name like `[Symbol.iterator]`. A missing signature counts as a rejected member only when TS2339 points at that exact member. [Controls](javascript/controls.test.mjs) check repeated calls whose source ranges differ even when their graph edge is the same.

## PHP fixtures

Run `npm run test:conformance:php` with PHP CLI 8.2 or newer. The runner checks [Dispatch.php](../../test/fixtures/compiler-conformance/php-dispatch/Dispatch.php) with `php -n -l`. PHP determines the selected implementation at runtime. The [reporter](php/report.php) loads only this checked-in program under `php -n`, records calls with `debug_backtrace`, and uses reflection to locate the caller and the declaring method. It also records the engine error for the rejected chain. GitNexus independently indexes the fixture with the bundled worker. The comparison checks declaration locations, call ranges, edges and the unresolved receiver.

When extending the dispatch fixture, call `observe()` inside each measured method. Keep a single chain of zero-argument calls per line and each method name unique within the chain so the reporter can recover columns from the trace. Update the [manifest](php/fixtures.json) and the fixed driver in `php/report.php` together. For graph-only cases such as Symfony service aliases, add a [resolution test](php/test/resolution/) instead.

## Ruby and R fixtures

Run either command from a built `gitnexus/` checkout. Each launches only its own interpreter and then runs its resolution suites.

| Command | What the runtime observes |
| --- | --- |
| `npm run test:conformance:ruby` | [TracePoint](ruby/report.rb) identifies the defining class of each method invoked by [dispatch.rb](../../test/fixtures/compiler-conformance/ruby-dispatch/dispatch.rb), including overrides and inherited methods. |
| `npm run test:conformance:r` | [Rscript](r/report.R) reads source references from the entered closure, caller and call expression in [dispatch.R](../../test/fixtures/compiler-conformance/r-dispatch/dispatch.R). A nested function and the top-level function share a name. |

Only these two fixed programs execute. The other projects are static inputs. The [comparison](native/dispatch.mjs) checks each call's source range and target, the published caller and callee pairs, and the declarations, including an unused same-name definition. It compares observed calls on this input. An unexecuted branch supplies no evidence of a rejected call.

When extending either fixture, keep one zero-argument call per line and put each declaration on its own line. In R, call `observe()` inside each measured function and keep source references enabled. Update the [Ruby](ruby/fixtures.json) or [R](r/fixtures.json) manifest with the selected names, call sites and distinct edge count. For graph-only regressions, add a [Ruby](ruby/test/resolution/) or [R](r/test/resolution/) test.

## Go fixtures

After `npm run build`, run `npm run test:conformance:go` from `gitnexus/` with Go 1.23+ on `PATH` (or `GO=/path/to/go`). It compares each `go-*` project under `test/fixtures/{compiler-conformance,lang-resolution,cross-file-binding}/` against Go's type checker. Add the expected number of compiler call sites to the manifest when adding or migrating a project. An extra call, missing declaration, wrong target or smaller site count fails the comparison. The [manifest](go/projects.json) and [mutation controls](go/controls.test.mjs) pin these contracts.

The command also checks the built CLI's graph metadata, access edges, runtime dispatch, framework routes, workers and incremental analysis. Put those assertions in the [Go product checks](go/product). The [shared fixture ownership check](check-fixture-ownership.mjs) rejects Go compiler projects and Go file maps passed to resolver fixture helpers from Vitest. It also detects inline Go inputs in resolver integration suites. On Windows and macOS, the release workflow runs `node tools/compiler-conformance/go/check-products.mjs --platform` against the native worker and storage backends.

For one fixture, pass its directory to `node tools/compiler-conformance/go/check.mjs`. The [Go conformance guide](go/README.md) describes the report fields, offline imports and diagnostic pins.

## Rust fixtures

Run `npm run test:conformance:rust` after building the CLI. The runner compiles each crate listed in [the Rust manifest](rust/fixtures.json) with debug information and optimization disabled. It reads LLVM IR to identify the source declarations and direct caller-to-callee pairs produced by `rustc`. It checks the source file and line of every observed declaration and compares those pairs with the published GitNexus graph. It does not execute the crate or compare individual expression ranges. A call that emits no direct LLVM call or invoke cannot provide a target for this comparison.

The macro resolution suite also runs the `std-macros`, `module-imports` and `std-rebind` fixtures offline through Cargo. Their debug and release assertions count how often Rust evaluates each macro argument. Cargo uses the same compiler as the Rust comparison.

Put a self-contained crate under `test/fixtures/compiler-conformance/rust-<case>/`. Give each callable its own source line. Use `#[inline(never)]` on callees when a test depends on their presence in the IR. Run `node tools/compiler-conformance/rust/check.mjs test/fixtures/compiler-conformance/rust-<case>` to compare just that project. Review the declarations and edges from `rust/rustc-report.mjs` before recording their counts in the manifest. The [trait fixture](../../test/fixtures/compiler-conformance/rust-ufcs-traits) distinguishes the imported type from a type with the same name in another module. The [reference fixture](../../test/fixtures/compiler-conformance/rust-trait-references) compares implementations for `T`, `&T` and `&mut T`. Each selected method retains its own source location, including methods with an explicit `self: &Self` parameter. The [specialized receiver fixture](../../test/fixtures/compiler-conformance/rust-specialized-receivers) checks how `Slot<u8>`, `Slot<u16>` and two applications with named type arguments select different implementations of the same trait.

Use [Rust product checks](rust/product) for invalid programs, missing edges, diagnostics from the analyzer and graph features outside LLVM's call evidence. The fixture ownership check keeps those Rust projects and inline resolver cases in this job. The full command also runs the IR parser controls and [provider checks](rust/test/provider).

## Coverage credit and adding a provider

On pull requests, each `compiler-conformance` run records which `src/**/*.ts` lines and branches it executed, and the changed-code coverage gate counts them with the Vitest results. A run writes two files to its `<id>-conformance-coverage` artifact. `lcov.info` is appended to the CLI LCOV that SonarCloud reads. `source-coverage.json` comes from `report-source-coverage.mjs`, which maps the run's V8 counters through the `dist` source maps with the mapper Vitest uses. The conformance build composes the TypeScript maps into the packaged parse-worker bundle and adjusts generated columns for rewritten shared imports. The coverage producer requires a V8 record from a thread that executed that bundle. `.github/scripts/conformance-coverage-evidence.cjs` ORs the lines and uniquely matched branch outcomes of every report into the Vitest baseline. Gate runs with no report, or with a listed report that is missing, fail.

To add a provider, change these places. `gitnexus/test/unit/conformance-providers.test.ts` fails with a message naming any that is missing.

1. `.github/scripts/conformance-providers.cjs`: add `{ id, label }`, where `id` is the provider's directory name under `src/core/ingestion/languages/`. `ci-plan.cjs` derives the `tests / <label> compiler conformance` check name and the test-path pattern from it.
2. `gitnexus/package.json`: add the script `test:conformance:<id>`.
3. `.github/workflows/ci-tests.yml`, job `compiler-conformance`: add `{ provider: <id>, label: <label> }` to the matrix.
4. `.github/workflows/ci-tests.yml`, job `coverage-merge`: add a `Download <label> conformance coverage` step with an `id` (name `<id>-conformance-coverage`, path `${{ runner.temp }}/<id>-conformance-coverage`), add that step's outcome to the condition of `Add compiler conformance to the CLI LCOV report`, and add `<id>` to the `CONFORMANCE_PROVIDERS` value.
