# MCP reference

[Back to GitNexus](../README.md)

## Tools, resources and skills

### 19 MCP tools (17 per-repo + 2 group)

| Tool             | What It Does                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `list_repos`     | Discover all indexed repositories (paginated — `limit`/`offset`)                                                         |
| `query`          | Process-grouped hybrid search (BM25 + semantic + RRF)                                                                    |
| `context`        | 360-degree symbol view — categorized refs, process participation                                                         |
| `impact`         | Blast radius analysis with depth grouping and confidence                                                                 |
| `trace`          | Shortest directed path between two symbols (call + class-member edges)                                                   |
| `detect_changes` | Git-diff impact — maps changed lines to affected processes                                                               |
| `check`          | Read-only structural checks against the indexed graph                                                                    |
| `rename`         | Semantic rename — previews by default, `dry_run: false` with the preview's `plan_token` applies its exact reviewed edits |
| `cypher`         | Raw Cypher graph queries                                                                                                 |
| `route_map`      | API route map — which components fetch which endpoints, and handlers                                                     |
| `tool_map`       | MCP/RPC tool definitions — where they're defined and handled                                                             |
| `shape_check`    | Validate API response shapes against consumers' property accesses                                                        |
| `api_impact`     | Pre-change impact report for an API route handler                                                                        |
| `explain`        | Explain persisted taint findings (source→sink flows, `--pdg` indexes)                                                    |
| `pdg_query`      | Query control/data dependence at statement level (`--pdg` indexes)                                                       |
| `read_file`      | Read a checkout file (optional 0-indexed slice; `maxLines` cap)                                                          |
| `grep`           | Regex search of the working tree for indexed files (1-based hits)                                                        |
| `group_list`     | List configured repository groups                                                                                        |
| `group_sync`     | Rebuild a group's Contract Registry and cross-repo links                                                                 |

> Per-repo read-only tools take an optional `repo` parameter. Omit it when only one repo is indexed, an MCP default is configured, or the GitNexus process cwd is inside a registered path without crossing into an unindexed nested Git checkout; otherwise pass it explicitly. Mutating tools require `repo` when multiple repos are indexed and no MCP default exists. Per-repo tools also take an optional `branch` for indexes pinned with `gitnexus analyze --branch`, except `read_file` and `grep`, which read the checkout and do not accept `branch`. Omitting `branch` queries the workspace index, which follows your checked-out working tree — switching branches and re-running `gitnexus analyze` updates it incrementally. `explain` and `pdg_query` need an index built with `gitnexus analyze --pdg`.

### Repository discovery

`list_repos` returns a page of visible repositories. When `pagination.hasMore` is true, pass `pagination.nextOffset` as the next call's `offset`. Under an MCP allowlist, page totals and sibling lists include only allowed repositories. An allowed sibling can appear on a different page.

Discovery skips Git freshness checks and returns `staleness.status` as `unknown`. Read `gitnexus://repo/{name}/context` to check a selected index against its checkout. The listing's `lastCommit` identifies the indexed commit.

### AdonisJS taint coverage

The TypeScript/JavaScript model recognizes directly assigned or destructured results of `input`, `qs`,
`header`, `param`, `cookie`, `all`, `body`, `params`, `headers`, `only`, `except`,
and `validateUsing` calls on `req`, `request`, or `ctx.request`. The request call
must supply the entire assigned value; `await`, parentheses, and TypeScript
`as`, `satisfies`, and non-null assertions may wrap it. For example:

```ts
const name = request.input('name');
await db.rawQuery('select * from users where name = ' + name); // SQL injection finding
await db.rawQuery('select * from users where name = ?', [name]); // value binding
```

`rawQuery` consumes SQL at argument 0. The model recognizes `db`, `database`, and
`trx` receivers, plus aliases imported from `@adonisjs/lucid/services/db`.
`Model.query()` without arguments starts a query builder and is not itself a
SQL injection sink. `validateUsing()` remains a source: schema validation can
accept strings that are unsafe when concatenated into SQL or executable code.

Request receiver matching is conventional and exact; arbitrary aliases are not
modeled. The call-result rules also do not cover inline calls, concatenation,
template interpolation, method chains, `??` / `||` expressions, or wrapper calls
such as `String(request.input('name'))`, even when the containing expression is
assigned to a variable. For example, neither of these introduces a modeled source:

