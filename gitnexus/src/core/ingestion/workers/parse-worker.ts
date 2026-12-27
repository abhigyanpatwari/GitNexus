import {
  type FetchWrapperCall,
  type FetchWrapperFacts,
  type FetchWrapperReexport,
} from '../route-extractors/fetch-wrapper.js';
import type { FetchUrlBase, FetchUrlConstant } from '../route-extractors/fetch-url-base.js';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import {
  boundCallableStartPosition,
  localIdentity,
  nestedCallableQualifiedName,
  positionQualifiedCallableName,
} from './callable-id.js';
import {
  detachedMemberOwner,
  findClassNodeByQualifiedName,
  getQualifiedOwnerNameForProvider,
  memberOwnerName,
} from './member-owner.js';
import Parser from 'tree-sitter';
import { getLanguageGrammar, isLanguageAvailable } from '../../tree-sitter/parser-loader.js';
import {
  EdgeConfidence,
  buildPositionIndex,
  getLanguageFromFilename,
  SupportedLanguages,
  type NodeLabel,
  type ParameterTypeClass,
  type ParsedFile,
  type PositionIndex,
  type Range,
} from 'gitnexus-shared';
import { getLanguageForFileContent, getProvider } from '../languages/index.js';
import {
  getTreeSitterBufferSize,
  getTreeSitterContentByteLength,
  TREE_SITTER_MAX_BUFFER,
} from '../constants.js';
import {
  ARRAY_METHOD_HOC_BLOCKLIST_SET,
  DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET,
  deriveDefaultExportHocName,
  isBlockedCallbackRegistrationCall,
} from '../ts-js-hoc-utils.js';
import { parseSourceSafe } from '../../tree-sitter/safe-parse.js';
import { makeWorkerResultCloneSafe, type SkippedPath } from './clone-safety.js';
import { postResultCloneSafe } from './post-result.js';
import { mergeResult } from './result-merge.js';
import {
  encodeFileResultSection,
  type EncodedFileResult,
} from '../../../storage/file-result-codec.js';
import type { SymbolTableReader } from '../model/symbol-table.js';
import type {
  ExtractedRouterConstructorPrefix,
  ExtractedRouterInclude,
  ExtractedRouterImport,
  ExtractedRouterModuleAlias,
} from '../route-extractors/fastapi-router-bindings.js';

import {
  buildDefinitionPreScan,
  FUNCTION_NODE_TYPES,
  findAncestorBeforeBoundary,
  findSplitBodyCallableAncestor,
  SPLIT_SIGNATURE_NODE_TYPES,
  getDefinitionNodeFromCaptures,
  definitionCaptureMap,
  findEnclosingClassInfo,
  findObjectLiteralBindingInfo,
  isArrayContainedObjectLiteralMember,
  findReturnShapeOwnerInfo,
  isReturnShapeProperty,
  findMemberAssignmentOwnerInfo,
  isCjsDefaultExportAssignment,
  type EnclosingClassInfo,
  getLabelFromCaptures,
  genericFuncName,
  inferFunctionLabel,
  isSuppressedConcreteTypedefDuplicate,
  isValueDefinitionLabel,
  isQualifiableScopeLabel,
  MEMBER_OWNER_NODE_TYPES,
  qualifyByEnclosingModScope,
  qualifyRustImplTargetByModScope,
  CLASS_CONTAINER_TYPES,
  PARAMETER_LIST_NODE_TYPES,
  LOCAL_SCOPE_BODY_NODE_TYPES,
  type SyntaxNode,
} from '../utils/ast-helpers.js';
import { climbAncestors } from '../utils/ancestor-climb.js';
import { storedDefinitionRange } from './definition-range.js';
import { isOverloadableCallable, isPositionQualifiedLocalLabel } from '../utils/callable-labels.js';
import type { MixedChainStep } from '../utils/call-analysis.js';
import { buildTypeEnv } from '../type-env.js';
import type { ConstructorBinding } from '../type-env.js';
import { detectFrameworkFromAST } from '../framework-detection.js';
import { generateId } from '../../../lib/utils.js';
import { createOwnerEdgeGuard, type OwnerEdgeGuard } from './owner-edge-guard.js';
import { defaultExportNameCollides } from '../languages/typescript/cjs-export-assignment.js';
import { extractVueScript, isVueSetupTopLevel } from '../vue-sfc-extractor.js';
import {
  extractNotebookPython,
  isNotebookPath,
  mapExtractLine,
  type NotebookLineSegment,
} from '../ipynb-extractor.js';
import type { FieldInfo, FieldExtractorContext } from '../field-types.js';
import type { MethodInfo, MethodExtractorContext } from '../method-types.js';
import type { VariableExtractorContext, VariableInfo } from '../variable-types.js';
import {
  buildMethodProps,
  arityForIdFromInfo,
  typeTagForId,
  constTagForId,
  buildCollisionGroups,
  parameterShapeIdTag,
  methodInfoKey,
} from '../utils/method-props.js';
import {
  extractTemplateArguments,
  templateArgumentsIdTag,
  templateConstraintsIdTag,
} from '../utils/template-arguments.js';
import type { ExtractedRouteRequireBinding, LanguageProvider } from '../language-provider.js';
import {
  mergeCanonicalDefinitionProperties,
  runDefinitionPropertiesExtractor,
  shouldHarvestModuleConstants,
} from '../language-provider.js';
import { setTreeParseContext } from '../file-parse-context.js';
import { extractParsedFile, type ScopeCaptureSourceKind } from '../scope-extractor-bridge.js';
import {
  persistParsedFileShardSync,
  persistDurableParsedFileShardSync,
} from '../../../storage/parsedfile-store.js';
import { extractLaravelRoutes, type ExtractedRoute } from '../route-extractors/laravel.js';
import { requestLocations } from '../route-extractors/request-site.js';
import type { SharedSpringType } from '../route-extractors/spring-shared.js';
import {
  collectFunctionCfgs,
  DEFAULT_PDG_MAX_FUNCTION_LINES,
  type CfgSkipCounts,
} from '../cfg/collect.js';

import { logger } from '../../logger.js';
export type { ExtractedRoute } from '../route-extractors/laravel.js';

// ── ParsedFile store (#1983 parallel serialization) ─────────────────────────
// Read ONCE at worker init from `workerData` (immutable for the run, inherited
// by respawned workers via the pool's factory closure). When set, this worker
// writes its own ParsedFile shards to disk at each job flush instead of
// returning them over the MessageChannel — parallelizing serialization off the
// main thread. `undefined` ⇒ return ParsedFiles in the result (no-store
// fallback). `shardSeq` makes each shard name unique within this worker; global
// uniqueness for the run rests on the process-monotonic `threadId` (never reused
// across respawns) plus the per-run store clear on the main thread.
const PARSED_FILE_STORE_STORAGE_PATH: string | undefined = (
  workerData as { parsedFileStoreStoragePath?: string } | undefined
)?.parsedFileStoreStoragePath;
// Durable, content-addressed ParsedFile store dir (#2038 warm-cache coverage).
// When set AND the flush carries a chunk hash, the worker ALSO writes its
// ParsedFiles to `<durableDir>/<chunkHash>/` so a future warm parse-cache hit
// restores them without re-parsing. `undefined` ⇒ no durable write.
const DURABLE_PARSED_FILE_STORAGE_PATH: string | undefined = (
  workerData as { durableParsedFileStoragePath?: string } | undefined
)?.durableParsedFileStoragePath;
let shardSeq = 0;
const FILE_RESULTS_ENABLED =
  (workerData as { fileResults?: boolean } | undefined)?.fileResults === true;

// ── PDG/CFG opt-in (#2081 M1) ───────────────────────────────────────────────
// Read ONCE at worker init from `workerData` (the worker never sees
// PipelineOptions — config arrives via the pool factory's `workerData`, see
// KTD7 / U5). When `pdg` is set, the worker builds a per-function control-flow
// graph from the tree-sitter AST (where it lives) and serializes it onto
// `ParsedFile.cfgSideChannel`. Off ⇒ no CFG work and no field — the default for
// every run today. `pdgMaxFunctionLines` bounds per-function CFG cost
// (0/undefined ⇒ no cap; see collectFunctionCfgs).
const PDG_ENABLED: boolean = (workerData as { pdg?: boolean } | undefined)?.pdg === true;
const PDG_MAX_FUNCTION_LINES: number =
  (workerData as { pdgMaxFunctionLines?: number } | undefined)?.pdgMaxFunctionLines ??
  DEFAULT_PDG_MAX_FUNCTION_LINES;

// ── Bootstrap-stage diagnostics (#1741) ────────────────────────────────────
// When GITNEXUS_WORKER_BOOTSTRAP=1 (or --verbose sets GITNEXUS_VERBOSE), each
// worker reports its startup stage timings to stderr — which the pool tees
// and captures (worker-pool.ts captureWorkerStderr). This makes a slow or
// crashing startup diagnosable: you can see whether a worker reached
// "grammars loaded", "ready sent", or never emitted a line at all (=> it
// crashed in a native binding load before this code ran). The pool then
// attaches whatever stderr it captured to its readiness-failure message,
// so the operator sees the real cause instead of "did not report ready".
const BOOTSTRAP_LOG =
  process.env.GITNEXUS_WORKER_BOOTSTRAP === '1' || process.env.GITNEXUS_VERBOSE === '1';
const bootstrapStart = performance.now();
const bootstrapLog = (stage: string): void => {
  if (!BOOTSTRAP_LOG) return;
  const ms = Math.round(performance.now() - bootstrapStart);
  process.stderr.write(`[parse-worker bootstrap] thread=${threadId} ${stage} (+${ms}ms)\n`);
};
// First line we can emit: every static import above (tree-sitter native
// bindings, language grammars, helper modules) has already resolved by the
// time this module-body statement runs.
bootstrapLog('imports + grammars loaded');
// ============================================================================
// Types for serializable results
// ============================================================================

interface ParsedNode {
  id: string;
  label: string;
  properties: {
    name: string;
    filePath: string;
    startLine: number;
    endLine: number;
    language: SupportedLanguages;
    isExported: boolean;
    astFrameworkMultiplier?: number;
    astFrameworkReason?: string;
    description?: string;
    // Method/field metadata — extensible via buildMethodProps spread
    [key: string]: unknown;
  };
}

interface ParsedRelationship {
  /** File that emitted this fact; distinct files may share either endpoint id. */
  originFilePath?: string;
  id: string;
  sourceId: string;
  targetId: string;
  type: 'DEFINES' | 'DECLARES' | 'HAS_METHOD' | 'HAS_PROPERTY';
  confidence: number;
  reason: string;
}

interface ParsedSymbol {
  filePath: string;
  name: string;
  nodeId: string;
  type: NodeLabel;
  qualifiedName?: string;
  parameterCount?: number;
  requiredParameterCount?: number;
  parameterTypes?: string[];
  parameterTypeClasses?: ParameterTypeClass[];
  returnType?: string;
  declaredType?: string;
  templateArguments?: string[];
  ownerId?: string;
  visibility?: string;
  isStatic?: boolean;
  isReadonly?: boolean;
  isAbstract?: boolean;
  isFinal?: boolean;
  isDeleted?: boolean;
  annotations?: string[];
}

export interface ExtractedCall {
  filePath: string;
  calledName: string;
  /** generateId of enclosing function, or generateId('File', filePath) for top-level */
  sourceId: string;
  /** From call AST; omitted for some seeds (e.g. Java `::`) so arity filter is skipped */
  argCount?: number;
  /** Discriminates free function calls from member/constructor calls */
  callForm?: 'free' | 'member' | 'constructor';
  /** Simple identifier of the receiver for member calls (e.g., 'user' in user.save()) */
  receiverName?: string;
  /** Resolved type name of the receiver (e.g., 'User' for user.save() when user: User) */
  receiverTypeName?: string;
  /**
   * Unified mixed chain when the receiver is a chain of field accesses and/or method calls.
   * Steps are ordered base-first (innermost to outermost). Examples:
   *   `svc.getUser().save()`        → chain=[{kind:'call',name:'getUser'}], receiverName='svc'
   *   `user.address.save()`         → chain=[{kind:'field',name:'address'}], receiverName='user'
   *   `svc.getUser().address.save()` → chain=[{kind:'call',name:'getUser'},{kind:'field',name:'address'}]
   * Length is capped at MAX_CHAIN_DEPTH. Deliberately NOT restating the number
   * here: this comment previously hardcoded `(3)` and would have drifted the
   * moment the cap moved, which is exactly the kind of stale doc that reads as
   * authoritative.
   */
  receiverMixedChain?: MixedChainStep[];
  argTypes?: (string | undefined)[];
}

export interface ExtractedAssignment {
  filePath: string;
  /** generateId of enclosing function, or generateId('File', filePath) for top-level */
  sourceId: string;
  /** Receiver text (e.g., 'user' from user.address = value) */
  receiverText: string;
  /** Property name being written (e.g., 'address') */
  propertyName: string;
  /** Resolved type name of the receiver if available from TypeEnv */
  receiverTypeName?: string;
  /** 1-indexed line number of the assignment site (used for per-site dedup) */
  line?: number;
}

export interface FetchMountEvidence {
  hasOmittedBase?: true;
  /** Concrete request path for a literal base, or null when it cannot identify a mounted path. */
  mountedFetchURL?: string | null;
  httpMethod?: string;
}

/** Every fact the HTTP extraction hooks write onto a request site, and nothing else. */
export interface FetchHttpFacts extends FetchMountEvidence {
  /**
   * What the leading `${name}` of a template URL names, when it may hold a
   * path. The routes phase reads the URL under that path as well as written,
   * where the leading `${…}` is an origin.
   */
  urlBase?: FetchUrlBase;
}

/** The fields of `FetchHttpFacts`: a field added to the interface fails to compile until listed. */
const HTTP_FACT_KEYS: Record<keyof FetchHttpFacts, true> = {
  hasOmittedBase: true,
  mountedFetchURL: true,
  httpMethod: true,
  urlBase: true,
};
const HTTP_FACT_FIELDS = Object.keys(HTTP_FACT_KEYS) as (keyof FetchHttpFacts)[];

/** The HTTP facts of one request site, as the hooks returned them: defined fields only. */
function httpFactsOf(...sources: (FetchHttpFacts | undefined)[]): FetchHttpFacts {
  const facts: Record<string, unknown> = {};
  for (const source of sources)
    for (const field of HTTP_FACT_FIELDS)
      if (source?.[field] !== undefined) facts[field] = source[field];
  return facts as FetchHttpFacts;
}

/** Remove every HTTP fact from a request site, which stays recorded as written. */
function withdrawHttpFacts(call: FetchHttpFacts): void {
  for (const field of HTTP_FACT_FIELDS) delete call[field];
}

export interface ExtractedFetchCall extends FetchHttpFacts {
  /** Zero-based line of a callback's enclosing application method. */
  ownerLine?: number;
  filePath: string;
  fetchURL: string;
  lineNumber: number;
  /**
   * generateId of the callable whose body holds the call, from the AST;
   * null for a confirmed top-level call, absent when attribution is unknown
   * (text scans or callable forms the identity walk cannot name) (#3644).
   */
  enclosingId?: string | null;
  /**
   * Set by the routes phase on the readings of one request, the URL as written
   * and the URL under its base path: a number no other request of the run
   * has. `fetches:` counts a site once per route its readings link, so two
   * readings that link one route are one request.
   */
  site?: number;
  /**
   * Set by the routes phase on the reading under a base path:
   * `<name>=<path>`, the name the URL opens with and the path it holds. The
   * edge that reading links carries it, so a reader of the edge can find the
   * request in the client file.
   */
  underBase?: string;
  /** 1-based line and 0-based column of the captured request, for group attribution. */
  requestSite?: string;
}

/** A call that renders a view by name, e.g. Laravel `view('posts.show')`. */
export interface ExtractedViewRenderCall {
  filePath: string;
  viewName: string;
  lineNumber: number;
  /** As for {@link ExtractedFetchCall.enclosingId}. */
  enclosingId?: string | null;
  /** Language of the calling file; only its own functions can shadow the helper. */
  language: SupportedLanguages;
  /** As for `ViewRenderSite.shadowedBy` in language-provider.ts. */
  shadowedBy?: string[];
}

export interface FetchWrapperDef extends FetchWrapperFacts {
  filePath: string;
  functionName: string;
}

/** See {@link ExtractedDecoratorRoute.handlerReceiver}. */
export interface RouteHandlerReceiver {
  kind: 'type' | 'constructor' | 'module';
  name?: string;
  qualifier?: string;
}

export interface ExtractedDecoratorRoute {
  filePath: string;
  routePath: string;
  httpMethod: string;
  decoratorName: string;
  lineNumber: number;
  /** File-local declaration offsets for retaining independent routes after a failed rescan. */
  ownerStart?: number;
  methodStart?: number;
  /**
   * Decorator receiver identifier (e.g. `router` for `@router.get(...)`,
   * `app` for `@app.get(...)`). Used by parse-impl to decide which routes
   * participate in `include_router(prefix=...)` joining.
   */
  decoratorReceiver?: string;
  /**
   * Raw text of a non-literal decorator path argument (`#2391`), e.g.
   * `API_V1_WIDGETS_GET` or `API_V1 + "/widgets"`. Present only when the
   * decorator's first argument was NOT a string literal, in which case
   * `routePath` is empty and parse-impl resolves the constant cross-file (or
   * drops the route on failure). Absent for ordinary string-literal routes.
   */
  routePathExpr?: string;
  /**
   * Parsed operand list for {@link routePathExpr} — an identifier reference or a
   * `+`-concatenation, in the {@link Operand} shape the constant resolver folds.
   * `undefined` when the expression was not a foldable string form (e.g. an
   * attribute access), in which case the route is dropped at resolution.
   */
  routePathOperands?: Operand[];
  /** An empty path can be unresolved or explicitly attributed to its file. */
  emptyPathTarget?: 'unresolved' | 'file';
  /**
   * FastAPI `app.include_router(prefix='/x')` prefix that applies to
   * this route. Filled by parse-impl after cross-file aggregation; the
   * routes phase joins it via `normalizeExtractedRoutePath`. `null` /
   * absent ⇒ no prefix applies.
   */
  prefix?: string | null;
  /**
   * The value `prefix` had before a mount declared in another file was joined
   * to it: a NestJS controller prefix before `app.setGlobalPrefix()`. Present
   * only on a route such a mount moved. The route is served under `prefix`;
   * this one records the URL a client reaches it by when its base URL already
   * holds the mount, so the routes phase can keep matching those clients.
   */
  unmountedPrefix?: string | null;
  /**
   * Name of the handler the route decorator sits on (the decorated
   * method/function — e.g. `create` for `@PostMapping("/orders") Order create()`).
   * Captured at extraction where the decorated definition node is in hand, so
   * the routes phase can resolve it to a symbol in the declaring file. It looks
   * up `(handlerFilePath ?? filePath, handlerName)` and uses `handlerRange`
   * to distinguish declarations that share a name.
   * Absent when the extractor could not identify the decorated definition;
   * resolution then falls back (the Route node simply carries no handlerSymbolId).
   */
  handlerName?: string;
  /**
   * File that declares {@link handlerName}, when it is not the route's own
   * file: a NestJS controller serves, under its own prefix, the handlers of a
   * base class another file declares. The route stays in `filePath`, the file
   * that mounts it; only the name lookup moves. Absent ⇒ `filePath`.
   */
  handlerFilePath?: string;
  /**
   * Source range of the declaration of {@link handlerName}, in the file that
   * declares it. Set when the extractor has singled that declaration out: a
   * file may hold two methods of that name, on two classes or on one line,
   * and the controller inherits only one of them. Absent ⇒ the name resolves
   * only when the file declares it once.
   */
  handlerRange?: Range;
  /**
   * Static hint for what the receiver of a qualified {@link handlerName}
   * (`h.Method`, `pkg.Func`) is, read from the registering file's own syntax.
   * The worker sees one file, so it records only what that file says:
   *   - `type` — the receiver was declared or built as `name` (`h := &T{}`,
   *     `var h *T`, a `h *pkg.T` parameter);
   *   - `constructor` — the receiver was returned by the function `name`
   *     (`h := NewT(...)`), whose declared result type names the owner;
   *   - `module` — the receiver is the import `qualifier` (`pkg.Func`).
   * `qualifier` is the import local name the type or constructor was reached
   * through, when there is one. Only the route file's provider reads this, via
   * `LanguageProvider.resolveRouteHandler`; absent when nothing was inferred.
   */
  handlerReceiver?: RouteHandlerReceiver;
  /**
   * The handler slot held a call `callee(inner, …)` instead of a designator.
   * `callee` is the call's designator as written (`common.Wrapper`); the inner
   * argument's designator and receiver hint travel alongside. A provider uses
   * it only when the user configured `callee` as a handler wrapper; otherwise
   * the route keeps no handler, as before.
   */
  handlerWrapper?: {
    callee: string;
    handlerName: string;
    handlerReceiver?: RouteHandlerReceiver;
  };
  /**
   * Provenance for the `HANDLES_ROUTE` edge, overriding the default
   * `decorator-<decoratorName>`. Present when the route was extracted from a
   * shape that is not a decorator at all — today, JS/TS dispatch guards
   * (`route-extractors/dispatch-guard.ts`), where the route is INFERRED from a
   * path comparison rather than DECLARED by an annotation. That distinction is
   * the only thing that differs downstream, so it travels as a field instead of
   * as a parallel extraction channel.
   */
  source?: string;
}

