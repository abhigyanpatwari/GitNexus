/**
 * MCP Tool Definitions
 *
 * Defines the tools that GitNexus exposes to external AI agents.
 * All tools support an optional `repo` parameter for multi-repo setups.
 */

import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { REL_TYPES } from 'gitnexus-shared';
import { DETECT_CHANGES_SCOPES } from '../core/detect-changes-scope.js';
import { GUARD_TAINT_LIMITATION } from './taint-limitations.js';
import {
  CONTEXT_RELATION_TYPES,
  CONTEXT_RESPONSE_SECTIONS,
  QUERY_RESPONSE_SECTIONS,
} from './response-filter.js';

export interface ToolDefinition {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  inputSchema: {
    type: 'object';
    properties: Record<
      string,
      {
        type: string | string[];
        description?: string;
        default?: unknown;
        items?: { type: string; enum?: string[]; minLength?: number };
        minItems?: number;
        maxItems?: number;
        enum?: string[];
        const?: boolean;
        minimum?: number;
        maximum?: number;
        minLength?: number;
      }
    >;
    required: string[];
    additionalProperties?: false;
  };
}

export const READ_ONLY_TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const QUERY_TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const DESTRUCTIVE_TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

/** Rebuilds GitNexus's own index; never touches the repository's files. */
const REFRESH_TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * Pagination bounds for the `list_repos` tool. Exported so the backend
 * validation (`local-backend.ts`) and the schema below stay a single source of
 * truth. `list_repos` is paginated to keep its response under MCP/LLM token
 * truncation limits when many repos are indexed (#2119); the default page is
 * small enough to render safely, and `LIST_REPOS_MAX_LIMIT` caps how much a
 * caller can pull in one request.
 */
export const LIST_REPOS_DEFAULT_LIMIT = 50;
export const LIST_REPOS_MAX_LIMIT = 200;

/** Whole-file `read_file` cap. The schema default and the handler fallback share this. */
export const READ_FILE_DEFAULT_MAX_LINES = 2000;

/**
 * Pagination bounds for the `explain` tool (#2083 M3 U6). Findings are sparse
 * and capped per function at analyze time, but a large repo can still
 * accumulate enough TAINTED rows to blow MCP/LLM token limits — the response
 * is page-bounded like `list_repos`. Exported so the backend clamp
 * (`local-backend.ts`) and the schema stay a single source of truth.
 */
export const EXPLAIN_DEFAULT_LIMIT = 50;
export const EXPLAIN_MAX_LIMIT = 200;

// pdg_query result-page bounds (#2086 M6). Mirror the EXPLAIN_* limits — the
// no-rel-index path means every page must be anchored + LIMIT-bounded.
export const PDG_QUERY_DEFAULT_LIMIT = 50;
export const PDG_QUERY_MAX_LIMIT = 200;

// Shared impact traversal depth cap. The MCP schema advertises this bound;
// PDG direct backend callers also enforce it before running traversal.
export const IMPACT_MAX_DEPTH = 32;

/** Advertised query page defaults; backend and group orchestration must match. */
export const QUERY_DEFAULT_LIMIT = 10;
export const QUERY_DEFAULT_MAX_SYMBOLS = 25;
/** Advertised query page maxima (schema + LocalBackend.query reject, not clamp). */
export const QUERY_MAX_LIMIT = 100;
export const QUERY_MAX_MAX_SYMBOLS = 200;
/** Source preview characters shared across unique symbols on a query result page. */
export const QUERY_CONTENT_MAX_CHARS = 16_000;
/** Maximum explicit repositories searched by one array-mode query. */
export const QUERY_MAX_REPOSITORIES = 10;
export const CONTEXT_CHAIN_MAX_DEPTH = 3;

const CWD_AWARE_REPO_OMISSION =
  'Omit for one indexed repo, MCP default, or process cwd in a registered path without crossing an unindexed nested Git checkout; else specify it.';
const MUTATING_REPO_OMISSION =
  'Omit only when one repo is indexed or an MCP default is configured; otherwise mutating tools require an explicit repo. A preview (dry_run omitted or true) may also omit it when the GitNexus process cwd is inside a registered path; dry_run:false always needs one of the first two.';

/** Always-on identity+freshness field on query/context/impact/cypher object results (#3291). */
const HOT_READ_STALENESS_NOTE =
  "Object results include `staleness` even when current. Read `branch`/`lastCommit` for the index and `status` for freshness. Re-analyze only for `behind` or `diverged`; `current` is this clone's HEAD, not necessarily the default branch, and `unknown` is unmeasurable, not stale. Raw-array cypher and error envelopes omit it.";

/** Keep optional routing instructions last so restricted listings can omit the whole section. */
export const GROUP_HELP_SECTION = '\n\nGroup routing\n';
const GROUP_READ_SECTION = `${GROUP_HELP_SECTION}Group results omit staleness. `;

const RENAME_PROPERTIES: ToolDefinition['inputSchema']['properties'] = {
  symbol_name: { type: 'string', description: 'Current symbol name to rename' },
  symbol_uid: { type: 'string', description: 'Direct symbol UID from prior tool results' },
  new_name: { type: 'string', description: 'The new identifier for the symbol' },
  file_path: { type: 'string', description: 'File path to disambiguate common names' },
};

export const GITNEXUS_TOOLS: ToolDefinition[] = [
  {
    name: 'list_repos',
    description: `Discover indexed repositories. Each page lists names, paths, index dates, commits and stats. While pagination.hasMore, pass pagination.nextOffset as offset. Order is stable until the registry changes.

Discovery skips Git checks (staleness.status "unknown"). Check freshness via gitnexus://repo/{name}/context.

With multiple repos, specify repo for reads unless an MCP default applies or the process cwd is inside a registered path without crossing an unindexed nested Git checkout.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: `Repositories per page (1-${LIST_REPOS_MAX_LIMIT}, default ${LIST_REPOS_DEFAULT_LIMIT}). Out-of-range values are rejected.`,
          default: LIST_REPOS_DEFAULT_LIMIT,
          minimum: 1,
          maximum: LIST_REPOS_MAX_LIMIT,
        },
        offset: {
          type: 'integer',
          description: 'Repositories to skip. Use pagination.nextOffset to continue.',
          default: 0,
          minimum: 0,
        },
      },
      required: [],
    },
  },
  {
    name: 'query',
    description: `Find execution flows by concept or keyword. BM25 and vector ranks merge by reciprocal rank fusion. Use context() for a symbol's callers and callees. With include_content, context() also returns that symbol's source.

The single-repo envelope groups hits by process.
- processes ranks flows. HTTP entries include route, method and routes. Set chain_depth for layered callers and callees.
- process_symbols gives locations, module and is_entry_point. One row per (id, process_id). Join a process to its rows by process_id. symbol_count is the number of those rows.
- With include_content, content appears only on the first row for each symbol id across the whole process_symbols array, not per process. Reuse it even under a different process_id or call context({uid: "<id>", include_content: true}).
- definitions includes types outside flows. route_fts hits may link handlers via HANDLES_ROUTE. Use route_map for the full surface.
- graph_integrity checks source provenance separately from completeness. Missing or extracted-buffer provenance can be "unverified".

Arrays of 1-${QUERY_MAX_REPOSITORIES} repos deduplicate checkout aliases. Even one returns repos, processes, process_symbols, definitions, per_repo and partial. Join processes[].id to process_symbols[].process_id and also match canonical _repo, including chains. Pass repo: "<row._repo>" to context. The process limit and 20-definition cap are global. Check per_repo for errors, warnings, timing, retention and staleness. partial flags failures or degradation.

${HOT_READ_STALENESS_NOTE}${GROUP_READ_SECTION}"@<group>" merges members by reciprocal rank and does not include process_symbols. results[].symbol_count counts member attachments after slicing. Note that when service is set, it counts only attaches under that prefix. For symbol rows query again with repo "@<group>/<memberPath>" using results[]._repo or group.yaml.`,
    annotations: QUERY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        // #2175: the legacy `query` key is still accepted by the handler
        // (resolveAliasString in local-backend.ts), but is deliberately NOT named in the
        // advertised property or its description — surfacing "query" in the schema an LLM
        // reads would nudge it to send `query`, the exact argument Claude Code drops.
        search_query: {
          type: 'string',
          description: 'Natural language or keyword search query.',
        },
        task_context: {
          type: 'string',
          description: 'What you are working on (e.g., "adding OAuth support"). Helps ranking.',
        },
        goal: {
          type: 'string',
          description:
            'What you want to find (e.g., "existing auth validation logic"). Helps ranking.',
        },
        limit: {
          type: 'number',
          description: `Max processes across the response (default: ${QUERY_DEFAULT_LIMIT}, range: 1-${QUERY_MAX_LIMIT}). Invalid bounds are rejected.`,
          default: QUERY_DEFAULT_LIMIT,
          minimum: 1,
          maximum: QUERY_MAX_LIMIT,
        },
        max_symbols: {
          type: 'number',
          description: `Max symbols per process (default: ${QUERY_DEFAULT_MAX_SYMBOLS}, range: 1-${QUERY_MAX_MAX_SYMBOLS}). Invalid bounds are rejected.`,
          default: QUERY_DEFAULT_MAX_SYMBOLS,
          minimum: 1,
          maximum: QUERY_MAX_MAX_SYMBOLS,
        },
        response_sections: {
          type: 'array',
          items: { type: 'string', enum: [...QUERY_RESPONSE_SECTIONS] },
          minItems: 1,
          maxItems: QUERY_RESPONSE_SECTIONS.length,
          description:
            'Select processes, process_symbols and/or definitions; omit for full output. Scalar or array mode, not @group. Metadata stays; response_filter records omissions. Ranking/limits stay unchanged. For symbol discovery use ["process_symbols", "definitions"], include_content:false, chain_depth:0.',
        },
        include_content: {
          type: 'boolean',
          description: `Include source text retained for matching symbols. @group omits previews. Shared ${QUERY_CONTENT_MAX_CHARS}-character preview budget across the whole response. Content appears once per (repository, symbol id), on its first surviving row; content_truncated marks incomplete text. Use context({uid: "<id>", include_content: true}) for more; in array mode add repo: "<row._repo>". contentAvailability reports retention (per_repo in array mode).`,
          default: false,
        },
        chain_depth: {
          type: 'integer',
          minimum: 0,
          maximum: CONTEXT_CHAIN_MAX_DEPTH,
          default: 0,
          description: `Walk CALLS up to N hops (0-${CONTEXT_CHAIN_MAX_DEPTH}) from each process entry. Attach layered upstream callers/downstream callees as chain, using context({chain_depth}) BFS. 0 disables (default).`,
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          description:
            'Token budget including hints. Trims list items (see trimmedForBudget); errors if required fields cannot fit. Overrides GITNEXUS_MCP_DEFAULT_MAX_TOKENS.',
        },
        repo: {
          type: ['string', 'array'],
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          maxItems: QUERY_MAX_REPOSITORIES,
          description: `Indexed repository name or path, or a list of 1-${QUERY_MAX_REPOSITORIES} names/paths. Array entries must not use @group routing. Scalar group mode remains "@<groupName>" / "@<groupName>/<memberPath>" (member path keys from group.yaml). ${CWD_AWARE_REPO_OMISSION}`,
        },
        service: {
          type: 'string',
          minLength: 1,
          description:
            'Optional monorepo service root (relative path, "/" separators). In group mode (@repo), prefix-matches symbol file paths; ignored for a normal repo name. Empty string is rejected server-side.',
        },
      },
      required: ['search_query'],
    },
  },
  {
    name: 'cypher',
    description: `Run a structural Cypher query. Read gitnexus://repo/{name}/schema first. Use context() on result symbols.

Nodes include File, Folder, Function, Class, Interface, Method, CodeElement, Community, Process, Route, Tool and Destination. Quote labels such as \`Struct\`, \`Enum\`, \`Trait\` and \`Impl\` with backticks.
All edges use CodeRelation with type and reason (STRING), confidence (DOUBLE) and step (INT32). Types include ${REL_TYPES.join(', ')}. OVERRIDES is a legacy alias. Query METHOD_OVERRIDES for the winning method → overridden method. INJECTS can target a class or factory.

Find callers with a bound $name parameter.
MATCH (a)-[:CodeRelation {type:'CALLS'}]->(b:Function {name:$name}) RETURN a.name, a.filePath

Use heuristicLabel for Community and Process names. MEMBER_OF links members to communities. For ordered execution steps use
MATCH (s)-[r:CodeRelation {type:'STEP_IN_PROCESS'}]->(p:Process) WHERE p.heuristicLabel=$flow RETURN s.name,r.step ORDER BY r.step

HAS_METHOD and HAS_PROPERTY link owners to members. For field writers filter ACCESSES by reason 'write'.
CFG, CDG, REACHING_DEF, TAINTED, SANITIZES, TAINT_PATH and POST_DOMINATE require analyze --pdg. Between BasicBlocks, CDG reason gives branch T/F and REACHING_DEF reason names the variable. Prefer bounded pdg_query over unindexed, unbounded path scans.

Tabular results give markdown and row_count. Literal pipes become \\|. Check graph_integrity for repository-wide source provenance. Empty or non-tabular arrays lack this receipt, so provenance is unverified. Stored edges omit source-site IDs. Equal rows cannot distinguish source sites.

${HOT_READ_STALENESS_NOTE}`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        // #2175: the legacy `query` key is still accepted by the handler
        // (resolveAliasString in local-backend.ts), but is deliberately NOT named in the
        // advertised property or its description — surfacing "query" in the schema an LLM
        // reads would nudge it to send `query`, the exact argument Claude Code drops.
        statement: {
          type: 'string',
          description: 'Cypher statement to execute.',
        },
        params: {
          type: 'object',
          description:
            'Optional query parameters for placeholders (e.g. $name) to execute via prepared statement binding.',
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: ['statement'],
    },
  },
  {
    name: 'context',
    description: `Inspect a symbol by uid, or name with file_path/kind. Ambiguity returns ranked candidates, totalCandidates and candidatesTruncated. Use include_content for retained source. Keep chain_depth:0 unless you need layered CALLS. routes and is_entry_point identify handlers and process entries. ACCESSES reason distinguishes read/write. See gitnexus://repo/{name}/process/{processName} for the full flow. Use impact() before editing.

With epistemic "lower-bound", incoming can miss callers. Check boundaries and causes. Empty callers never prove safety. graph_integrity checks source sites at ingestion only. Legacy, collapsed or incomplete provenance can be "unverified". DISTINCT rows cannot prove distinct sites.
- scopeExtractionFiles counts files missing scope edges. Run analyze --force and inspect warnings.
- receiverTyping and competingBindings flag uncertain types and calls dropped for competing bindings. Cross-check by text.
- overloadResolution counts unresolved sites by symbol/owner. Missing, invalid or capped receipts imply lower-bound even at zero.
- externalBoundary can coexist with "exact". dispatchBoundary counts DI/interface symbols. Uncounted proxies may give zero with lower-bound.
- undecidedSatisfaction flags interface/type pairs lacking IMPLEMENTS. Check dependencies.
- callableValueReferences counts symbols holding a callable via USES without modeled invocation. Follow registrations and readers. Providers may miss callbacks. Synthesized dispatch excludes the whole symbol, hiding mixed registrations. Callbacks may escape even at zero. Failed probes also give zero with lower-bound.

Re-analyze older indexes before trusting coverage.

${HOT_READ_STALENESS_NOTE}${GROUP_READ_SECTION}"@<group>" aggregates members. Append /<groupRepoPath> from group.yaml for one. service filters group members by case-sensitive path prefix. Nonmatching members return empty results.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Symbol name (e.g., "validateUser", "AuthService")' },
        uid: {
          type: 'string',
          description: 'Direct symbol UID from prior tool results (zero-ambiguity lookup)',
        },
        response_sections: {
          type: 'array',
          items: { type: 'string', enum: [...CONTEXT_RESPONSE_SECTIONS] },
          minItems: 1,
          maxItems: CONTEXT_RESPONSE_SECTIONS.length,
          description:
            'Optional single-repo output view: select incoming, outgoing, processes, chain, routes, and/or typed_properties. The symbol and all warnings/completeness/staleness fields always remain. For callers only use ["incoming"] plus relationTypes:["CALLS"]. Omitted data is not evidence of absence; remove filters to expand. Does not change traversal or existing reference limits. Omit for existing full output. Not supported for @group routing.',
        },
        relationTypes: {
          type: 'array',
          items: { type: 'string', enum: [...CONTEXT_RELATION_TYPES] },
          minItems: 1,
          maxItems: CONTEXT_RELATION_TYPES.length,
          description:
            'Optional uppercase relationship categories to retain in the existing incoming/outgoing view, e.g. ["CALLS"] or ["CALLS", "USES"]. This filters the returned bounded reference window; it does not search for additional matches or filter chain. If response_sections is set, it must include incoming or outgoing. Omit for all existing categories. Single-repo MCP only, not @group routing.',
        },
        file_path: { type: 'string', description: 'File path to disambiguate common names' },
        file: {
          type: 'string',
          description: 'Compatibility alias for file_path; values must agree when both are present',
        },
        kind: {
          type: 'string',
          description:
            "Kind filter to disambiguate common names (e.g. 'Function', 'Class', 'Method', 'Interface', 'Constructor')",
        },
        include_content: {
          type: 'boolean',
          description:
            'Include source text retained for this symbol (default: false). The response reports contentAvailability; indexes built with content retention "none" explicitly report unavailable content.',
          default: false,
        },
        chain_depth: {
          type: 'integer',
          minimum: 0,
          maximum: CONTEXT_CHAIN_MAX_DEPTH,
          default: 0,
          description: `Optional: walk CALLS edges up to N hops (0-${CONTEXT_CHAIN_MAX_DEPTH}) and return the result as a \`chain\` field (downstream callees + upstream callers layered by depth). 0 = disabled (default). 1 = direct neighbours only. 2-${CONTEXT_CHAIN_MAX_DEPTH} = procedure→workflow→sub-workflow depth. Useful for revealing the full tRPC/RPC call chain in a single call instead of chaining context() invocations.`,
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          description:
            'Token budget including hints. Trims list items (see trimmedForBudget); errors if required fields cannot fit. Overrides GITNEXUS_MCP_DEFAULT_MAX_TOKENS.',
        },
        repo: {
          type: 'string',
          description: `Indexed repository name or path, or group mode "@<groupName>" / "@<groupName>/<memberPath>". ${CWD_AWARE_REPO_OMISSION}`,
        },
        service: {
          type: 'string',
          minLength: 1,
          description:
            'Optional monorepo service root (relative path). Applies in group mode (@repo) only; ignored for a normal repo name. Empty string is rejected server-side.',
        },
      },
      required: [],
    },
  },
  {
    name: 'detect_changes',
    description: `Before committing or reviewing a PR, map git diff hunks to symbols and affected processes. Inspect risk with context() and gitnexus://repo/{name}/process/{name}. GitNexus automatically detects the current worktree. Pass worktree to review another checkout.

Markdown sections count separately. incompatible_calls lists verified calls using removed keywords. summary.incompatible_call_count includes matches beyond 1000 rows. If summary.incompatible_calls_checked is false, see incompatible_call_skips for gaps such as unresolved argument expansions. Confirmed high/critical risk is retained.

- partial: true means incomplete diff, symbol, process or keyword checks. Zero is inconclusive. Process lookup failures preserve changed_count but can understate affected processes and risk. Check unmapped_files for sources without mapped symbols, including renames without hunks. Reindex and inspect the diff.
- truncated: true caps listings. Counts include all observed results and may be lower bounds if partial.
- process_coverage is independent. A complete result means all six truncation counters are zero. For incomplete, inspect truncation and effective_limits. For unknown, wait for analysis or reindex. The CLI exits 1 for incomplete or unknown coverage.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description:
            'What to analyze: "unstaged" (default), "staged", "all" (tracked changes vs HEAD; untracked sources only named), or "compare"',
          enum: [...DETECT_CHANGES_SCOPES],
          default: 'unstaged',
        },
        base_ref: {
          type: 'string',
          description: 'Branch/commit for "compare" scope (e.g., "main")',
        },
        worktree: {
          type: 'string',
          description: 'Absolute path to the linked git worktree whose diff to inspect.',
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'check',
    description: `Find directed file IMPORTS cycles that constrain module initialization. Excludes deferred imports (dynamic or inside functions) and TypeScript type-only imports.

Test status === 'cycles_found'. Track componentCount, the number of independent circular components. Check enumeration before reading cycleCount.
- 'complete' lists every elementary cycle and its total count.
- 'component-representatives' means enumeration hit a limit. cycles lists one per component, truncated is true and cycleCount is null. Never treat null as zero.

Oversized graphs return { error, truncated: true } without status.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        cycles: {
          type: 'boolean',
          description: 'Detect circular file imports (default: true).',
          default: true,
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'rename',
    description: `Rename using the indexed graph and GitNexus's own semantic layer. Previews by default: dry_run omitted or true never writes; dry_run:false requires the plan_token returned by a successful preview and applies exactly that captured edit set after checking source snapshots and targets. Preview first, review semantic_edits and coverage, then re-call with dry_run:false and plan_token.
Pass symbol_uid from context() to select the declaration. Unsupported syntax, ambiguous bindings, and incomplete coverage fail closed; no compiler or text-search fallback is used.
Returns result_version:2 with semantic_edits (occurrence count), exact UTF-16 spans, indexed-source coverage, and explicit planning/application status. Preview plan_token is single-use, expires after 15 minutes or a server restart, and can be evicted when retained previews reach 16 plans or 64 MiB. Apply rejects changed sources (including untracked files), source-file inventories, graph targets, repositories, and destination names; it never replans edits. Legacy graph_edits and text_search_edits are zero. Partial writes are not transactional: changes lists only landed edits, failed_files the file that failed, and unattempted_files later files never touched; reconcile and preview again before retrying.
Ambiguous symbol_name returns context()'s ranked candidates and totalCandidates verbatim; re-call with symbol_uid. After application, run tests and detect_changes().`,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        ...RENAME_PROPERTIES,
        plan_token: {
          type: 'string',
          description:
            'Opaque single-use token returned by the reviewed preview. Required with dry_run:false; keep the same repository, target, and new_name.',
        },
        dry_run: {
          type: 'boolean',
          description:
            'Preview edits without modifying files (default: true). Pass false to apply.',
          default: true,
        },
        repo: { type: 'string', description: `Repository name or path. ${MUTATING_REPO_OMISSION}` },
      },
      required: ['new_name'],
    },
  },
  {
    name: 'impact',
    description: `Before editing, check upstream dependents by target_uid or target with file_path/kind. For hubs start with summaryOnly:true, then page byDepth with limit/offset per depth. d=1 is DIRECT — REVIEW FIRST (direct dependents upstream, direct dependencies downstream). Use context() for details. Higher depths show reach, not certain breakage. Check pagination, byDepthCounts, partial and truncated. With partial:true, empty row processes can reflect a cap. Check affected_processes.

Default callgraph follows CALLS/IMPORTS/EXTENDS/IMPLEMENTS. Add HAS_METHOD/HAS_PROPERTY for members and ACCESSES for field use. CALLS based only on a unique name (global-name-fallback) are excluded. staticGated:true marks compile-time unreachable edges. Its absence proves nothing. Routes are callgraph-only. Neither flag nor routes filter risk.

Always warn on HIGH/CRITICAL risk. Upstream direct thresholds are 5 MEDIUM, 15 HIGH and 200 CRITICAL. Zero upstream callers means UNKNOWN. Read riskNote and corroborate by text search. Empty downstream results describe callees only.
- riskSharedAxes compares direct reach and downstream totals. Never substitute it for \`risk\`.
- File targets omit process/community axes. Graph-RAG expands Files. Check riskScale.{comparableAcrossKinds,unusedAxes} for skipped or failed axes, IMPACT_MAX_CHUNKS=0 or enrichment that sampled a subset of impacted symbols. With incomplete counts, known HIGH/CRITICAL warnings survive, otherwise risk is UNKNOWN.

Treat epistemic "lower-bound" counts as floors. Read boundaries and causes. Ambiguous results may omit these fields. graph_integrity checks source sites at ingestion only. "unverified" leaves distinctness uncertain.
- Check scopeExtractionFiles and overloadResolution. Missing or capped overload receipts can imply lower-bound even at zero. Run analyze --force on outdated indexes.
- Verify receiverTyping and competingBindings by text before deletion or rename. Use includeTests for test sites.
- externalBoundary can coexist with "exact". dispatchBoundary counts DI/interface symbols and can miss proxies. For undecidedSatisfaction check dependencies.
- callableValueReferences counts symbols registering callables via USES without modeled invocation. Follow registrations and readers. Zero can hide callbacks, mixed dispatch or failed probes.

mode:"pdg" needs analyze --pdg. Use a 1-based line for a statement-anchored slice or omit for the whole symbol. relationTypes/minConfidence filter inter-symbol reach. Version 3 returns risk:"UNKNOWN" and resolved target metadata. Read affectedStatements, interproceduralByDepth/pdgInterprocedural, byDepth and diagnostics. Degraded or missing layers require remediation even with empty results. truncatedByReasons lists all bounds, truncatedBy one.
For pdgEvidence.ascent, first check callSummaryLayerPresent. If false re-analyze --pdg before interpreting returnFlowFound. referencesScanned counts distinct callees. Check examinedComplete, undecodableSummaryCount and incompleteReasons for truncated traversal or missing/capped callee IDs.

${HOT_READ_STALENESS_NOTE}${GROUP_READ_SECTION}"@<group>" starts at the first lexicographic group.yaml member. Append /<memberPath> to choose one. service filters paths case-sensitively. Up to 50 strongest crossings follow the local walk. fanout_status:"not_attempted" marks a boundary without a far symbol. Empty results there prove nothing. Group calls exclude mode:"pdg" and may omit epistemic fields. riskSharedAxes includes the cross-repo crossing overlay. Check top-level risk and truncatedRepos. With riskEpistemic:"lower-bound", risk is a floor. truncated:true does NOT always mean fan-out ran out. Check truncationReason even at zero crossings.
- 'timeout'/'partial' — retry or raise timeoutMs.
- 'incomplete-sync' — missing/unreadable members require group_sync.
- 'suppressed-stage' — re-sync without --exact-only / exactOnly.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Name of function, class, or file to analyze' },
        name: {
          type: 'string',
          description: 'Compatibility alias for target; all supplied target aliases must agree',
        },
        symbol: {
          type: 'string',
          description: 'Compatibility alias for target; all supplied target aliases must agree',
        },
        target_uid: {
          type: 'string',
          description:
            'Direct symbol UID from prior tool results (zero-ambiguity lookup, skips target resolution)',
        },
        direction: {
          type: 'string',
          description: 'upstream (what depends on this) or downstream (what this depends on)',
        },
        mode: {
          type: 'string',
          enum: ['callgraph', 'pdg'],
          default: 'callgraph',
          description:
            "Blast-radius engine. 'callgraph' (default) = inter-procedural symbol→symbol traversal (established comparator). 'pdg' = unified PDG-facing impact: intra-procedural statement-level affectedStatements from the persisted control/data dependence layer plus inter-procedural symbols in interproceduralByDepth/pdgInterprocedural and the compatibility byDepth bucket; requires `gitnexus analyze --pdg`. PDG symbol reach is labeled as a PDG evidence bridge, not pure statement-level dependence, and successful PDG results are UNKNOWN-risk. PDG is incompatible with crossDepth and @group targets; relationTypes/minConfidence filter the inter-symbol reach.",
        },
        line: {
          type: 'integer',
          // `minimum: 0` (not 1) so strict client/agent adapters that materialize
          // an omitted optional numeric field as `0` do not reject the request
          // before sending (#2279). A positive line is still required for a real
          // pdg anchor — the backend enforces that — but `0`/omitted means "no
          // statement anchor" and is tolerated on the callgraph path.
          minimum: 0,
          description:
            "1-based source line — PDG statement anchor (mode:'pdg'). Seeds affectedStatements on the statement at this line; inter-procedural symbols are still returned in interproceduralByDepth/pdgInterprocedural and the compatibility byDepth bucket. Omit line for whole-symbol pdg (whole-symbol reach + diagnostics); a positive line anchors a statement slice. Literal 0 is tolerated only as an omitted-line compatibility sentinel on the callgraph path and is rejected for mode:'pdg'.",
        },
        file_path: {
          type: 'string',
          description: 'File path hint to disambiguate common names',
        },
        kind: {
          type: 'string',
          description:
            "Kind filter to disambiguate common names (e.g. 'Function', 'Class', 'Method', 'Interface', 'Constructor')",
        },
        maxDepth: {
          type: 'number',
          description: 'Max relationship depth (default: 3, server clamps to 1–32)',
          default: 3,
          minimum: 1,
          maximum: IMPACT_MAX_DEPTH,
        },
        depth: {
          type: 'number',
          description:
            'Compatibility alias for maxDepth (CLI --depth). Values must agree when both are present. Literal 0 is an omitted-value compatibility sentinel.',
          minimum: 0,
          maximum: IMPACT_MAX_DEPTH,
        },
        crossDepth: {
          type: 'number',
          description:
            'Cross-repository hop depth via contract bridge (default: 1; values above server maximum are clamped)',
          default: 1,
          minimum: 1,
          maximum: 32,
        },
        relationTypes: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Filter: CALLS, IMPORTS, EXTENDS, IMPLEMENTS, HAS_METHOD, HAS_PROPERTY, METHOD_OVERRIDES, METHOD_IMPLEMENTS, ACCESSES (default: usage-based, ACCESSES excluded by default). DI edges require INJECTS; Spring proxy/advice edges require ADVISED_BY.',
        },
        includeTests: { type: 'boolean', description: 'Include test files (default: false)' },
        minConfidence: {
          type: 'number',
          description:
            'Minimum edge confidence 0–1 (default: 0 when omitted; server clamps to 0–1)',
          default: 0,
          minimum: 0,
          maximum: 1,
        },
        repo: {
          type: 'string',
          description: `Indexed repository name or path, or group mode "@<groupName>" / "@<groupName>/<memberPath>". ${CWD_AWARE_REPO_OMISSION}`,
        },
        service: {
          type: 'string',
          minLength: 1,
          description:
            'Optional monorepo service root (relative path). Applies when "repo" is group mode (@…); ignored for a normal repo name. Empty string is rejected server-side.',
        },
        subgroup: {
          type: 'string',
          description:
            'Optional group subgroup prefix (member repo paths) limiting which repos participate in cross fan-out.',
        },
        limit: {
          type: 'integer',
          description:
            'Max symbols per depth level in byDepth (default: 30; byDepthCounts stays full, page with offset). Symbols list ≤3 processes plus processCount. Single-repo callgraph only.',
          default: 30,
          minimum: 1,
          maximum: 10000,
        },
        offset: {
          type: 'integer',
          description:
            'Skip this many symbols per depth level before applying limit. Single-repo only; ignored in group mode (@groupName). Use with limit for pagination.',
          default: 0,
          minimum: 0,
        },
        summaryOnly: {
          type: 'boolean',
          description:
            'When true, returns target, summary, risk, byDepthCounts, affected_processes, and affected_modules — omits byDepth. Single-repo only; ignored in group mode (@groupName). Use for hub symbols to get actionable signal without output explosion.',
          default: false,
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          description:
            'Token budget including hints. Trims callgraph symbols; PDG/group and required content must fit or error. Overrides GITNEXUS_MCP_DEFAULT_MAX_TOKENS.',
        },
        timeoutMs: {
          type: 'number',
          description:
            'Wall-clock budget in milliseconds for the Phase-1 local impact leg (default 30000)',
          minimum: 1,
          maximum: 3600000,
        },
        timeout: {
          type: 'number',
          description: 'Alias of timeoutMs (milliseconds) when timeoutMs is omitted',
          minimum: 1,
          maximum: 3600000,
        },
      },
      required: ['direction'],
    },
  },
  {
    name: 'explain',
    description: `Review persisted taint findings from gitnexus analyze --pdg. A missing layer returns a "no taint layer" note. Omit target for a deterministic list with limit, totalFindings and truncated. A path filters by file. A symbol selects its line range or a cross-function source or sink. Unknown names return not-found. Ambiguity returns ranked candidates, totalCandidates and candidatesTruncated when the list is partial.

Results give the sink category (command-injection, code-injection, path-traversal, sql-injection, xss) and ordered path. TAINTED shows intra-procedural hops with lines and variables. TAINT_PATH shows the function chain with interprocedural:true. Use cypher for SANITIZES edges.

Missing findings never prove safety.
- Cross-function summaries merge call sites and returns. Matching by callee name can implicate distinct same-named functions. Exception paths can overreport.
- Sources read inside inline callbacks and returned handlers can flow through helper functions. Captured closure-variable flows are not modeled. Property/field and implicit control flows are untracked.
- CommonJS supports literal require joins only.
- ${GUARD_TAINT_LIMITATION}`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description:
            'Optional anchor: a file path (e.g. "src/handlers/run.ts" — suffix match accepted) or a symbol/function name (resolved like context()). Omit to enumerate all findings for the repo.',
        },
        limit: {
          type: 'integer',
          description: `Max findings returned (default: ${EXPLAIN_DEFAULT_LIMIT}, max: ${EXPLAIN_MAX_LIMIT}). "totalFindings" reports the full matched count; "truncated" is set when the page is smaller.`,
          default: EXPLAIN_DEFAULT_LIMIT,
          minimum: 1,
          maximum: EXPLAIN_MAX_LIMIT,
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'pdg_query',
    description: `Inspect the Program Dependence Graph within a function. Requires gitnexus analyze --pdg. A missing layer returns a "no PDG layer" note. Supply a file path or symbol as target. Symbol matching uses line ranges, so same-line functions can overlap. Unknown names return not-found. Ambiguity returns ranked candidates with totalCandidates and candidatesTruncated for a partial list.

- controls returns CDG edges from predicates to dependent blocks. T means taken, F means fall-through. All switch cases use T. An early return or throw sets guard:true on either branch. Check the predicate before interpreting the label.
- flows returns REACHING_DEF edges from definition to use. Filter by variable.

Both modes are intra-procedural at basic-block granularity. Use explain for cross-function taint and cypher for raw edges.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['controls', 'flows'],
          description:
            "'controls' = control dependence (CDG: what condition gates X); 'flows' = data dependence (REACHING_DEF: where variable Y flows).",
        },
        target: {
          type: 'string',
          description:
            'Required anchor: a file path (e.g. "src/handlers/run.ts" — suffix match accepted) or a symbol/function name (resolved like context()).',
        },
        variable: {
          type: 'string',
          description:
            'Optional (flows mode only): restrict REACHING_DEF results to this source-level variable name.',
        },
        limit: {
          type: 'integer',
          description: `Max edges returned (default: ${PDG_QUERY_DEFAULT_LIMIT}, max: ${PDG_QUERY_MAX_LIMIT}). "total" reports the full matched count; "truncated" is set when the page is smaller.`,
          default: PDG_QUERY_DEFAULT_LIMIT,
          minimum: 1,
          maximum: PDG_QUERY_MAX_LIMIT,
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: ['mode', 'target'],
    },
  },
  {
    name: 'route_map',
    description: `Map API endpoints to consumers, handler files and middleware chains. Find orphaned routes. Use api_impact for pre-change analysis and impact() for handler dependencies.

Each method is an HTTP verb, "*" (any verb) or null (no method). Trust runtimeEvidence only when runtimeEvidence.confirmed is true. Check source for provenance and conflicts.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        route: {
          type: 'string',
          description: 'Filter by route path (e.g., "/api/grants"). Omit for all routes.',
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'tool_map',
    description: `List MCP/RPC tools, descriptions and handler files to locate implementations and assess API changes.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Filter by tool name. Omit for all tools.' },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'shape_check',
    description: `Compare top-level keys from .json({...}) responses with keys each consumer accesses. Only routes with both responseKeys and consumers qualify. MISMATCH flags accesses to missing keys. Use api_impact for pre-change analysis.

Each method is an HTTP verb, "*" (any verb) or null (no method). Trust runtimeEvidence only when runtimeEvidence.confirmed is true.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        route: {
          type: 'string',
          description: 'Check a specific route (e.g., "/api/grants"). Omit to check all routes.',
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'api_impact',
    description: `Before changing a handler, inspect consumers, response fields, mismatches, middleware and execution flows. Requires at least "route" or "file".

riskLevel counts proven direct consumers. LOW covers 0–3, MEDIUM 4–9 or any mismatch, HIGH 10+ or a mismatch with 4+ consumers. A low-confidence mismatch may come from a file fetching several routes. When impactSummary.epistemic is "lower-bound", directConsumers is a floor. impactSummary.unverifiedConsumers counts additional files passing the URL to a function with unproven HTTP behavior.

indirectConsumers lists callers one level above the requesting function (named in "via"). impactSummary.indirectConsumers counts distinct caller files. These do not affect risk. Older indexes may omit this field.

One match returns a route object. Multiple matches return { routes, total }, including different verbs at one URL. Filter by method to narrow results. Substring matches may still span URLs. A verb with no matching route returns an error. Each method is an HTTP verb, "*" (matches any verb) or null (matches no verb selector). Trust runtimeEvidence only when runtimeEvidence.confirmed is true.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        route: { type: 'string', description: 'Route path (e.g., "/api/grants")' },
        file: { type: 'string', description: 'Handler file path (alternative to route)' },
        method: {
          type: 'string',
          description: 'HTTP verb such as GET or POST. Applies to both route and file lookups.',
        },
        repo: {
          type: 'string',
          description: `Repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'group_list',
    description: `List all configured repository groups, or return details for one group (repos, manifest links).

WHEN TO USE: Discover groups before group_sync. Optional "name" returns a single group's config.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group name. Omit to list all groups.' },
      },
      required: [],
    },
  },
  {
    name: 'group_sync',
    description: `Rebuild the group's contracts.json after changing group.yaml or re-indexing members. Extract HTTP, gRPC, Thrift, topic and include contracts, apply manifest links, then match exact contract IDs and wildcard services. exactOnly must be a boolean. Remove retired skipEmbeddings and allowStale arguments.

READ THE RESULT:
- missingRepos need indexing or removal from group.yaml. unreadableRepos are registered but contributed no contracts. Check index access, version and locks. failedRepos lists extraction errors by group path and reason. These repos also appear in unreadableRepos. Treat results with missing or unreadable members as lower bounds.
- degradedLinks counts links without resolved provider symbols. Re-analyze those providers. Check warnings for other issues, including bridge writes.
- suppressedMatchStages lists deliberately skipped stages. A populated list limits coverage and yields truncationReason 'suppressed-stage'. [] means none. Older registries omit the field.

Check registryOutcome before using the registry.
- 'written' replaces contracts.json with this sync.
- 'preserved' rewrites missingRepos and unreadableRepos but keeps prior contracts and links. They may be stale.
- 'superseded' leaves a concurrent sync's newer file untouched. This run's diagnostics were not recorded.
- 'no-prior-registry' means no contracts.json exists. Fix repo access and rerun sync before querying the group.`,
    // Usually writes contracts.json, so conservatively non-idempotent even
    // though output is deterministic for identical input. When no configured
    // repo could be read it still rewrites the file, keeping the previous
    // registry's contracts and refreshing only its diagnostic fields
    // (`registryOutcome: 'preserved'`); it writes nothing when there was no
    // previous registry to carry forward (`'no-prior-registry'`).
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group name' },
        exactOnly: {
          type: 'boolean',
          description:
            'Skip the wildcard service-match stage; cross-link only on exact contract-id match. Manifest links still apply.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'trace',
    description: `Find the shortest directed path via CALLS and HAS_METHOD (class to member). Returns ordered file and line locations with matching edge types and confidence in edges[]. For single-repo no_path, furthest is the last discovered node or null. If truncated, check suggestion for maxDepth or a traversal cap because a path may still exist. Otherwise the search exhausted reachable indexed nodes under these settings.

Ambiguous names return role (from or to), ranked candidates, totalCandidates and candidatesTruncated for a partial list. Retry with from_uid or to_uid.${GROUP_HELP_SECTION}Cross-repo (experimental) uses repo="@groupName" and allows one ContractLink crossing. Hops include repo. CONTRACT_LINK marks the boundary. crossings[] reports matchType and confidence. Check notes[] for degraded results. With pdg:true, boundary segments include intra-procedural REACHING_DEF data when indexed with --pdg. Otherwise expect call-level hops and a note.

For an outgoing HTTP call, omit to, to_uid and to_file to reach the provider route and file, including anonymous handlers.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source symbol name' },
        from_uid: { type: 'string', description: 'Source symbol UID (zero-ambiguity)' },
        file: {
          type: 'string',
          description: 'Source file path hint for disambiguation (alias for from_file)',
        },
        from_file: { type: 'string', description: 'Source file path hint for disambiguation' },
        to: {
          type: 'string',
          description: 'Target symbol name.',
        },
        to_uid: { type: 'string', description: 'Target symbol UID (zero-ambiguity)' },
        to_file: { type: 'string', description: 'Target file path hint for disambiguation' },
        maxDepth: {
          type: 'number',
          description: 'Maximum path length in hops (default: 10)',
          default: 10,
          minimum: 1,
          maximum: 30,
        },
        depth: {
          type: 'number',
          description:
            'Compatibility alias for maxDepth (CLI --depth). Values must agree when both are present. Literal 0 is an omitted-value compatibility sentinel.',
          minimum: 0,
          maximum: 30,
        },
        includeTests: {
          type: 'boolean',
          description: 'Include test-file symbols in traversal (default: false)',
          default: false,
        },
        pdg: {
          type: 'boolean',
          description:
            'Cross-repo only (experimental): attach intra-procedural REACHING_DEF data-flow for boundary-adjacent segments when the repo has a --pdg layer. Default false.',
          default: false,
        },
        crossDepth: {
          type: 'number',
          description:
            'Cross-repo only: number of ContractLink boundaries to cross. Only 1 is supported today (multi-hop deferred); a direct caller that passes a higher value gets it clamped to 1 with a notes[] entry.',
          default: 1,
          minimum: 1,
          maximum: 1,
        },
        limit: {
          type: 'number',
          description:
            'Cross-repo + pdg:true only: max REACHING_DEF data-flow hops attached per boundary-adjacent segment (default 50, max 200). When a segment dataFlow is truncated, re-issue with a higher limit.',
          default: 50,
          minimum: 1,
          maximum: 200,
        },
        repo: {
          type: 'string',
          description: `Repository name or path, or "@groupName" / "@groupName/memberPath" for a cross-repo trace over a group. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: [],
    },
  },
  {
    name: 'read_file',
    description: `Read working tree source around a query, context or cypher hit. Returns checkout bytes, totalLines and slice bounds. Use exact signatures from the source. For a known symbol, prefer context({name, include_content: true}) for its span and call edges.

Ranges are 0-based and inclusive. Whole files default to ${READ_FILE_DEFAULT_MAX_LINES} lines. No branch selector. Paths must stay inside the repo, including after symlink resolution. Missing files return a not-found error in an existing checkout. Missing checkouts or retention below "full" return code "source-unavailable".`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path inside the repository. Paths that escape it are refused.',
        },
        startLine: {
          type: 'integer',
          description: 'Optional 0-indexed first line of the slice (inclusive).',
          minimum: 0,
        },
        endLine: {
          type: 'integer',
          description: 'Optional 0-indexed last line of the slice (inclusive). Requires startLine.',
          minimum: 0,
        },
        maxLines: {
          type: 'integer',
          description: `Whole-file line limit (default ${READ_FILE_DEFAULT_MAX_LINES}, 0 for unlimited). Ignored with startLine.`,
          default: READ_FILE_DEFAULT_MAX_LINES,
          minimum: 0,
        },
        repo: {
          type: 'string',
          description: `Indexed repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'grep',
    description: `Search working tree lines in indexed files with retained content, including edits since analysis. Use graph tools first (query/context/cypher), then grep for empty or ambiguous results or unindexed literals.

Defaults to case-insensitive regex. No branch selector. Hits use 1-based lines. Read with read_file({path, startLine: hit.line - 1, endLine: hit.line - 1}) or inspect a symbol with context({name}). For timedOut: true, narrow fileFilter or pattern. Code "source-unavailable" means full source is unavailable.`,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Regex pattern (max 200 chars) matched against file content lines.',
        },
        fileFilter: {
          type: 'string',
          description: 'Optional case-insensitive substring filter on file paths.',
        },
        limit: {
          type: 'number',
          description: 'Maximum hits returned (default 50, max 200).',
          default: 50,
          minimum: 1,
          maximum: 200,
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Match case (default false).',
        },
        literal: {
          type: 'boolean',
          description: 'Match a literal substring instead of a regex (default false).',
        },
        repo: {
          type: 'string',
          description: `Indexed repository name or path. ${CWD_AWARE_REPO_OMISSION}`,
        },
      },
      required: ['pattern'],
    },
  },
];

/**
 * `refresh_index` (#3524) lives outside GITNEXUS_TOOLS: it is opt-in, so it is
 * neither part of the default catalog nor of its byte budget. The local server
 * appends it only when refresh-policy.ts enables it.
 */
export const REFRESH_INDEX_TOOL: ToolDefinition = {
  name: 'refresh_index',
  description: `Rebuild a registered repository's index from its working tree, for agents that see a stale index but cannot run \`gitnexus analyze\`.

Index-only: never writes AGENTS.md, CLAUDE.md, skills, hooks, or any repository file. Incremental where possible; keeps embeddings and PDG mode. Waits for the rebuild, then returns indexedAt, lastCommit, stats, and staleness before and after; clients that send a progress token get progress notifications. One refresh per repository at a time.

WHEN TO USE: staleness.status is "behind" or "diverged". Call with dry_run:true first; repositories over the server's file limit are refused.`,
  annotations: REFRESH_TOOL_ANNOTATIONS,
  inputSchema: {
    type: 'object',
    properties: {
      dry_run: {
        type: 'boolean',
        description:
          'Report staleness, file count, embeddings, and whether a refresh would run (default: false).',
        default: false,
      },
      repo: {
        type: 'string',
        description:
          'Repository name or path. Omit only when one repo is indexed or an MCP default is configured; dry runs included.',
      },
    },
    required: [],
  },
};