```ts
db.rawQuery(request.input('sql'));
const name = request.input('name', '').trim();
```

A zero-finding result does not establish safety. Re-run
`gitnexus analyze --pdg` after upgrading to rebuild findings with the new model.

### Resources for instant context

| Resource                                | Purpose                                              |
| --------------------------------------- | ---------------------------------------------------- |
| `gitnexus://repos`                      | List all indexed repositories (read this first)      |
| `gitnexus://setup`                      | Setup and usage guidance for agents                  |
| `gitnexus://repo/{name}/context`        | Codebase stats, staleness check, and available tools |
| `gitnexus://repo/{name}/clusters`       | All functional clusters with cohesion scores         |
| `gitnexus://repo/{name}/cluster/{name}` | Cluster members and details                          |
| `gitnexus://repo/{name}/processes`      | All execution flows                                  |
| `gitnexus://repo/{name}/process/{name}` | Full process trace with steps                        |
| `gitnexus://repo/{name}/schema`         | Graph schema for Cypher queries                      |
| `gitnexus://group/{name}/contracts`     | A group's extracted contracts and cross-links        |
| `gitnexus://group/{name}/status`        | Staleness of repos in a group                        |

### 2 MCP prompts for guided workflows

| Prompt          | What It Does                                                              |
| --------------- | ------------------------------------------------------------------------- |
| `detect_impact` | Pre-commit change analysis — scope, affected processes, risk level        |
| `generate_map`  | Architecture documentation from the knowledge graph with mermaid diagrams |

### Agent skills installed to `.claude/skills/` and `.agents/skills/` (if `.agents/` exists) automatically

- **Exploring** — navigate unfamiliar code using the knowledge graph
- **Debugging** — trace bugs through call chains
- **Impact Analysis** — analyze blast radius before changes
- **Refactoring** — plan safe refactors using dependency mapping
- **Guide** — GitNexus tool/resource/schema reference for the agent
- **CLI** — run analyze/status/clean/wiki commands on request
- **PDG Query** — statement-level control/data dependence queries (`--pdg` index)
- **Taint Analysis** — source→sink data-flow findings (`--pdg` index)
- **Plan** (`/gitnexus-plan`) — implementation-ready engineering plans backed by the graph and PDG slices
- **Work** (`/gitnexus-work`) — executes a plan as impact-checked, `detect_changes`-gated atomic commits
- **Review** (`/gitnexus-review`) — graph-backed review of a PR, branch, range, or local diff, with taint pass and per-domain expert lenses
- **LFG** (`/gitnexus-lfg`) — the full pipeline: plan → user gate → work → review

**Repo-specific skills** — run `gitnexus analyze --skills` and GitNexus detects the functional areas of your codebase (via Leiden community detection) and generates each one as a direct project skill under `.claude/skills/gitnexus-area-<name>/`. Each skill describes a module's key files, entry points, execution flows, and cross-area connections, and is regenerated on each `--skills` run to stay current.

When a repo contains an `.agents/` directory, the standard and generated skills are also mirrored to `.agents/skills/` (e.g. `.agents/skills/gitnexus-cli/`, `.agents/skills/gitnexus-area-<name>/`) so agents that read repo-local `.agents/skills/` (like Codex) stay in sync.

## Server instructions

The `initialize` response includes the Always Do / Never Do tool-usage policy in `instructions`. It tells the model to run `impact` before an edit, run `detect_changes` before a commit, treat `risk: UNKNOWN` as unresolved, and prefer `query`, `context`, and `impact` over text search. Hosts that honor server instructions, including Claude Code and Cursor, surface that field to the model for the session.

Call `list_repos` on the connected server to identify the repository the policy applies to. A shared filesystem allows a path match. Across mounts or machines, match the Git remote and use the branch or indexed commit to distinguish checkouts. For example, a client at `/client/GitNexus` might match a server entry named `gitnexus-release` at `/srv/gitnexus`. Pass the listed server path or unique name as `repo` in subsequent MCP calls. If the match is unclear, ask which listed entry to use. Git diff scopes use the server checkout.

