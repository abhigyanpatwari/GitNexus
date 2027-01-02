/**
 * Language Provider interface — the complete capability contract for a supported language.
 *
 * Each language implements this interface in a single file under `languages/`.
 * The pipeline accesses all per-language behavior through this interface.
 *
 * Design pattern: Strategy pattern with compile-time exhaustiveness.
 * The providers table in `languages/index.ts` uses `satisfies Record<SupportedLanguages, LanguageProvider>`
 * so adding a language to the enum without creating a provider is a compiler error.
 */

import type {
  SupportedLanguages,
  MroStrategy,
  CaptureMatch,
  BindingRef,
  TypeRef,
  Scope,
  ScopeId,
  ScopeKind,
  ScopeTree,
  ParsedImport,
  ParsedFile,
  ParsedTypeBinding,
  SymbolDefinition,
  Callsite,
  WorkspaceIndex,
} from 'gitnexus-shared';
import type { LanguageTypeConfig } from './type-extractors/types.js';
import type { NotebookLineSegment } from './ipynb-extractor.js';
import type { CallRouter } from './call-routing.js';
import { getQueryProvider, type QueryLanguageHooks } from './languages/query-providers.js';
import type { CallCompatibilityProvider } from './call-compatibility.js';
import type { CallExtractor } from './call-types.js';
import type { ClassExtractor } from './class-types.js';
import type { ExportChecker } from './export-detection.js';
import type { FieldExtractor } from './field-extractor.js';
import type { MethodExtractor } from './method-types.js';
import type { VariableExtractor } from './variable-types.js';
import type { SyntaxNode } from './utils/ast-helpers.js';
import type { CfgVisitor } from './cfg/types.js';
import type { CollectedCfgs } from './cfg/collect.js';
import type { RenameProvider } from './rename-provider.js';
import type { GraphNode, NodeLabel, ParameterTypeClass, RelationshipType } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../graph/types.js';
import type { MutableSemanticModel } from './model/semantic-model.js';
import type { ExtractedRoute } from './route-extractors/laravel.js';
import type { RequestLocations } from './route-extractors/request-site.js';
import type { SharedSpringType } from './route-extractors/spring-shared.js';
import type {
  ModuleConstants,
  Operand,
  RepoConstants,
} from './route-extractors/constant-resolver.js';
import type Parser from 'tree-sitter';
import type { Endpoint as SocketIoEndpoint } from './socketio-endpoint.js';
import type {
  FetchWrapperCall,
  FetchWrapperFacts,
  FetchWrapperReexport,
} from './route-extractors/fetch-wrapper.js';
import type { FetchUrlBase, FetchUrlConstant } from './route-extractors/fetch-url-base.js';
import type {
  ExtractedDecoratorRoute,
  ExtractedToolDef,
  FetchMountEvidence,
  ExtractedViewRenderCall,
} from './workers/parse-worker.js';
import type { ElementAccessRoute } from './scope-resolution/contract/scope-resolver.js';
import type { SemanticModel } from './model/semantic-model.js';

export type WorkspaceFormat = 'gomod' | 'jvm' | 'cargo';

export interface WorkspaceImport {
  readonly name: string;
  readonly isStatic: boolean;
  /** A member can be imported without a static modifier. */
  readonly mayImportMembers?: boolean;
}

/** A package declaration may only apply to a subset of the importing files. */
export interface WorkspacePackage {
  readonly name: string;
  readonly availableTo: (source: string, filePath: string) => boolean;
  /** Optional evidence for declarations that cannot occur in the same build. */
  readonly declarations?: ReadonlySet<string>;
  /** Zero-based positions of package declarations distinguishable from same-named members. */
  readonly declarationLines?: ReadonlyMap<string, number>;
  readonly isAlternativeTo?: (other: WorkspacePackage) => boolean;
}

/**
 * A declared router-framework equivalence: values of type `type` reached
 * through `importPath` are the `framework`'s router root. Framework names are
 * opaque here; the provider that owns the framework interprets them.
 */
export interface RouteFrameworkAlias {
  readonly importPath: string;
  readonly type: string;
  readonly framework: string;
}

/**
 * Cross-file router group/require binding emitted per file by a provider that
 * composes route groups across included/required route files.
 */
export interface ExtractedRouteRequireBinding {
  filePath: string;
  /** Repo-relative path to the required route file (normalized slashes). */
  requiredPath: string;
  prefix: string | null;
  namespace: string | null;
  /** True when the group namespace resets outer group namespaces. */
  namespaceResets: boolean;
  middleware: string[];
  namePrefix: string | null;
  /** Group `controller` class, when the require sits inside that group. */
  controller: string | null;
  lineNumber: number;
  /** Orders requires that share a line. */
  column: number;
  /** True for single-execution includes (`require_once` / `include_once`). */
  once: boolean;
  /** True inside a router group; false for a bare require, which loads the file as-is. */
  appliesContext: boolean;
  /** True only when the require runs whenever the code before it in the same host ran. */
  unguarded: boolean;
  /**
   * True when the require is inside a function or other body that does not run
   * just because its file was loaded. Such an edge must not hide that file's
   * own entry walk.
   */
  deferred: boolean;
}

/** User route configuration handed to provider route hooks on the main thread. */
export interface RouteHookConfig {
  /** Declared router-framework aliases; empty when none are configured. */
  readonly routeFrameworkAliases?: readonly RouteFrameworkAlias[];
  /** Callee designators (`pkg.Wrap`) whose first argument is the real handler. */
  readonly routeHandlerWrappers?: readonly string[];
}

/** What a provider's {@link LanguageProviderConfig.resolveRouteHandler} can see. */
export interface RouteHandlerResolutionHookContext {
  readonly routeHookConfig?: RouteHookConfig;
  /** The model after every file has been parsed; scope resolution has not run. */
  readonly model: SemanticModel;
  /**
   * Every workspace file the import bound to `localName` in `fromFile` resolves
   * to. `[]` when the name is not a unique import binding or the import does
   * not resolve inside the workspace (stdlib, third-party).
   */
  readonly importTargetsFor: (fromFile: string, localName: string) => readonly string[];
}
import type { SpringNonHttpHandlerFact } from './frameworks/spring/non-http-handlers.js';
import type { SpringMessageProducerFact } from './frameworks/spring/message-producers.js';

/** One file's captured Spring async messaging facts, in both directions. */
export interface SpringMessagingFacts {
  /** Callables carrying a listener annotation — the inbound side. */
  readonly handlers: readonly SpringNonHttpHandlerFact[];
  /** Messaging-template publishes — the outbound side. */
  readonly producers: readonly SpringMessageProducerFact[];
}

// ── Shared type aliases ────────────────────────────────────────────────────
/** The syntax endpoint and, when the final line contains following code, its exact source slice. */
export type DefinitionEndPosition = SyntaxNode['endPosition'] &
  Pick<GraphNode['properties'], 'sharedLineSource'>;

/** Tree-sitter query captures: capture name → AST node (or undefined if not captured). */
export type CaptureMap = Record<string, SyntaxNode | undefined>;

export interface DefinitionPropertiesContext {
  readonly nodeLabel: NodeLabel;
  readonly nodeName: string;
  readonly filePath: string;
  readonly definitionNode: SyntaxNode;
  readonly parsedImports: readonly ParsedImport[];
  readonly isExported: boolean;
}

export type DefinitionPropertiesExtractor = (
  context: DefinitionPropertiesContext,
) => Readonly<Record<string, unknown>> | undefined;

export interface RuntimeCallableIdentity {
  readonly name: string;
  readonly descriptorParameterTypes: readonly string[] | undefined;
}

/**
 * Optional language-owned bridge from runtime/compiler symbol identities to
 * source graph symbols. Framework importers use this instead of naming
 * languages or reproducing compiler conventions in shared ingestion code.
 */
export interface RuntimeSymbolStrategy {
  /** Runtime owner names that may contain this callable/property. */
  readonly callableOwnerAliases?: (
    node: GraphNode,
    owner: GraphNode | undefined,
  ) => readonly string[];
  /** Whether a runtime callable identity can conservatively identify a node. */
  readonly matchesCallable: (node: GraphNode, runtime: RuntimeCallableIdentity) => boolean;
}

/** Run optional provider enrichment without allowing one hook failure to drop
 * the rest of the worker's language batch. */
export function runDefinitionPropertiesExtractor(
  extractor: DefinitionPropertiesExtractor,
  context: DefinitionPropertiesContext,
  onError: (error: unknown) => void,
): Readonly<Record<string, unknown>> | undefined {
  try {
    return extractor(context);
  } catch (error) {
    onError(error);
    return undefined;
  }
}

/** Provider metadata is additive; graph identity and source-location fields
 * supplied by the worker remain authoritative. */
export function mergeCanonicalDefinitionProperties<
  TCanonical extends Readonly<Record<string, unknown>>,
>(
  providerProperties: Readonly<Record<string, unknown>>,
  canonicalProperties: TCanonical,
): Record<string, unknown> & TCanonical {
  return { ...providerProperties, ...canonicalProperties } as Record<string, unknown> & TCanonical;
}

export interface ProviderSemanticNode {
  readonly id: string;
  readonly label: NodeLabel;
  readonly properties: {
    readonly name: string;
    readonly filePath: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly language: SupportedLanguages;
    readonly isExported: boolean;
    readonly qualifiedName?: string;
    readonly parameterCount?: number;
    readonly requiredParameterCount?: number;
    readonly parameterTypes?: readonly string[];
    readonly parameterTypeClasses?: readonly ParameterTypeClass[];
    readonly returnType?: string;
    readonly declaredType?: string;
    readonly visibility?: string;
    readonly isStatic?: boolean;
    readonly isReadonly?: boolean;
    readonly [key: string]: unknown;
  };
}

export type ProviderSemanticRelationshipType = Extract<
  RelationshipType,
  'DECLARES' | 'DEFINES' | 'HAS_METHOD' | 'HAS_PROPERTY'
>;

export interface ProviderSemanticRelationship {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly type: ProviderSemanticRelationshipType;
  readonly confidence: number;
  readonly reason: string;
}