/**
 * One Python file's module-level string constants (#2391), used by parse-impl to
 * resolve non-literal decorator route paths cross-file. `constants` is the
 * `Map`-based {@link ModuleConstants} shape — it survives the worker
 * `postMessage` boundary (structured clone) and the parse cache
 * (`mapReplacer`/`mapReviver`) without conversion.
 */
export interface ExtractedModuleConstants {
  filePath: string;
  constants: ModuleConstants;
}

export interface ExtractedToolDef {
  filePath: string;
  toolName: string;
  description: string;
  lineNumber: number;
  handlerNodeId?: string;
  /** Unresolved registrations must not inherit unrelated same-file flows. */
  allowFileFallback?: false;
}

export interface ExtractedORMQuery {
  filePath: string;
  orm: 'prisma' | 'supabase' | 'eloquent';
  /** Display name (table string for Eloquent). */
  model: string;
  method: string;
  lineNumber: number;
  /**
   * When set, the ORM phase keys graph targets on this identity instead of
   * `model` alone (legacy rows omit it). Eloquent uses per-application table identity.
   */
  ormTargetKey?: string;
}

export interface ExtractedOrmClassRecord {
  filePath: string;
  /** Lowercase dotted FQCN scalar. */
  qualifiedClassName: string;
  /** Class basename spelling preserved for Laravel table convention. */
  shortClassName: string;
  extendsFqn: string | null;
  tableEvidence: 'absent' | 'null_literal' | 'literal' | 'unknown' | 'invalid';
  tableLiteral: string | null;
  connectionEvidence: 'absent' | 'null_literal' | 'literal' | 'unknown' | 'invalid';
  connectionLiteral: string | null;
  lineNumber: number;
  /** Declared `getTable` / static query methods on this class (blocks static edges). */
  methodOverrides?: readonly string[];
  /** True when extracted from a PHP `trait_declaration` rather than a class. */
  isTrait?: boolean;
  /** Direct `use TraitName;` FQCNs declared in the class or trait body. */
  useTraitFqns?: readonly string[];
}

export interface ExtractedOrmQuerySite {
  filePath: string;
  lineNumber: number;
  kind: 'model-static' | 'facade-table';
  /** Resolved lowercase dotted FQCN at extraction time. */
  resolvedCalleeFqn: string;
  method: string;
  tableLiteral?: string;
}

/** Per-file ORM evidence from a provider hook (optional; cache-compatible). */
export interface ExtractedOrmFileFacts {
  filePath: string;
  classRecords: ExtractedOrmClassRecord[];
  querySites: ExtractedOrmQuerySite[];
}

/** Constructor bindings keyed by filePath for cross-file type resolution */
export interface FileConstructorBindings {
  filePath: string;
  bindings: ConstructorBinding[];
}

/** All-scope type bindings from TypeEnv — includes function-local scopes.
 *  Used by BindingAccumulator for cross-file type propagation (Phase 9+).
 *
 *  Carries only file-scope entries (`scope = ''`). Serializing function-scope
 *  bindings over IPC cost ~4.9 MB with zero downstream consumers.
 *  `parse-worker.ts` now iterates only `typeEnv.fileScope()` and the
 *  sequential path's `type-env.ts::flush()` is also narrowed to file
 *  scope — see the `BindingAccumulator` class JSDoc for the unified
 *  narrowing contract across both execution paths.
 *
 *  **Phase 9 reversion checklist** (when a downstream consumer of
 *  function-scope bindings lands):
 *    1. Change the loop in `runParseJob` below from `typeEnv.fileScope()`
 *       back to `typeEnv.allScopes()`.
 *    2. Emit three-element tuples `[scope, varName, typeName]`.
 *    3. Widen the `bindings` field on this interface back to
 *       `[string, string, string][]`.
 *    4. Update the pipeline adapter in `pipeline.ts` to unpack three
 *       elements and populate `BindingEntry.scope` from the first tuple
 *       element instead of hardcoding `''`.
 *    5. Also revert `type-env.ts::flush()` to iterate `env` instead of
 *       just `FILE_SCOPE` if the sequential path needs function-scope data too.
 *    6. Consider renaming this interface back to `FileAllScopeBindings`
 *       along with widening. */
export interface FileScopeBindings {
  filePath: string;
  /** [varName, typeName] pairs from the file scope only. */
  bindings: [string, string][];
}

export type FileWorkerResult =
  | { key: string; path: string; encoded: EncodedFileResult }
  | { key: string; path: string; raw: ParseWorkerResult };

export interface ParseWorkerResult {
  /** File-local output, delivered only when the batched job reaches flush. */
  fileResults?: FileWorkerResult[];
  nodes: ParsedNode[];
  relationships: ParsedRelationship[];
  symbols: ParsedSymbol[];
  /** Legacy wire fields; scope resolution consumes references from parsedFiles. */
  calls: ExtractedCall[];
  assignments: ExtractedAssignment[];
  routes: ExtractedRoute[];
  fetchCalls: ExtractedFetchCall[];
  fetchWrapperDefs: FetchWrapperDef[];
  /** URL-bearing candidates, kept separate from confirmed outward-call sinks. */
  fetchWrapperCalls?: FetchWrapperCall[];
  fetchWrapperReexports?: FetchWrapperReexport[];
  /** Exported URL bases that carry a path, for the calls that import one. */
  fetchUrlConstants?: FetchUrlConstant[];
  decoratorRoutes: ExtractedDecoratorRoute[];
  /** JSON-safe per-file provider facts; relationships are resolved on every run. */
  routeFacts?: { filePath: string; facts: unknown; routePosition: number }[];
  routerIncludes: ExtractedRouterInclude[];
  routerImports: ExtractedRouterImport[];
  routerConstructorPrefixes?: ExtractedRouterConstructorPrefix[];
  /**
   * Optional. Project-wide `SharedSpringType` view of route-defining
   * class/interface declarations, produced by the provider's
   * `extractRouteInheritanceTypes` hook (Java/Spring). parse-impl aggregates
   * these and runs a cross-file pass that resolves interface-inherited routes
   * into additional `decoratorRoutes` (#2288). Optional for cache backward
   * compatibility; consumers must guard with `?? []`.
   */
  springTypes?: SharedSpringType[];
  /**
   * Optional. `from <pkg> import <module>` records from Python files
   * where `<module>` is later used as a Shape-A include receiver
   * (`<host>.include_router(<module>.router, prefix='/x')`). parse-impl
   * uses these to promote Shape-A short-key entries to long keys, so
   * same-named modules in different packages don't share prefixes.
   * Optional for cache backward compatibility (older cache entries
   * predate the field; consumers must guard with `if (… ?? [])`).
   */
  routerModuleAliases?: ExtractedRouterModuleAlias[];
  /**
   * Bootstrap router-group require bindings for cross-file prefix propagation
   * (e.g. Lumen `$app->router->group(..., require ...)`). Optional for parse-cache
   * backward compatibility.
   */
  routeRequireBindings?: ExtractedRouteRequireBinding[];
  /**
   * Per-file Python module-level string constants (#2391). parse-impl aggregates
   * these into a repo-wide, file-path-keyed map and resolves each decorator
   * route's non-literal path expression against it. Optional for cache backward
   * compatibility (older entries predate the field; consumers guard with `?? []`).
   */
  moduleConstants?: ExtractedModuleConstants[];
  toolDefs: ExtractedToolDef[];
  /** View-render call sites (optional for cache backward compatibility). */
  viewRenderCalls?: ExtractedViewRenderCall[];
  ormQueries: ExtractedORMQuery[];
  /** Unresolved ORM facts for provider resolve (optional for parse-cache). */
  ormFileFacts?: ExtractedOrmFileFacts[];
  constructorBindings: FileConstructorBindings[];
  /** All-scope type bindings from TypeEnv for BindingAccumulator (includes function-local). */
  fileScopeBindings: FileScopeBindings[];
  /**
   * Per-file `ParsedFile` artifacts from the new scope-based resolution
   * pipeline (RFC #909 Ring 2). Empty unless the file's provider implements
   * `emitScopeCaptures` — default for every language today, so this is
   * additive and leaves the legacy DAG untouched. Consumed by #921's
   * finalize-orchestrator.
   */
  parsedFiles: ParsedFile[];
  /**
   * Repo-relative paths whose scope-capture/extraction step threw. Optional for
   * parse-cache compatibility; unlike transient worker telemetry this must be
   * replayed on a cache hit so the persisted index cannot claim completeness.
   */
  scopeExtractionFailures?: string[];
  skippedLanguages: Record<string, number>;
  /**
   * Files whose parse output carried a value the structured-clone algorithm
   * couldn't serialize across the worker boundary (#2112). The clone-safety
   * net stripped or dropped the offending value so the result could be
   * delivered; these paths are surfaced to the operator so the (rare) data
   * loss is visible. Optional for cache backward compatibility — older cache
   * entries predate the field; consumers must guard with `?? []`.
   */
  skippedPaths?: SkippedPath[];
  /**
   * Per-language CFG-bearing functions skipped during the worker walk, bucketed
   * by reason (#2195): too-many-lines, too-deeply-nested (the proactive
   * depth-guard bail), or build-error. Survives the parse cache (a small number
   * map, kept by `...result` in slimParseWorkerResultsForCache) and is merged +
   * logged per-language in `dispatchChunkParse` (alongside `skippedLanguages`),
   * so a CFG coverage gap is visible. Like that sibling telemetry the warn is
   * emitted for freshly-parsed chunks, not re-emitted on a warm cache hit.
   * Optional for cache backward-compatibility — older shards predate it.
   */
  cfgSkipped?: Record<string, CfgSkipCounts>;
  fileCount: number;
}

export interface ParseWorkerInput<Content extends string | Uint8Array = string> {
  path: string;
  content: Content;
  cacheKey?: string;
  parseContext?: string;
}

type WorkerIncomingMessage =
  | { type: 'sub-batch'; files: ParseWorkerInput<string | Uint8Array>[] }
  | { type: 'flush'; chunkHash?: string };

// ============================================================================
// Worker-local parser
// ============================================================================

const parser = new Parser();

// The shared loader caches each grammar in this worker and selects TSX by file path.
const setLanguage = (language: SupportedLanguages, filePath: string): void => {
  parser.setLanguage(getLanguageGrammar(language, filePath));
};

// ============================================================================
// Per-file O(1) memoization — avoids repeated parent-chain walks per symbol.
// Three bare Maps cleared at file boundaries. Map.get() returns undefined for
// missing keys, so `cached !== undefined` distinguishes "not computed" from
// a stored null (enclosing class/function not found = top-level).
// ============================================================================

const classIdCache = new Map<SyntaxNode, EnclosingClassInfo | null>();
const exportCache = new Map<SyntaxNode, boolean>();

const clearCaches = (): void => {
  classIdCache.clear();
  exportCache.clear();
  fieldInfoCache.clear();
  methodInfoCache.clear();
};

// ============================================================================
// FieldExtractor cache — extract field metadata once per class, reuse for each property.
// Keyed by class node startIndex (unique per AST node within a file).
// ============================================================================

const fieldInfoCache = new Map<number, Map<string, FieldInfo[]>>();

/**
 * Walk up from a definition node to find the nearest enclosing class/struct/interface
 * AST node. Returns the SyntaxNode itself (not an ID) for passing to FieldExtractor.
 */
function findEnclosingClassNode(node: SyntaxNode): SyntaxNode | null {
  let current = node.parent;
  while (current) {
    if (CLASS_CONTAINER_TYPES.has(current.type)) {
      // Return singleton_class directly so the method extractor sees it as
      // the owner node and correctly marks methods as static. Name resolution
      // for qualified names is handled separately by findEnclosingClassInfo.
      return current;
    }
    current = current.parent;
  }
  return null;
}

/**
 * `findEnclosingClassNode`, extended with the provider's file-level owner:
 * when no container encloses `node` but the language says the FILE itself is
 * a type (`resolveFileTypeOwner`, e.g. a Zig file-struct), the tree root is
 * the owner node the method/field extractors should read members from. Same
 * root, same name as `findEnclosingClassInfo`'s root branch, so member ids and
 * owner ids agree. Failing both, the provider's `resolveMemberOwnerNode` gets
 * the last word (languages whose members belong to a call/assignment rather
 * than an enclosing container node, e.g. a class built by a constructor call).
 */
function findEnclosingClassNodeOrFileOwner(
  node: SyntaxNode,
  provider: LanguageProvider,
  filePath: string,
): SyntaxNode | null {
  const container = findEnclosingClassNode(node);
  if (container !== null) return container;
  if (provider.resolveFileTypeOwner !== undefined) {
    let root: SyntaxNode = node;
    while (root.parent) root = root.parent;
    if (provider.resolveFileTypeOwner(root, filePath) !== null) return root;
  }
  return provider.resolveMemberOwnerNode?.(node) ?? null;
}

/**
 * Minimal no-op SymbolTable stub for FieldExtractorContext in the worker.
 * Field extraction only uses symbolTable.lookupExactAll for optional type
 * resolution — returning [] causes the extractor to use the raw type
 * string, which is fine for us. Every other method is a no-op so the
 * stub remains safe if a future FieldExtractor consults it through the
 * full {@link SymbolTableReader} surface.
 */
const NOOP_SYMBOL_TABLE: SymbolTableReader = {
  lookupExact: () => undefined,
  lookupExactFull: () => undefined,
  lookupExactAll: () => [],
  lookupExactUniqueCaseInsensitive: () => undefined,
  lookupCallableByName: () => [],
  getFiles: () => [][Symbol.iterator](),
  getStats: () => ({ fileCount: 0 }),
};

/**
 * Get (or extract and cache) field info for a class node.
 * Returns a name→declarations map, or undefined if the provider has no field extractor
 * or the class yielded no fields.
 */
function getFieldInfo(
  classNode: SyntaxNode,
  provider: LanguageProvider,
  context: FieldExtractorContext,
): Map<string, FieldInfo[]> | undefined {
  if (!provider.fieldExtractor) return undefined;

  const cacheKey = classNode.startIndex;
  let cached = fieldInfoCache.get(cacheKey);
  if (cached) return cached;

  const result = provider.fieldExtractor.extract(classNode, context);
  if (!result?.fields?.length) return undefined;

  cached = new Map<string, FieldInfo[]>();
  for (const field of result.fields) {
    const declarations = cached.get(field.name);
    if (declarations !== undefined) declarations.push(field);
    else cached.set(field.name, [field]);
  }
  for (const declarations of cached.values()) {
    if (declarations.length > 1) {
      declarations.sort((a, b) => a.line - b.line || (a.column ?? -1) - (b.column ?? -1));
    }
  }
  fieldInfoCache.set(cacheKey, cached);
  return cached;
}