The server gives MCP tool examples and asks clients to determine the selected repository’s target branch. `gitnexus analyze` uses the same policy renderer in `gitnexus/src/mcp/tool-usage-policy.ts` for the managed blocks in `AGENTS.md` and `CLAUDE.md`. These files also show local shell commands using the checkout’s runner, such as `node .gitnexus/run.cjs`. They include the configured target branch, any enabled PDG or Spring Actuator guidance, symbol counts when enabled, resource links, and the skills table when available.

The field is always sent. With `GITNEXUS_MCP_READ_ONLY=1`, the server describes `rename` as preview-only.

## MCP read-only mode

Set `GITNEXUS_MCP_READ_ONLY=1` before starting the MCP server to expose only the proven single-repository read surface. `rename` stays available as a preview-only tool: its `dry_run` must be omitted or `true`, and any other value is rejected before backend dispatch. Raw `cypher`, group tools, group routing, and group resources are omitted from discovery and rejected before backend dispatch. Tool descriptions and generated setup/context resources are scrubbed so they do not recommend unavailable routes.

The default is unchanged when the variable is unset or `0`. Any other value fails server startup rather than silently weakening the policy.

Read-only mode limits what the GitNexus server can do. It does not restrict an agent's other tools. Treat repository-derived text in tool results and resources, such as source code, comments, and symbol names, as data, not instructions. That text does not authorize the agent to take another action.

## MCP index refresh

A local server started with `GITNEXUS_MCP_ENABLE_REFRESH=1` also lists `refresh_index`, which rebuilds one registered repository's index from its working tree. It is meant for agents that can see a stale index (`staleness.status` of `behind` or `diverged`) but cannot run `gitnexus analyze` themselves.

- **Index-only.** The rebuild runs in the same forked analyze worker auto-sync uses, with `--skip-agents-md --skip-skills`: no `AGENTS.md`, `CLAUDE.md`, skill, hook, or other repository file is written. It is incremental where it can be and keeps existing embeddings and PDG mode.
- **Local only.** `gitnexus serve` (and so the Docker `/api/mcp` surface) never lists it, whatever its environment. With `GITNEXUS_MCP_READ_ONLY=1` it is hidden from discovery and rejected before dispatch.
- **Bounded.** Before starting, the server counts the repository's working tree the way analyze scans it (same patterns and ignore rules, stopping one past the limit) and refuses it when that count exceeds `GITNEXUS_MCP_REFRESH_MAX_FILES` (default `5000`; `0` for no limit, and no count). The count is taken before size filtering, so it can exceed what analyze then indexes. `dry_run` reports it as `estimatedFiles` (`null` when over the limit or with no limit) next to the last index's `lastIndexedFiles`. After `GITNEXUS_MCP_REFRESH_TIMEOUT_MS` (default ten minutes) the call stops waiting and returns an error. The analyze worker never interrupts an analysis it has started, so it finishes and publishes in the background, holding the index lock until then. Cancelling the request does not stop a started rebuild either. After timeout or cancellation, a new call gets "already running" and `dry_run` reports `inProgress` until the worker exits. Only one refresh per repository runs at a time. The file limit does not bound embedding generation, which `.gitnexusrc` can request.
- **Observable.** `dry_run: true` reports staleness, the indexed file count, whether `.gitnexusrc` makes the rebuild generate embeddings, and whether a refresh would run. A real call waits for the rebuild and returns `indexedAt`, `lastCommit`, `stats`, and `staleness`, with the values before the refresh under `previous`. A rebuild whose graph write collapsed is reported as an error, as `gitnexus analyze` and `serve` report it. Clients that send a progress token receive progress notifications; the MCP TypeScript SDK client gives up on a request after 60 seconds by default unless it resets that timeout on progress.

The tool takes `repo` and `dry_run` only. Like an applied `rename`, it needs an explicit `repo` unless one repository is indexed or an MCP default is configured.

## MCP repository policy

Set `GITNEXUS_MCP_ALLOWED_REPOS` to a comma-separated list of canonical registry names or absolute indexed paths. Entries are trimmed, resolved against the registry, and deduplicated at startup. When exactly one repository is allowed it becomes the implicit default; when several are allowed, callers must select one unless `GITNEXUS_MCP_DEFAULT_REPO` is also set.