export interface ProviderSemanticSymbol {
  readonly filePath: string;
  readonly name: string;
  readonly nodeId: string;
  readonly type: NodeLabel;
  readonly qualifiedName?: string;
  readonly parameterCount?: number;
  readonly requiredParameterCount?: number;
  readonly parameterTypes?: readonly string[];
  readonly parameterTypeClasses?: readonly ParameterTypeClass[];
  readonly returnType?: string;
  readonly declaredType?: string;
  readonly ownerId?: string;
  readonly visibility?: string;
  readonly isStatic?: boolean;
  readonly isReadonly?: boolean;
}

export interface ProviderSemanticGraph {
  readonly nodes: readonly ProviderSemanticNode[];
  readonly relationships: readonly ProviderSemanticRelationship[];
  readonly symbols: readonly ProviderSemanticSymbol[];
}

// ── Strategy tag types ─────────────────────────────────────────────────────
// NOTE: `MroStrategy` is defined in `gitnexus-shared` and re-exported above
// so `core/ingestion/model/resolve.ts` can consume it without importing from
// this file (which would pull in the full language-registry dependency graph).

/** Configuration for AST-based framework detection patterns. */
export interface AstFrameworkPatternConfig {
  framework: string;
  entryPointMultiplier: number;
  reason: string;
  patterns: string[];
}

/**
 * Everything a language needs to provide.
 * Required fields must be explicitly set; optional fields have defaults
 * applied by defineLanguage().
 */
/**
 * Should the parse worker run {@link LanguageProviderConfig.extractModuleConstants}
 * on this file?
 *
 * Exported so the DECISION is testable without booting a worker. It encodes the
 * one rule that is easy to get backwards: a provider that declares no
 * `moduleConstantHeuristic` harvests unconditionally. Writing the gate as
 * `provider.moduleConstantHeuristic?.(content)` reads `undefined` as "skip" and
 * silently disables the hook for every provider without a heuristic — which is
 * exactly how Python's already-shipped harvest was turned off (#2391/#2980).
 */
export function shouldHarvestModuleConstants(
  provider: Pick<LanguageProvider, 'extractModuleConstants' | 'moduleConstantHeuristic'>,
  content: string,
): boolean {
  if (!provider.extractModuleConstants) return false;
  return !provider.moduleConstantHeuristic || provider.moduleConstantHeuristic(content);
}

/**
 * Everything a {@link LanguageProviderConfig.postParse} hook may read or mutate: the merged graph, the
 * populated semantic model, and the repository root. Hooks mutate `graph`/`model` in place.
 */
export interface PostParseContext {
  readonly graph: KnowledgeGraph;
  readonly model: MutableSemanticModel;
  readonly repoPath: string;
}

/** Attribute a file-to-file IMPORTS edge to a particular type using verified source. */
export interface TypeImportAttribution {
  readonly supportsFile: (filePath: string) => boolean;
  /** Conservative text prefilter for an import that can omit the type's name. */
  readonly implicitImportSyntax?: { readonly marker: string; readonly pattern: string };
  readonly createClassifier: (target: {
    ownerPath: string;
    name: string;
    readOwner: () => Promise<string | undefined>;
  }) => Promise<
    (
      filePath: string,
      source: string,
      resolvedImports: ReadonlySet<string>,
    ) => boolean | undefined | Promise<boolean | undefined>
  >;
}

/** Source declarations can identify individual members of a normally ignored directory. */
export interface DeclaredSourceDirectory {
  readonly directoryName: string;
  /** Map the directory or one of its possible owner files to the directory. */
  directoryFor(relativePath: string, watching?: boolean): string | undefined;
  /** Each group lists the alternative file spellings of a single declaration,
   * relative to the ignored directory. Only read owners selected by the source. */
  fileCandidates(context: {
    readonly directory: string;
    readonly readSource: (relativePath: string) => string | undefined;
    /** Immediate names in a visible directory. Directory names end with a slash.
     * Changes under this directory invalidate the declaration snapshot. */
    readonly readDirectory?: (relativePath: string) => Iterable<string>;
    /** A preliminary probe does not establish a declared owner for the watcher. */
    readonly exists: (relativePath: string, mode?: 'probe') => boolean;
    /** Creation or removal changes resolution even if the source is ignored. */
    readonly watchPresence?: (relativePath: string) => void;
  }): readonly (readonly string[])[];
}

/** Select independent first-pass captures when a provider cannot rescan a file. */
export interface RouteRetention {
  route(capture: ExtractedDecoratorRoute): boolean;
  inheritance(capture: SharedSpringType): SharedSpringType | undefined;
}

interface LanguageProviderConfig {
  /** Source-level endpoints used by opt-in Socket.IO group contract extraction. */
  readonly socketIoEndpoints?: (
    tree: Parser.Tree,
    source: string,
    filePath: string,
    origin?: string,
  ) => SocketIoEndpoint[];
  readonly callCompatibility?: CallCompatibilityProvider;
  // ── Identity ──────────────────────────────────────────────────────
  readonly id: SupportedLanguages;
  /** File extensions that map to this language (e.g., ['.ts', '.tsx']) */
  readonly extensions: readonly string[];
  /** Related inputs that produce graph facts in a standalone phase without using this grammar. */
  readonly additionalIndexedExtensions?: ReadonlySet<string>;
  /** Persisted file-to-file IMPORTS reasons that do not imply initialization order. */
  readonly nonInitializingImportReasons?: readonly string[];

  /**
   * Files with the same provider-local key are re-examined together when any
   * member changes, is added, or is deleted. Resolution can change edges
   * between untouched members even without an import or current graph edge.
   * A member (or a file importing one) is rewritten when its graph rows differ
   * from the rows recorded at its last write, so a key may be as wide as the
   * whole language without turning every edit into a full database write.
   * Derive the key from the path alone: deleted files have no current source.
   * This only widens incremental invalidation, not semantic resolution scope.
   */
  readonly incrementalResolutionGroup?: (filePath: string) => string | undefined;

  /**
   * Whether a repository-relative path names a build configuration file this
   * provider's import resolution reads (a module manifest, path-alias or
   * autoload map). Editing one can re-target imports between files that did
   * not change, so every file of this provider becomes a rewrite candidate
   * with the same row-digest check as a resolution group. The path is any
   * scanned file, including deleted ones; decide from the path alone.
   */
  readonly isResolutionConfigFile?: (filePath: string) => boolean;

  /**
   * Repository-relative files this provider's resolution configuration was
   * built from that {@link isResolutionConfigFile} cannot name from the path
   * alone, such as a base configuration reached through `extends` under any
   * file name. Read from the repository as it is now, so it covers what the
   * resolver would follow on this run, including paths it tried and did not
   * find. A changed or deleted file in the list counts as a changed
   * configuration file.
   */
  readonly readResolutionConfigFiles?: (repoPath: string) => Promise<readonly string[]>;

  /** Entry-point function name patterns specific to this language.
   *  Merged with universal patterns at runtime for process detection scoring.
   *  Default: [] (only universal patterns apply). */
  readonly entryPointPatterns?: readonly RegExp[];

  /** AST-based framework detection patterns for this language.
   *  Used by detectFrameworkFromAST to identify framework entry points.
   *  Default: [] (no AST framework detection for this language). */
  readonly astFrameworkPatterns?: readonly AstFrameworkPatternConfig[];

  // ── Parser ────────────────────────────────────────────────────────
  /** Parse strategy: 'tree-sitter' (default) uses AST parsing via tree-sitter.
   *  'standalone' means the language has its own regex-based processor and
   *  should be skipped by the tree-sitter pipeline (e.g., COBOL, Markdown). */
  readonly parseStrategy?: 'tree-sitter' | 'standalone';
  /** Tree-sitter query strings for definitions, imports, calls, heritage.
   *  Required for tree-sitter languages; empty string for standalone processors. */
  readonly treeSitterQueries: string;
  /** Optional fixed subset for cold workers. Only opt in when the parsed root
   * proves the omitted patterns cannot match. The full query always wins once cached. */
  readonly compactTreeSitterQuery?: {
    readonly source: string;
    readonly appliesTo: (root: Parser.SyntaxNode) => boolean;
  };
  /** Extract the terminal name from a nested `@name.declarator` in a definition query. */
  readonly declaratorName?: (declarator: SyntaxNode) => SyntaxNode | null;

  /**
   * Optional source-text transform that runs **before** tree-sitter parses the file.
   *
   * Used to elide language constructs that confuse the grammar without affecting
   * source-position fidelity — e.g., Unreal Engine reflection macros (`UCLASS`,
   * `UFUNCTION`, `MODULENAME_API`) in C++ headers that prevent the parser from
   * recognising class/function names correctly.
   *
   * **Length / position preservation:** the returned string MUST have the same
   * JavaScript `.length` as the input AND preserve every newline (`\n`/`\r`)
   * position byte-for-byte. Implementations replace elided characters with
   * ASCII spaces while leaving newlines untouched. With this contract:
   *
   *   - tree-sitter's reported `startPosition.row`/`startPosition.column`
   *     match the original file exactly (line/column come from newline counts)
   *   - `startIndex`/`endIndex` match the original file exactly, whatever the
   *     elided text contains. The Node binding parses a JavaScript string as
   *     UTF-16 (`TSInputEncodingUTF16LE`) and reports indices and columns in
   *     UTF-16 code units (the native byte offset divided by 2), so they are
   *     JavaScript string offsets and an equal `.length` keeps them aligned.
   *
   * Code that slices source with these indices must therefore slice the
   * JavaScript string, never its UTF-8 bytes.
   *
   * Must be a pure function — same input always yields the same output, and
   * re-applying it to its own output changes nothing.
   *
   * Applied by the parse worker (`parse-worker.ts`), by `extractParsedFile`
   * (`scope-extractor-bridge.ts`) on the parse-cache-miss path, and by the
   * embedding parse (`embeddings/ast-utils.ts`, which does not go through the
   * bridge). Any *new* path that re-parses a file must apply it too, or the two
   * halves of the pipeline analyze different programs — and note the set is not
   * closed today: language-owned re-parse helpers reached through other
   * provider hooks (e.g. `populateRangeBindings`) still see raw text.
   * `test/unit/preprocess-source-parity.test.ts` pins the bridge equivalence.
   *
   * Default: undefined (no preprocessing — `file.content` is parsed verbatim).
   */
  readonly preprocessSource?: (sourceText: string, filePath: string) => string;