/** Schema for a tool name, including opt-in tools outside the default catalog. */
export function findToolDefinition(name: string): ToolDefinition | undefined {
  return name === REFRESH_INDEX_TOOL.name
    ? REFRESH_INDEX_TOOL
    : GITNEXUS_TOOLS.find((tool) => tool.name === name);
}

/**
 * Per-repo tools that accept an optional `branch` scope (#2106). Single source
 * of truth: the schema property is injected here so it cannot drift from the
 * server-side default in `local-backend.ts` (`resolveRepo(repo, branch)`).
 * `list_repos` and the `group_*` tools are intentionally excluded — they are
 * not single-repo, single-branch operations. `read_file` and `grep` are in
 * this set so `repo` stays required with the other per-repo tools, and the
 * loop below skips `branch` for `CHECKOUT_SOURCE_TOOLS` — a pin would label
 * checkout bytes with another commit.
 */
export const CHECKOUT_SOURCE_TOOLS = new Set(['read_file', 'grep', 'rename', 'refresh_index']);

export const REPO_SCOPED_TOOLS = new Set([
  'read_file',
  'grep',
  'query',
  'cypher',
  'context',
  'detect_changes',
  'explain',
  'pdg_query',
  'check',
  'impact',
  'rename',
  'route_map',
  'tool_map',
  'shape_check',
  'api_impact',
  'trace',
  'refresh_index',
]);