The default repository must resolve to an allowed repository. Invalid, ambiguous, blank, or mismatched configuration fails startup before stdio or HTTP begins serving. The allowlist applies to tools, aliases, discovery, resources, templates, implicit resolution, and embedded HTTP; hidden repository details are not included in selection errors. Setting only `GITNEXUS_MCP_DEFAULT_REPO` chooses a default without restricting explicit repository selections. An allowed repository whose name is duplicated in the registry must be configured by path, and its context resource is only served for the unique name form.

## MCP response budgets

Prefer explicit response filters before a token budget. Single-repository MCP
`query` and `context` accept `response_sections`: choose query sections
(`processes`, `process_symbols`, `definitions`) or context sections (`incoming`,
`outgoing`, `processes`, `chain`, `routes`, `typed_properties`). Context always
keeps the selected symbol and also accepts `relationTypes: ["CALLS"]` to show
only that category in the existing incoming/outgoing reference window. These
options do not change graph search, ranking or traversal. They are not supported
for `@group` routing; use a member's indexed repository name/path instead.

For example, `context({uid: "<returned symbol id>", response_sections: ["incoming"],
relationTypes: ["CALLS"]})` returns the symbol, its returned callers, and all
completeness/staleness diagnostics. The `response_filter` field identifies omitted
data; omission does not mean absence. Remove filters for a broader view. For
impact, existing `summaryOnly`, `limit` and `offset` already provide focused views.
Omitting these filters preserves the existing response.

The `query`, `context`, and `impact` tools accept an optional positive-integer `maxTokens` argument. It bounds the complete formatted MCP response, including hints and error text, using a deterministic four-UTF-8-bytes-per-token estimate.

For `query` and `context`, every list keeps the same number of leading items, the most that fit: query `processes`, `process_symbols`, `definitions` and, for `@group`, `results`, plus each flow's `routes` and `chain`; context `incoming`/`outgoing` categories, `processes`, `chain` layers, `routes`, `typed_properties`, ambiguous `candidates` and, for `@group`, member `results` and each member's lists. Query keeps only the `process_symbols` of flows it still shows, and each shown flow's `symbol_count` counts its rows that remain. Identity, status, warnings, `graph_integrity` and `staleness` are never trimmed. `trimmedForBudget.lists` records `shown` and `total` for each shortened list. If no trimmed view fits, the tool returns a JSON error with MCP `isError: true`, as `impact` does. Plain-text results and backend error text are still cut at the byte limit and end with `…`.

Set `GITNEXUS_MCP_DEFAULT_MAX_TOKENS` to apply the budget when callers do not send `maxTokens`. An explicit tool argument takes precedence. Leaving both unset disables token budgeting. The estimate is not an exact model-specific tokenizer limit.

For single-repo callgraph results, `impact` removes whole symbols from the deepest levels first. Counts, risk and completeness warnings remain intact, and `pagination.trimmedForBudget.shownByDepth` records the returned counts. If metadata alone cannot fit, it returns a JSON error with MCP `isError: true`; increase `maxTokens` or narrow the request. Budgets too small for an error object return JSON `null` with `isError: true`. Group and PDG results are not paginated or trimmed by this mechanism; an oversized result also returns a budget error.

Without explicit pagination, single-repo callgraph impact returns up to 30 symbols per depth. Client-supplied `offset: 0` and `summaryOnly: false` still use this default. Set `GITNEXUS_IMPACT_DEFAULT_LIMIT=0` for an unpaged result, or set `limit` and `offset` for explicit pages. Each symbol lists at most three processes; `processCount` records the full count when the list is shortened. Backend results used by the web UI and internal callers are unchanged.

## MCP tool error classification

A failed `tools/call` response carries a fault class in its result `_meta`, so
a proxy or gateway in front of the MCP server can tell a caller's mistake from
a server failure without parsing the response text:

```json
{
  "content": [{ "type": "text", "text": "{\"error\":\"…\"}…" }],
  "_meta": { "io.github.abhigyanpatwari.gitnexus/fault": "client" }
}
```