  /** Recover a grammar ambiguity from a degraded tree. A replacement must
   * preserve the original source text and offsets for every reported node. */
  readonly recoverParseTree?: (tree: Parser.Tree, sourceText: string) => Parser.Tree;

  /** Buffer whose coordinates appear in reference-edge identities, when they
   * are not original-file coordinates. The ingestion guard checks bounds in
   * this buffer but reports original source provenance as unverified.
   * Return null when coordinates are only partly mapped and no single buffer
   * can validate their spans; these stay unverified. Return undefined for
   * references already expressed in the original file. */
  readonly referenceSourceText?: (
    sourceText: string,
    filePath: string,
  ) => string | null | undefined;

  /** Select the native grammar for a pre-extracted embedded script. */
  readonly selectEmbeddedGrammar?: (scriptLanguage: string) => Parser.Language;

  /**
   * Runtime/compiler identity reconciliation for framework metadata. The
   * central importer owns ambiguity handling; providers only supply aliases
   * and language-specific callable compatibility.
   */
  readonly runtimeSymbolStrategy?: RuntimeSymbolStrategy;

  /**
   * Optional content-based language classifier. The filename detector remains
   * the default source of truth; this hook lets a provider claim ambiguous
   * files only when the source text carries language-specific evidence.
   *
   * Used for extensions shared by several languages, where mapping the suffix
   * globally would steal files from an existing provider. Implementations must
   * be deterministic and conservative: false negatives are acceptable, false
   * positives change which parser and resolver consumes the file.
   *
   * Default: undefined (provider never overrides filename detection).
   */
  readonly classifyFileContent?: (filePath: string, sourceText: string) => boolean;

  /**
   * Cheap path-only prefilter for `classifyFileContent`. When supplied, callers
   * can avoid loading source text for files this provider would never claim.
   *
   * Default: undefined (only callers that already have content invoke
   * `classifyFileContent`).
   */
  readonly shouldClassifyFileContent?: (filePath: string) => boolean;

  // ── Core (required) ───────────────────────────────────────────────
  /** Type extraction: declarations, initializers, for-loop bindings */
  readonly typeConfig: LanguageTypeConfig;
  /** Export detection: is this AST node a public/exported symbol? */
  readonly exportChecker: ExportChecker;

  /**
   * Does a stored `false` from `exportChecker` prove file privacy? A function
   * can confirm this against the indexed file content; missing content must
   * retain the fallback. The graph flag is NOT SymbolDefinition's tri-state
   * export evidence: JS/TS export clauses and CommonJS can also store false.
   * True for Swift `private`/`fileprivate`, a Zig declaration without
   * `pub` (an `export fn` without `pub` is recorded true for its C linkage, so
   * `false` never hides an FFI symbol).
   *
   * Absent where `false` is a narrower fact than "file-private": Java
   * package-private, C# and Kotlin `internal`, Go lowercase (the rest of the
   * package / assembly / module still sees it); Python and Dart `_name` (a
   * convention, `from m import _x` works and a Dart `part` shares its
   * library's privates); Rust (a child module reaches `super::` privates);
   * C/C++ (`static` or an anonymous namespace in a header is visible to every
   * file that `#include`s it).
   *
   * Read by consumers that drop a file-level fallback for a not-exported
   * symbol — the owning-file seed of `impact` (#3602) — which must otherwise
   * keep the fallback and over-approximate rather than miss a dependant. A
   * capability on the provider rather than a language set in `mcp/`: the
   * meaning of a stored `isExported` is a property of the language.
   *
   * Default: undefined, read as `false`.
   */
  readonly notExportedIsFilePrivate?:
    | boolean
    | ((filePath: string, content: string) => boolean | Promise<boolean>);

  /** Limit upstream type importers to proven uses. Omit to traverse the owning file. */
  readonly typeImportAttribution?: TypeImportAttribution;

  // ── Calls & Imports (optional) ────────────────────────────────────
  /** Call routing for languages that express imports/heritage as calls (e.g., Ruby).
   *  Default: no routing (all calls are normal call expressions). */
  readonly callRouter?: CallRouter;
  /** Language-specific transformation of raw import path text before resolution.
   *  Called after sanitization. E.g., Kotlin appends wildcard suffixes.
   *  Default: undefined (no preprocessing). */
  readonly importPathPreprocessor?: (cleaned: string, importNode: SyntaxNode) => string;

  /** Project format that can own a source file in workspace discovery. */
  readonly workspaceFormat?: (fileName: string) => WorkspaceFormat | null;

  /** Importable package declared by a workspace source, if any. */
  readonly readWorkspacePackage?: (source: string, filePath: string) => WorkspacePackage | null;

  /** Resolve package entry points and re-exports against known workspace files. */
  readonly workspaceModuleResolver?: {
    resolveFile(stem: string, files: ReadonlySet<string>): string | null;
    resolveRequire?(
      stem: string,
      files: ReadonlySet<string>,
      directoryMain?: string,
    ): string | null;
    matchSubpathMap(
      paths: ReadonlyMap<string, readonly string[]>,
      specifier: string,
    ): readonly string[] | null;
  };

  /** Source imports used to link projects in a workspace manifest. Providers that
   * return qualified member uses may report declarations first. A false return for
   * every declaration lets them skip the member-use scan. */
  readonly readWorkspaceImports?: (
    source: string,
    filePath: string,
    onImport?: (importPath: string, alias?: string) => boolean,
  ) => readonly WorkspaceImport[];

  // ── Enclosing owner resolution ─────────────────────────────────
  /** Resolve a container node during enclosing-owner tree walks.
   *  Called when a CLASS_CONTAINER_TYPES node is found while walking up.
   *  - Return a different SyntaxNode to remap the container (e.g., Ruby
   *    singleton_class → enclosing class/module).
   *  - Return null to skip this container and keep walking up.
   *  - Omit (undefined) to use the container node as-is (default).
   *  Default: undefined (no remapping). */
  readonly resolveEnclosingOwner?: (node: SyntaxNode) => SyntaxNode | null;

  /** Name an owner declared outside this member's lexical container.
   *  Consulted for each ancestor during the enclosing-owner walk. The name
   *  qualifies member identities, but carries no graph id: ownership is
   *  resolved by `ScopeResolver.populateWorkspaceOwners` after all files load.
   *  Default: undefined (owners are derived from lexical containers). */
  readonly resolveDetachedOwnerName?: (node: SyntaxNode) => string | undefined;

  /** Key a type declaration in the per-tree owner index. When looking up
   * a detached definition, the completed index is available to resolve
   * each enclosing type. These keys never become graph IDs. */
  readonly classOwnerKey?: (
    node: SyntaxNode,
    qualifiedName: string,
    owners?: ReadonlyMap<string, SyntaxNode>,
  ) => string;

  /**
   * The type a whole FILE declares, when the language makes the file itself
   * a type (Zig: a `.zig` file with top-level fields is a struct whose name
   * is the file stem — `Page.zig` declares `Page`, and `page.getArena()`
   * dispatches onto the file's top-level `fn getArena(self: *Page)`).
   *
   * Consulted by the enclosing-owner walk when it reaches the tree root
   * without meeting a container, and by the class/method/field extractors
   * for the owner name. Return `null` for a file that is only a namespace.
   * The name is the class-like node's name (`Struct:<file>:<name>`), so the
   * owner id and the node id agree by construction.
   * Default: undefined (a file never owns members). */
  readonly resolveFileTypeOwner?: (
    root: SyntaxNode,
    filePath: string,
  ) => { readonly name: string; readonly label: NodeLabel } | null;

  /**
   * For languages whose member owner is not a syntactic ancestor container
   * (members declared by a call or assignment expression): return the node the
   * method/field extractors read members from, or `null`.
   *
   * Consulted by the enclosing-owner slot after the container walk and
   * `resolveFileTypeOwner` (the same slot as the file-owner hook).
   * Default: undefined. */
  readonly resolveMemberOwnerNode?: (definitionNode: SyntaxNode) => SyntaxNode | null;

  /**
   * The type a CONTAINER node declares, when the language names it from its
   * context rather than from a name child of the node — a binding wrapper,
   * an enclosing callable, an ordinal among anonymous siblings (Zig:
   * `const T = struct {…}` is `T`; a function-local `const R = struct {…}`
   * inside `fn string` is `string$R`; `struct { fn lessThan … }.lessThan`
   * passed to a sort is `<fn>$1`).
   *
   * Consulted by the enclosing-owner walk for every `CLASS_CONTAINER_TYPES`
   * node it meets (after `resolveEnclosingOwner` remapping), BEFORE the
   * generic name-child derivation; return `null` to fall back to it. The name
   * must be the one the class-like node is minted under
   * (`<label>:<file>:<name>`), so a member's owner id and the node id agree
   * by construction.
   * Return `false` when this container has no published type and its members
   * must stay separate from every enclosing class.
   * Default: undefined (containers are named by the generic derivation). */
  readonly resolveContainerTypeOwner?: (
    container: SyntaxNode,
    filePath: string,
  ) => { readonly name: string; readonly label: NodeLabel } | null | false;

  // ── Enclosing function resolution ───────────────────────────────
  /** Resolve the enclosing function name + label from an AST ancestor node
   *  that is NOT a standard FUNCTION_NODE_TYPE.  For languages where the
   *  function body is a sibling of the signature (e.g. Dart: function_body ↔
   *  function_signature are siblings under program/class_body), the default
   *  parent walk cannot find the enclosing function.  This hook lets the
   *  language provider inspect each ancestor and return the resolved result.
   *  Return null to continue the default walk.
   *  Default: undefined (standard parent walk only). */
  readonly enclosingFunctionFinder?: (
    ancestorNode: SyntaxNode,
  ) => { funcName: string; label: NodeLabel } | null;

  /** Free functions have distinct graph identities for each callable signature. */
  readonly overloadsFreeFunctions?: boolean;
  /** Additional receiver qualification that distinguishes member overloads with the same explicit signature. */
  readonly receiverQualifier?: (declaration: SyntaxNode) => string | undefined;