for (const tool of [...GITNEXUS_TOOLS, REFRESH_INDEX_TOOL]) {
  // Advertises a closed schema; tools/call still fail-closes on the scrubbed key list.
  // The unpublished handler aliases in tool-arguments.ts stay off this schema on
  // purpose (#2175), and closing it strands no caller: every alias has an
  // advertised counterpart reaching the same handler — `query` → `search_query`
  // on query, `query` → `statement` on cypher, and `target` → `name` on group
  // context, which local-backend maps to the group target (the group name comes
  // from `repo: "@group"`, not from `name`; see test/unit/mcp/group-repo-routing).
  // A schema-validating client therefore has a valid call for every tool, and
  // advertising the aliases instead would re-break Claude Code on `query`.
  tool.inputSchema.additionalProperties = false;
  if (!REPO_SCOPED_TOOLS.has(tool.name)) continue;
  // Checkout reads follow the working tree. Do not advertise `branch`.
  if (CHECKOUT_SOURCE_TOOLS.has(tool.name)) continue;
  if (tool.inputSchema.properties.branch) continue;
  // Optional — `required` is left unchanged so omitting `branch` keeps today's
  // workspace-index behavior. Ignored in group mode (repo starts "@").
  tool.inputSchema.properties.branch = {
    type: 'string',
    description: 'Pinned branch index. Omit to follow the working tree. Ignored in group mode.',
  };
}