- `client`: the caller can fix the call, for example invalid Cypher, a write
  attempt, an unknown tool, symbol, group or argument, a repository the
  registry does not list, a `read_file` path that is a directory or otherwise
  not a readable file path, a read-only or repository-policy denial, or a
  `maxTokens` the call set too small for the result (a too-small
  `GITNEXUS_MCP_DEFAULT_MAX_TOKENS` is `server`). With no usable repository
  left, a repository call is answered `No indexed repositories` with class
  `server`, whatever name it gives, including one the registry does not list.
- `server`: the engine, its storage, or the server failed, for example a
  LadybugDB failure, an exhausted connection pool, a query timeout in an
  internal tool, a corrupted WAL, an index that cannot be opened, a registered
  repository whose index is missing or unusable, a file the server may not
  read, or invalid server configuration. A registration whose whole storage
  directory is gone is removed from the registry by the read that finds it, so
  it is `server` only on the call that removed it; later calls name a
  repository the registry does not list.

The key is set on results with `isError: true` and on results whose
top-level object has an `error` field (without `isError`). A result without
an error carries `server` when part of the work failed on the server side: a
multi-repository `query` in which one repository failed
(`per_repo[i].status: "error"`), a `context` call on an `@group` repository
in which a member failed (its `payload.error`), a group `trace` that could not
open a member or follow a segment, or a member of an `@group` `query` whose
search failed. A member the registry does not list does not key such a result. Every other result has no
key. Timeouts and fallbacks report nothing, for example a group `impact` whose
local phase timed out (`local.error`) or a search that falls back from
full-text to semantic results, so a missing key is not proof that the answer
is complete: read the nested fields to find partial failures. The response
text and `isError` are the same as without the key. A result with
`isError: true` or a top-level `error` but no key comes from a server older
than this classification.

An argument whose JSON type is not one the tool's `inputSchema` declares for a
`string` or `array` property, or for a union of the two, is rejected before the
tool runs, with `isError: true` and class `client`. The type check lets `null`
through; the tool itself decides what `null` means (an omitted value for most
properties, but some reject it, and a repository allowlist rejects `repo:
null`). An unknown tool name (including one such as `constructor`) and a
`repo` that is not a string on a tool without a schema are rejected the same
way. These rejections are the only changes to response text: such calls used
to fail inside the tool with an internal error, or for some properties succeed
with the value ignored or converted to a string.

A thrown error that the server did not classify counts as `server`: it is an
unexpected failure. An `{ error }` result counts as `client` unless the tool
reported a server fault while it ran.

For `cypher`, an error the engine raises while preparing or running the
caller's statement is classified by the LadybugDB exception category that
opens its message (`<Category> exception: `): `Parser`, `Binder`, `Catalog`,
`Conversion`, `Runtime` and `Overflow` are `client`; `IO`, `Buffer manager`,
`Storage`, `Connection` and `Copy` are `server`. A `Runtime` exception that
wraps another recognized category (`Runtime exception: IO exception: …`) takes
that category's class. An engine error with no recognized category is `server`,
except the engine's exact `Parameter <name> not found.`
for a `$parameter` the statement names (outside string literals and comments)
and `params` does not supply, which is `client`. A `Copy exception` is `server`
even when the engine raises it for a malformed file the caller names in
`LOAD FROM`; a file that does not exist is a `Binder exception` and `client`.
Several statements in one `cypher` call are refused with
`Connection Exception: … multiple statements`, which names no recognized
category and is `server`. The statement's timeout and the read-only refusal are
`client`. Failures to get or open the database, or to load the VECTOR
extension a vector query needs, stay `server`, and so does a corrupted WAL. A
failed `git diff` in
`detect_changes` is classified `client` only when the caller's `base_ref` does
not name a commit (`git rev-parse --verify`); a ref that resolves but whose
diff fails, a missing or killed git, or a failure outside the `compare` scope
is `server`.

When a query uses too much memory, the server process exits with code 70 and
sends no response. A proxy sees a closed transport and should count it as a
server fault.

## Tool Examples

### Impact Analysis

```
impact({target: "UserService", direction: "upstream", minConfidence: 0.8})

TARGET: Class UserService (src/services/user.ts)

UPSTREAM (what depends on this):
  Depth 1 (DIRECT — REVIEW FIRST):
    handleLogin [CALLS 90%] -> src/api/auth.ts:45
    handleRegister [CALLS 90%] -> src/api/auth.ts:78
    UserController [CALLS 85%] -> src/controllers/user.ts:12
  Depth 2 (LIKELY AFFECTED):
    authRouter [IMPORTS] -> src/routes/auth.ts
```