  // ── Template constraint extraction (SFINAE / `requires`) ────────────
  /**
   * Extract a per-language template-constraint payload for a templated
   * function / method definition. Used by `parsing-processor` to
   * disambiguate same-name same-arity overloads whose distinguishing
   * signal is their template constraints rather than their parameter
   * types — the canonical C++ SFINAE case (issue #1579):
   *
   *   template<class T, std::enable_if_t<is_integral_v<T>, int> = 0>
   *   void process(T);   // overload A
   *
   *   template<class T, std::enable_if_t<is_floating_point_v<T>, int> = 0>
   *   void process(T);   // overload B
   *
   * Both overloads' `parameterTypes` collapse to `['T']`, so without a
   * constraint fingerprint in the graph node ID they merge into one
   * Function node and the resolver only ever sees one candidate to
   * narrow. The hook's return value is stamped onto the node's ID via
   * `templateConstraintsIdTag()` AND stored on the node's
   * `templateConstraints` property so `resolveDefGraphId` can look up
   * the right overload by re-hashing the def's constraints at resolve
   * time.
   *
   * Returns the opaque payload (any JSON-serializable shape — the
   * producing adapter owns it; shared code MUST NOT inspect) or
   * `undefined` when no constraints exist / the node isn't a templated
   * function. Languages without SFINAE / concept semantics leave this
   * undefined and the disambiguation is a pass-through.
   *
   * Cloneability contract: the returned payload crosses the worker boundary
   * via structured clone, so it MUST be structured-clone-safe (no functions,
   * symbols, or tree-sitter `SyntaxNode`s — only plain data). Wrap the return
   * with `assertCloneable` from `workers/clone-safety.ts` so a future leak is a
   * compile error at the source instead of a runtime DataCloneError (#2143).
   */
  readonly extractTemplateConstraints?: (definitionNode: SyntaxNode) => unknown;

  // ── Labels ────────────────────────────────────────────────────────
  /** Override the default node label for definition.function captures.
   *  Return null to skip (C/C++ duplicate), a different label to reclassify
   *  (e.g., 'Method' for Kotlin), or defaultLabel to keep as-is.
   *  Default: undefined (standard label assignment). */
  readonly labelOverride?: (functionNode: SyntaxNode, defaultLabel: NodeLabel) => NodeLabel | null;

  /**
   * Suppress a definition query match after its default label is known.
   * Languages use this for syntax that represents an implicit declaration
   * unless an explicit declaration with the same semantics is present.
   *
   * `defaultLabel` is supplied so an implementation can scope itself to one
   * kind of definition; implementations whose capture map alone decides the
   * question may ignore it.
   */
  readonly shouldSkipDefinitionCapture?: (
    captureMap: CaptureMap,
    defaultLabel: NodeLabel,
  ) => boolean;

  // ── MRO ───────────────────────────────────────────────────────────
  /** MRO strategy for multiple inheritance resolution.
   *  Default: 'first-wins'. */
  readonly mroStrategy?: MroStrategy;
  /** Static and instance methods have separate override and implementation contracts. */
  readonly separateStaticAndInstanceMethods?: boolean;
  /** The structural resolver publishes all method-to-contract edges. An
   * embedded owner's interfaces need not hold for the embedding type. */
  readonly providesStructuralMethodImplementations?: boolean;
  /** Compare language-specific override annotations after ordinary type substitution.
   * A nearer CLR/ABI-identical slot can prohibit fallback to a deeper ancestor. */
  readonly overrideSignature?: {
    applies(types: readonly string[], returnType: string | undefined): boolean;
    compare(context: {
      overriding: readonly string[];
      inherited: readonly string[];
      ownMethod: GraphNode['properties'];
      baseMethod: GraphNode['properties'];
      ownFormals?: ReadonlySet<string>;
      baseFormals?: ReadonlySet<string>;
      specializeReturns: () => readonly [string | undefined, string | undefined];
    }): 'match' | 'different' | 'blocked' | undefined;
  };

  // ── Language-specific extraction hooks ────────────────────────────
  /** Call extractor for extracting call site information (calledName, callForm,
   *  receiverName, argCount, mixed chains) from @call / @call.name captures.
   *  Produced by createCallExtractor() with a per-language CallExtractionConfig.
   *  Default: undefined — if unset, no calls are extracted for this language.
   *  All tree-sitter providers MUST supply this. */
  readonly callExtractor?: CallExtractor;
  /** Field extractor for extracting field/property definitions from class/struct
   *  declarations. Produces FieldInfo[] with name, type, visibility, static,
   *  readonly metadata. Default: undefined (no field extraction). */
  readonly fieldExtractor?: FieldExtractor;
  /** Method extractor for extracting method/function definitions from class/struct/interface
   *  declarations. Produces MethodInfo[] with name, parameters, visibility, isAbstract,
   *  isFinal, annotations metadata. Default: undefined (no method extraction). */
  readonly methodExtractor?: MethodExtractor;
  /** Variable extractor for extracting metadata from module/file-scoped variable,
   *  constant, and static declarations. Produces VariableInfo with type, visibility,
   *  isConst, isStatic, isMutable metadata. Default: undefined (no variable extraction). */
  readonly variableExtractor?: VariableExtractor;
  /** Add language-owned, structured properties to a definition node. Values
   *  cross the worker boundary and must therefore be structured-clone-safe.
   *  Shared ingestion code treats these properties as opaque. */
  readonly definitionPropertiesExtractor?: DefinitionPropertiesExtractor;
  /** Extend the stored range when a definition capture anchors only the signature.
   * The original capture still supplies its identity, start, and metadata. */
  readonly definitionEndPosition?: (
    definitionNode: SyntaxNode,
    nodeLabel: NodeLabel,
  ) => DefinitionEndPosition | undefined;
  /** Class/type extractor for deriving canonical qualified names for class-like symbols.
   *  Uses the same provider-driven strategy pattern as method/field extraction so
   *  namespace/package/module rules stay language-specific. */
  readonly classExtractor?: ClassExtractor;
  /** Extract a semantic description for a definition node (e.g., PHP Eloquent
   *  property arrays, relation method descriptions).
   *  Default: undefined (no description extraction). */
  readonly descriptionExtractor?: (
    nodeLabel: NodeLabel,
    nodeName: string,
    captureMap: CaptureMap,
  ) => string | undefined;
  /** Detect if a file contains single-file framework route definitions
   *  (e.g., Laravel `routes/*.php`). When true, the parse worker extracts
   *  routes from that file in isolation via the worker's route logic.
   *  Default: undefined (no route files). */
  readonly isRouteFile?: (filePath: string) => boolean;
  /** Discover the root route file(s) for a whole-repo, cross-file routing
   *  framework (e.g. Django: manage.py → settings → ROOT_URLCONF → root urls.py).
   *  Runs once on the main thread after all files are scanned. `reader` resolves
   *  arbitrary repo-relative paths (in-memory map, then disk) so discovery never
   *  depends on which parse chunk a file landed in. Returns one repo-relative
   *  path per discoverable project (empty when the framework is absent) — a
   *  monorepo with several projects yields each project's root.
   *  Pairs with `extractRoutes`; languages with this hook are skipped by the
   *  worker's single-file `isRouteFile` path. */
  readonly discoverRootRouteFiles?: (
    files: Array<{ path: string; content?: string }>,
    contentMap?: Map<string, string>,
    reader?: (relativePath: string) => string | null,
  ) => string[];
  /** Extract routes from a root route file, following cross-file includes via
   *  `reader`. Runs on the main thread (never in the worker, which has no
   *  filesystem access). `parser` is a tree-sitter parser preloaded with this
   *  language's grammar, available for re-parsing included files.
   *  Default: undefined (no route extraction). */
  readonly extractRoutes?: (
    tree: Parser.Tree,
    filePath: string,
    reader: (relativePath: string) => string | null,
    parser?: Parser | null,
  ) => ExtractedRoute[];
  /** Extract routes from file text without an AST.
   *
   * Content-based (regex / line scan), not tree-sitter. tRPC uses this hook:
   * procedure routers are recognized from source text (`publicProcedure.query`)
   * rather than grammar captures. The parse worker calls this when the hook is
   * defined. Providers that need a path-gate apply it inside the hook.
   *
   * Default: undefined (no text-route extraction).
   */
  readonly extractTextRoutes?: (filePath: string, content: string) => ExtractedRoute[];

  /**
   * Optional case folding for controller methods. When no unique owned method
   * matches exactly, both route CALLS and handler symbols require one unique
   * match under this provider's identifier rules.
   */
  readonly normalizeRouteMethodName?: (name: string) => string;

  /**
   * Extract cross-file router group/require bindings from a parsed file
   * (AST-based, worker-side).
   */
  readonly extractRouteRequireBindings?: (
    tree: Parser.Tree,
    filePath: string,
    content: string,
  ) => ExtractedRouteRequireBinding[];

  /**
   * Expand extracted routes with cross-file router group/require bindings
   * collected across all files.
   */
  readonly applyRouteRequireContexts?: (
    routes: readonly ExtractedRoute[],
    files: Iterable<string>,
    bindings: readonly ExtractedRouteRequireBinding[],
  ) => ExtractedRoute[];

  /** Calls that render a template by name (e.g. Laravel `view('posts.show')`).
   *  The parse worker records each with its enclosing callable; the
   *  template-links phase links that callable (or the file, outside any callable) to the
   *  template. Default: undefined. */
  readonly extractViewRenderCalls?: (tree: Parser.Tree) => ViewRenderSite[];

  /**
   * Template files this provider's frameworks own, read as text, and the files
   * each one references (layouts, partials, components). The template-links
   * phase adds one IMPORTS edge per resolved file. Default: undefined.
   */
  readonly templateLinker?: TemplateLinker;

  /** Extract tool registrations after captures, using only emitted callable identities.
   * The map keys are declaration-name AST node IDs, local to this parsed tree. */
  readonly extractToolDefinitions?: (
    tree: Parser.Tree,
    filePath: string,
    lineOffset: number,
    callableBindings: ReadonlyMap<number, string>,
  ) => ExtractedToolDef[];