function fieldInfoLowerBound(
  declarations: readonly FieldInfo[],
  line: number,
  column: number,
): number {
  let lo = 0;
  let hi = declarations.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const field = declarations[mid]!;
    if (field.line < line || (field.line === line && (field.column ?? -1) < column)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function selectFieldInfo(
  declarations: readonly FieldInfo[] | undefined,
  line: number,
  column?: number,
): FieldInfo | undefined {
  if (declarations === undefined || declarations.length === 0) return undefined;
  if (declarations.length === 1) return declarations[0];
  const start = fieldInfoLowerBound(declarations, line, -1);
  const end = fieldInfoLowerBound(declarations, line + 1, -1);
  if (end - start === 1) return declarations[start];
  if (column === undefined) return undefined;
  const index = fieldInfoLowerBound(declarations, line, column);
  return index < end && declarations[index]?.column === column ? declarations[index] : undefined;
}

// ============================================================================
// MethodExtractor cache — extract method metadata once per class, reuse for each method.
// Keyed by class node startIndex (unique per AST node within a file).
// ============================================================================

const methodInfoCache = new Map<number, Map<string, MethodInfo>>();
const methodCollisionGroups = new WeakMap<Map<string, MethodInfo>, Map<string, MethodInfo[]>>();

/** Method maps are complete before publication and immutable for this file.
 * Reuse their overload groups in both definition and enclosing-callable IDs.
 * Weak ownership releases the groups with the per-file method cache.
 */
function getMethodCollisionGroups(methods: Map<string, MethodInfo>): Map<string, MethodInfo[]> {
  let groups = methodCollisionGroups.get(methods);
  if (!groups) {
    groups = buildCollisionGroups(methods);
    methodCollisionGroups.set(methods, groups);
  }
  return groups;
}

/**
 * Get (or extract and cache) method info for a class node.
 * Returns a "name:line:column" → MethodInfo map, or undefined if the provider has no method
 * extractor or the class yielded no methods.
 * Keyed by name:line:column (not name, and not name:line) to support overloaded methods in
 * Java/Kotlin AND to keep a callable SYNTHESIZED at another node's position from evicting the
 * source-written one that starts on the same line (#2936). Every lookup site MUST pass the
 * column of the SAME node it takes the line from — see `methodInfoKey`.
 */
function getMethodInfo(
  classNode: SyntaxNode,
  provider: LanguageProvider,
  context: MethodExtractorContext,
): Map<string, MethodInfo> | undefined {
  if (!provider.methodExtractor) return undefined;

  const cacheKey = classNode.startIndex;
  let cached = methodInfoCache.get(cacheKey);
  if (cached) return cached;

  const result = provider.methodExtractor.extract(classNode, context);
  if (!result?.methods?.length) return undefined;

  cached = new Map<string, MethodInfo>();
  for (const method of result.methods) {
    cached.set(methodInfoKey(method.name, method.line, method.column), method);
  }
  methodInfoCache.set(cacheKey, cached);
  return cached;
}

// ============================================================================
// Enclosing function detection (for call extraction) — cached
// ============================================================================

/**
 * Qualified-name prefix naming the enclosing CALLABLE chain of `node`, or
 * `undefined` when nothing callable encloses it (#2699).
 *
 * Graph node ids are file-scoped, so before this a function-local callable and
 * a file-level one with the same name collapsed onto a single node: a
 * top-level `save()` and `run() { const save = … }` both keyed
 * `Function:<file>:save`, and `run`'s call to its OWN local was attributed to
 * the top-level function — a wrong edge, not a missing one, so `impact` on
 * `save` reported a caller that never calls it. Qualifying the local as
 * `run.save` separates them, mirroring how class members already qualify as
 * `Class.member` (and SCIP's document-scoped `local <id>` keyspace).
 *
 * **This pair is the lockstep guarantee.** The definition phase and the
 * caller-attribution phase (`findEnclosingFunctionId`) each build ids
 * independently, and an id they compute differently is not a test failure —
 * it is a caller silently attaching to a node that does not exist, and the
 * edge vanishing. Both phases therefore derive the nesting prefix from THIS
 * function and nothing else. Keep it that way: any per-phase variation here
 * fails silently.
 *
 * Only a callable that is genuinely nested inside another callable gains a
 * prefix. Top-level functions and ordinary class methods hit the `null` branch
 * and keep their existing ids byte-for-byte, which is what bounds the id churn
 * this change forces.
 *
 * `localIdentity` completes it, and both it and the shared
 * `nestedCallableQualifiedName` rule now live in `./callable-id.ts`: this
 * module posts a `ready` message to `parentPort` at import, so a unit test
 * cannot value-import it, and a rule three phases must agree on has to be
 * testable rather than merely commented (#2714).
 */

/**
 * Boundary for the enclosing-callable walk (#2699).
 *
 * `CLASS_CONTAINER_TYPES` lists class DECLARATIONS only. A class can also own
 * members without any declaration node — Java anonymous classes
 * (`object_creation_expression > class_body`), enum-constant bodies, and
 * interface/annotation bodies — and those owners must still stop the walk, or a
 * member of one gets re-keyed as a function-local of the surrounding method.
 *
 * (The dead `NO_QUALIFIED_NAME` sentinel that used to sit below this — which also
 * contained a literal NUL byte — was removed; the cache is two-state: absent =
 * not yet computed, any string = computed.)
 */
const CALLABLE_PREFIX_BOUNDARY_TYPES: ReadonlySet<string> = new Set<string>([
  ...CLASS_CONTAINER_TYPES,
  // Class bodies (Java, JS/TS, Kotlin) — the owner when the declaration is
  // anonymous or the grammar nests members under a body node.
  'class_body',
  'interface_body',
  'annotation_type_body',
  'enum_body',
  'enum_body_declarations',
  'enum_constant',
  // Anonymous-class construction sites.
  'object_creation_expression', // Java: new Runnable() { ... }
  'object_literal', // Kotlin: object : Runnable { ... }
  'anonymous_object_creation_expression', // C#
]);

/**
 * Object-literal callables use the binding owner in their identity so spelling
 * a member as a property or shorthand method cannot change its graph semantics.
 */
const shouldObjectOwnerQualifyCallable = (label: NodeLabel): boolean =>
  label === 'Function' || label === 'Method';

const enclosingCallablePrefix = (
  node: SyntaxNode,
  filePath: string,
  provider: LanguageProvider,
): string | undefined => {
  // Boundary on class-likes: a method's owner is its CLASS, not whatever
  // function that class happens to sit inside. `CLASS_CONTAINER_TYPES` alone is
  // NOT enough for that — it lists only DECLARATION nodes, and an anonymous or
  // body-form class has none. A Java anonymous class is
  // `object_creation_expression > class_body > method_declaration` with no
  // `class_declaration` anywhere, so the walk sailed straight through it to the
  // enclosing method and re-keyed `Worker$1.run` as `Worker.makeHandler.run@7:12`,
  // destroying the javac-compatible JLS identity of #2550/#2555/#2562 (4 existing
  // Java tests). Adding the body/anonymous forms restores the boundary.
  //
  // Over-inclusion here is the SAFE direction: an extra boundary only suppresses
  // the nesting prefix, which falls back to the pre-#2699 class qualification.
  const fnNode =
    findAncestorBeforeBoundary(node, LOCAL_SCOPE_BODY_NODE_TYPES, CALLABLE_PREFIX_BOUNDARY_TYPES) ??
    // Signature/body-split grammars: the enclosing callable is a SIBLING of the
    // body, not an ancestor, so the walk above returns null for every local
    // inside it. Dart is the case in hand (`function_signature` +
    // `function_body` as siblings) — without this a Dart closure gets no
    // prefix, so two same-named closures in one file collapse onto ONE node and
    // the graph asserts a CALLS edge that does not exist in the source (#2699).
    //
    // SPLIT_SIGNATURE_NODE_TYPES, NOT FUNCTION_NODE_TYPES: only a callable that
    // cannot hold its own body can be an enclosing callable of a SIBLING. Using
    // the wider set mis-qualified a file-level PHP `$handler = function …` as
    // `target.$handler` by grabbing the preceding `function target() {…}`.
    findSplitBodyCallableAncestor(node, SPLIT_SIGNATURE_NODE_TYPES, CALLABLE_PREFIX_BOUNDARY_TYPES);
  if (fnNode === null) return undefined;
  return callableOwnQualifiedName(fnNode, filePath, provider);
};

/**
 * A callable node's own qualified name, including its enclosing-callable chain.
 * Mutually recursive with `enclosingCallablePrefix`; recursion depth is source
 * nesting depth and every level is memoized, so a file costs O(callables).
 *
 * An ANONYMOUS callable still gets a name — its own source position
 * (`fn@12:9`). ECMAScript creates an environment record for EVERY function
 * whether or not it has a name, so the `save` in
 * `outer() { (function () { const save = … })() }` is a genuinely distinct
 * binding from a file-level `save`. Name-only qualification cannot express
 * that; position can. It is unique by construction (two functions cannot start
 * at the same offset) and deterministic across reparses of the same source.
 * Same reasoning as clang's USR for a function-local (`name@offset`) and
 * Kythe's C++ indexer: a local is not addressable from outside its document,
 * so its identity only has to be unique within it, and source position is the
 * cheapest thing that is. NOT SCIP — SCIP's `local <id>` is a per-document
 * counter and the spec is explicit that locals do not encode the name, so it
 * is prior art for the document-scoped keyspace but not for this key shape.
 */
const callableOwnQualifiedName = (
  fnNode: SyntaxNode,
  filePath: string,
  provider: LanguageProvider,
): string => {
  const cached = callableQualifiedNameCache.get(fnNode);
  if (cached !== undefined) return cached;

  const efnResult = provider.methodExtractor?.extractFunctionName?.(fnNode, filePath);
  // An anonymous callable has no name of its own, so it IS its position: the
  // `ownName === null` branch below carries the position INSTEAD of a name,
  // never in addition to one, so the two spellings cannot stack.
  const ownName =
    efnResult?.identityName !== undefined
      ? efnResult.identityName
      : (efnResult?.funcName ?? genericFuncName(fnNode) ?? null);
  let finalLabel = efnResult?.label ?? inferFunctionLabel(fnNode.type);
  if (provider.labelOverride) {
    const override = provider.labelOverride(fnNode, finalLabel);
    if (override !== null) finalLabel = override;
  }

  const prefix = enclosingCallablePrefix(fnNode, filePath, provider);
  const classInfo =
    prefix === undefined ? cachedFindEnclosingClassInfo(fnNode, filePath, provider) : null;
  const detachedOwner =
    prefix === undefined && classInfo === null ? detachedMemberOwner(provider, fnNode) : undefined;
  const objectOwner =
    prefix === undefined &&
    classInfo === null &&
    detachedOwner === undefined &&
    shouldObjectOwnerQualifyCallable(finalLabel)
      ? findObjectLiteralBindingInfo(fnNode, filePath, { includeOwnerName: true })?.ownerName
      : undefined;
  const owner = prefix ?? memberOwnerName(classInfo) ?? detachedOwner ?? objectOwner;
  const needsArrayPosition =
    owner === undefined &&
    ownName !== null &&
    shouldObjectOwnerQualifyCallable(finalLabel) &&
    isArrayContainedObjectLiteralMember(fnNode);
  const result =
    prefix !== undefined
      ? nestedCallableQualifiedName(prefix, fnNode, ownName ?? 'fn')
      : ownName === null
        ? localIdentity(fnNode, 'fn')
        : owner
          ? `${owner}.${ownName}`
          : needsArrayPosition
            ? positionQualifiedCallableName(ownName, fnNode.startPosition)
            : ownName;
  callableQualifiedNameCache.set(fnNode, result);
  return result;
};

/** Sentinel distinguishing "computed, anonymous" from "not yet computed". */
const callableQualifiedNameCache = new WeakMap<SyntaxNode, string>();

/** Walk up AST to find enclosing function, return its generateId or null for top-level.
 *  Applies provider.labelOverride so the label matches the definition phase (single source of truth). */
const findEnclosingFunctionId = (
  node: SyntaxNode,
  filePath: string,
  provider: LanguageProvider,
  functionIdAtAncestor: Map<number, string | null>,
): string | null => {
  // The answer at an ancestor does not depend on where the climb started, so
  // every ancestor this climb examines keeps it, and the next climb through it
  // stops there (`climbAncestors`). A native `parent` read re-descends from the
  // root and costs the node's depth, so deep climbs switch to a parent index.
  return climbAncestors(
    node,
    functionIdAtAncestor,
    (current) => enclosingFunctionIdAt(current, filePath, provider),
    null,
  );
};

/** Declarations and the enclosing caller must identify the same overload. */
function freeFunctionOverloadIdTag(
  arity: number | undefined,
  parameterTypes: readonly string[] | undefined,
): string {
  const tag = arity === undefined ? '' : `#${arity}`;
  return parameterTypes?.length ? `${tag}~${parameterTypes.join(',')}` : tag;
}

/** The caller id `current` itself names, or undefined when the climb goes on past it. */
const enclosingFunctionIdAt = (
  current: SyntaxNode,
  filePath: string,
  provider: LanguageProvider,
): string | undefined => {
  if (FUNCTION_NODE_TYPES.has(current.type)) {
    const efnResult = provider.methodExtractor?.extractFunctionName?.(current, filePath);
    const funcName = efnResult?.funcName ?? genericFuncName(current);
    const label = efnResult?.label ?? inferFunctionLabel(current.type);
    if (funcName) {
      // Apply labelOverride so label matches definition phase (e.g., Kotlin Function→Method).
      // null means "skip as definition" — keep original label for scope identification.
      let finalLabel = label;
      if (provider.labelOverride) {
        const override = provider.labelOverride(current, label);
        if (override !== null) finalLabel = override;
      }
      // Qualify with enclosing class to match definition-phase node IDs
      const classInfo = cachedFindEnclosingClassInfo(current, filePath, provider);
      const encLang = getLanguageFromFilename(filePath);
      const standaloneMethodInfo =
        (finalLabel === 'Method' || finalLabel === 'Constructor') &&
        encLang === SupportedLanguages.Go &&
        provider.methodExtractor?.extractFromNode
          ? provider.methodExtractor.extractFromNode(current, {
              filePath,
              language: encLang,
            })
          : null;
      // A nested callable is qualified by its enclosing callable (#2699) and
      // wins over the class/receiver owner: a closure inside a method belongs
      // to the METHOD, not directly to the class, and a Go receiver method can
      // never itself be nested inside another callable.
      const nestedPrefix = enclosingCallablePrefix(current, filePath, provider);
      const detachedOwnerName =
        nestedPrefix === undefined && classInfo === null
          ? detachedMemberOwner(provider, current)
          : undefined;
      const objectOwnerName =
        nestedPrefix === undefined &&
        classInfo === null &&
        detachedOwnerName === undefined &&
        shouldObjectOwnerQualifyCallable(finalLabel)
          ? findObjectLiteralBindingInfo(current, filePath, { includeOwnerName: true })?.ownerName
          : undefined;
      const ownerName =
        nestedPrefix ??
        memberOwnerName(classInfo) ??
        standaloneMethodInfo?.receiverType ??
        detachedOwnerName ??
        objectOwnerName;
      const needsArrayPosition =
        ownerName === undefined &&
        shouldObjectOwnerQualifyCallable(finalLabel) &&
        isArrayContainedObjectLiteralMember(current);
      // Lockstep with the other two id-building phases — see
      // `nestedCallableQualifiedName`, which is the shared rule. When a
      // nested prefix exists it IS `ownerName`, so this branch and the
      // owner branch below cannot disagree about which prefix applies.
      const qualifiedName =
        efnResult?.identityName !== undefined
          ? callableOwnQualifiedName(current, filePath, provider)
          : nestedPrefix !== undefined
            ? nestedCallableQualifiedName(nestedPrefix, current, funcName)
            : ownerName
              ? `${ownerName}.${funcName}`
              : needsArrayPosition
                ? positionQualifiedCallableName(funcName, current.startPosition)
                : funcName;
      // Include #<arity> suffix to match definition-phase Method/Constructor IDs.
      // Use the same MethodExtractor (getMethodInfo) as the definition phase.
      // When same-arity collisions exist, also append ~type1,type2.
      let arity: number | undefined;
      let encTypeTag = '';
      let graphIdSuffix = standaloneMethodInfo?.graphIdSuffix;
      let encParameterShapeTag = '';
      if (finalLabel === 'Method' || finalLabel === 'Constructor') {
        if (standaloneMethodInfo) {
          arity = standaloneMethodInfo.parameters.some((p) => p.isVariadic)
            ? undefined
            : standaloneMethodInfo.parameters.length;
        } else {
          // Same owner lookup as the definition-phase Method id builder: a Zig
          // file-struct's top-level fn is owned by the file root, and its
          // id carries the `#<arity>` suffix only if that owner is found.
          const classNode =
            findEnclosingClassNodeOrFileOwner(current, provider, filePath) ??
            findClassNodeByQualifiedName(current, provider);
          if (classNode && encLang) {
            const methodMap = getMethodInfo(classNode, provider, {
              filePath,
              language: encLang,
            });
            const defLine = current.startPosition.row + 1;
            const info = methodMap?.get(
              methodInfoKey(funcName, defLine, current.startPosition.column),
            );
            graphIdSuffix = info
              ? info.graphIdSuffix
              : provider.methodExtractor?.extractFromNode?.(current, {
                  filePath,
                  language: encLang,
                })?.graphIdSuffix;
            if (info) {
              arity = info.parameters.some((p) => p.isVariadic)
                ? undefined
                : info.parameters.length;
              if (methodMap && arity !== undefined) {
                const g = getMethodCollisionGroups(methodMap);
                encTypeTag =
                  typeTagForId(methodMap, funcName, arity, info, encLang, g) +
                  constTagForId(methodMap, funcName, arity, info, g);
              }
            }
          }
        }
      } else if (
        finalLabel === 'Function' &&
        classInfo === null &&
        detachedOwnerName === undefined &&
        objectOwnerName === undefined &&
        provider.overloadsFreeFunctions === true &&
        encLang &&
        provider.methodExtractor?.extractFromNode
      ) {
        const info = provider.methodExtractor.extractFromNode(current, {
          filePath,
          language: encLang,
        });
        if (info) {
          const props = buildMethodProps(info);
          const parameters = props.parameterTypes as string[] | undefined;
          graphIdSuffix =
            info.graphIdSuffix ?? freeFunctionOverloadIdTag(arityForIdFromInfo(info), parameters);
          encParameterShapeTag = parameterShapeIdTag(
            parameters,
            props.parameterTypeClasses as ParameterTypeClass[] | undefined,
            true,
          );
        }
      }
      const arityTag = graphIdSuffix ?? (arity !== undefined ? `#${arity}${encTypeTag}` : '');
      const result = generateId(
        finalLabel,
        `${filePath}:${qualifiedName}${arityTag}${encParameterShapeTag}`,
      );
      return result;
    }
  }

  // Language-specific enclosing function resolution (e.g., Dart where
  // function_body is a sibling of function_signature, not a child).
  if (provider.enclosingFunctionFinder) {
    const customResult = provider.enclosingFunctionFinder(current);
    if (customResult) {
      let finalLabel: NodeLabel = customResult.label;
      if (provider.labelOverride) {
        const override = provider.labelOverride(current.previousSibling, finalLabel);
        if (override !== null) finalLabel = override;
      }
      // Qualify custom result with enclosing class
      const classInfo = cachedFindEnclosingClassInfo(
        current.previousSibling ?? current,
        filePath,
        provider,
      );
      // Same nesting rule as the generic branch above (#2699). Anchored on
      // `sigNode`-equivalent (`current.previousSibling ?? current`) so Dart,
      // whose body is a SIBLING of the signature, walks from the same node
      // the class lookup already uses.
      const nestedPrefix2 = enclosingCallablePrefix(
        current.previousSibling ?? current,
        filePath,
        provider,
      );
      const customOwner = nestedPrefix2 ?? memberOwnerName(classInfo);
      const qualifiedName = customOwner
        ? `${customOwner}.${customResult.funcName}`
        : customResult.funcName;
      // Include #<arity> suffix to match definition-phase Method/Constructor IDs.
      // When same-arity collisions exist, also append ~type1,type2.
      const sigNode = current.previousSibling ?? current;
      let arity2: number | undefined;
      let encTypeTag2 = '';
      let graphIdSuffix2: string | undefined;
      if (finalLabel === 'Method' || finalLabel === 'Constructor') {
        const encLang2 = getLanguageFromFilename(filePath);
        const classNode2 =
          findEnclosingClassNode(sigNode) ?? findClassNodeByQualifiedName(sigNode, provider);
        if (classNode2 && encLang2) {
          const methodMap2 = getMethodInfo(classNode2, provider, {
            filePath,
            language: encLang2,
          });
          const defLine2 = sigNode.startPosition.row + 1;
          const info2 = methodMap2?.get(
            methodInfoKey(customResult.funcName, defLine2, sigNode.startPosition.column),
          );
          if (info2) {
            graphIdSuffix2 = info2.graphIdSuffix;
            arity2 = info2.parameters.some((p) => p.isVariadic)
              ? undefined
              : info2.parameters.length;
            if (methodMap2 && arity2 !== undefined) {
              const g2 = getMethodCollisionGroups(methodMap2);
              encTypeTag2 =
                typeTagForId(methodMap2, customResult.funcName, arity2, info2, encLang2, g2) +
                constTagForId(methodMap2, customResult.funcName, arity2, info2, g2);
            }
          }
        }
      }
      const arityTag2 = graphIdSuffix2 ?? (arity2 !== undefined ? `#${arity2}${encTypeTag2}` : '');
      const result = generateId(finalLabel, `${filePath}:${qualifiedName}${arityTag2}`);
      return result;
    }
  }

  return undefined;
};

/** Cached wrapper for findEnclosingClassInfo — avoids repeated parent walks. */
const cachedFindEnclosingClassInfo = (
  node: SyntaxNode,
  filePath: string,
  provider: LanguageProvider,
): EnclosingClassInfo | null => {
  const cached = classIdCache.get(node);
  if (cached !== undefined) return cached;

  const result = findEnclosingClassInfo(
    node,
    filePath,
    provider.resolveEnclosingOwner,
    getQualifiedOwnerNameForProvider(provider),
    provider.resolveFileTypeOwner,
    provider.resolveContainerTypeOwner,
    {
      resolveDetachedOwnerName: provider.resolveDetachedOwnerName,
      qualifiedMemberIds: provider.classExtractor?.qualifiedMemberIds,
    },
  );
  classIdCache.set(node, result);
  return result;
};

/** Cached wrapper for export checking — avoids repeated parent walks per symbol. */
const cachedExportCheck = (
  checker: (node: SyntaxNode, name: string) => boolean,
  node: SyntaxNode,
  name: string,
): boolean => {
  const cached = exportCache.get(node);
  if (cached !== undefined) return cached;

  const result = checker(node, name);
  exportCache.set(node, result);
  return result;
};

// Label detection moved to shared getLabelFromCaptures in utils.ts

// DEFINITION_CAPTURE_KEYS and getDefinitionNodeFromCaptures imported from ../utils.js

// ============================================================================
// Process a batch of files
// ============================================================================

const processBatch = (
  files: ParseWorkerInput[],
  onProgress?: (filesProcessed: number) => void,
): ParseWorkerResult => {
  const result: ParseWorkerResult = {
    nodes: [],
    relationships: [],
    symbols: [],
    calls: [],
    assignments: [],
    routes: [],
    fetchCalls: [],
    fetchWrapperDefs: [],
    decoratorRoutes: [],
    routerIncludes: [],
    routerImports: [],
    routerConstructorPrefixes: [],
    routerModuleAliases: [],
    toolDefs: [],
    ormQueries: [],
    constructorBindings: [],
    fileScopeBindings: [],
    parsedFiles: [],
    skippedLanguages: {},
    cfgSkipped: {},
    fileCount: 0,
  };

  // Group by language to minimize setLanguage calls
  const byLanguage = new Map<SupportedLanguages, ParseWorkerInput[]>();
  for (const file of files) {
    const lang = getLanguageForFileContent(file.path, file.content);
    if (!lang) continue;
    let list = byLanguage.get(lang);
    if (!list) {
      list = [];
      byLanguage.set(lang, list);
    }
    list.push(file);
  }

  let totalProcessed = 0;
  let lastReported = 0;
  const PROGRESS_INTERVAL = Math.max(1, Math.min(100, Math.ceil(files.length / 10)));

  const onFileProcessed = onProgress
    ? () => {
        totalProcessed++;
        if (totalProcessed - lastReported >= PROGRESS_INTERVAL) {
          lastReported = totalProcessed;
          onProgress(totalProcessed);
        }
      }
    : undefined;

  for (const [language, langFiles] of byLanguage) {
    const provider = getProvider(language);
    const queryString = provider.treeSitterQueries;
    if (!queryString) {
      // Standalone providers (regex-based, no tree-sitter) that implement
      // emitScopeCaptures resolve via the scope-resolution pipeline, which
      // re-extracts from source on the main thread.
      if (provider.emitScopeCaptures) {
        // The worker no longer builds `ParsedFile`s for standalone providers
        // either — scope-resolution re-extracts on the main thread, and for
        // standalone COBOL the graph nodes come from cobolPhase, not this
        // artifact (#1983). Count one unit of progress per file, as before.
        for (let i = 0; i < langFiles.length; i++) {
          result.fileCount++;
          onFileProcessed?.();
        }
      }
      continue;
    }
    const tsxFiles: ParseWorkerInput[] = [];
    const regularFiles: ParseWorkerInput[] = [];

    if (language === SupportedLanguages.TypeScript) {
      for (const f of langFiles) {
        if (f.path.endsWith('.tsx')) {
          tsxFiles.push(f);
        } else {
          regularFiles.push(f);
        }
      }
    } else {
      // Manual loop (not spread) — `push(...arr)` blows the stack on very
      // large arrays when langFiles has tens of thousands of entries.
      for (const f of langFiles) regularFiles.push(f);
    }

    // Process regular files for this language
    if (regularFiles.length > 0) {
      if (isLanguageAvailable(language, regularFiles[0].path)) {
        try {
          setLanguage(language, regularFiles[0].path);
          processFileGroup(regularFiles, language, queryString, result, onFileProcessed);
        } catch (err) {
          // A throw here drops the whole language group — surface it to the pool
          // (#2264) instead of silently skipping. The old empty catch hid real
          // extractor/parser failures, not just an unavailable grammar.
          reportWarning(
            `Skipped ${regularFiles.length} ${language} file(s) after a processing error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        result.skippedLanguages[language] =
          (result.skippedLanguages[language] || 0) + regularFiles.length;
      }
    }

    // Process tsx files separately (different grammar)
    if (tsxFiles.length > 0) {
      if (isLanguageAvailable(language, tsxFiles[0].path)) {
        try {
          setLanguage(language, tsxFiles[0].path);
          processFileGroup(tsxFiles, language, queryString, result, onFileProcessed);
        } catch (err) {
          // See above — surface a tsx-group processing failure rather than
          // silently dropping every file in it (#2264).
          reportWarning(
            `Skipped ${tsxFiles.length} ${language} (tsx) file(s) after a processing error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        result.skippedLanguages[language] =
          (result.skippedLanguages[language] || 0) + tsxFiles.length;
      }
    }
  }

  if (onProgress && totalProcessed !== lastReported) {
    onProgress(totalProcessed);
  }

  return result;
};

// Client methods with no corresponding capture in the framework route resolver.
const HTTP_CLIENT_ONLY_METHODS = new Set(['request', 'ajax']);

// Decorator names that indicate HTTP route handlers (NestJS, Flask, FastAPI, Spring)
const ROUTE_DECORATOR_NAMES = new Set([
  'Get',
  'Post',
  'Put',
  'Delete',
  'Patch',
  'Route',
  'get',
  'post',
  'put',
  'delete',
  'patch',
  'route',
  'RequestMapping',
  'GetMapping',
  'PostMapping',
  'PutMapping',
  'DeleteMapping',
  'PatchMapping',
]);

// ============================================================================
// ORM Query Detection (Prisma + Supabase)
// ============================================================================

const PRISMA_QUERY_RE =
  /\bprisma\.(\w+)\.(findMany|findFirst|findUnique|findUniqueOrThrow|findFirstOrThrow|create|createMany|update|updateMany|delete|deleteMany|upsert|count|aggregate|groupBy)\s*\(/g;
const SUPABASE_QUERY_RE =
  /\bsupabase\.from\s*\(\s*['"](\w+)['"]\s*\)\s*\.(select|insert|update|delete|upsert)\s*\(/g;

/**
 * Extract ORM query calls from file content via regex.
 * Appends results to the provided array (avoids allocation when no matches).
 */
export function extractORMQueries(
  filePath: string,
  content: string,
  out: ExtractedORMQuery[],
): void {
  const hasPrisma = content.includes('prisma.');
  const hasSupabase = content.includes('supabase.from');
  if (!hasPrisma && !hasSupabase) return;

  if (hasPrisma) {
    PRISMA_QUERY_RE.lastIndex = 0;
    let m;
    while ((m = PRISMA_QUERY_RE.exec(content)) !== null) {
      const model = m[1];
      if (model.startsWith('$')) continue;
      out.push({
        filePath,
        orm: 'prisma',
        model,
        method: m[2],
        lineNumber: content.substring(0, m.index).split('\n').length - 1,
      });
    }
  }

  if (hasSupabase) {
    SUPABASE_QUERY_RE.lastIndex = 0;
    let m;
    while ((m = SUPABASE_QUERY_RE.exec(content)) !== null) {
      out.push({
        filePath,
        orm: 'supabase',
        model: m[1],
        method: m[2],
        lineNumber: content.substring(0, m.index).split('\n').length - 1,
      });
    }
  }
}

// ============================================================================
// FastAPI router prefix detection (Python)
// ============================================================================
//
// The extraction lives in `../route-extractors/fastapi-router-bindings`
// (a pure-function module — NOT a worker, no `worker_threads`, no
// `parentPort`). It's imported here only so the worker entry can call it
// per file; this module does not re-export it. Downstream consumers
// import the function and its types directly from `route-extractors/`.

import { extractFastAPIRouterBindings } from '../route-extractors/fastapi-router-bindings.js';
import {
  parseConstOperands,
  type ModuleConstants,
  type Operand,
} from '../route-extractors/python-const-resolver.js';
import { unfoldableDeclarationsOf } from '../route-extractors/constant-resolver.js';

/**
 * Report a non-fatal worker issue to the pool over IPC so a caught error is not
 * invisible to the operator (#2264). The pool logs it on the main thread AND
 * resets the worker idle timer (so a worker grinding through failing files isn't
 * falsely idle-evicted). Falls back to the local logger when there's no parent —
 * this code also runs on the main thread in tests / the non-worker path. Fatal,
 * group-aborting errors go through the message handler's
 * `{ type: 'error', errorStack }` channel instead.
 */
let warningSequence = 0;
function reportWarning(message: string): void {
  warningSequence++;
  if (parentPort) {
    parentPort.postMessage({ type: 'warning', message });
  } else {
    logger.warn(message);
  }
}

// Keep compiled queries across jobs in this worker. A language can select
// multiple native grammars, so both grammar identity and query text matter.
const compiledQueries = new WeakMap<object, Map<string, Parser.Query>>();

function getCompiledQuery(grammar: Parser.Language, source: string): Parser.Query {
  let queries = compiledQueries.get(grammar);
  if (!queries) {
    queries = new Map();
    compiledQueries.set(grammar, queries);
  }
  let query = queries.get(source);
  if (!query) {
    query = new Parser.Query(grammar, source);
    queries.set(source, query);
  }
  return query;
}

const processFileGroup = (
  files: ParseWorkerInput[],
  language: SupportedLanguages,
  queryString: string,
  result: ParseWorkerResult,
  onFileProcessed?: () => void,
): void => {
  const ownerEdgeGuard = createOwnerEdgeGuard(result);
  try {
    processFileGroupFiles(files, language, queryString, result, ownerEdgeGuard, onFileProcessed);
  } finally {
    // Also on a throw: processBatch keeps the partial result of a failed group.
    ownerEdgeGuard.settle();
  }
};

const processFileGroupFiles = (
  files: ParseWorkerInput[],
  language: SupportedLanguages,
  queryString: string,
  result: ParseWorkerResult,
  ownerEdgeGuard: OwnerEdgeGuard,
  onFileProcessed?: () => void,
): void => {
  const provider = getProvider(language);
  const compact = provider.compactTreeSitterQuery;
  // Only providers with a tree-dependent subset defer a cold compilation.
  const bindQuery = (grammar: Parser.Language) =>
    compact
      ? compiledQueries.get(grammar)?.get(queryString)
      : getCompiledQuery(grammar, queryString);
  const compilationFailed = (err: unknown) => {
    const detail = typeof err === 'object' && err !== null && 'message' in err ? err.message : err;
    const suffix = typeof detail === 'string' || typeof detail === 'number' ? `: ${detail}` : '';
    reportWarning(`Query compilation failed for ${language}${suffix}`);
  };
  // Only the full query can be shared by every file of the current grammar.
  let query: Parser.Query | undefined;
  try {
    query = bindQuery(parser.getLanguage());
  } catch (err) {
    compilationFailed(err);
    return;
  }

  for (const file of files) {
    // Settles the previous file, so every `continue` below still gets checked.
    ownerEdgeGuard.open(file.path);
    // Skip files larger than the max tree-sitter buffer (32 MB)
    if (getTreeSitterContentByteLength(file.content) > TREE_SITTER_MAX_BUFFER) continue;

    // Authoritative in-flight signal for the pool: lets `WorkerPool` exclude
    // exactly this file if the worker dies during parse/extract, instead of
    // guessing from `items[lastProgress]` (which the language-grouped order
    // here would defeat). The pool gracefully ignores this when running an
    // older worker build that doesn't emit it.
    if (parentPort) {
      parentPort.postMessage({ type: 'starting-file', path: file.path });
    }

    // Vue SFC preprocessing: extract <script> block content
    let parseContent = file.content;
    let scopeSourceKind: ScopeCaptureSourceKind = 'full-file';
    let scriptLanguage: string | undefined;
    let lineOffset = 0;
    let sourceLineMap: readonly number[] | undefined;
    let sourceColumnOffsets: ReadonlyMap<number, number> | undefined;
    let isVueSetup = false;
    let notebookSegments: readonly NotebookLineSegment[] | undefined;
    const mapRow = (row: number): number =>
      notebookSegments
        ? mapExtractLine(row, notebookSegments)
        : (sourceLineMap?.[row] ?? row + lineOffset);
    if (language === SupportedLanguages.Vue) {
      const extracted = extractVueScript(file.content);
      if (!extracted) continue; // skip .vue files with no script block
      parseContent = extracted.scriptContent;
      scopeSourceKind = 'pre-extracted-script';
      lineOffset = extracted.lineOffset;
      sourceLineMap = extracted.sourceLineMap;
      sourceColumnOffsets = extracted.sourceColumnOffsets;
      scriptLanguage = extracted.lang;
      isVueSetup = extracted.isSetup;
    } else if (language === SupportedLanguages.Python && isNotebookPath(file.path)) {
      const extracted = extractNotebookPython(file.content);
      if (!extracted) continue;
      parseContent = extracted.pythonSource;
      scopeSourceKind = 'pre-extracted-script';
      notebookSegments = extracted.segments;
    }

    const locations = requestLocations(mapRow, sourceColumnOffsets);

    // Per-language source-text transform (e.g., UE macro stripping for C++).
    // Length-preserving — see LanguageProvider.preprocessSource contract.
    const originalContent = parseContent;
    parseContent = provider.preprocessSource?.(parseContent, file.path) ?? parseContent;

    const embeddedGrammar =
      scriptLanguage !== undefined ? provider.selectEmbeddedGrammar?.(scriptLanguage) : undefined;
    if (embeddedGrammar && parser.getLanguage() !== embeddedGrammar) {
      parser.setLanguage(embeddedGrammar);
      query = bindQuery(embeddedGrammar);
    }

    clearCaches(); // Reset memoization before each new file

    let tree;
    try {
      tree = parseSourceSafe(
        parser,
        parseContent,
        undefined,
        {
          bufferSize: getTreeSitterBufferSize(parseContent),
        },
        file.path,
      );
      tree = provider.recoverParseTree?.(tree, parseContent) ?? tree;
    } catch (err) {
      reportWarning(
        `Failed to parse file ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    let fileQuery = query;
    if (!fileQuery) {
      try {
        const grammar = parser.getLanguage();
        if (compact?.appliesTo(tree.rootNode)) {
          fileQuery = getCompiledQuery(grammar, compact.source);
        } else {
          query = getCompiledQuery(grammar, queryString);
          fileQuery = query;
        }
      } catch (err) {
        compilationFailed(err);
        return;
      }
    }

    if (file.parseContext !== undefined) setTreeParseContext(tree, file.parseContext);
    result.fileCount++;
    onFileProcessed?.();

    let matches;
    try {
      matches = fileQuery.matches(tree.rootNode);
    } catch (err) {
      reportWarning(
        `Query execution failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    // Owner map for provider.synthesizeStructureMembers: type-declaration AST
    // node id → graph node id for classes THIS file's capture loop materialized.
    // Keyed by in-memory AST identity (never persisted); filled below.
    const classOwnersByNodeId = new Map<number, string>();
    const callableBindings = new Map<number, string>();

    // Produce the `ParsedFile` for the scope-resolution pipeline HERE, reusing
    // the tree we just parsed (no second tree-sitter parse). Scope-resolution
    // consumes these via the disk-backed parsedfile-store instead of
    // re-extracting each file from source on the main thread — which
    // accumulated an unbounded native tree-sitter leak on huge repos (#1983;
    // see parsedfile-store.ts). parse-impl flushes `result.parsedFiles` to disk
    // per chunk and does NOT retain them in main-thread heap, so this no longer
    // costs ~1× the semantic model in RAM during parse.
    let scopeExtractionFailed = false;
    const parsedFile = extractParsedFile(
      provider,
      parseContent,
      file.path,
      (message) => {
        scopeExtractionFailed = true;
        reportWarning(message);
      },
      tree,
      {
        sourceKind: scopeSourceKind,
        parseContext: file.parseContext,
        originalText: originalContent,
      },
      notebookSegments,
      lineOffset,
      scriptLanguage,
      sourceLineMap,
    );
    if (scopeExtractionFailed) (result.scopeExtractionFailures ??= []).push(file.path);
    // Rank definition matches after scope extraction, when the provider has resolved local names.
    // #2687: ONE pass over `matches` yields both suppression sets — the
    // definition-name claims by rank (callable > Property > value), so the dedup
    // below cannot depend on tree-sitter's match order, and the concrete-typedef
    // ranges the typedef guard consumes.
    const definitionPreScan = buildDefinitionPreScan(matches, provider);
    const concreteTypedefRanges = definitionPreScan.concreteTypedefRanges;

    let requestScopeIndex: PositionIndex | undefined;
    // Native node ids can be reused by a later tree. Keep this memo in the
    // file's closure so isolation does not depend on clearing a global map.
    const functionIdAtAncestor = new Map<number, string | null>();
    const requestEnclosingId = (node: SyntaxNode): string | null | undefined => {
      const id = findEnclosingFunctionId(node, file.path, provider, functionIdAtAncestor);
      if (id !== null) return id;
      if (parsedFile === undefined || scopeExtractionFailed) return undefined;
      requestScopeIndex ??= buildPositionIndex(
        parsedFile.scopes.filter((scope) => scope.kind === 'Function'),
      );
      const { row, column } = node.startPosition;
      return requestScopeIndex.atPosition(file.path, mapRow(row) + 1, column) === undefined
        ? null
        : undefined;
    };
    if (parsedFile !== undefined) {
      // Capture-time side-channel (#1983): `extractParsedFile` just ran the
      // provider's `emitScopeCaptures`, which (for C++ ADL/namespace marks,
      // C `static`-linkage names, and Kotlin companion scopes) populated
      // module-level maps as a SIDE EFFECT that is NOT on `parsedFile`'s
      // scopes/defs. Snapshot
      // that per-file state as plain data onto `ParsedFile.captureSideChannel`
      // so the main thread can restore it (via `ScopeResolver.applyCaptureSideChannel`)
      // WITHOUT a re-parse, after this ParsedFile crosses the worker boundary /
      // disk store. Providers without capture-time side effects leave the hook
      // undefined and this is a no-op. `undefined` return ⇒ no field added.
      //
      // `extractParsedFile` returns a frozen ParsedFile, so re-wrap (shallow
      // copy — scopes/defs are carried by reference) to attach the field rather
      // than mutate the frozen object.
      const sideChannel = provider.collectCaptureSideChannel?.(file.path);
      let withChannels =
        sideChannel !== undefined ? { ...parsedFile, captureSideChannel: sideChannel } : parsedFile;

      // CFG side-channel (#2081 M1): build the per-function control-flow graph
      // here, where the tree-sitter AST is still in hand, and attach it as plain
      // serializable data. Only on a --pdg run and only for languages with a
      // cfgVisitor (TS/JS in M1). The same disk-store/warm-cache machinery that
      // carries captureSideChannel carries this — its coherence rests on the
      // base/PDG artifact identities in the chunk key (see parse-cache.ts).
      if (PDG_ENABLED && provider.cfgVisitor) {
        // Isolate the CFG build per file: a throw here (an unexpected tree-sitter
        // node shape) must NOT propagate — it would escape processFileGroup to the
        // language-group catch, which treats any throw as "parser unavailable" and
        // silently drops EVERY remaining file in the group. Skip CFG for this one
        // file; parsing + scope resolution proceed unaffected (CFG is a
        // strictly-additive opt-in). collectFunctionCfgs ALSO isolates per
        // FUNCTION now (#2195) — a deep-nesting bail or a single malformed function
        // is counted in `skipped` and skipped, not allowed to lose the whole file.
        try {
          const { cfgs, skipped } = collectFunctionCfgs(
            tree.rootNode,
            provider.cfgVisitor,
            file.path,
            PDG_MAX_FUNCTION_LINES,
            // Embedded scripts (Vue SFC <script>) parse at row 0 but live at
            // `lineOffset` in the file — shift the CFG into file coordinates so
            // it joins its graph node and BasicBlock lines map to source.
            lineOffset,
            notebookSegments || sourceLineMap ? mapRow : undefined,
            sourceLineMap ? 'parse-buffer' : 'source',
          );
          if (cfgs.length) withChannels = { ...withChannels, cfgSideChannel: cfgs };
          // Surface per-function CFG skips per-language (#2195): merged + logged
          // in mergeChunkResults. Only accumulate when something was skipped so
          // the common (nothing-skipped) case stays a no-op.
          if (skipped.tooManyLines || skipped.tooDeeplyNested || skipped.buildError) {
            const agg = (result.cfgSkipped ??= {});
            const prev = agg[language] ?? { tooManyLines: 0, tooDeeplyNested: 0, buildError: 0 };
            agg[language] = {
              tooManyLines: prev.tooManyLines + skipped.tooManyLines,
              tooDeeplyNested: prev.tooDeeplyNested + skipped.tooDeeplyNested,
              buildError: prev.buildError + skipped.buildError,
            };
          }
        } catch (err) {
          reportWarning(
            `CFG build failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      result.parsedFiles.push(withChannels);
    }

    const semanticGraph = provider.extractSemanticGraph?.(tree, file.path, parseContent);
    if (semanticGraph !== undefined) {
      for (const node of semanticGraph.nodes) {
        result.nodes.push({
          id: node.id,
          label: node.label,
          properties: { ...node.properties },
        });
      }
      for (const relationship of semanticGraph.relationships) {
        if (
          relationship.type === 'DECLARES' ||
          relationship.type === 'DEFINES' ||
          relationship.type === 'HAS_METHOD' ||
          relationship.type === 'HAS_PROPERTY'
        ) {
          result.relationships.push({
            ...relationship,
            type: relationship.type,
            originFilePath: file.path,
          });
        }
      }
      for (const symbol of semanticGraph.symbols) {
        result.symbols.push({
          filePath: symbol.filePath,
          name: symbol.name,
          nodeId: symbol.nodeId,
          type: symbol.type,
          ...(symbol.qualifiedName !== undefined ? { qualifiedName: symbol.qualifiedName } : {}),
          ...(symbol.parameterCount !== undefined ? { parameterCount: symbol.parameterCount } : {}),
          ...(symbol.requiredParameterCount !== undefined
            ? { requiredParameterCount: symbol.requiredParameterCount }
            : {}),
          ...(symbol.parameterTypes !== undefined
            ? { parameterTypes: [...symbol.parameterTypes] }
            : {}),
          ...(symbol.parameterTypeClasses !== undefined
            ? { parameterTypeClasses: [...symbol.parameterTypeClasses] }
            : {}),
          ...(symbol.returnType !== undefined ? { returnType: symbol.returnType } : {}),
          ...(symbol.declaredType !== undefined ? { declaredType: symbol.declaredType } : {}),
          ...(symbol.ownerId !== undefined ? { ownerId: symbol.ownerId } : {}),
          ...(symbol.visibility !== undefined ? { visibility: symbol.visibility } : {}),
          ...(symbol.isStatic !== undefined ? { isStatic: symbol.isStatic } : {}),
          ...(symbol.isReadonly !== undefined ? { isReadonly: symbol.isReadonly } : {}),
        });
      }
    }

    // Build per-file type environment + constructor bindings in a single AST walk.
    // The legacy heritage pre-pass that seeded a file-local parentMap for
    // buildTypeEnv was removed in RING4-1 (#942) along with the rest of the
    // call-resolution DAG. Inheritance is now emitted by scope-resolution
    // (preEmitInheritanceEdges + @reference.inherits), so buildTypeEnv runs with
    // an empty parentMap — cross-file inheritance was never resolved here anyway.
    const parentMap: ReadonlyMap<string, readonly string[]> = new Map();
    const typeEnv = buildTypeEnv(tree, language, {
      filePath: file.path,
      parentMap,
      enclosingFunctionFinder: provider?.enclosingFunctionFinder,
      extractFunctionName: provider?.methodExtractor?.extractFunctionName,
    });
    const callRouter = provider.callRouter;

    if (typeEnv.constructorBindings.length > 0) {
      result.constructorBindings.push({
        filePath: file.path,
        bindings: [...typeEnv.constructorBindings],
      });
    }

    // Serialize file-scope bindings for BindingAccumulator. These feed the
    // ExportedTypeMap enrichment loop in pipeline.ts — the only current
    // consumer of worker-path binding data.
    //
    // Historical note: we previously serialized all scopes
    // (`typeEnv.allScopes()`), which pushed ~4.9 MB of function-scope
    // bindings across the IPC boundary on every worker batch with zero
    // downstream readers. Narrowing to `fileScope()` recovers that cost.
    // See the `FileScopeBindings` JSDoc above for the Phase 9 reversion
    // path when a function-scope consumer lands.
    const fileScope = typeEnv.fileScope();
    if (fileScope.size > 0) {
      const scopeBindings: [string, string][] = [];
      for (const [varName, typeName] of fileScope) {
        scopeBindings.push([varName, typeName]);
      }
      result.fileScopeBindings.push({ filePath: file.path, bindings: scopeBindings });
    }

    // Per-file map: decorator end-line → decorator info, for associating with definitions
    const routePosition = result.decoratorRoutes.length;
    const fileDecorators = new Map<number, { name: string; arg?: string; isTool?: boolean }>();

    // Track start indices of definition nodes already processed by higher-priority captures
    // (e.g. @definition.function) to avoid duplicate nodes when @definition.const/@definition.variable
    // patterns overlap with the same source range.
    const processedDefinitionNodes = new Set<string>();
    const variableInfoCache = new Map<number, Map<string, VariableInfo>>();
    // HTTP facts are all or nothing per file. A throwing hook must not escape to
    // the language-group catch, which would drop every remaining file of the
    // group; it drops only this file's HTTP facts.
    const wrapperDefs: FetchWrapperDef[] = [];
    const wrapperFunctions: { name: string; node: SyntaxNode }[] = [];
    const firstFetchCall = result.fetchCalls.length;
    let httpFailed = false;
    const httpFailure = (err: unknown) => {
      if (!httpFailed)
        reportWarning(
          `HTTP fact extraction failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
        );
      httpFailed = true;
    };
    const fetchMountEvidence = (call: SyntaxNode, argument?: SyntaxNode) => {
      if (!parsedFile || !argument || httpFailed) return;
      try {
        return provider.fetchMountEvidence?.(tree, parsedFile, lineOffset, call, argument);
      } catch (err) {
        httpFailure(err);
      }
    };

    for (const match of matches) {
      const captureMap = definitionCaptureMap(match, provider);

      if (isSuppressedConcreteTypedefDuplicate(captureMap, concreteTypedefRanges)) continue;

      // Import matches: IMPORTS edges are emitted by the scope-resolution
      // phase from finalized ImportEdges (RING4-1 #942 / RING4-2 #943 removed
      // the legacy per-file import-map extraction that ran here). Skip.
      if (captureMap['import'] && captureMap['import.source']) {
        continue;
      }

      // Field writes are emitted by scope resolution from parsedFiles.
      if (
        captureMap['assignment'] &&
        captureMap['assignment.receiver'] &&
        captureMap['assignment.property']
      ) {
        if (!captureMap['call']) continue;
      }

      // Store decorator metadata for later association with definitions
      if (captureMap['decorator'] && captureMap['decorator.name']) {
        const decoratorName = captureMap['decorator.name'].text;
        const decoratorArg = captureMap['decorator.arg']?.text;
        // #2391: the first positional arg captured as either a string node
        // (`arg_str`, present even for the empty-string literal `""` which has no
        // `string_content`) or a non-literal expression (`arg_expr`: an
        // identifier or a `+`-concatenation).
        const decoratorArgStr = captureMap['decorator.arg_str'];
        const decoratorArgExpr = captureMap['decorator.arg_expr'];
        const decoratorReceiver = captureMap['decorator.receiver']?.text;
        const decoratorNode = captureMap['decorator'];
        // Store by the decorator's end line — the definition follows immediately after
        fileDecorators.set(decoratorNode.endPosition.row, {
          name: decoratorName,
          arg: decoratorArg,
        });

        if (ROUTE_DECORATOR_NAMES.has(decoratorName)) {
          const method = decoratorName.replace('Mapping', '').toUpperCase();
          const httpMethod = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)
            ? method
            : 'GET';
          const handlerName = provider.decoratorRouteHandlerName?.(decoratorNode);
          const base = {
            filePath: file.path,
            httpMethod,
            decoratorName,
            lineNumber: mapRow(decoratorNode.startPosition.row),
            ...(decoratorReceiver ? { decoratorReceiver } : {}),
            ...(handlerName ? { handlerName } : {}),
          };
          if (decoratorArgStr) {
            // String-literal path (the fast path, unchanged). Empty-string
            // literal `""` has no `string_content` → `decoratorArg` undefined →
            // routePath '' (a valid path under an APIRouter prefix).
            result.decoratorRoutes.push({ ...base, routePath: decoratorArg ?? '' });
          } else if (decoratorArgExpr) {
            // #2391 non-literal path (imported/composed constant). Emit the raw
            // expression + its operands for cross-file resolution in parse-impl;
            // `routePath` stays empty until resolved (or the route is dropped).
            const operands: Operand[] | null =
              decoratorArgExpr.type === 'identifier'
                ? [{ kind: 'ref', name: decoratorArgExpr.text }]
                : parseConstOperands(decoratorArgExpr);
            result.decoratorRoutes.push({
              ...base,
              routePath: '',
              routePathExpr: decoratorArgExpr.text,
              ...(operands ? { routePathOperands: operands } : {}),
            });
          }
          // Otherwise the first arg is absent or an unsupported shape
          // (attribute access, call, …) → skip; never a phantom `POST /`.
        }
        // MCP/RPC tool detection: @mcp.tool(), @app.tool(), @server.tool()
        if (decoratorName === 'tool') {
          // Re-store with isTool flag for the definition handler
          fileDecorators.set(decoratorNode.endPosition.row, {
            name: decoratorName,
            arg: decoratorArg,
            isTool: true,
          });
        }
        continue;
      }

      // Extract HTTP consumer URLs: fetch(), axios.get(), $.get(), requests.get(), etc.
      if (captureMap['route.fetch']) {
        const urlNode = captureMap['route.url'] ?? captureMap['route.template_url'];
        // A fetch whose URL is not a literal is still an OUTWARD CALL, and that
        // is the whole of what the R3-6 sink set needs — where the program
        // reaches out, not where to. Recorded with an empty `fetchURL` (#2897):
        // route linking normalizes the URL first and skips anything that yields
        // nothing, so these add sink sites without inventing a FETCHES edge.
        //
        // Measured before this: 44 of 47 fetch calls in this repo pass a
        // variable, so the sink signal was absent from 94% of them and
        // sink-terminated flows could effectively never fire.
        const fetchEnclosingId = requestEnclosingId(captureMap['route.fetch']);
        const transport = captureMap['route.transport'];
        let request;
        if (transport) {
          if (!parsedFile || httpFailed) continue;
          try {
            request = provider.extractTransportRequest?.(
              tree,
              parsedFile,
              lineOffset,
              transport,
              urlNode,
            );
          } catch (err) {
            httpFailure(err);
          }
          if (!request) continue;
        }
        const fetchURL = request?.fetchURL ?? urlNode?.text ?? '';
        let urlBase: FetchUrlBase | undefined;
        if (urlNode && parsedFile && !httpFailed) {
          try {
            urlBase = provider.extractFetchUrlBase?.(urlNode, parsedFile, lineOffset);
          } catch (err) {
            httpFailure(err);
          }
        }
        result.fetchCalls.push({
          filePath: file.path,
          fetchURL,
          ...httpFactsOf(request ?? fetchMountEvidence(captureMap['route.fetch'], urlNode), {
            urlBase,
          }),
          lineNumber: mapRow(captureMap['route.fetch'].startPosition.row),
          enclosingId: fetchEnclosingId,
          requestSite: locations.site(captureMap['route.fetch'].startPosition),
        });
        continue;
      }

      // HTTP client calls: axios.get('/path'), $.post('/path'), requests.get('/path')
      // Verbs shared with provider registrations are handled by dedicated consumer captures.
      if (captureMap['http_client'] && captureMap['http_client.url']) {
        const property = captureMap['http_client.method'];
        const method = property?.text;
        const url = captureMap['http_client.url'].text;
        const sharedVerb = method === 'head' || method === 'options';
        if (method && (sharedVerb || HTTP_CLIENT_ONLY_METHODS.has(method)) && url.startsWith('/')) {
          const clientEnclosingId = requestEnclosingId(captureMap['http_client']);
          result.fetchCalls.push({
            filePath: file.path,
            fetchURL: url,
            // Resolve ambiguous server registrations across files before linking requests.
            ...(sharedVerb && {
              httpMethod: method.toUpperCase(),
              requestSite: locations.site(property.startPosition),
            }),
            lineNumber: mapRow(captureMap['http_client'].startPosition.row),
            enclosingId: clientEnclosingId,
          });
        }
        continue;
      }

      // Calls are resolved from parsedFiles. Retain call-routed structure
      // declarations here, but do not compute unused legacy call records.
      if (captureMap['call']) {
        const callNameNode = captureMap['call.name'];
        if (!callNameNode) continue;

        const routed = callRouter?.(callNameNode.text, captureMap['call']);
        if (routed?.kind !== 'properties') continue;

        // #1978: thread the qualifier so a routed property's owner edge
        // points at the *qualified* nested-class node (Outer.Inner) rather
        // than a now-nonexistent simple `Class:file:Inner` id. Gated on the
        // flag → byte-identical when off. Mirrors the main owner path.
        const propEnclosingInfo = cachedFindEnclosingClassInfo(
          captureMap['call'],
          file.path,
          provider,
        );
        const propEnclosingClassId =
          propEnclosingInfo?.qualifiedClassId ?? propEnclosingInfo?.classId ?? null;
        // Enrich routed properties with FieldExtractor metadata
        let routedFieldMap: Map<string, FieldInfo[]> | undefined;
        if (provider.fieldExtractor && typeEnv) {
          const classNode = findEnclosingClassNode(captureMap['call']);
          if (classNode) {
            routedFieldMap = getFieldInfo(classNode, provider, {
              typeEnv,
              symbolTable: NOOP_SYMBOL_TABLE,
              filePath: file.path,
              language,
            });
          }
        }
        for (const item of routed.items) {
          const routedFieldInfo = selectFieldInfo(
            routedFieldMap?.get(item.propName),
            captureMap['call'].startPosition.row + 1,
            captureMap['call'].startPosition.column,
          );
          const propOwnerName = memberOwnerName(propEnclosingInfo);
          const propQualifiedName = propOwnerName
            ? `${propOwnerName}.${item.propName}`
            : item.propName;
          const nodeId = generateId('Property', `${file.path}:${propQualifiedName}`);
          result.nodes.push({
            id: nodeId,
            label: 'Property',
            properties: {
              name: item.propName,
              filePath: file.path,
              startLine: item.startLine,
              endLine: item.endLine,
              language,
              isExported: true,
              description: item.accessorType,
              ...(item.declaredType
                ? { declaredType: item.declaredType }
                : routedFieldInfo?.type
                  ? { declaredType: routedFieldInfo.type }
                  : {}),
              ...(routedFieldInfo?.rawDeclaredType !== undefined
                ? { rawDeclaredType: routedFieldInfo.rawDeclaredType }
                : {}),
              ...(routedFieldInfo?.annotations !== undefined &&
              routedFieldInfo.annotations.length > 0
                ? { annotations: routedFieldInfo.annotations }
                : {}),
              ...(routedFieldInfo?.visibility !== undefined
                ? { visibility: routedFieldInfo.visibility }
                : {}),
              ...(routedFieldInfo?.isStatic !== undefined
                ? { isStatic: routedFieldInfo.isStatic }
                : {}),
              ...(routedFieldInfo?.isReadonly !== undefined
                ? { isReadonly: routedFieldInfo.isReadonly }
                : {}),
            },
          });
          result.symbols.push({
            filePath: file.path,
            name: item.propName,
            nodeId,
            type: 'Property',
            ...(propEnclosingClassId ? { ownerId: propEnclosingClassId } : {}),
            ...(item.declaredType
              ? { declaredType: item.declaredType }
              : routedFieldInfo?.type
                ? { declaredType: routedFieldInfo.type }
                : {}),
            ...(routedFieldInfo?.visibility !== undefined
              ? { visibility: routedFieldInfo.visibility }
              : {}),
            ...(routedFieldInfo?.isStatic !== undefined
              ? { isStatic: routedFieldInfo.isStatic }
              : {}),
            ...(routedFieldInfo?.isReadonly !== undefined
              ? { isReadonly: routedFieldInfo.isReadonly }
              : {}),
          });
          // Only emit File -> Property DEFINES for top-level properties
          // (issue #1944); class members are reached via HAS_PROPERTY.
          if (!propEnclosingClassId) {
            const fileId = generateId('File', file.path);
            const relId = generateId('DEFINES', `${fileId}->${nodeId}`);
            result.relationships.push({
              originFilePath: file.path,
              id: relId,
              sourceId: fileId,
              targetId: nodeId,
              type: 'DEFINES',
              confidence: EdgeConfidence.fileDefinition,
              reason: '',
            });
          }
          if (propEnclosingClassId) {
            result.relationships.push({
              originFilePath: file.path,
              id: generateId('HAS_PROPERTY', `${propEnclosingClassId}->${nodeId}`),
              sourceId: propEnclosingClassId,
              targetId: nodeId,
              type: 'HAS_PROPERTY',
              confidence: EdgeConfidence.memberOwnership,
              reason: '',
            });
          }
        }
        continue;
      }

      const definitionNode = getDefinitionNodeFromCaptures(captureMap);
      const defaultNodeLabel = getLabelFromCaptures(captureMap, provider);
      if (!defaultNodeLabel) continue;
      if (definitionPreScan.skippedMatches?.has(match)) continue;

      // `{ timer: setTimeout(() => …, 100) }` registers a timer, not a
      // Function — the TSQ-path twin of the emit-side gate in
      // languages/*/captures.ts (the query-level `#not-any-of?` predicate
      // is unreliable: node-tree-sitter 0.21 shares `stringValues` across
      // `#any-of?` predicates of a compiled query).
      if (
        definitionNode?.type === 'pair' &&
        isBlockedCallbackRegistrationCall(definitionNode.childForFieldName('value'))
      ) {
        continue;
      }

      const nameNode = captureMap['name'];
      const extractedClassSymbol =
        definitionNode && provider.classExtractor?.isTypeDeclaration(definitionNode)
          ? provider.classExtractor.extract(definitionNode, {
              name: nameNode?.text,
              type: defaultNodeLabel,
              filePath: file.path,
            })
          : null;
      const nodeLabel = extractedClassSymbol?.type ?? defaultNodeLabel;
      const isClassLikeLabel =
        nodeLabel === 'Class' ||
        nodeLabel === 'Struct' ||
        nodeLabel === 'Interface' ||
        nodeLabel === 'Enum' ||
        nodeLabel === 'Record' ||
        nodeLabel === 'Union';
      if (
        isClassLikeLabel &&
        provider.classExtractor?.shouldSkipClassCapture?.({
          captureMap,
          definitionNode,
          nameNode,
          nodeLabel,
        }) === true
      ) {
        continue;
      }

      const exportDefaultCall =
        nodeLabel === 'Function' && definitionNode?.type === 'export_statement'
          ? definitionNode.namedChildren.find((child) => child.type === 'call_expression')
          : undefined;
      const defaultExportHocName = (() => {
        if (exportDefaultCall === undefined) return null;
        const argList = exportDefaultCall.childForFieldName?.('arguments');
        const callback = argList?.namedChildren.find(
          (child) => child.type === 'arrow_function' || child.type === 'function_expression',
        );
        if (callback === undefined) return null;

        const callee = exportDefaultCall.childForFieldName?.('function');
        if (
          callee?.type === 'identifier' &&
          DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET.has(callee.text)
        )
          return null;
        if (callee?.type === 'member_expression') {
          const property = callee.childForFieldName?.('property');
          if (
            property?.type === 'property_identifier' &&
            ARRAY_METHOD_HOC_BLOCKLIST_SET.has(property.text)
          )
            return null;
        }

        return deriveDefaultExportHocName(file.path);
      })();

      // `module.exports = function () {}` (#2723): the whole module is the
      // callable. The member-assignment rule captures the LEFT property as the
      // name, which here is the literal `exports` — meaningless. Override it:
      // a named function expression supplies its own name, and the anonymous
      // forms are named after the file by the same convention anonymous
      // default exports already use. Takes precedence over `nameNode` for
      // exactly that reason.
      //
      // The derived name is dropped when it COLLIDES with a callable the module
      // already declares. `format.js` holding `function format() {}` plus an
      // anonymous `module.exports = function () { return format(v); }` merged
      // both onto one node, and the inner call to `format` then resolved to
      // that merged node — fabricating a self-recursion edge present in no
      // source (#2729 review F4). A fabricated edge is worse than a missing
      // one: it hands `impact` a caller that does not exist.
      const isCjsDefaultExport =
        definitionNode !== undefined && isCjsDefaultExportAssignment(definitionNode);
      const cjsDefaultExportOwnName = isCjsDefaultExport
        ? definitionNode?.childForFieldName('right')?.childForFieldName('name')?.text
        : undefined;
      // A collision must SUPPRESS the definition outright, not merely decline to
      // name it — falling through would let the captured left property name the
      // node the literal `exports`, which is both meaningless and the very node
      // this feature's own test forbids.
      const suppressCjsDefaultExport = (() => {
        if (!isCjsDefaultExport || cjsDefaultExportOwnName !== undefined) return false;
        const root = (definitionNode as { tree?: { rootNode?: SyntaxNode } }).tree?.rootNode;
        if (root === undefined) return false;
        return defaultExportNameCollides(
          definitionNode!,
          root,
          deriveDefaultExportHocName(file.path),
        );
      })();
      if (suppressCjsDefaultExport) continue;

      const cjsDefaultExportName = isCjsDefaultExport
        ? (cjsDefaultExportOwnName ?? deriveDefaultExportHocName(file.path))
        : null;
      const literalMethod = nodeLabel === 'Method' && captureMap['name.literal'] !== undefined;
      const callableNode = captureMap['callable'] ?? definitionNode;
      const inferredFunction =
        ((nodeLabel === 'Function' && (!nameNode || captureMap['callable'])) || literalMethod) &&
        callableNode
          ? provider.methodExtractor?.extractFunctionName?.(callableNode, file.path)
          : undefined;
      const inferredFunctionName =
        !nameNode || literalMethod ? inferredFunction?.funcName : undefined;
      if (literalMethod && inferredFunctionName == null) continue;

      // Synthesize name for constructors without explicit @name capture (e.g. Swift init)
      if (
        !nameNode &&
        nodeLabel !== 'Constructor' &&
        !extractedClassSymbol &&
        !defaultExportHocName &&
        !cjsDefaultExportName &&
        !inferredFunctionName
      )
        continue;

      const literalProperty = nodeLabel === 'Property' ? captureMap['name.literal'] : undefined;
      const propertyName =
        literalProperty && provider.fieldExtractor?.extractLiteralName?.(literalProperty);
      const nodeName =
        extractedClassSymbol?.name ??
        defaultExportHocName ??
        cjsDefaultExportName ??
        inferredFunctionName ??
        propertyName ??
        (nameNode ? nameNode.text : 'init');
      // Dedup: variable captures (Const/Static/Variable) may overlap with higher-priority
      // captures (e.g. `const fn = () => {}` matches both @definition.function and @definition.const).
      // Multi-name declarations share the same definition node, so include the emitted name.
      //
      // `processedDefinitionNodes` alone only suppressed the value twin when the
      // function-like match happened to be processed FIRST — and it is not.
      // tree-sitter completes `@definition.const` at `@name`, while
      // `@definition.function` must also match the trailing arrow / function
      // expression, so the const match is yielded first and its edgeless twin
      // escaped (#2687). `definitionPreScan` is the order-independent view of
      // the same claim, pre-scanned over `matches` before this loop and ranked so
      // a capture is dropped only by a STRICTLY higher-ranked claimant.
      //
      // It also replaces the old bare-`startIndex` claim, which was too coarse:
      // a callable declared FIRST in a multi-name declaration
      // (`const cb = () => 1, SIBLING = 2`) registered the shared definition
      // node and silently dropped every later sibling on it. Both keys are now
      // name-scoped, so siblings survive in either declarator order.
      //
      // The long-term collapse seam for this duplicate class is
      // `selectNodeBearingDef` (#1876, still unwired); this pre-scan is the local
      // form that keeps the hot loop single-pass. Keep them in sync if #1876 lands.
      if (definitionNode) {
        const definitionNameKey = `${definitionNode.startIndex}:${nodeName}`;
        if (isValueDefinitionLabel(nodeLabel)) {
          if (
            processedDefinitionNodes.has(definitionNameKey) ||
            definitionPreScan.nonValue.has(definitionNameKey)
          ) {
            continue;
          }
          processedDefinitionNodes.add(definitionNameKey);
        } else if (nodeLabel === 'Property' && definitionPreScan.callable.has(definitionNameKey)) {
          // Only a CALLABLE collapses a property. Consulting the wider
          // `nonValue` set here would let a property suppress itself, and would
          // let an annotated Python attribute lose to its own bare-assignment
          // twin — the property must outrank `Variable`, not tie with it.
          continue;
        }
      }

      // #2735: the graph ID uses the binding wrapper, but the source position
      // follows the callable inside it. A decoded literal is still a named method.
      // Anonymous functions with inferred names keep their own expression position.
      const startPosition =
        definitionNode &&
        isOverloadableCallable(nodeLabel) &&
        (!inferredFunctionName || literalMethod)
          ? boundCallableStartPosition(
              definitionNode,
              nodeName,
              nodeLabel,
              parsedFile?.localDefs,
              nameNode,
            )
          : definitionNode?.startPosition;
      const startLine =
        startPosition !== undefined
          ? mapRow(startPosition.row)
          : nameNode
            ? mapRow(nameNode.startPosition.row)
            : mapRow(0);
      const startColumn = startPosition?.column ?? nameNode?.startPosition.column ?? 0;

      // Compute enclosing class BEFORE node ID — needed to qualify method IDs
      const needsOwner =
        nodeLabel === 'Method' ||
        nodeLabel === 'Constructor' ||
        nodeLabel === 'Property' ||
        nodeLabel === 'Function';
      // A Property declared inside a function/lambda BODY is a function-LOCAL
      // binding (e.g. Kotlin `val (a,b) = pair` or a `for ((k,v) in m)` loop
      // destructuring emitted as `@definition.property` to dodge the local-symbol
      // pruner), NOT a class member. Such locals must not get a HAS_PROPERTY owner
      // edge from the enclosing class. Detect them by walking from the def node:
      // if a function-like ancestor is reached BEFORE any class container, the
      // property is enclosed by a function. Language-agnostic — genuine class
      // fields sit directly in the class body with no intervening function, so
      // they are unaffected (#1919 review CF3).
      //
      // EXCEPTION: a constructor PARAMETER property (TypeScript
      // `constructor(public name: string)`) is also enclosed by a function, but
      // it IS a class member — it is reached through the parameter list, not the
      // executable body. So only strip the owner when the property is NOT inside
      // a parameter list of that function (i.e. it's a body local).
      const propOwnerNode = nameNode || definitionNode;
      // A Property is function-local (and must NOT get a class HAS_PROPERTY owner)
      // when its nearest enclosing executable body — reached before any class
      // container — is a function/accessor/initializer body, AND it is not a
      // constructor parameter-property (rescued by the param-list carve-out).
      // Uses LOCAL_SCOPE_BODY_NODE_TYPES (not FUNCTION_NODE_TYPES): the latter
      // mis-includes Dart bare signatures (over-stripping accessors) and omits
      // Kotlin/Swift init+accessor bodies (under-stripping their locals) — see
      // the #1919 review of this guard.
      const isFunctionLocalProperty =
        nodeLabel === 'Property' &&
        propOwnerNode !== undefined &&
        findAncestorBeforeBoundary(
          propOwnerNode,
          LOCAL_SCOPE_BODY_NODE_TYPES,
          CLASS_CONTAINER_TYPES,
        ) !== null &&
        findAncestorBeforeBoundary(
          propOwnerNode,
          PARAMETER_LIST_NODE_TYPES,
          LOCAL_SCOPE_BODY_NODE_TYPES,
        ) === null;
      const enclosingClassInfo =
        needsOwner && !isFunctionLocalProperty
          ? cachedFindEnclosingClassInfo(nameNode || definitionNode, file.path, provider)
          : null;
      const enclosingClassId =
        enclosingClassInfo?.qualifiedClassId ?? enclosingClassInfo?.classId ?? null;
      // A Method with no enclosing class container is owned by a NAMED binding
      // instead: an object literal (`const service = { load() {} }`) or, since
      // the #2723 follow-up, a prototype assignment
      // (`Foo.prototype.bar = function () {}`). Both resolve the owner from the
      // syntax rather than from an ancestor walk, and both are language-shaped
      // helpers behind the provider's own label decision — shared code here
      // only asks "does this Method name an owner".
      // `Property` joins `Method` here because object-literal KEYS are now
      // indexed (A1/A5), and a key is owned by the object that holds it exactly
      // as a literal's function-valued member is. Without it, two config
      // objects in one file sharing a key name (`httpConfig.timeoutMs` and
      // `dbConfig.timeoutMs`) generate the same `Property:<file>:timeoutMs` id
      // and COLLAPSE INTO ONE node — two distinct settings become one symbol,
      // and the merged name then looks workspace-unique to name inference,
      // which resolves reads of it to a node representing both.
      const objectLiteralBindingInfo =
        !enclosingClassId &&
        (nodeLabel === 'Function' || nodeLabel === 'Method' || nodeLabel === 'Property') &&
        definitionNode
          ? findObjectLiteralBindingInfo(definitionNode, file.path, {
              includeOwnerName:
                shouldObjectOwnerQualifyCallable(nodeLabel) || nodeLabel === 'Property',
            })
          : null;
      const objectLiteralOwnerInfo =
        !enclosingClassId &&
        (nodeLabel === 'Function' || nodeLabel === 'Method' || nodeLabel === 'Property') &&
        definitionNode
          ? (findMemberAssignmentOwnerInfo(definitionNode, file.path) ??
            objectLiteralBindingInfo ??
            // R3-4: an anonymous literal in return position is owned by the
            // function whose shape it is. Last in the chain so a variable-bound
            // literal keeps its existing owner and its existing id.
            (nodeLabel === 'Property' ? findReturnShapeOwnerInfo(definitionNode, file.path) : null))
          : null;
      const isArrayContainedObjectCallable =
        !enclosingClassId &&
        shouldObjectOwnerQualifyCallable(nodeLabel) &&
        definitionNode !== undefined &&
        isArrayContainedObjectLiteralMember(definitionNode);
      // Provenance for narrowing (R3-4). A return shape is a real definition but
      // the weaker one, and the unique-name pass ranks declared anchors above it
      // so indexing these cannot change an answer that already resolved.
      const returnShapeProperty =
        nodeLabel === 'Property' && definitionNode !== undefined && definitionNode !== null
          ? isReturnShapeProperty(definitionNode)
          : false;

      // #1978: hoisted ABOVE qualifiedName/node-id (load-bearing order) so a
      // class-like node can key its id by its fully-qualified path. Derived from
      // the SAME extractQualifiedName the owner edge uses → owner id == node id.
      const classNodeForSymbol = definitionNode || nameNode;
      const qualifiedTypeName =
        extractedClassSymbol?.qualifiedName ??
        (classNodeForSymbol && provider.classExtractor?.isTypeDeclaration(classNodeForSymbol)
          ? (provider.classExtractor.extractQualifiedName(classNodeForSymbol, nodeName) ?? nodeName)
          : // #1991: LOCKSTEP with parsing-processor.ts — qualify a Ruby `module`
            // (Trait) via the scope walk so same-tail nested mixin modules get
            // distinct ids on the worker path too. Gated on qualifiedNodeId.
            isQualifiableScopeLabel(nodeLabel) &&
              provider.classExtractor?.qualifiedNodeId === true &&
              classNodeForSymbol
            ? (provider.classExtractor.qualifyScopeName?.(classNodeForSymbol, nodeName) ??
              undefined)
            : undefined);

      // Qualify method/property IDs with enclosing class name to avoid collisions.
      // Class-like nodes use their own fully-qualified path as the id key when the
      // language enables qualifiedNodeId (#1978); everything else is unchanged.
      // #1982: LOCKSTEP with parsing-processor.ts — a Rust inherent-impl with an
      // UNSCOPED bare target is keyed by the enclosing `mod_item` scope so the
      // worker-path Impl node id matches the sequential path and the owner walk.
      // #2699: a callable nested inside another callable is qualified by the
      // enclosing callable, so a function-local closure stops colliding with a
      // same-named file-level function.
      // Applies to VALUES as well as callables since #2699 closed A1: a
      // top-level `const handler` and a function-local `const handler`
      // otherwise collapse onto one `Const:v.ts:handler`, which was the
      // issue's original complaint and is unreachable from a callable-only
      // gate. `isPositionQualifiedLocalLabel` is the single definition of that
      // set, shared with resolution in `ids.ts` — the two phases disagreeing
      // silently drops edges rather than failing (#2714).
      // Same helper as the caller-attribution phase — see `enclosingCallablePrefix`.
      //
      // A CLASS MEMBER must never gain a local prefix, and the plain walk is not
      // enough to guarantee that once `Property`/`Static` are in the set. A
      // TypeScript constructor PARAMETER PROPERTY —
      // `constructor(private readonly port: Port)` — reaches the constructor's
      // `method_definition` THROUGH the parameter list, and `method_definition`
      // is in LOCAL_SCOPE_BODY_NODE_TYPES, so the walk hits it BEFORE any class
      // boundary and re-keys a genuine field as `C.constructor.port@r:c`. That
      // silently empties the `C.port` slot every `impact` / `rename` / FTS
      // consumer addresses, and the class still asserts HAS_PROPERTY against it.
      //
      // `isFunctionLocalProperty` above already encodes the correct test (a
      // parameter-list ancestor reached before any local-scope body means NOT
      // function-local); reuse that exclusion here rather than spelling a second
      // rule, so the owner-edge decision and the id decision cannot disagree.
      const isParameterScopedMember =
        (nodeLabel === 'Property' || nodeLabel === 'Static') &&
        definitionNode !== undefined &&
        findAncestorBeforeBoundary(
          definitionNode,
          PARAMETER_LIST_NODE_TYPES,
          LOCAL_SCOPE_BODY_NODE_TYPES,
        ) !== null;
      const nestedCallablePrefix =
        isPositionQualifiedLocalLabel(nodeLabel) && definitionNode && !isParameterScopedMember
          ? enclosingCallablePrefix(definitionNode, file.path, provider)
          : undefined;

      const rustImplQualifiedName =
        nodeLabel === 'Impl' &&
        definitionNode?.type === 'impl_item' &&
        nameNode?.type === 'type_identifier'
          ? qualifyRustImplTargetByModScope(definitionNode, nodeName)
          : undefined;

      const qualifiedNameBeforeModScope =
        inferredFunction?.identityName !== undefined && callableNode
          ? callableOwnQualifiedName(callableNode, file.path, provider)
          : rustImplQualifiedName !== undefined
            ? rustImplQualifiedName
            : // #1991: LOCKSTEP — include Trait so a Ruby mixin module's qualified
              // scope id keys the worker-path node, matching the sequential path.
              (isClassLikeLabel || isQualifiableScopeLabel(nodeLabel)) &&
                (extractedClassSymbol?.qualifiedNodeId ??
                  provider.classExtractor?.qualifiedNodeId) === true &&
                qualifiedTypeName !== undefined
              ? qualifiedTypeName
              : nestedCallablePrefix !== undefined && definitionNode
                ? nestedCallableQualifiedName(nestedCallablePrefix, definitionNode, nodeName)
                : enclosingClassInfo
                  ? `${memberOwnerName(enclosingClassInfo)}.${nodeName}`
                  : // A member whose owner is named by the assignment rather than
                    // by an enclosing container (`Foo.prototype.bar = …`) qualifies
                    // by that owner, so two constructors in one file that both
                    // define `bar` stay distinct nodes.
                    objectLiteralOwnerInfo?.ownerName !== undefined
                    ? `${objectLiteralOwnerInfo.ownerName}.${nodeName}`
                    : isArrayContainedObjectCallable
                      ? positionQualifiedCallableName(nodeName, startPosition)
                      : nodeName;

      // #2742: qualify by the enclosing `mod` chain, so two same-named items at
      // different module depths in one file are DISTINCT nodes. Without this,
      // `mod inner { fn dispatch }` and a crate-root `fn dispatch` both keyed
      // `Function:<file>:dispatch`, first-wins — so a correctly resolved call
      // into the inline module still rendered as a self-loop, and `impact`
      // reported the real callee as unreached.
      //
      // Keyed purely on the `mod_item` node type, exactly as the impl-target
      // qualifier above (#1982) already is, so it is a no-op for every language
      // whose grammar has no such node. The impl branch already applied it and
      // is left alone rather than qualified twice.
      //
      // Scoped to items that sit on NEITHER side of an owner edge, because only
      // the id is re-keyed here — the anchor is minted independently by
      // `findEnclosingClassInfo` and does not move with it:
      //
      //   - `!enclosingClassInfo` excludes the MEMBER side. A method already
      //     carries its owner's name (`Inner.method`), and for an unscoped
      //     inherent impl that owner is mod-scoped by the impl qualifier above,
      //     so qualifying the member again would break the byte-for-byte
      //     agreement #1975/#1982 established.
      //   - `!MEMBER_OWNER_NODE_TYPES.has(...)` excludes the OWNER side. A
      //     `struct` / `trait` / `enum` / `impl` declared directly in a `mod` has
      //     no enclosing class, so the member-side guard alone let it through
      //     while its own anchor stayed bare — `mod engine { struct Config { … } }`
      //     minted `Struct:<file>:engine.Config` against a `HAS_PROPERTY` edge
      //     anchored on `Struct:<file>:Config`, dangling every field. The same
      //     gap put `impl a::Inner` inside a `mod` back on the #1975 rake this
      //     helper's own docblock warns about: the impl branch above deliberately
      //     fires only for an UNSCOPED `type_identifier`, and this gate was
      //     picking up the scoped targets it had just excluded.
      //   - `nestedCallablePrefix === undefined` excludes an item inside a
      //     CALLABLE. `fn wrapper() { mod helper { fn dispatch } }` composed the
      //     mod segment outermost — `helper.wrapper.dispatch@2:8` — inverting the
      //     real nesting, because the mod prefix is prepended to a name the
      //     enclosing-callable pass has already qualified. Nothing dangled (the
      //     `@line:col` suffix keeps such ids unique on its own, which is also why
      //     the mod segment adds no identity here), but the path read as a lie
      //     about the source. Skipping is the honest answer; reordering would mean
      //     interleaving two qualifier passes for a shape that only ever produces
      //     already-unique ids.
      //
      // Same-named members on same-named types in sibling modules therefore
      // still collapse, as do the containers themselves — unchanged from before
      // this fix, and owned by the owner edge rather than worked around here.
      const qualifiesByEnclosingModScope =
        rustImplQualifiedName === undefined &&
        definitionNode !== undefined &&
        !MEMBER_OWNER_NODE_TYPES.has(definitionNode.type) &&
        nestedCallablePrefix === undefined &&
        !enclosingClassInfo &&
        objectLiteralOwnerInfo?.ownerName === undefined;
      const qualifiedName =
        qualifiesByEnclosingModScope && definitionNode !== undefined
          ? qualifyByEnclosingModScope(definitionNode, qualifiedNameBeforeModScope)
          : qualifiedNameBeforeModScope;

      // Extract method metadata BEFORE generating node ID — parameterCount is needed
      // to disambiguate overloaded methods via #<arity> suffix in the ID.
      let declaredType: string | undefined;
      let methodProps: Record<string, unknown> = {};
      let arityForId: number | undefined; // raw param count for ID, even for variadic
      let defMethodMap: Map<string, MethodInfo> | undefined;
      let defMethodInfo: MethodInfo | undefined;
      if (nodeLabel === 'Function' || nodeLabel === 'Method' || nodeLabel === 'Constructor') {
        // Use MethodExtractor for method metadata — provides parameterCount, parameterTypes,
        // returnType, isAbstract/isFinal/annotations, visibility, and more.
        let enrichedByMethodExtractor = false;
        if (provider.methodExtractor && definitionNode) {
          const classNode =
            findEnclosingClassNodeOrFileOwner(definitionNode, provider, file.path) ??
            findClassNodeByQualifiedName(definitionNode, provider);
          if (classNode) {
            const methodMap = getMethodInfo(classNode, provider, {
              filePath: file.path,
              language,
            });
            const defLine = definitionNode.startPosition.row + 1;
            const info = methodMap?.get(
              methodInfoKey(nodeName, defLine, definitionNode.startPosition.column),
            );
            if (info) {
              enrichedByMethodExtractor = true;
              arityForId = arityForIdFromInfo(info);
              methodProps = buildMethodProps(info);
              defMethodMap = methodMap;
              defMethodInfo = info;
            }
          }
        }

        // For top-level methods (e.g. Go method_declaration), try extractFromNode
        if (
          !enrichedByMethodExtractor &&
          provider.methodExtractor?.extractFromNode &&
          definitionNode
        ) {
          const info = provider.methodExtractor.extractFromNode(definitionNode, {
            filePath: file.path,
            language,
          });
          if (info) {
            enrichedByMethodExtractor = true;
            arityForId = arityForIdFromInfo(info);
            methodProps = buildMethodProps(info);
            defMethodInfo = info;
          }
        }
      }

      // Providers opt free functions into the same signature identity scheme
      // used by owned callables. A signature stays stable when overloads are added.
      const freeFunctionOverloads =
        nodeLabel === 'Function' &&
        enclosingClassId === null &&
        provider.overloadsFreeFunctions === true;
      const receiverQualifier =
        nodeLabel === 'Method' && definitionNode
          ? provider.receiverQualifier?.(definitionNode)
          : undefined;
      // When same-arity collisions exist, append ~type1,type2 for further disambiguation.
      const needsAritySuffix =
        nodeLabel === 'Method' ||
        nodeLabel === 'Constructor' ||
        (nodeLabel === 'Function' && enclosingClassId !== null) ||
        freeFunctionOverloads;
      let arityTag = needsAritySuffix && arityForId !== undefined ? `#${arityForId}` : '';
      if (freeFunctionOverloads || receiverQualifier) {
        arityTag = freeFunctionOverloadIdTag(
          arityForId,
          methodProps.parameterTypes as string[] | undefined,
        );
      } else if (arityTag && defMethodMap && defMethodInfo) {
        const groups = getMethodCollisionGroups(defMethodMap);
        arityTag += typeTagForId(
          defMethodMap,
          nodeName,
          arityForId,
          defMethodInfo,
          language,
          groups,
        );
        arityTag += constTagForId(defMethodMap, nodeName, arityForId, defMethodInfo, groups);
      }
      if (defMethodInfo?.graphIdSuffix !== undefined) arityTag = defMethodInfo.graphIdSuffix;
      if (receiverQualifier) {
        arityTag += `~receiver:${receiverQualifier}`;
        methodProps.receiverQualifier = receiverQualifier;
      }
      const parameterShapeTag =
        nodeLabel === 'Function' || nodeLabel === 'Method'
          ? parameterShapeIdTag(
              methodProps.parameterTypes as string[] | undefined,
              methodProps.parameterTypeClasses as ParameterTypeClass[] | undefined,
              freeFunctionOverloads || arityTag.includes('~'),
            )
          : '';
      const classTemplateArguments =
        extractedClassSymbol?.templateArguments ??
        provider.classExtractor?.extractTemplateArgumentsFromCapture?.({
          captureMap,
          definitionNode,
          nameNode,
        }) ??
        (captureMap['template-arguments']
          ? extractTemplateArguments(captureMap['template-arguments'].text)
          : undefined) ??
        (nameNode && nameNode.text ? extractTemplateArguments(nameNode.text) : undefined);
      const classTemplateTag =
        (nodeLabel === 'Class' ||
          nodeLabel === 'Struct' ||
          nodeLabel === 'Interface' ||
          nodeLabel === 'Enum' ||
          nodeLabel === 'Record') &&
        classTemplateArguments !== undefined &&
        classTemplateArguments.length > 0
          ? templateArgumentsIdTag(classTemplateArguments)
          : '';
      // SFINAE / `requires`-clause aware ID disambiguation (issue #1579).
      // Function-template overloads with identical parameterTypes but
      // mutually-exclusive constraints (e.g. `enable_if_t<is_integral_v<T>>`
      // vs `enable_if_t<is_floating_point_v<T>>`) need distinct graph nodes
      // so the constraint-filter step in `narrowOverloadCandidates` has two
      // candidates to narrow between. Without this tag they collapse to a
      // single Function node and the SFINAE call resolves to only one edge
      // regardless of which overload's constraint holds. This mirrors the
      // sequential `parsing-processor` path removed in #1983 — the worker is
      // now the sole parse path, so it must stamp the constraint tag and the
      // `templateConstraints` node property the resolver looks up by re-
      // hashing the def's constraints (see graph-bridge ids.ts / node-lookup.ts).
      let parsedTemplateConstraints: unknown = undefined;
      let constraintsTag = '';
      if (
        (nodeLabel === 'Function' || nodeLabel === 'Method') &&
        provider.extractTemplateConstraints !== undefined &&
        definitionNode
      ) {
        try {
          parsedTemplateConstraints = provider.extractTemplateConstraints(definitionNode);
          if (parsedTemplateConstraints !== undefined) {
            constraintsTag = templateConstraintsIdTag(parsedTemplateConstraints);
          }
        } catch (err) {
          // Optional C++ template-constraint enrichment: fall back to no tag, but
          // surface the failure (#2264) — matches the CFG-build warning above.
          reportWarning(
            `Template-constraint extraction failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
          );
          parsedTemplateConstraints = undefined;
          constraintsTag = '';
        }
      }
      const nodeId = generateId(
        nodeLabel,
        `${file.path}:${qualifiedName}${classTemplateTag}${arityTag}${parameterShapeTag}${constraintsTag}`,
      );

      let description: string | undefined;
      try {
        description = provider.descriptionExtractor?.(nodeLabel, nodeName, captureMap);
      } catch (err) {
        // A throw here (an unexpected tree-sitter node shape, a provider bug) must
        // NOT propagate — it would escape processFileGroup to the language-group
        // catch, which treats any throw as "parser unavailable" and silently drops
        // every remaining file in the group. Mirrors the extractTemplateConstraints
        // guard above (#2286 review).
        reportWarning(
          `Description extraction failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
        );
        description = undefined;
      }

      let frameworkHint = definitionNode
        ? detectFrameworkFromAST(language, (definitionNode.text || '').slice(0, 300))
        : null;

      // Suppress Spring framework hint for methods inside interfaces
      // (Feign clients, JAX-RS proxies are consumers, not providers)
      if (frameworkHint && definitionNode) {
        let classCheck = definitionNode.parent;
        while (classCheck) {
          if (classCheck.type === 'interface_declaration') {
            frameworkHint = null;
            break;
          }
          if (classCheck.type === 'class_declaration' || classCheck.type === 'program') {
            break;
          }
          classCheck = classCheck.parent;
        }
      }

      // Decorators appear on lines immediately before their definition; allow up to
      // MAX_DECORATOR_SCAN_LINES gap for blank lines / multi-line decorator stacks.
      const MAX_DECORATOR_SCAN_LINES = 5;
      if (definitionNode) {
        const defStartLine = definitionNode.startPosition.row;
        for (
          let checkLine = defStartLine - 1;
          checkLine >= Math.max(0, defStartLine - MAX_DECORATOR_SCAN_LINES);
          checkLine--
        ) {
          const dec = fileDecorators.get(checkLine);
          if (dec) {
            // Use first (closest) decorator found for framework hint
            if (!frameworkHint) {
              frameworkHint = {
                framework: 'decorator',
                entryPointMultiplier: 1.2,
                reason: `@${dec.name}${dec.arg ? `("${dec.arg}")` : ''}`,
              };
            }
            // Emit tool definition if this is a @tool decorator
            if (dec.isTool) {
              result.toolDefs.push({
                filePath: file.path,
                toolName: nodeName,
                description: (dec.arg || description || '').slice(0, 200),
                lineNumber: mapRow(definitionNode.startPosition.row),
                handlerNodeId: nodeId,
              });
            }
            fileDecorators.delete(checkLine);
          }
        }
      }

      // Property metadata extraction (not needed before nodeId — Properties don't overload)
      if (nodeLabel === 'Property' && definitionNode) {
        // FieldExtractor is the single source of truth when available
        if (provider.fieldExtractor && typeEnv) {
          const classNode = findEnclosingClassNodeOrFileOwner(definitionNode, provider, file.path);
          if (classNode) {
            const fieldMap = getFieldInfo(classNode, provider, {
              typeEnv,
              symbolTable: NOOP_SYMBOL_TABLE,
              filePath: file.path,
              language,
            });
            const info = selectFieldInfo(
              fieldMap?.get(nodeName),
              definitionNode.startPosition.row + 1,
              definitionNode.startPosition.column,
            );
            if (info) {
              declaredType = info.type ?? undefined;
              // Mutate methodProps BEFORE the `{...methodProps}` spread below —
              // rawDeclaredType is the verbatim generic type text (U1, PR #2200).
              if (info.rawDeclaredType !== undefined) {
                methodProps.rawDeclaredType = info.rawDeclaredType;
              }
              if (info.initializerType !== undefined) {
                methodProps.initializerType = info.initializerType;
              }
              // Field annotations ('@Name' strings, U2 PR #2200) — omit when empty.
              if (info.annotations !== undefined && info.annotations.length > 0) {
                methodProps.annotations = info.annotations;
              }
              methodProps.visibility = info.visibility;
              methodProps.isStatic = info.isStatic;
              methodProps.isReadonly = info.isReadonly;
            }
          }
        }
      }

      // Variable/Const/Static metadata extraction via VariableExtractor
      if (
        (nodeLabel === 'Const' || nodeLabel === 'Static' || nodeLabel === 'Variable') &&
        definitionNode &&
        provider.variableExtractor
      ) {
        let variableInfoByName = variableInfoCache.get(definitionNode.startIndex);
        if (!variableInfoByName) {
          const varCtx: VariableExtractorContext = {
            filePath: file.path,
            language,
          };
          variableInfoByName = new Map(
            provider.variableExtractor
              .extractAll(definitionNode, varCtx)
              .map((info) => [info.name, info]),
          );
          variableInfoCache.set(definitionNode.startIndex, variableInfoByName);
        }
        const varInfo = variableInfoByName.get(nodeName);
        if (varInfo) {
          if (varInfo.type) declaredType = varInfo.type;
          methodProps.visibility = varInfo.visibility;
          methodProps.isStatic = varInfo.isStatic;
          methodProps.isConst = varInfo.isConst;
          methodProps.isMutable = varInfo.isMutable;
          methodProps.scope = varInfo.scope;
        }
      }

      const isExported =
        language === SupportedLanguages.Vue && isVueSetup
          ? isVueSetupTopLevel(nameNode || definitionNode)
          : cachedExportCheck(provider.exportChecker, nameNode || definitionNode, nodeName);
      if (definitionNode && provider.definitionPropertiesExtractor) {
        const definitionProperties = runDefinitionPropertiesExtractor(
          provider.definitionPropertiesExtractor,
          {
            nodeLabel,
            nodeName,
            filePath: file.path,
            definitionNode,
            parsedImports: parsedFile?.parsedImports ?? [],
            isExported,
          },
          (error) =>
            reportWarning(
              `Definition property extraction failed for ${file.path}:${nodeName}: ${error instanceof Error ? error.message : String(error)}`,
            ),
        );
        if (definitionProperties !== undefined) Object.assign(methodProps, definitionProperties);
      }

      result.nodes.push({
        id: nodeId,
        label: nodeLabel,
        properties: mergeCanonicalDefinitionProperties(methodProps, {
          name: nodeName,
          filePath: file.path,
          startLine,
          ...(isOverloadableCallable(nodeLabel) || nodeLabel === 'Property' ? { startColumn } : {}),
          ...storedDefinitionRange(provider, definitionNode, nodeLabel, startLine, mapRow),
          language: language,
          isExported,
          ...(qualifiedTypeName !== undefined ? { qualifiedName: qualifiedTypeName } : {}),
          ...(classTemplateArguments !== undefined && classTemplateArguments.length > 0
            ? { templateArguments: classTemplateArguments }
            : {}),
          ...(parsedTemplateConstraints !== undefined
            ? { templateConstraints: parsedTemplateConstraints }
            : {}),
          ...(frameworkHint
            ? {
                astFrameworkMultiplier: frameworkHint.entryPointMultiplier,
                astFrameworkReason: frameworkHint.reason,
              }
            : {}),
          ...(description !== undefined ? { description } : {}),
          ...(declaredType !== undefined ? { declaredType } : {}),
          ...(returnShapeProperty ? { fromReturnShape: true, isDetail: true } : {}),
        }),
      });

      // Keep actual emitted identities; providers must not reconstruct graph IDs.
      if (nameNode && (nodeLabel === 'Function' || nodeLabel === 'Method')) {
        callableBindings.set(nameNode.id, nodeId);
      }

      // enclosingClassId already computed above (before nodeId generation)
      const ownerId = enclosingClassId ?? objectLiteralOwnerInfo?.ownerId;

      result.symbols.push({
        filePath: file.path,
        name: nodeName,
        nodeId,
        type: nodeLabel,
        ...(qualifiedTypeName !== undefined
          ? { qualifiedName: qualifiedTypeName }
          : enclosingClassInfo && enclosingClassId === null
            ? { qualifiedName }
            : {}),
        parameterCount: methodProps.parameterCount as number | undefined,
        requiredParameterCount: methodProps.requiredParameterCount as number | undefined,
        parameterTypes: methodProps.parameterTypes as string[] | undefined,
        parameterTypeClasses: methodProps.parameterTypeClasses as ParameterTypeClass[] | undefined,
        returnType: methodProps.returnType as string | undefined,
        ...(declaredType !== undefined ? { declaredType } : {}),
        ...(classTemplateArguments !== undefined && classTemplateArguments.length > 0
          ? { templateArguments: classTemplateArguments }
          : {}),
        ...(ownerId !== undefined ? { ownerId } : {}),
        visibility: methodProps.visibility as string | undefined,
        isStatic: methodProps.isStatic as boolean | undefined,
        isReadonly: methodProps.isReadonly as boolean | undefined,
        isAbstract: methodProps.isAbstract as boolean | undefined,
        isFinal: methodProps.isFinal as boolean | undefined,
        ...(methodProps.isDeleted !== undefined
          ? { isDeleted: methodProps.isDeleted as boolean }
          : {}),
        ...(methodProps.isVirtual !== undefined
          ? { isVirtual: methodProps.isVirtual as boolean }
          : {}),
        ...(methodProps.isOverride !== undefined
          ? { isOverride: methodProps.isOverride as boolean }
          : {}),
        ...(methodProps.isAsync !== undefined ? { isAsync: methodProps.isAsync as boolean } : {}),
        ...(methodProps.isPartial !== undefined
          ? { isPartial: methodProps.isPartial as boolean }
          : {}),
        ...(methodProps.annotations !== undefined
          ? { annotations: methodProps.annotations as string[] }
          : {}),
      });

      // Class-like definitions register their AST node id → graph node id for
      // provider.synthesizeStructureMembers. The definition node is the same
      // type-declaration AST node that the provider-specific planner receives.
      if (
        isClassLikeLabel &&
        definitionNode &&
        provider.classExtractor?.isTypeDeclaration(definitionNode)
      ) {
        classOwnersByNodeId.set(definitionNode.id, nodeId);
      }

      // Object-literal callables remain file definitions as well as members of
      // their exported binding. Class members still use HAS_METHOD alone.
      const isTopLevelObjectCallable =
        objectLiteralBindingInfo?.ownerName !== undefined &&
        shouldObjectOwnerQualifyCallable(nodeLabel);
      if (ownerId === undefined || isTopLevelObjectCallable) {
        const fileId = generateId('File', file.path);
        const relId = generateId('DEFINES', `${fileId}->${nodeId}`);
        result.relationships.push({
          originFilePath: file.path,
          id: relId,
          sourceId: fileId,
          targetId: nodeId,
          type: 'DEFINES',
          confidence: EdgeConfidence.fileDefinition,
          reason: '',
        });
      }

      // ── HAS_METHOD / HAS_PROPERTY: link member to enclosing class ──
      if (ownerId !== undefined) {
        const memberEdgeType = nodeLabel === 'Property' ? 'HAS_PROPERTY' : 'HAS_METHOD';
        result.relationships.push({
          originFilePath: file.path,
          id: generateId(memberEdgeType, `${ownerId}->${nodeId}`),
          sourceId: ownerId,
          targetId: nodeId,
          type: memberEdgeType,
          confidence: EdgeConfidence.memberOwnership,
          reason: objectLiteralOwnerInfo
            ? 'object literal member belongs to exported object binding'
            : '',
        });
      }

      // ── Fetch wrapper detection: functions that call fetch() or forward their URL ──
      if (nodeLabel === 'Function' && definitionNode && provider.extractFetchWrapperFacts) {
        wrapperFunctions.push({ name: nodeName, node: definitionNode });
        if (parsedFile && !httpFailed) {
          try {
            const facts = provider.extractFetchWrapperFacts(
              definitionNode,
              nameNode,
              parsedFile,
              lineOffset,
            );
            if (
              facts &&
              (facts.seed ||
                facts.forwardsUrl ||
                facts.forwardsOptions ||
                facts.forwardsTo.length > 0 ||
                facts.moduleScope ||
                facts.urlReturn !== undefined ||
                (facts.urlArguments?.length ?? 0) > 0)
            )
              wrapperDefs.push({ filePath: file.path, functionName: nodeName, ...facts });
          } catch (err) {
            httpFailure(err);
          }
        }
      }
    }

    if (provider.extractToolDefinitions) {
      // Distinct lexical declarations can share a graph ID (for example, sibling
      // block-scoped functions). Such IDs cannot prove which handler owns a tool.
      const seenCallableIds = new Set<string>();
      const ambiguousCallableIds = new Set<string>();
      for (const nodeId of callableBindings.values()) {
        if (seenCallableIds.has(nodeId)) ambiguousCallableIds.add(nodeId);
        seenCallableIds.add(nodeId);
      }
      for (const [bindingId, nodeId] of callableBindings) {
        if (ambiguousCallableIds.has(nodeId)) callableBindings.delete(bindingId);
      }
      result.toolDefs.push(
        ...provider.extractToolDefinitions(tree, file.path, lineOffset, callableBindings),
      );
    }

    if (provider.extractViewRenderCalls) {
      result.viewRenderCalls ??= [];
      for (const site of provider.extractViewRenderCalls(tree)) {
        const call: ExtractedViewRenderCall = {
          filePath: file.path,
          viewName: site.viewName,
          lineNumber: site.lineNumber + lineOffset,
          enclosingId: requestEnclosingId(site.node),
          language,
        };
        if (site.shadowedBy !== undefined) call.shadowedBy = site.shadowedBy;
        result.viewRenderCalls.push(call);
      }
    }

    // Extract framework routes via provider detection (e.g., Laravel routes.php)
    if (provider.isRouteFile?.(file.path)) {
      const extractedRoutes = extractLaravelRoutes(tree, file.path);
      for (const r of extractedRoutes) result.routes.push(r);
    }

    if (provider.extractRouteRequireBindings) {
      const bindings = provider.extractRouteRequireBindings(tree, file.path, file.content);
      if (bindings.length > 0) {
        const target = (result.routeRequireBindings ??= []);
        for (const binding of bindings) target.push(binding);
      }
    }

    // Content-based route extraction via provider hook (path-gate lives on
    // the provider; the worker does not name languages or frameworks).
    if (provider.extractTextRoutes) {
      const textRoutes = provider.extractTextRoutes(file.path, file.content);
      for (const r of textRoutes) result.routes.push(r);
    }

    // Extract ORM queries (Prisma, Supabase)
    extractORMQueries(file.path, parseContent, result.ormQueries);

    if (provider.extractOrmFileFacts) {
      const facts = provider.extractOrmFileFacts(tree, file.path);
      if (facts) (result.ormFileFacts ??= []).push(facts);
    }

    // Extract FastAPI include_router(prefix=...) and `from <mod> import router`
    // sites. parse-impl aggregates these into a per-module prefix map and
    // injects the resolved prefix onto each ExtractedDecoratorRoute that
    // came from a `@router.<verb>` decorator. Python-only.
    if (language === SupportedLanguages.Python) {
      extractFastAPIRouterBindings(
        file.path,
        parseContent,
        result.routerIncludes,
        result.routerImports,
        (result.routerModuleAliases ??= []),
        (result.routerConstructorPrefixes ??= []),
      );
    }

    // #2391/#2980: harvest module-level string constants + import bindings via
    // the provider hook so parse-impl can resolve non-literal decorator route
    // paths cross-file. Cost-gated by the provider's syntax-driven heuristic;
    // only files that carry something resolvable (a constant definition or an
    // import binding) are emitted, keeping the aggregate bounded on large repos.
    // A provider that declares no heuristic harvests unconditionally — see
    // `shouldHarvestModuleConstants`, which owns that rule so it can be tested
    // without booting a worker.
    if (provider.extractModuleConstants && shouldHarvestModuleConstants(provider, parseContent)) {
      const constants = provider.extractModuleConstants(tree);
      const topLevelDeclarations = (
        constants as ModuleConstants & { readonly topLevelDeclarations?: unknown }
      ).topLevelDeclarations;
      if (
        constants.literals.size > 0 ||
        constants.exprs.size > 0 ||
        constants.imports.size > 0 ||
        (constants.wildcardImports?.length ?? 0) > 0 ||
        unfoldableDeclarationsOf(constants).size > 0 ||
        (topLevelDeclarations instanceof Set && topLevelDeclarations.size > 0)
      ) {
        (result.moduleConstants ??= []).push({ filePath: file.path, constants });
      }
    }

    if (parsedFile && !httpFailed) {
      try {
        const calls = provider.extractFetchWrapperCalls?.(tree, parsedFile, lineOffset);
        const reexports = provider.extractFetchWrapperReexports?.(tree, parsedFile, lineOffset);
        const routeFacts = provider.extractRouteFacts?.(tree, parsedFile, lineOffset, locations);
        // Every hook runs before anything is recorded: one that throws leaves
        // none of the file's facts behind.
        const urlConstants = provider.extractFetchUrlConstants?.(tree, parsedFile, lineOffset);
        for (const call of calls ?? []) {
          // The wrapper call is a request site too (#3644): record the callable
          // that holds it, as the direct fetch sites do.
          const callNode = tree.rootNode.descendantForPosition(call.callPosition);
          const callEnclosingId = requestEnclosingId(callNode);
          (result.fetchWrapperCalls ??= []).push({ ...call, enclosingId: callEnclosingId });
        }
        for (const reexport of reexports ?? [])
          (result.fetchWrapperReexports ??= []).push(reexport);
        if (urlConstants?.length) {
          result.fetchUrlConstants ??= [];
          // A loop, not spread arguments: a generated file may export thousands.
          for (const constant of urlConstants) result.fetchUrlConstants.push(constant);
        }
        if (routeFacts)
          (result.routeFacts ??= []).push({
            filePath: file.path,
            facts: routeFacts,
            routePosition,
          });
      } catch (err) {
        httpFailure(err);
      }
    }
    if (parsedFile && !httpFailed) for (const def of wrapperDefs) result.fetchWrapperDefs.push(def);
    else {
      // A request site is a capture and stays; the base its URL opens with and the mount
      // evidence are HTTP facts, withdrawn together, including the ones recorded before the failure.
      for (let i = firstFetchCall; i < result.fetchCalls.length; i++)
        withdrawHttpFacts(result.fetchCalls[i]);
      // These records stand for unknown facts. With `seed` false and nothing
      // forwarded they never prove a wrapper; they only make a name-only
      // match, a barrel or an import that may reach this file decline.
      for (const { name, node } of wrapperFunctions)
        result.fetchWrapperDefs.push({
          filePath: file.path,
          functionName: name,
          definitionId: `${file.path}:${node.startPosition.row + lineOffset + 1}:${node.startPosition.column}`,
          moduleScope: true,
          exportedNames: [name],
          seed: false,
          forwardsUrl: false,
          forwardsTo: [],
        });
    }

    // Language-specific decorator route extraction via provider hook.
    // The provider's extractDecoratorRoutes walks the AST for framework-specific
    // route patterns (e.g., Java Spring class-level prefix joining). Routes are
    // appended to decoratorRoutes for the routes phase to emit as Route nodes.
    if (provider.extractDecoratorRoutes) {
      const frameworkRoutes = provider.extractDecoratorRoutes(tree, file.path, lineOffset);
      for (const r of frameworkRoutes) result.decoratorRoutes.push(r);
    }

    // Project-wide route-inheritance type collection via provider hook (#2288).
    // The per-file SharedSpringType views are aggregated by the parse phase,
    // which then resolves interface-inherited routes cross-file.
    if (provider.extractRouteInheritanceTypes) {
      const springTypes = provider.extractRouteInheritanceTypes(tree, file.path);
      if (springTypes.length > 0) (result.springTypes ??= []).push(...springTypes);
    }

    if (provider.synthesizeStructureMembers) {
      const synthetic = provider.synthesizeStructureMembers(tree, file.path, classOwnersByNodeId);
      for (const node of synthetic.nodes) {
        result.nodes.push({
          ...node,
          properties: {
            ...node.properties,
            ...(typeof node.properties.startLine === 'number'
              ? { startLine: mapRow(node.properties.startLine) }
              : {}),
            ...(typeof node.properties.endLine === 'number'
              ? { endLine: mapRow(node.properties.endLine) }
              : {}),
          },
        } as ParsedNode);
      }
      for (const sym of synthetic.symbols) {
        result.symbols.push(sym as ParsedSymbol);
      }
      for (const rel of synthetic.relationships) {
        result.relationships.push({ ...rel, originFilePath: file.path } as ParsedRelationship);
      }
    }
  }
};

// ============================================================================
// Worker message handler — supports sub-batch streaming
// ============================================================================

/** Accumulated result across sub-batches */
let accumulated: ParseWorkerResult = {
  nodes: [],
  relationships: [],
  symbols: [],
  calls: [],
  assignments: [],
  routes: [],
  fetchCalls: [],
  fetchWrapperDefs: [],
  decoratorRoutes: [],
  routerIncludes: [],
  routerImports: [],
  routerConstructorPrefixes: [],
  routerModuleAliases: [],
  toolDefs: [],
  ormQueries: [],
  constructorBindings: [],
  fileScopeBindings: [],
  parsedFiles: [],
  skippedLanguages: {},
  cfgSkipped: {},
  fileCount: 0,
};
let cumulativeProcessed = 0;
// `mergeResult` (+ its `appendAll`) lives in ./result-merge.ts (extracted so it
// can be unit-tested without importing this entry module).

// Signal the pool that worker-side initialization (parser imports, language
// grammars, type-env setup, all helper modules) is complete and the message
// handler below is about to be attached. The pool's `waitForWorkerReady`
// resolves on this handshake — without it, a worker that crashes during
// top-of-script init slips past pool startup (Node's `online` event fires
// before the script body runs) and the pool only notices via the first
// dispatch's idle timeout (~30s). Emit once; the dispatch handler treats
// any subsequent `ready` message as a benign no-op.
//
// Native postMessage carries the ready handshake — Node's structured
// clone delivers `{type:'ready'}` to the pool's waitForWorkerReady
// listener directly. The pool drops the slot if this isn't seen within
// `WORKER_READY_TIMEOUT_MS` (5s), so emitting it AFTER all top-of-script
// init (imports, native binding loads, type-env setup) completes is the
// load-bearing signal that this worker is ready for dispatch.
bootstrapLog('ready sent');
parentPort!.postMessage({ type: 'ready' });

// Module-scope `TextDecoder` for sub-batch content. The pool sends each
// file's content as a `Uint8Array` (zero-copy ArrayBuffer transfer); we
// decode to string lazily here, once per file, before handing to
// tree-sitter. Hoisted to module scope so we don't allocate a new
// ICU-backed decoder per sub-batch — `TextDecoder.decode()` is
// stateless across calls and safe to share.
const sharedContentDecoder = new TextDecoder('utf-8');

/**
 * Convert the pool's sub-batch `files` array (content as `Uint8Array`,
 * transferred zero-copy) into the `ParseWorkerInput[]` shape
 * `processBatch` expects (content as `string`). This is the one place
 * the UTF-8 decode happens — runs on the worker thread in parallel with
 * continued main-thread work.
 */
function decodeSubBatchFiles(files: ParseWorkerInput<string | Uint8Array>[]): ParseWorkerInput[] {
  return files.map((f) => ({
    path: f.path,
    ...(f.cacheKey === undefined ? {} : { cacheKey: f.cacheKey }),
    ...(f.parseContext === undefined ? {} : { parseContext: f.parseContext }),
    // Test scaffolding (the writeReadyWorker preamble that wraps
    // parentPort.on) may already convert content to string before
    // calling here; tolerate both shapes so the same worker code
    // exercises real and synthetic dispatches.
    content: typeof f.content === 'string' ? f.content : sharedContentDecoder.decode(f.content),
  }));
}

let firstTaskLogged = false;
parentPort!.on('message', (msg: WorkerIncomingMessage) => {
  if (!firstTaskLogged) {
    firstTaskLogged = true;
    bootstrapLog('first task received');
  }
  try {
    // Sub-batch mode: { type: 'sub-batch', files: [...] }
    if (msg.type === 'sub-batch') {
      const files = decodeSubBatchFiles(msg.files);
      if (FILE_RESULTS_ENABLED) {
        // Scheduling remains batched. Extraction and encoding are file-local,
        // so neither worker assignment nor a neighbour's edit changes ownership.
        for (const file of files) {
          const before = warningSequence;
          const result = processBatch([file]);
          const key = file.cacheKey;
          if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
            throw new Error(`Missing per-file parser identity for ${file.path}`);
          }
          let encoded: EncodedFileResult | undefined;
          try {
            const facts = encodeFileResultSection(key, file.path, 'facts', {
              ...result,
              parsedFiles: [],
            });
            const scopes = encodeFileResultSection(key, file.path, 'scopes', result.parsedFiles);
            if (facts && scopes)
              encoded = {
                key,
                path: file.path,
                facts,
                scopes,
                cacheable:
                  before === warningSequence &&
                  result.fileCount === 1 &&
                  !result.scopeExtractionFailures?.length &&
                  !result.skippedPaths?.length &&
                  Object.keys(result.skippedLanguages).length === 0,
              };
          } catch {
            /* Optional encoding: deliver the original result uncached. */
          }
          if (!encoded) {
            // Preserve the existing clone-recovery policy for this file before
            // nesting its uncached fallback; partial scope objects are dropped.
            const { skipped } = makeWorkerResultCloneSafe(
              result as unknown as Record<string, unknown>,
              {
                dropWholeElement: new Set(['parsedFiles']),
                skipFields: new Set(['skippedPaths']),
              },
            );
            if (skipped.length) {
              if (process.env.GITNEXUS_STRICT_CLONE === '1') {
                throw new Error(
                  `GITNEXUS_STRICT_CLONE: ${skipped.map((s) => `${s.path}: ${s.reason}`).join('; ')}`,
                );
              }
              result.skippedPaths = [...(result.skippedPaths ?? []), ...skipped];
              reportWarning(
                `Sanitized uncached output for ${file.path}: ${skipped.map((s) => s.reason).join('; ')}`,
              );
            }
          }
          // Retain diagnostics on the ordinary result channel. Consumers can
          // report skips without deserializing all encoded graph facts.
          const telemetry = processBatch([]);
          telemetry.fileCount = result.fileCount;
          telemetry.skippedLanguages = result.skippedLanguages;
          telemetry.cfgSkipped = result.cfgSkipped;
          telemetry.skippedPaths = result.skippedPaths;
          telemetry.scopeExtractionFailures = result.scopeExtractionFailures;
          telemetry.fileResults = [
            encoded ? { key, path: file.path, encoded } : { key, path: file.path, raw: result },
          ];
          mergeResult(accumulated, telemetry);
          cumulativeProcessed += result.fileCount;
          parentPort!.postMessage({ type: 'progress', filesProcessed: cumulativeProcessed });
        }
      } else {
        const result = processBatch(files, (filesProcessed) => {
          parentPort!.postMessage({
            type: 'progress',
            filesProcessed: cumulativeProcessed + filesProcessed,
          });
        });
        cumulativeProcessed += result.fileCount;
        mergeResult(accumulated, result);
      }
      // Signal ready for next sub-batch
      parentPort!.postMessage({ type: 'sub-batch-done' });
      return;
    }

    // Flush: send accumulated results
    if (msg.type === 'flush') {
      // #1983 parallel serialization: when a store path is configured, write
      // this job's ParsedFiles to our own disk shard HERE (at the flush
      // boundary, where `accumulated.parsedFiles` is complete) and drop them
      // from the result so the main thread never deserializes/re-serializes
      // them. Writing at flush — not per sub-batch — encodes the invariant
      // "a shard is written iff its result is delivered": a worker that dies
      // before flush wrote no shard, so the pool's job retry yields exactly
      // one. `undefined` store path keeps ParsedFiles in the result (no-store
      // fallback). The write is synchronous: blocking this dedicated worker
      // thread protects the main thread and avoids threading async through the
      // accumulate path; per-job write time is small vs the parse it follows.
      if (
        (PARSED_FILE_STORE_STORAGE_PATH || DURABLE_PARSED_FILE_STORAGE_PATH) &&
        accumulated.parsedFiles.length > 0
      ) {
        const seq = shardSeq++;
        // #2038 warm-cache coverage: ALSO write a durable, content-addressed
        // shard keyed by chunk hash so a future warm parse-cache hit (no worker
        // runs) can restore these ParsedFiles without re-parsing. Same bytes,
        // same `seq`, so durable and run-scoped shards correlate. Only when the
        // flush carried a chunk hash (content-addressed dispatch).
        if (DURABLE_PARSED_FILE_STORAGE_PATH && typeof msg.chunkHash === 'string') {
          persistDurableParsedFileShardSync(
            DURABLE_PARSED_FILE_STORAGE_PATH,
            msg.chunkHash,
            threadId,
            seq,
            accumulated.parsedFiles,
          );
        }
        if (PARSED_FILE_STORE_STORAGE_PATH) {
          const wrote = persistParsedFileShardSync(
            PARSED_FILE_STORE_STORAGE_PATH,
            `w${threadId}-${seq}`,
            accumulated.parsedFiles,
          );
          if (wrote) {
            accumulated.parsedFiles = [];
          }
        }
      }
      postResultCloneSafe(accumulated);
      // Reset for potential reuse
      accumulated = {
        nodes: [],
        relationships: [],
        symbols: [],
        calls: [],
        assignments: [],
        routes: [],
        fetchCalls: [],
        fetchWrapperDefs: [],
        decoratorRoutes: [],
        routerIncludes: [],
        routerImports: [],
        routerConstructorPrefixes: [],
        routerModuleAliases: [],
        toolDefs: [],
        ormQueries: [],
        constructorBindings: [],
        fileScopeBindings: [],
        parsedFiles: [],
        skippedLanguages: {},
        cfgSkipped: {},
        fileCount: 0,
      };
      cumulativeProcessed = 0;
      return;
    }
  } catch (err) {
    // Carry the worker-side stack across the MessageChannel, not just the
    // message. Without this, an unexpected worker throw (e.g. the minified
    // `this.#<x> is not a function` family) reaches the operator as a bare
    // one-liner with no file:line — exactly what made #2068 undebuggable. The
    // pool embeds `errorStack` into its death/circuit-breaker reason so the
    // surfaced "Phase 'parse' failed" message points at the real frame (the
    // stack's first line already carries the error's type + message). We send
    // primitive fields (not the raw Error) so a non-cloneable `cause` payload
    // can never turn the report itself into a `messageerror`. `errorStack` is
    // optional on the wire, so an older pool ignores it.
    const e = err instanceof Error ? err : new Error(String(err));
    parentPort!.postMessage({
      type: 'error',
      error: e.message,
      errorStack: e.stack,
    });
  }
});