Options: `maxDepth`, `minConfidence`, `relationTypes` (`CALLS`, `IMPORTS`, `EXTENDS`, `IMPLEMENTS`), `includeTests`, `limit` (max symbols per depth, default 100), `offset` (pagination start per depth), `summaryOnly` (counts and risk only, omits symbol list)

**Disambiguation** — when several symbols share the target name, `impact` returns a ranked `ambiguous` candidate list instead of guessing. Narrow it with `target_uid` (exact, zero-ambiguity), `file_path`, or `kind` (`Function`, `Class`, `Method`, …). From the CLI these are `--uid`, `--file`, and `--kind`, matching `gitnexus context`:

```bash
gitnexus impact get_embeddings                       # → ambiguous: lists ranked candidates
gitnexus impact get_embeddings --file src/embed.py   # → resolves to the one in that file
gitnexus impact get_embeddings --uid "Function:src/embed.py:get_embeddings"  # exact
```

## More examples: search · context · detect_changes · rename · Cypher

### Process-Grouped Search

```
query({search_query: "authentication middleware"})

processes:
  - summary: "LoginFlow"
    priority: 0.042
    symbol_count: 4
    process_type: cross_community
    step_count: 7

process_symbols:
  - name: validateUser
    type: Function
    filePath: src/auth/validate.ts
    process_id: proc_login
    step_index: 2

definitions:
  - name: AuthConfig
    type: Interface
    filePath: src/types/auth.ts
```

### Search several repositories

Pass `query.repo` a list of 1–10 indexed repository names or paths:

```js
query({
  search_query: 'authentication middleware',
  repo: ['web-client', 'auth-service', '/work/shared-types'],
  limit: 10,
  include_content: true,
});
```

Array mode returns `repos`, `processes`, `process_symbols`, `definitions`,
`per_repo`, and `partial`, even for a one-element list. Each result row carries
`_repo`, the canonical checkout path. Symbol and process IDs remain local to their
repository: join attachments using both `_repo` and `process_id`. A process's
`chain` belongs to that same repository. Follow up on a symbol with
`context({uid: row.id, repo: row._repo})`.

- Results merge by local rank, with deterministic ties by repository path and ID.
  `limit` caps processes across the entire response; definitions are capped at 20.
  `max_symbols` still applies to each process.
- Source previews share one 16,000-character budget across the aggregate, appear
  once per repository/symbol pair, and retain `content_truncated` when incomplete.
  Repositories whose retention policy excludes source do not return previews.
- `per_repo` preserves each member's warnings, errors, timing, content availability,
  staleness, and candidate/returned counts. There is no aggregate staleness value.
  `partial: true` means at least one member failed or returned degraded evidence.
  Successful peers remain available; if every member fails, the response has a
  top-level error. Corrupt symbol identity fails the entire aggregate with recovery
  guidance.
- `response_sections` filters the combined data sections while retaining repository
  metadata. `maxTokens` applies once to the complete formatted response and trims
  lists as for single-repository queries (see `trimmedForBudget`).

The full list is validated and authorized before searching. Aliases of the same
checkout are searched once; separate checkouts remain separate even if they share
an index. At most four member searches run concurrently. A supplied `branch` must
resolve for every member before any search starts. Explicit lists override MCP
defaults and work in MCP read-only mode, subject to the server's repository allowlist.

Arrays cannot contain `@group` selectors and are supported only by `query` and its
legacy `search` alias. Other tools still take one repository. Scalar and omitted
selectors keep their existing behavior; no repository-group configuration is needed
for an explicit list.

### Context (360-degree Symbol View)

```
context({name: "validateUser"})

symbol:
  uid: "Function:validateUser"
  kind: Function
  filePath: src/auth/validate.ts
  startLine: 15

incoming:
  calls: [handleLogin, handleRegister, UserController]
  imports: [authRouter]

outgoing:
  calls: [checkPassword, createSession]

processes:
  - name: LoginFlow (step 2/7)
  - name: RegistrationFlow (step 3/5)
```