  /**
   * Extract routes that a parsed file declares in its own AST.
   *
   * When defined, the parse worker calls this after per-file capture processing
   * to extract route definitions that require AST-level analysis beyond
   * generic `@decorator` captures (e.g., Java Spring class-level prefix joining,
   * multi-class handling). The returned routes are appended to `decoratorRoutes`.
   *
   * Decorators are the common case and the reason for the name, but not the only
   * shape: JS/TS uses this hook for hand-rolled dispatch guards
   * (`route-extractors/dispatch-guard.ts`), where a raw `node:http` server
   * declares a route by comparing the request path to a literal, and Go uses it
   * for gin/echo verb calls (`route-extractors/go-gin-echo.ts`). Anything that
   * yields a `(path, verb, handler)` triple from one file's AST belongs here —
   * set `ExtractedDecoratorRoute.source` when the provenance is not a decorator,
   * so the `HANDLES_ROUTE` edge does not claim one.
   *
   * Default: undefined (no language-specific route extraction).
   */
  readonly extractDecoratorRoutes?: (
    tree: Parser.Tree,
    filePath: string,
    lineOffset: number,
  ) => ExtractedDecoratorRoute[];

  /** JSON-safe provider-owned facts captured from the existing AST and lexical
   * identities. Use the worker's client request locations when reporting
   * registrations from embedded sources. */
  readonly extractRouteFacts?: (
    tree: Parser.Tree,
    parsedFile: ParsedFile,
    lineOffset: number,
    locations?: RequestLocations,
  ) => unknown;

  /** Resolve project-wide provider facts before route winner selection. The
   * callback uses the language's configured ScopeResolver module resolution. */
  readonly resolveRouteFacts?: (
    files: readonly { filePath: string; facts: unknown }[],
    context: {
      readonly graph?: KnowledgeGraph;
      readonly routeHookConfig?: RouteHookConfig;
      /** Read the source of a fact-bearing file when other files settle its bindings. */
      readonly readRouteSource?: (filePath: string) => string | undefined;
      /** Displace that file's first-pass routes, including a result with zero routes. */
      readonly replaceFileRoutes?: (
        filePath: string,
        inheritance?: readonly SharedSpringType[],
        retainFirstPass?: RouteRetention,
      ) => void;
      readonly resolutionConfigFor?: (filePath: string) => unknown;
      resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[];
    },
  ) => ExtractedDecoratorRoute[];

  /** Say where routes a file already emitted are served, when only all files
   * together establish it: a prefix the application sets in another file.
   *
   * Called after {@link resolveRouteFacts}, with the same `files` array, so a
   * provider can share between the two what it builds from the facts. Returns
   * `undefined` when the project re-mounts nothing. Otherwise the returned
   * function answers, for one decorator route of those files, the routes it
   * becomes: itself, a copy under another prefix, or one copy per mount. It is
   * asked about every such route, the resolved ones included, and returns the
   * routes it does not own unchanged. */
  readonly resolveRouteMounts?: (
    files: readonly { filePath: string; facts: unknown }[],
    context: {
      resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[];
    },
  ) => ((route: ExtractedDecoratorRoute) => readonly ExtractedDecoratorRoute[]) | undefined;

  /** Resolve a transport-specific request, or reject a shadowed client. */
  readonly extractTransportRequest?: (
    tree: Parser.Tree,
    parsed: ParsedFile,
    lineOffset: number,
    root: Parser.SyntaxNode,
    argument?: Parser.SyntaxNode,
  ) => { fetchURL: string; httpMethod: string } | undefined;

  /** Request-site evidence for matching routes relocated by a provider. */
  readonly fetchMountEvidence?: (
    tree: Parser.Tree,
    parsed: ParsedFile,
    lineOffset: number,
    call: Parser.SyntaxNode,
    argument: Parser.SyntaxNode,
  ) => FetchMountEvidence;
  /** URL-bearing call candidates from the existing AST, before wrapper names
   * are known across files. Routes selects known wrappers after parsing. */
  readonly extractFetchWrapperCalls?: (
    tree: Parser.Tree,
    parsedFile: ParsedFile,
    lineOffset: number,
  ) => FetchWrapperCall[];

  /** Module exports that forward another module's export, so barrels resolve to definitions. */
  readonly extractFetchWrapperReexports?: (
    tree: Parser.Tree,
    parsedFile: ParsedFile,
    lineOffset: number,
  ) => FetchWrapperReexport[];

  /** What the leading `${name}` of a request URL template names, when it may
   * hold a path: a base read in this file, or an import resolved after parsing. */
  readonly extractFetchUrlBase?: (
    url: Parser.SyntaxNode,
    parsedFile: ParsedFile,
    lineOffset: number,
  ) => FetchUrlBase | undefined;

  /** Exported URL bases that carry a path, so a call importing one finds it. */
  readonly extractFetchUrlConstants?: (
    tree: Parser.Tree,
    parsedFile: ParsedFile,
    lineOffset: number,
  ) => FetchUrlConstant[];

  /** Dependencies that can participate in a partially initialized export. An
   * incomplete inventory leaves that export unresolved. */
  readonly snapshotDependencies?: (file: ParsedFile) => readonly string[] | undefined;

  /** Scope-aware evidence for every callable declaration, including non-wrappers. */
  readonly extractFetchWrapperFacts?: (
    definition: Parser.SyntaxNode,
    nameNode: Parser.SyntaxNode | undefined,
    parsedFile: ParsedFile,
    lineOffset: number,
  ) => FetchWrapperFacts | undefined;

  /**
   * Name of the function a route decorator captured by the worker's generic
   * `@decorator` query applies to, given the decorator's own AST node.
   *
   * The worker knows a decorator is a route decorator but not how this
   * language's grammar attaches it to a definition, so it hands the node over
   * unchanged and takes whatever the language returns. Only languages that
   * declare route handlers through the generic decorator captures need this;
   * languages with a dedicated {@link extractDecoratorRoutes} extractor
   * (JS/TS via `nest.ts`, Java via `spring.ts`) already set
   * `ExtractedDecoratorRoute.handlerName` there and should leave this undefined.
   *
   * Implementations must read their own decorated-definition shape directly and
   * return undefined for anything else — never climb ancestors to find a name,
   * since a decorator that is not attached to a function has no handler and a
   * borrowed enclosing name resolves `handlerSymbolId` to the wrong symbol. The
   * routes phase treats undefined as "fall back to the file-level edge".
   *
   * Default: undefined (no handler name from generic decorator captures).
   */
  readonly decoratorRouteHandlerName?: (decoratorNode: SyntaxNode) => string | undefined;

  /**
   * HTTP methods a route decorator captured by the worker's generic `@decorator`
   * query declares in its arguments rather than in its name. The worker emits
   * one route per method; `*` marks a route whose method is not known.
   *
   * Return undefined when the decorator's name is the verb (`@app.post`).
   *
   * Default: undefined (the verb comes from the decorator name, else `GET`).
   */
  readonly decoratorRouteMethods?: (decoratorNode: SyntaxNode) => readonly string[] | undefined;

  /** Interpret the captured path or recover one from the decorator's arguments.
   * Return a decoded literal, a constant expression for later resolution, or
   * undefined to skip this route. Without this hook the generic captures apply. */
  readonly decoratorRoutePath?: (
    decoratorNode: SyntaxNode,
    captured: SyntaxNode | undefined,
  ) =>
    | Pick<ExtractedDecoratorRoute, 'routePath' | 'routePathExpr' | 'routePathOperands'>
    | undefined;

  /**
   * Resolve a route's `handlerName` to a symbol node id, for routes this
   * language extracted. When defined, the routes phase asks this hook instead of
   * looking the name up in the route's own file — for languages whose handlers
   * routinely live in other files of the same package or module, and whose
   * visibility rules only the language knows.
   *
   * Return a node id only when exactly one definition matches; `undefined`
   * leaves the route without `handlerSymbolId` (fail-open, never a wrong
   * handler).
   *
   * Default: undefined (same-file lookup by name).
   */
  readonly resolveRouteHandler?: (
    route: ExtractedDecoratorRoute,
    context: RouteHandlerResolutionHookContext,
  ) => string | undefined;

  /**
   * Collect a project-wide, language-agnostic view of route-defining
   * class/interface declarations (`SharedSpringType`) from a parsed file.
   *
   * When defined, the parse worker calls this per file and the parse phase
   * aggregates the results, then runs a cross-file pass that resolves
   * interface-inherited routes (a concrete controller inherits the `@*Mapping`s
   * its interfaces declare) and appends them to `decoratorRoutes`. Separate from
   * `extractDecoratorRoutes` because inheritance needs all files, not one.
   *
   * Default: undefined (no interface-inheritance route resolution).
   */
  readonly extractRouteInheritanceTypes?: (
    tree: Parser.Tree,
    filePath: string,
  ) => SharedSpringType[];

  /**
   * Optional post-capture emission of synthetic structure members (nodes,
   * symbols, ownership edges) that have no AST method node — e.g. Lombok
   * accessors. Called once per file after the capture loop, at the same
   * post-capture site as {@link extractDecoratorRoutes}.
   *
   * `classOwnersByNodeId` maps in-memory tree-sitter node ids of type
   * declarations materialized in THIS file's capture loop to their graph
   * node ids. Keys are never persisted; they exist only for the duration
   * of the worker pass.
   *
   * Default: undefined (no synthetic structure members).
   */
  readonly synthesizeStructureMembers?: (
    tree: Parser.Tree,
    filePath: string,
    classOwnersByNodeId: ReadonlyMap<number, string>,
  ) => {
    nodes: ReadonlyArray<{
      id: string;
      label: string;
      properties: Record<string, unknown>;
    }>;
    symbols: ReadonlyArray<{
      filePath: string;
      name: string;
      nodeId: string;
      type: string;
      ownerId?: string;
      parameterCount?: number;
      requiredParameterCount?: number;
      parameterTypes?: string[];
      returnType?: string;
      visibility?: string;
      isStatic?: boolean;
      isAbstract?: boolean;
      isFinal?: boolean;
    }>;
    relationships: ReadonlyArray<{
      id: string;
      sourceId: string;
      targetId: string;
      type: string;
      confidence: number;
      reason: string;
    }>;
  };

