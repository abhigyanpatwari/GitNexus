# Lua Language Provider

Status: implemented (experimental)

The provider is covered by unit, integration, CFG/PDG, taint, and semantic-rename tests listed under [Tests](#tests). It is classified as `experimental` in `gitnexus-shared/src/scope-resolution/language-classification.ts`.

Known boundaries, deferred work, and deliberate negative controls are tracked with IDs (`LUA-NN`) and pinning tests in [lua-ingestion-gaps.md](lua-ingestion-gaps.md).

## Scope

GitNexus indexes `.lua` files (Lua 5.1–5.4 / LuaJIT) using the vendored `tree-sitter-lua` grammar (`@tree-sitter-grammars/tree-sitter-lua@0.4.1`, ABI 15) under `gitnexus/vendor/tree-sitter-lua/`, with prebuilds for all six `{linux,darwin,win32}-{x64,arm64}` targets. The grammar is optional and skippable via `GITNEXUS_SKIP_OPTIONAL_GRAMMARS=1`; CI enforces availability via `GITNEXUS_REQUIRE_LUA=1`.

All Lua-specific ingestion, scope resolution, CFG/def-use harvesting, taint rules, and semantic rename logic live under:

- `gitnexus/src/core/ingestion/languages/lua/`
- `gitnexus/src/core/ingestion/{method,field,variable,type}-extractors/lua.ts`
- `gitnexus/src/core/ingestion/call-extractors/configs/lua.ts`
- `gitnexus/src/core/ingestion/cfg/visitors/{lua,lua-harvest}.ts`
- `gitnexus/src/core/ingestion/taint/lua-model.ts`

Shared ingestion, MCP, CLI, HTTP, and web code remain language-agnostic and interact with Lua strictly through `LanguageProvider`, `ScopeResolver`, `CfgVisitor`, `SourceSinkSanitizerSpec`, and `RenameProvider` hooks.

## Supported constructs

Definitions:

- Free and local functions: `function f(...)`, `local function f(...)`, `f = function(...)`, `local f = function(...)`, including multi-LHS positional assignments (`local a, b = 1, function() end`) and nested closures (`Function:<file>:<prefix>.<name>@<r>:<c>`).
- Module and namespace tables synthesized as `Class` nodes when they own methods, participate in `setmetatable` / `__index` heritage, or carry `---@class`: `local M = {}`, `M = {}`, nested `A.B = {}`, and pure comment-only `---@class Foo`.
- Synthetic factory `self` tables inside constructors (`function M.New() local self = { x = 1 }; function self:Tick() end; return self end`) emitted as dot-free `Class` nodes (`M$New$self`, disambiguated as `$2` on duplicates) with `HAS_METHOD` / `HAS_PROPERTY` edges.
- Dot and colon methods: `function M.f(...)`, `function M:f(...)`, `function A.B.f(...)`, `M.f = function(...)`, inline `{ f = function() end }` on owned tables, and factory `function self:Tick()`.
- Properties: inline table fields (`{ x = 1 }`) on owned tables, detached assignments (`M.X = 1`, `self.x = 1`), and LuaLS `---@field` annotations.
- Local variables (`local x = 1`, `local c <const> = 1`, `local h <close> = open()`), preserving per-identifier `isConst` / `isMutable`.
- Leading `---` doc comments (stopping before `---@` directives) attached to callables via `descriptionExtractor`.

Imports & module exports:

- `require("a.b")`, `require "a.b"` (namespace `local m = require("a.b")`, global `m = require("a.b")`, member `local f = require("a.b").f`, protected `local ok, m = pcall(require, "a.b")`).
- Static `dofile("path.lua")` and `loadfile("path.lua")` emit `IMPORTS` edges (preserving explicit `.lua` extensions); dynamic `dofile(p)` / `loadfile(p)` remain call sites.
- Workspace path resolution via `.luarc.json` (`workspace.library`, `runtime.path`) and `*.rockspec` (`build.modules`), using a per-file-set O(1) index (`perFileSet`) with no suffix fallback and strict path-traversal rejection.
- Module return shapes: `return M` (exports `M`'s owned members plus `#default => M`), `return { k = v }` (named table exports), and `return singleFn` (`#default => singleFn`).

OOP & heritage:

- `setmetatable(C, { __index = B })`, `C.__index = B`, `setmetatable({}, B)`, and LuaLS `---@class C : B` emit `EXTENDS` edges and participate in MRO (`METHOD_OVERRIDES` and inherited member dispatch).

Calls & callable value flow:

- Free calls, module/table dot calls (`M.f()`), colon method calls (`obj:m()`), chained calls (`mod.New():Tick()`, `mod.GetAll()[1]:save()`), and nested namespace reads (`mod.A.B.f()` via `resolveReceiverMember`).
- First-class callable value flow across locals, parameters, returns, closures, and `pcall(cb, arg)` / `xpcall(M.f, onErr, arg)` with shifted argument indices and sibling `if`/`else` branch isolation.

## Resolution model

Lua resolves imports, variables, receiver types, member calls, and global fallbacks through `luaScopeResolver` (`languages/lua/scope-resolver.ts`):

- **Lexical scoping:** Sequential local visibility via `@scope.name-claims` (`availableFrom: stmtEnd`, `inactive: 'outer'`), `for` loop binders (`availableSpans`), function parameters, and `repeat ... until` block scopes covering the `until` condition.
- **Exports & visibility:** `luaExportChecker` treats non-local bindings and owned table members as exported and `local` bindings as non-exported. `isGlobalNameFallbackPlausible` vetoes cross-file unreturned `local` symbols, `Method` definitions, lexically shadowed names, and `Class`/namespace-import bindings.
- **Chained return types:** `luaReceiverCallSite` links outer member calls to inner call producers (including peeling trailing `bracket_index_expression` for `T[]` / `table<integer, T>`), while `elementTypeOf` strips trailing `?` on `index` accesses (declining `await` and `accessor`) and `unionMembersOf` splits `A|B` unions so shared inherited members resolve.
- **Post-parse ownership:** `luaPostParse` links detached methods and inline table members strictly via `model.types.lookupClassByQualifiedName(ownerNameHint)`, enforcing same-file scoping for local and `$`-scoped factory owners.

## Control flow

`createLuaCfgVisitor()` (`cfg/visitors/lua.ts`) paired with `LuaHarvester` (`cfg/visitors/lua-harvest.ts`) runs under `analyze --pdg` and produces `BasicBlock` nodes, `CFG` edges, `CDG` edges, and `REACHING_DEF` edges for every `function_declaration` and `function_definition`:

- `if` / `elseif` / `else`, `while`, `repeat ... until` (`cond-true` exit `[T]`, `loop-back` to body `[F]`), numeric and generic `for`, `do ... end`, `break`, `return`, unshadowed `error()` (`throw` → `EXIT`), and intra-function `goto L` / `::L::` (unresolved labels fail closed with `UnsupportedLuaCfg`).
- `LuaHarvester` models sequential scope-splitting (`local x = x` reads outer `x` and defines inner `x`), `for` header outer-scope prescan, `repeat` body-to-`until` scope continuity, implicit colon `self` (`kind: 'let'`, keeping explicit parameters aligned at `formalIndex: 0..n-1`), short-circuit `and`/`or`, and `SiteRecord.at` alignment (omitting `at` on static `require`/`dofile`/`loadfile`, preserving `at` on dynamic `dofile(p)` / `loadfile(p)` and `pcall`).

## Taint

`LUA_TAINT_MODEL` (`taint/lua-model.ts`, registered in `BUILTIN_TAINT_MODELS`) provides sources, sinks, and sanitizers for `--pdg` taint analysis:

- **Sources:** `io.read`, `os.getenv`, `ngx.req.{get_uri_args,get_post_args,get_headers,get_body_data}`, and member read `ngx.var`.
- **Sinks:** `os.execute` / `io.popen` (`command-injection`), `io.open` (`path-traversal`), `ngx.say` / `ngx.print` (`xss`), and global `load` / `loadstring` / `dofile` / `loadfile` (`code-injection`).
- **Sanitizers:** `ngx.quote_sql_str` (`sql-injection`) and `ngx.escape_uri` (`xss`, `path-traversal`) when `ngx` is imported as a module (un-imported local tables shadowing `ngx` do not sanitize).

## Rename

`luaRenameProvider` (`languages/lua/rename.ts`) supports graph-backed semantic rename with fail-closed safety guards:

- **Supported:** Local functions and variables, nested local functions (`@<row>:<col>` graph identity parity), global functions, colon and dot methods, detached and inline properties (reads and writes via `luaRenameReference`), member requires (`local f = require("mod").f` and `local g = require("mod").f`, rewriting `.f` only), single-function module returns (`return singleFn` keeps caller handles intact via empty rewrite), factory `self:Tick` methods, functions named `default` alongside unresolved external `require("cjson")` (`#default` sentinel), and workspaces with unselected LuaLS comments or `for` binders.
- **Refused (fail-closed):** Lua reserved keywords, metamethods (`__index`, `__tostring`, etc.), selected comment-anchored LuaLS annotations (`---@class`/`---@field`/`---@param`/`---@return`/`---@type`), paired `---@class` or merged `---@field` definitions, `_G`/`_ENV` field or bracket lookups (including decoded `\x..`/`\ddd`/`\u{..}` escapes and `[[...]]` long brackets), `rawget`/`rawset`, `load`/`loadstring`/`setfenv`/`getfenv`, `_ENV` rebinding, lexical shadowing/name collisions, `return { key = target }` exports imported or referenced by another file, and `Property` renames colliding with unowned table literal keys.

## Type annotations

LuaLS comments (`---` / `---@...`) are parsed by `languages/lua/luals.ts`:

- `---@class Name : Base` (paired with a table declaration or standalone comment-only class)
- `---@field [public|private|protected|package] name[?] Type`
- `---@param name[?] Type`
- `---@return Type`
- `---@type Type`

Optional `?` suffixes, `T[]` / `table<integer, T>` element unwrapping on index access, and `A|B` unions are supported. Primitive types (`any`, `unknown`, `nil`, `boolean`, `number`, `integer`, `string`, `table`, `function`, `thread`, `userdata`, `lightuserdata`) are filtered out of `@reference.type` sites.

## Limits and known gaps

See [lua-ingestion-gaps.md](lua-ingestion-gaps.md) for the tracked `LUA-NN` gap ledger. Out of scope for v1: Luau dialect (`.luau`), OpenResty/Lapis HTTP route extraction, top-level chunk CFG/taint outside functions, dynamic `setfenv`/`getfenv`/computed `__index` functions, and promotion from `experimental` to `production`.

## Tests

- Provider, AST, extractors, exports, docs: `gitnexus/test/unit/lua-provider.test.ts`
- Imports & workspace config: `gitnexus/test/unit/lua-import-target.test.ts`, `test/unit/scope-resolution/external-import-conformance.test.ts`, `test/unit/scope-resolution/import-target-index-reuse.contract.test.ts`
- LuaLS annotations: `gitnexus/test/unit/lua-luals-annotations.test.ts`
- Scope resolution, OOP, factory `self`, unions, callable flow: `gitnexus/test/integration/resolvers/lua.test.ts`, `test/integration/resolvers/callable-value-flow.test.ts`
- CFG/PDG & taint: `gitnexus/test/unit/cfg/lua-visitor.test.ts`, `test/unit/cfg/anchor-alignment.test.ts`, `test/unit/taint/lua-model.test.ts`, `test/integration/pdg-language-spill-parity.test.ts`
- Semantic rename: `gitnexus/test/integration/rename-provider-lua.test.ts` and `gitnexus/test/fixtures/rename-integration/lua/`