### Detect Changes (Pre-Commit)

```
detect_changes({scope: "all"})

summary:
  changed_count: 12
  affected_count: 3
  changed_files: 4
  risk_level: medium

changed_symbols: [validateUser, AuthService, ...]
affected_processes: [LoginFlow, RegistrationFlow, ...]
```

When a changed symbol is a registered HTTP handler or its direct callee, `affected_route_consumers` lists matching requests. Each entry identifies the route, HTTP method, handler, changed symbol, requesting file and immediate caller files. Reindex to discover new routes and callers, including Go Kratos registrations and WeChat Mini Programs. A failed lookup sets `partial`. A shortened list sets `truncated`.

### Rename (Graph and Semantic Layer)

```js
rename({ symbol_name: 'validateUser', new_name: 'verifyUser', repo: 'my-app', dry_run: true });
// Omitting dry_run also previews. For an ambiguous name, repeat with the symbol_uid from context().
```

```text
result_version: 2
status: success
planning_status: ready
application_status: not_requested
applied: false
files_affected: 5
total_edits: 8
semantic_edits: 8
graph_edits: 0
text_search_edits: 0
text_search: not_used
coverage: {name: "gitnexus-semantic", scope: "indexed-repository", languages: [...], limitations: [...], ...}
changes: [{file_path, edits: [{start, length, old_text, new_text, line, confidence: "semantic"}]}]
```

Review the exact UTF-16 spans and coverage, then call `rename` with the same
selectors, `dry_run: false`, and its returned `plan_token` to apply exactly those edits.
Tokens are single-use, expire after 15 minutes or a server restart, and may be
evicted by the bounded retained-plan cache. Changed source contents, physical
targets, indexed declarations, provider resolution configuration or source-file sets (including untracked additions)
require a fresh reviewed preview. Omitting `dry_run` also previews.
Configuration is compared by provider resolution semantics; comment-only changes
that preserve those semantics are accepted. Unedited source aliases of an edited
physical file block preview. Apply checks configuration before the first write
and source contents and approved targets before each replacement; these checks
assume a cooperative checkout and do not form a filesystem transaction.
Counts describe occurrences, including multiple edits on one line. The graph
selects indexed declarations and files; GitNexus's language providers rebuild
semantic scopes from the current source and resolve exact name spans.

Rename does not load a compiler or language service. Comments, strings, and
unrelated same-spelled symbols are preserved. Unsupported syntax, ambiguous
bindings, stale declarations, and incomplete occurrence coverage block writes.
Coverage includes indexed files accepted by the selected language provider,
including its supported embedded-language sources, and excludes unindexed files
and external consumers. Each registered source-language provider supplies rename
rules. Constructor, destructor, inheritance, and interface families require
complete provider evidence. Dynamic or computed references block a rename when
the provider cannot prove their binding or exclude them from the selected family.
`rename` operates on the current checkout and rejects `branch`.

Language-specific limits remain explicit in the result. For example, PHP handles
case-insensitive function/class names separately from case-sensitive constants
and properties, but refuses class renames that require moving a PSR-4 file.
Java also refuses public top-level type renames that require a source-file move.
Rename edits source spans; it does not move files or rewrite dynamic string names.

Apply revalidates the reviewed plan and source snapshots before writing. The
single-use preview token does not make the filesystem operation transactional.
The final destination check and replacement are separate
operations, so another process can still change a file between them. Avoid
concurrent source writes during application. On a write failure, `status: partial` and `failed_files`
report the failed file and `unattempted_files` lists the later files that were never touched;
`applied`, counts, and `changes` describe only landed edits.
Inspect failures before retrying, and run type checking, tests, and
`detect_changes` after applying. A valid identifier is not a guarantee against
new-name collisions.

### Cypher Queries

```cypher
-- Find what calls auth functions with high confidence
MATCH (c:Community {heuristicLabel: 'Authentication'})<-[:CodeRelation {type: 'MEMBER_OF'}]-(fn)
MATCH (caller)-[r:CodeRelation {type: 'CALLS'}]->(fn)
WHERE r.confidence > 0.8
RETURN caller.name, fn.name, r.confidence
ORDER BY r.confidence DESC
```