  /**
   * Harvest this file's module-level string constants (#2391 core, #2980 Java
   * parity) into the language-agnostic {@link ModuleConstants} shape, so the
   * parse phase can resolve non-literal decorator route paths cross-file.
   *
   * The worker calls this when BOTH hold:
   *  - the provider declares no `moduleConstantHeuristic`, or the one it
   *    declares matched — syntax-driven, e.g. a `static final String` field or
   *    a constants-bearing import; NEVER a class-name pattern like
   *    `*Constants`, which silently drops route constants living in classes
   *    named e.g. `ApiPaths`/`Routes`, and
   *  - the extraction yields something resolvable (a literal, an expression, or
   *    an import binding), keeping the aggregate bounded on large repos.
   *
   * Default: undefined (no constant harvest; non-literal route paths of this
   * language floor to skip).
   */
  readonly extractModuleConstants?: (tree: Parser.Tree) => ModuleConstants;

  /**
   * Cheap content heuristic deciding whether the worker should run
   * {@link extractModuleConstants} on a file. Guards the harvest cost on huge
   * repos: files that cannot contribute (no constant-bearing syntax) are not
   * walked. Must be syntax-driven (field/import shape), not identifier
   * pattern-matching on class names.
   *
   * Default: undefined — harvest EVERY file of this language. A gate is opt-in
   * because getting it wrong silently drops routes that already resolve, and a
   * missed gate only costs time. Declare one only where the cost bites (Java's
   * Maven monorepos) and only after checking it against every shape
   * {@link extractModuleConstants} accepts.
   */
  readonly moduleConstantHeuristic?: (content: string) => boolean;

  /**
   * Prepare this language's harvested constants once the complete repo map is
   * available and before route operands are folded. The parse phase passes only
   * entries owned by this provider, so implementations can build one reusable
   * language-specific index and may materialize deferred bindings in place.
   *
   * Default: undefined (the harvested constants are already fold-ready).
   */
  readonly prepareRouteConstants?: (repo: RepoConstants) => void;

  /**
   * Whole-graph work that can only run once every chunk is merged and before scope resolution
   * (deferred owner resolution, package-manifest-driven export refinement). "Post-parse" means after
   * all chunks are merged but still inside the parse phase — not the later `crossFile` phase.
   *
   * Called once per analyze, only if this language has parsed files, awaited, on the main thread.
   * Mutates `ctx.graph` / `ctx.model` in place. A throw aborts the parse phase (it is not isolated,
   * because the hook mutates shared state and a swallowed mid-mutation throw could leave the graph
   * half-updated).
   *
   * Incremental analyse writes back only changed files, so a mutation of an unchanged file's nodes is
   * not persisted; a hook whose result depends on manifests that are not parsed sources needs
   * `--force` after such an edit.
   *
   * Default: undefined (nothing to do after the merge).
   */
  readonly postParse?: (ctx: PostParseContext) => void | Promise<void>;

  /**
   * Spring async messaging facts captured for one file — the listener
   * annotations that subscribe to a broker destination and the template calls
   * that publish to one.
   *
   * Both families are collected during capture and restored on the main thread
   * by {@link LanguageProviderConfig.applyCaptureSideChannel}, so they are only
   * readable AFTER scope resolution has run. The `springDestinations` phase is
   * the caller; routing through a provider hook is what keeps that phase from
   * naming a language to reach a per-language fact store.
   *
   * Default: undefined — this language captures no Spring messaging facts, and
   * the phase contributes nothing for its files.
   */
  readonly getSpringMessagingFacts?: (filePath: string) => SpringMessagingFacts;

  /**
   * Whether this language INTERPOLATES its string literals — Kotlin's
   * `"orders-$env"` and `"orders-${env}"` are string templates evaluated at
   * runtime, while Java's are ordinary characters.
   *
   * A capability rather than a language name, because shared ingestion code may
   * not branch on a language (see AGENTS.md) and because the capability is what
   * the consumer actually needs. Spring destination resolution is the caller:
   * in an interpolating language an unescaped `$` in a destination literal is a
   * runtime value and must be refused, and `"${app.topic}"` is a TEMPLATE, not
   * a Spring property placeholder — the placeholder has to be written
   * `"\${app.topic}"` there. Reading either as an address gives two unrelated
   * services one shared destination node.
   *
   * Default: false — literals are literal, `$` is a character.
   */
  readonly interpolatesStringLiterals?: boolean;

  /**
   * Fold one file's non-literal route-path operand list
   * (`routePathExpr`/`routePathOperands` of an `ExtractedDecoratorRoute`)
   * against the repo-wide, file-path-keyed constant map, or null when it cannot
   * be fully folded. An empty string represents a successfully folded empty path.
   *
   * Default: undefined (the parse phase falls back to the shared
   * language-agnostic operand fold).
   */
  readonly foldRoutePathOperands?: (
    filePath: string,
    operands: readonly Operand[],
    repo: RepoConstants,
  ) => string | null;

  /**
   * Optional provider-owned semantic graph extraction for languages whose
   * stable symbol identities cannot be represented by the generic query
   * pipeline's `(label, filePath, qualifiedName)` rule.
   *
   * Runs in the parse worker after tree-sitter has parsed the file and after
   * `extractParsedFile` has produced the scope-resolution artifact. The hook is
   * deterministic and AST-based: it receives the already-parsed tree and must
   * return plain graph nodes/relationships/symbol-table rows. Existing
   * providers leave it undefined, preserving the generic capture path exactly.
   */
  readonly extractSemanticGraph?: (
    tree: Parser.Tree,
    filePath: string,
    sourceText: string,
  ) => ProviderSemanticGraph;

  // ── Noise filtering ────────────────────────────────────────────────
  /** Built-in/stdlib names that should be filtered from the call graph for this language.
   *  Default: undefined (no language-specific filtering). */
  readonly builtInNames?: ReadonlySet<string>;

  // ── Program boundary ────────────────────────────────────────────────
  /**
   * Values, namespaces and types supplied by the runtime or standard library.
   * `classifyReceiverOrigin` uses these names to identify external calls.
   * `emitPropertyDispatchCalls` skips a matching receiver unless a local binding
   * or a declaration visible in the caller's program can replace it.
   *
   * Keep this set conservative. A false positive can hide a resolution gap
   * or a real call. `builtInNames` also filters callee names, so using it
   * here would suppress dispatch on ordinary user-defined receivers.
   */
  readonly externalReceiverNames?: ReadonlySet<string>;
  /**
   * Does this import SPECIFIER name a module the language reserves for its
   * runtime or standard library (Python `os`, Zig `std`, Java `java.util`)?
   *
   * Read ONLY by `classifyReceiverOrigin`, and only for an import that also
   * resolved to no file in the program: a name bound by such an import is
   * rooted outside the program however it is spelled locally
   * (`const s = @import("std")`). Third-party packages are NOT answered here —
   * an unresolved `fastapi` or `express` import cannot be told apart from an
   * in-program module the resolver missed, so it stays `unknown`. Default:
   * undefined (no import is evidence).
   */
  readonly isExternalModuleSpecifier?: (specifier: string) => boolean;

  // ══════════════════════════════════════════════════════════════════════════
  //  Scope-based resolution hooks (RFC #909 — Ring 1 #911)
  //
  //  All hooks below are OPTIONAL with safe defaults so existing providers
  //  continue to compile unchanged. Ring 2 (#919–#925) wires these into the
  //  central `ScopeExtractor` + finalize pipeline; Ring 3 per-language
  //  tickets implement the ones each language needs.
  //
  //  See: https://www.notion.so/346dc50b6ed281cfaacbe480bf231d50 §5.2
  // ══════════════════════════════════════════════════════════════════════════

  // ── Parse phase (per-capture interpretation) ───────────────────────

  /**
   * Emit scope captures from raw source, **pre-grouped per tree-sitter
   * query match**. Tree-sitter-based providers run a scope query
   * (embedded as a string constant in each language's `query.ts`) and
   * emit one `CaptureMatch` per query match; standalone providers
   * (COBOL) emit matches from a regex tagger. The return shape is
   * parser-agnostic: the central `ScopeExtractor` consumes
   * `CaptureMatch[]` without knowing which parser produced them.
   *
   * **Pre-grouping is the provider's job.** The extractor expects each
   * `CaptureMatch` to correspond to one logical match — e.g., an import
   * statement match carries `@import.statement` + `@import.source` +
   * `@import.name` keyed under their capture names. Providers MUST
   * preserve the tree-sitter match boundaries so the extractor's topic
   * routing (scope / declaration / import / type-binding / reference)
   * lands on coherent records.
   *
   * Required for any provider participating in scope-based resolution
   * (the sole resolution path).
   *
   * **Sync return.** Tree-sitter query execution and COBOL's regex
   * tagger are both synchronous; no current or foreseeable provider
   * needs async work inside this hook. The sync signature lets
   * `parse-worker.ts` (#920) invoke it inline in its already-sync
   * per-file loop without cascading `async` through the batch pipeline.
   *
   * Default: undefined (no scope-based captures emitted for this language).
   */
  readonly emitScopeCaptures?: (
    sourceText: string,
    filePath: string,
    /**
     * Optional pre-parsed tree-sitter Tree the caller has already
     * produced (e.g. from the parse phase's AST cache). When supplied,
     * the provider SHOULD skip its own `parser.parse(sourceText)` and
     * run its capture query against the supplied tree directly. Typed
     * as `unknown` here to avoid leaking the tree-sitter dependency
     * into the provider contract — the provider casts at use site.
     * Cache miss (parameter omitted or undefined) is always safe and
     * MUST trigger a fresh parse.
     */
    cachedTree?: unknown,
    /**
     * Optional metadata about how `sourceText` was produced.
     *
     * Most providers ignore this and treat `sourceText` as full file content.
     * Vue uses it to distinguish:
     *   - `full-file`: full `.vue` SFC source
     *   - `pre-extracted-script`: worker-preprocessed bare `<script>` content
     *
     * Default: `{ sourceKind: 'full-file' }`.
     */
    sourceMeta?: {
      readonly sourceKind?: 'full-file' | 'pre-extracted-script';
      readonly parseContext?: string;
      /**
       * The file text before `preprocessSource` rewrote it, when the rewrite
       * discards something a provider reads back (it is as long as
       * `sourceText`, so indices agree). Absent when `sourceText` is already
       * that text.
       */
      readonly originalText?: string;
      /** Explicit language of an embedded script, interpreted by its provider. */
      readonly scriptLanguage?: string;
      /** Row offset from an embedded parse buffer to graph-source positions. */
      readonly lineOffset?: number;
      /** Original zero-based source row for each embedded buffer row. */
      readonly sourceLineMap?: readonly number[];
      /** Python `.ipynb` only: JSON line segments for the pre-extracted buffer. */
      readonly notebookSegments?: readonly NotebookLineSegment[];
    },
  ) => readonly CaptureMatch[];

  /**
   * Snapshot the capture-time side-channel state that this provider's
   * `emitScopeCaptures` just populated for `filePath` into module-level maps,
   * returning a plain JSON-serializable value (or `undefined` when there is
   * nothing to carry).
   *
   * Called in the parse worker IMMEDIATELY after `emitScopeCaptures` runs for
   * a file (see `parse-worker.ts`), and the result is stored on the produced
   * `ParsedFile.captureSideChannel`. Scope-resolution on the main thread reuses
   * that serialized `ParsedFile` and skips re-extraction (#1983), so this hook
   * is how the worker-computed marks survive the worker→main boundary and the
   * disk store WITHOUT a main-thread re-parse. The main thread restores them
   * via the matching `ScopeResolver.applyCaptureSideChannel` hook.
   *
   * When extraction fails, `extractParsedFile` calls this hook once and
   * discards the result, so a provider that consumes its per-file state on
   * collection releases whatever the failed capture pass recorded.
   *
   * Cloneability contract: MUST return plain data (objects / arrays /
   * primitives — no functions, symbols, or tree-sitter `SyntaxNode`s) so it
   * survives BOTH the worker→main structured clone AND `JSON.stringify` + the
   * parsedfile-store interning reviver. Wrap the return with `assertCloneable`
   * from `workers/clone-safety.ts` so a future non-serializable leak is a
   * compile error at the source instead of a runtime DataCloneError (#2143).
   *
   * Default: undefined (provider has no capture-time module-level side effects).
   */
  readonly collectCaptureSideChannel?: (filePath: string) => unknown;

  /**
   * Per-language control-flow-graph builder (#2081 M1, PDG/taint substrate).
   * Invoked IN THE PARSE WORKER (where the AST lives) for each function node,
   * gated on the `--pdg` opt-in; the resulting per-function CFGs are serialized
   * onto `ParsedFile.cfgSideChannel` and emitted as BasicBlock nodes + CFG
   * edges during scope-resolution. `TNode` is `SyntaxNode` for the tree-sitter
   * languages. Providers with a standalone source parser use collectSourceCfgs
   * instead. Default: undefined.
   */
  readonly cfgVisitor?: CfgVisitor<SyntaxNode>;

  /** Source-backed flow extraction for providers that do not use a tree AST.
   * Runs on fresh scope extraction only when PDG is enabled. The provider owns
   * executable-region discovery and reports the same caps as AST visitors. */
  readonly collectSourceCfgs?: (
    sourceText: string,
    filePath: string,
    maxFunctionLines: number,
  ) => CollectedCfgs;

  /** Provider-owned source names and rewrites over the existing semantic model. */
  readonly rename?: RenameProvider;

  /**
   * Interpret a raw `@import.statement` capture group into a `ParsedImport`.
   * The central finalize algorithm resolves `ParsedImport.targetRaw` to a
   * concrete file via `resolveImportTarget` and materializes the final
   * `ImportEdge` with `targetModuleScope` / `targetDefId` filled in.
   *
   * Required when `emitScopeCaptures` is implemented.
   */
  readonly interpretImport?: (captures: CaptureMatch) => ParsedImport | null;

  /**
   * Do this language's imports EXECUTE at the point in the program where they
   * are written?
   *
   * The scope extractor marks an import `runsOnlyWhenCalled` when the statement
   * sits inside a `Function` scope (Pass 3): where imports are executed
   * statements, one written in a function body runs only when that function is
   * called — Python's `def f(): from x import Y`, Ruby's
   * `def f; require 'x'; end`, a CommonJS `require()` in a body (which
   * `javascript/captures.ts` does capture, via its own AST walk). That rule is
   * about EXECUTION. It says nothing true about a language whose "import" is
   * not an executed statement at all, and in such a language moving one into a
   * function body defers exactly nothing.
   *
   * "Where written" is about execution time, not textual placement: a
   * `#include` is spliced precisely where it is written and still answers
   * `false`, because splicing is not running.
   *
   * **The failure directions are not symmetric, which is why the default is
   * what it is.** Answering `false` for a language that really does execute
   * its imports un-defers a deliberately lazy one, and `check --cycles`
   * reports a cycle its author broke on purpose — wrong, but visible on screen
   * and arguable by whoever reads it. Answering `true` for a language that
   * does not SUPPRESSES a cycle that is entirely real: nobody sees it, so
   * nobody can argue with it. Getting this wrong in the `true` direction hides
   * a true cycle, and that is the failure that matters.
   *
   * Absent — the default — reads as `true`, so every provider that does not
   * name this keeps today's behaviour exactly. The flag never ADDS deferral;
   * declaring `false` only WITHHOLDS it.
   *
   * Declared `false` by, and only by:
   *
   *   - **C and C++** — `#include` is a preprocessor directive. The header's
   *     text is spliced in before a line of the program runs, wherever the
   *     directive sits, and C permits one inside a function body. C++'s only
   *     other Pass-3 import form, `using ns::name` / `using namespace ns`, is
   *     compile-time name lookup, is legal in a function body too, and defers
   *     no more than an `#include` does.
   *   - **Rust** — `use` is a compile-time path alias, not a statement that
   *     runs. `fn f() { use crate::m::X; }` is legal, and putting the `use`
   *     there changes only where the name is VISIBLE, never when anything
   *     happens; Rust has no module-initialization order in the JS/Python
   *     sense and permits intra-crate module cycles outright. It is the
   *     structural twin of C++'s `using ns::name`. `rust/query.ts` captures
   *     `(use_declaration)` and nothing else, so this covers the whole
   *     surface. (The claim here is the narrow one: POSITION does not defer a
   *     Rust import. Whether a Rust `use` can create an initialization
   *     dependency *at all* is a larger and separate question, and this flag
   *     deliberately does not answer it.)
   *   - **COBOL** — `COPY` is a pure textual splice performed by the copybook
   *     preprocessor, the `#include` case exactly. Latent today: the COBOL
   *     `@scope.function` capture covers a single line (`cobol/captures.ts`
   *     ranges sections and paragraphs `line → line`), so a `COPY` on any
   *     later line never resolves inside one and Pass 3 has nothing to mark.
   *     Declared anyway, so that giving those anchors their true multi-line
   *     ranges cannot silently start suppressing real copybook cycles.
   *
   * Per-provider rather than per-import, and that is sufficient — the question
   * this answers is narrower than "do this language's imports execute". It is
   * only ever asked of an import that resolved INSIDE A FUNCTION SCOPE, so the
   * real domain is: *can a function-local import in this language be
   * non-executing?* No supported language has two forms that are both
   * function-local and disagree. C++ has two forms, `#include` and
   * `using ns::name`; both can appear in a body and both are compile-time.
   *
   * PHP is the case that looks like a counterexample and is not. It does mix —
   * `use Foo\Bar;` aliases at compile time while `require` executes — but
   * `use` cannot appear in a function body at all (`php/query.ts` records this
   * twice: "`namespace_use_declaration` is an import only at top level / inside
   * namespace scope"), so it never reaches this flag. Absent is therefore
   * PERMANENTLY correct for PHP, including the day `require` is captured: a
   * `require` in a body will correctly defer, and a `use` still cannot get
   * here. Do not read PHP as a reason to build a per-`ParsedImport`
   * classification hook — it would cost a provider call per import on the
   * extractor's hot path, and `ParsedImport.kind` does not discriminate the
   * thing being asked anyway.
   *
   * A capability on the provider rather than a language check in
   * `scope-extractor.ts`: shared `core/ingestion/` pipeline code must not name
   * languages (AGENTS.md), and "imports here are not executed statements" is a
   * property of the language, not of the walk.
   *
   * Default: undefined, read as `true` (imports execute where they are
   * written; position defers them).
   */
  readonly importsExecuteWhereWritten?: boolean;

  /**
   * What is the implicit receiver on a Function scope? For instance methods
   * this is `self`/`this`; for standalone functions it is `null`. Consulted
   * by `Registry.lookup` Step 2 via the `resolveTypeRef` helper.
   *
   * Required for any language with method dispatch (OO semantics).
   *
   * Default: undefined (treated as `null` — no implicit receiver).
   */
  readonly receiverBinding?: (functionScope: Scope) => TypeRef | null;

  /**
   * Interpret a raw type-binding capture (parameter annotation, `self`,
   * assignment with constructor RHS, …) into a `ParsedTypeBinding`. The
   * central extractor attaches the resulting `TypeRef` to the appropriate
   * scope's `typeBindings` map.
   *
   * Default: undefined (falls back to `{ boundName: captures.name, rawTypeName: captures.type, source: 'annotation' }`).
   */
  readonly interpretTypeBinding?: (captures: CaptureMatch) => ParsedTypeBinding | null;

  /**
   * Override the `ScopeKind` assigned to a scope capture. Use when the
   * capture name alone can't resolve the kind (e.g., tree-sitter captures
   * a `block` that is semantically an `Expression` in this language).
   *
   * Default: undefined (the central extractor uses the capture name's
   * suffix — `@scope.function` → `'Function'`, etc.).
   */
  readonly resolveScopeKind?: (captures: CaptureMatch) => ScopeKind | null;

  /**
   * Report the receiver names this scope BINDS rather than inherits — see
   * `Scope.ownsReceivers` (#2701).
   *
   * Called once per `@scope.*` capture during scope-tree construction.
   * Return the shared frozen set for a scope that starts a fresh receiver
   * (a JS/TS ordinary `function`, whose `this` is bound at call time), and
   * `undefined` for one that inherits it (an arrow function, and every
   * closure form in languages that capture the receiver lexically).
   *
   * Default: undefined everywhere — the receiver walk is unchanged.
   */
  readonly scopeOwnsReceivers?: (captures: CaptureMatch) => ReadonlySet<string> | undefined;

  /**
   * Override where a declaration's name becomes visible. By default the name
   * is bound in the innermost enclosing scope; return a different `ScopeId`
   * to hoist it (JS `var` → enclosing function scope; Ruby `def` inside
   * `begin` → enclosing class scope).
   *
   * Return `null` to delegate to the central default (innermost enclosing
   * scope). This matches the `X | null` convention used by the other optional
   * hooks and supports partial overrides — e.g., a JS provider can return a
   * hoisted scope for `var` declarations and `null` for `let`/`const`, without
   * re-implementing the default lookup.
   *
   * **Purity:** must be a pure function of its inputs — same parameters must
   * yield the same `ScopeId` (or `null`) across invocations. No closure over
   * mutable state. Required so scope-tree construction stays deterministic
   * across re-parses.
   *
   * Default: undefined (the central extractor uses `innermostScope.id`).
   */
  readonly bindingScopeFor?: (
    declCapture: CaptureMatch,
    innermostScope: Scope,
    scopeTree: ScopeTree,
  ) => ScopeId | null;

  // ── Finalize phase (cross-file + materialization) ──────────────────

  /**
   * Resolve a `ParsedImport.targetRaw` expression to a concrete file path in
   * the workspace. Language-specific resolution: Python relative imports,
   * JS package.json + node_modules, Go module paths, Java classpath,
   * COBOL COPY paths. Ports today's per-language import resolver.
   *
   * Required when `emitScopeCaptures` is implemented. Ring 2 PKG #922
   * provides the adapter that bridges today's resolver shape to this hook.
   */
  readonly resolveImportTarget?: (
    parsedImport: ParsedImport,
    workspaceIndex: WorkspaceIndex,
  ) => string | readonly string[] | null;

  /**
   * Enumerate the exported names of a file — used by the finalize algorithm
   * to expand `import * from M` into individual `BindingRef`s with
   * `origin: 'wildcard'`.
   *
   * Default: undefined (central finalize walks the target file's
   * `ExportMap.keys()`).
   */
  readonly expandsWildcardTo?: (
    targetFile: string,
    workspaceIndex: WorkspaceIndex,
  ) => readonly string[];

  /**
   * Element or yield type of a container spelling, by access route — the same
   * contract as `ScopeResolver.elementTypeOf`, and a provider that answers
   * both should hand the SAME function to both. Read on the parse side by the
   * scope extractor's chain follow for the `await` route only: a binding
   * marked `@type-binding.awaited` takes what the followed return type yields
   * under `await` (`Future<C>` → `C`). A provider without it, or one that
   * answers `undefined`, leaves the follow exactly as it was.
   */
  readonly elementTypeOf?: (containerType: string, via: ElementAccessRoute) => string | undefined;

  /**
   * Decide the scope to which a `ParsedImport` attaches. Most languages
   * attach imports to the nearest enclosing `Module`/`Namespace` scope
   * (the default); some languages allow local imports (Python function-local
   * `from x import Y`, Rust fn-local `use`, TS dynamic `import()`) — return
   * a `Function`/`Block` scope id instead.
   *
   * Return `null` to delegate to the central default (nearest enclosing
   * `Module`/`Namespace`). This matches the `X | null` convention used by
   * the other optional hooks and supports partial overrides — a provider
   * that handles only specific import forms non-standardly can `return null`
   * for the common cases and let the central walk handle them.
   *
   * **Purity:** must be a pure function of its inputs — same parameters must
   * yield the same `ScopeId` (or `null`) across invocations. No closure over
   * mutable state. Required so scope-tree construction stays deterministic
   * across re-parses.
   *
   * Default: undefined (central finalize walks to the nearest enclosing
   * `Module` or `Namespace` scope).
   */
  readonly importOwningScope?: (
    parsedImport: ParsedImport,
    innermostScope: Scope,
    scopeTree: ScopeTree,
  ) => ScopeId | null;

  /**
   * Merge local declarations and imported bindings for a single (scope, name)
   * during finalize materialization of a scope's binding table. Language-
   * specific precedence: Python local hides import; TypeScript namespace
   * merging keeps both; Ruby constant resolution has its own rules.
   *
   * Default: undefined (central finalize uses local-first-then-imports,
   * deduping by `DefId`).
   */
  readonly mergeBindings?: (scope: Scope, bindings: readonly BindingRef[]) => readonly BindingRef[];

  // ── Reference-extraction phase ─────────────────────────────────────

  /**
   * Classify a `@reference.call` capture as free / member / constructor /
   * index. Preferred path is declarative via capture sub-tags
   * (`@reference.call.free`, etc.); this hook handles the languages where
   * call form can't be decided statically (Ruby bare `foo(x)` is free-or-
   * member until resolved).
   *
   * Default: undefined (central extractor reads capture sub-tag if present;
   * else treats as `'free'`).
   */
  readonly classifyCallForm?: (
    captures: CaptureMatch,
    enclosingScope: Scope,
  ) => 'free' | 'member' | 'constructor' | 'index';

  // ── Resolution phase (RFC §4v2) ────────────────────────────────────

  /** Order same-name type candidates when a language can index multiple
   * definitions for one logical type. Return null to keep shared ambiguity
   * handling. */
  readonly orderSameNameTypeCandidates?: (params: {
    readonly typeName: string;
    readonly callSiteFilePath: string;
    readonly candidates: readonly SymbolDefinition[];
  }) => readonly SymbolDefinition[] | null;

  /**
   * Is this callable definition compatible with the given call-site arity?
   * Language-specific rules: Python `*args`/`**kwargs`/defaults, JS default
   * params + rest, Kotlin vararg + defaults, Ruby optional/splat/block, Go
   * straight counts, Rust no-variadic-no-defaults.
   *
   * `'incompatible'` is a soft penalty (−0.15 per EvidenceWeights) and is
   * filtered only when at least one `'compatible'` candidate exists;
   * otherwise the incompatible candidate is kept with the penalty so the
   * call-site still links to a best-guess target.
   *
   * Default: undefined (treated as `'unknown'` — no signal either way).
   */
  readonly arityCompatibility?: (
    def: SymbolDefinition,
    callsite: Callsite,
  ) => 'compatible' | 'unknown' | 'incompatible';
}

/** A call that renders a named view template, found by a provider's AST scan. */
export interface ViewRenderSite {
  /**
   * Template name as the call evaluates it, e.g. `posts.show`: a string
   * literal's value with its escapes decoded (`"posts\x2eshow"` is
   * `posts.show`), never a name built at runtime.
   */
  viewName: string;
  /** 0-based line of the call within the parsed tree. */
  lineNumber: number;
  /** The call node, so the worker can attribute it to its enclosing callable. */
  node: SyntaxNode;
  /** Potential helper overrides in lookup order, checked in the caller's application. */
  shadowedBy?: string[];
}

/** A framework's template files and what each one references, for {@link LanguageProviderConfig.templateLinker}. */
export interface TemplateLinker {
  /** Whether a scanned path is one of these templates. */
  readonly isTemplate: (filePath: string) => boolean;
  /** Persisted reason of the template-to-file IMPORTS edges. */
  readonly reason: string;
  /**
   * The existing files a template references, resolved the way its framework
   * resolves them; `allPathSet` holds every scanned path.
   */
  readonly references: (
    filePath: string,
    content: string,
    allPathSet: ReadonlySet<string>,
  ) => readonly string[];
  /**
   * Code that renders these templates by name ({@link LanguageProviderConfig.extractViewRenderCalls}):
   * the file each recorded call renders, resolved the way the framework
   * resolves it. A call missing from the result renders no project file (its
   * helper is shadowed, or no file matches). The template-links phase sources
   * each edge at the call's enclosing callable, else its file.
   */
  readonly renders?: {
    /** Persisted reason of the code-to-template IMPORTS edges. */
    readonly reason: string;
    readonly resolve: (
      calls: readonly ExtractedViewRenderCall[],
      graph: KnowledgeGraph,
      allPathSet: ReadonlySet<string>,
    ) => ReadonlyMap<ExtractedViewRenderCall, string>;
  };
}

/** Runtime type — same as LanguageProviderConfig but with defaults guaranteed present. */
export interface LanguageProvider extends Omit<LanguageProviderConfig, 'mroStrategy'> {
  readonly mroStrategy: MroStrategy;
  /** Check if a name is a built-in/stdlib function that should be filtered from the call graph. */
  readonly isBuiltInName: (name: string) => boolean;
}

/**
 * Run each provider's repo-constant preparation hook once over only the files
 * that provider owns. Values are shared with `repo`, so in-place preparation
 * is visible to the subsequent fold without copying the complete map.
 */
export function prepareRouteConstantsByProvider(
  repo: RepoConstants,
  providerForFile: (filePath: string) => Pick<LanguageProvider, 'prepareRouteConstants'> | null,
): void {
  const slices = new Map<
    Pick<LanguageProvider, 'prepareRouteConstants'>,
    Map<string, ModuleConstants>
  >();
  for (const [filePath, constants] of repo) {
    const provider = providerForFile(filePath);
    if (!provider?.prepareRouteConstants) continue;
    let slice = slices.get(provider);
    if (!slice) {
      slice = new Map();
      slices.set(provider, slice);
    }
    slice.set(filePath, constants);
  }
  for (const [provider, slice] of slices) {
    provider.prepareRouteConstants?.(slice);
  }
}

/**
 * Run each present language's {@link LanguageProviderConfig.postParse} hook, sequentially and in
 * language-id order (independent of scan order), awaiting each before the next: the hooks share one
 * mutable graph/model. The provider lookup is a callback so this file needs no registry import.
 * A rejection propagates and later hooks do not run.
 */
export async function runPostParseHooks(
  presentLanguages: ReadonlySet<SupportedLanguages>,
  providerFor: (language: SupportedLanguages) => Pick<LanguageProvider, 'postParse'> | undefined,
  ctx: PostParseContext,
): Promise<void> {
  for (const language of [...presentLanguages].sort()) {
    await providerFor(language)?.postParse?.(ctx);
  }
}

const DEFAULTS: Pick<LanguageProvider, 'mroStrategy'> = {
  mroStrategy: 'first-wins',
};

/** Define a language provider — required fields must be supplied, optional fields get sensible defaults. */
export function defineLanguage(
  config: Omit<LanguageProviderConfig, keyof QueryLanguageHooks>,
): LanguageProvider {
  const builtIns = config.builtInNames;
  return {
    ...DEFAULTS,
    ...config,
    ...getQueryProvider(config.id),
    isBuiltInName: builtIns ? (name: string) => builtIns.has(name) : () => false,
  };
}
