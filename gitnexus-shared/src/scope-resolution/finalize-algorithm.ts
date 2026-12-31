/**
 * `finalize` — cross-file finalize algorithm for the SemanticModel
 * (RFC §3.2 Phase 2; Ring 2 SHARED #915).
 *
 * Pure logic that takes per-file parse output (`ParsedImport[]` +
 * `SymbolDefinition[]`) and returns:
 *
 *   - Linked `ImportEdge[]` keyed by binding scope (`fromScope`; module
 *     scope unless `importsBindAtLexicalScope` is on), with
 *     `targetModuleScope` and `targetDefId` filled where resolvable; edges
 *     that could not be resolved within the hard fixpoint cap are marked
 *     `linkStatus: 'unresolved'`.
 *   - Materialized `bindings` keyed by the same scopes — local defs merged
 *     with imported / wildcard-expanded / re-exported names via the
 *     provider's `mergeBindings` precedence.
 *   - The SCC condensation of the import graph, exposed so disjoint SCCs
 *     can be processed in parallel by callers that want that.
 *
 * The algorithm is **SCC-aware**: it runs Tarjan SCC over the file-level
 * import graph, processes SCCs in reverse-topological order (leaves
 * first), and within each SCC runs a bounded fixpoint link pass capped at
 * `N = |edges in SCC|`. Cyclic imports finalize without hanging; malformed
 * inputs are bounded by the cap.
 *
 * **No language-specific logic.** Target resolution, wildcard expansion,
 * and binding precedence all go through caller-supplied hooks
 * (`resolveImportTarget`, `expandsWildcardTo`, `mergeBindings`) that
 * match the LanguageProvider surface from #911.
 *
 * **Non-binding imports rule.** `dynamic-unresolved` passes through with
 * `targetFile: null`; `dynamic-resolved` and `side-effect` resolve to
 * file-level `ImportEdge`s. None of these materialize `BindingRef`s.
 */

import type { SymbolDefinition } from './symbol-definition.js';
import type { BindingRef, ImportEdge, ParsedImport, ScopeId, WorkspaceIndex } from './types.js';
import type { ImportEntry } from './import-groups.js';
import { buildExclusiveModuleExports, type ExclusiveModuleExports } from './exclusive-reexports.js';

// ─── Public contracts ───────────────────────────────────────────────────────

/** Per-file input for the finalize pass. */
export interface FinalizeFile {
  readonly filePath: string;
  /** Default binding scope for imports without lexical provenance or opt-in. */
  readonly moduleScope: ScopeId;
  readonly parsedImports: readonly ParsedImport[];
  /**
   * Defs exported from this file — the "what other files can import by name"
   * surface. Typically those with `isExported: true` (the module's own
   * declarations); parsers MAY also surface re-exported names here as a
   * shortcut, but it is no longer required for correctness.
   *
   * **Multi-hop re-export contract.** `finalize` resolves an edge
   * `A → B (importedName: 'X')` by first looking up `X` in `B.localDefs`.
   * If `B` only has `export { X } from './C'` and does NOT surface `X` in
   * its own `localDefs`, `finalize` falls back to the precomputed
   * per-file re-export closure (`buildReexportClosures`), which encodes
   * every name reachable through `B`'s named and wildcard re-exports —
   * including transitively through cyclic SCCs. The lookup is O(1) and
   * inherits the upstream `targetDefId`, populating `transitiveVia` with
   * the file paths traversed to reach the leaf def.
   *
   * Surfacing re-exported names in `localDefs` is still a valid (and
   * slightly cheaper) optimization: the direct lookup short-circuits the
   * closure consult. Parsers SHOULD prefer surfacing names they can resolve
   * statically (e.g., `export { X } from './c'` when `c.ts` is parsed in
   * the same workspace), and rely on the closure for the long tail of
   * barrel patterns.
   *
   * The fixpoint does NOT mutate `localDefs` across iterations — it is
   * static input.
   */
  readonly localDefs: readonly SymbolDefinition[];
  /** Exact module bindings when the provider can distinguish them from nested
   * declarations. Absent preserves the legacy definition-name lookup. */
  readonly localExports?: ReadonlyMap<string, SymbolDefinition>;
  /**
   * The extractor's actual lexical bindings for {@link moduleScope}.
   *
   * `localDefs` is deliberately a flattened inventory and also contains
   * methods and nested functions. Structural `ownedDefs` is not equivalent
   * either: scope-creating declarations are owned by their body scope while
   * their names are hoisted into the parent binding map. Omitted only by
   * legacy/direct callers, where finalize retains the historical `localDefs`
   * behavior for compatibility.
   */
  readonly moduleBindings?: ReadonlyMap<string, readonly BindingRef[]>;
}

/** Input to `finalize`. */
export interface FinalizeInput {
  readonly files: readonly FinalizeFile[];
  /** Opaque workspace context forwarded to provider hooks. */
  readonly workspaceIndex: WorkspaceIndex;
  /** Optional phase-boundary diagnostics; receives no source or symbol data. */
  readonly onProgress?: (phase: string) => void;
}

/**
 * Provider-supplied hooks. Mirror the optional LanguageProvider scope-
 * resolution hooks declared in #911; `finalize` calls them pure-ly and
 * expects pure answers.
 */
/** A published declaration and the limits inherited along its import path. */
export interface ImportItem {
  readonly def: SymbolDefinition;
  readonly restrictions?: readonly ClosureRestriction[];
  readonly namespaces?: readonly string[];
  readonly ambiguousNamespaces?: readonly string[];
}

type PublishedItem = SymbolDefinition | ImportItem;

export interface FinalizeHooks {
  /** Store an import of a kind in `groupedImportKinds` (by default a
   * wildcard) that resolves to a LIST of files as one group over that list,
   * instead of one edge per file.
   *
   * Only files through which the statement binds no name are grouped, so
   * nothing can tell the two forms apart. A wildcard is grouped only when no
   * file binds a name through it (`expandsWildcardTo` is empty for each). A
   * namespace import binds only through a file that exports a definition
   * under the imported name: such a file keeps its own per-file edge, and the
   * runs of files between those files are grouped, in the list's order. No
   * file of the list may be reclassified by `isNamespaceImport`. The list must
   * be non-empty, and the hook is ignored for a provider that sets
   * `filterWildcardNames` or `wildcardCollisionIsAmbiguous`, whose wildcards
   * take part in name rules. Any other statement keeps one edge per file.
   *
   * A group that covers the whole list holds the very array
   * `resolveImportTarget` returned, and the runs of a split list are computed
   * once per (list, imported name), so a resolver that answers every importer
   * of a package with the same array stores that package once.
   * For a grouped wildcard, `expandsWildcardTo` is consulted earlier than
   * usual and must not depend on finalize progress; namespace grouping does
   * not call it. Opt-in; off, finalize runs
   * exactly as before. */
  readonly groupsWildcardTargets?: boolean;
  /** `ParsedImport` kinds `groupsWildcardTargets` may store as groups: only
   * `wildcard` and `namespace` statements can be grouped. Default
   * `{'wildcard'}`. A `namespace` group is a statement a reader can select by
   * its local name; `ImportVisibility.statementsAt` lists it, next to the
   * per-file edges of the files its name links a definition in. */
  readonly groupedImportKinds?: ReadonlySet<GroupedImportKind>;
  /** Retain the legacy module lookup surface for class-owned definitions.
   * Providers with strictly lexical bare-name lookup disable this, independently
   * of the source container or file extension. Defaults to true. */
  readonly ownedMembersBindAtModuleScope?: boolean;
  /** Bind imports at their extracted lexical scope. Missing provenance retains
   * the legacy module-scope behavior. Opt-in: lexical position and language
   * import-binding semantics are distinct facts. */
  readonly importsBindAtLexicalScope?: boolean;
  /**
   * Resolve a raw import target to the concrete file path that owns it.
   * Return `null` when no target file is resolvable (e.g., `np.foo` when
   * `numpy` is external to the workspace).
   */
  resolveImportTarget(
    targetRaw: string,
    fromFile: string,
    workspaceIndex: WorkspaceIndex,
    parsedImport?: ParsedImport,
  ): string | readonly string[] | null;

  /**
   * Reclassify syntax that names an imported symbol as a namespace import
   * after target resolution proves the symbol is itself a module.
   */
  readonly isNamespaceImport?: (
    parsedImport: ParsedImport,
    targetFile: string,
    fromFile: string,
  ) => boolean;

  /**
   * For a wildcard `import * from M`, return the names visible in the
   * exporting module scope `M`. The finalize pass looks each name up in
   * `M`'s local defs to produce a concrete `BindingRef`; names with no
   * matching export are dropped.
   */
  expandsWildcardTo(targetModuleScope: ScopeId, workspaceIndex: WorkspaceIndex): readonly string[];

  /** Opt into wildcard expansion over local and transitively imported exports.
   * The same filter governs closure propagation and binding materialization. */
  readonly filterWildcardNames?: (
    targetModuleScope: ScopeId,
    availableNames: readonly string[],
    workspaceIndex: WorkspaceIndex,
    reexports?: { has(name: string): boolean },
  ) => readonly string[];

  /**
   * Does this language make two `wildcard` re-exports that both DECLARE the
   * same name AMBIGUOUS (no winner), rather than overloads or redeclarations
   * of one entity?
   *
   * True for ECMAScript modules: `export * from './a'; export * from './b'`
   * with `collide` declared in both excludes the name from the module's
   * exports, so binding either source is a guess. False (the default) for
   * languages whose wildcard import is `#include`, `require`, or a package
   * fan-out, where the same name declared in two files is an overload set
   * (C++ `write_audit(int)` / `write_audit(int, int)` across two headers), a
   * redeclaration of one function, or a per-file `init` — legal, and resolved
   * downstream by arity or by definition. Only a language that opts in has
   * its collisions refused and reported via `ambiguousWildcardExports`.
   *
   * The same rule holds inside one binding scope: two wildcards there that
   * expand one name to different declarations bind neither.
   */
  readonly wildcardCollisionIsAmbiguous?: boolean;

  /** Namespaces occupied by a declaration at the importing site. */
  readonly wildcardCollisionNamespaces?: (
    def: SymbolDefinition,
    importingFile: string,
    importingScope?: ScopeId,
    source?: ParsedImport,
  ) => readonly string[];
  /** Stable identity of equivalent publication boundaries in this workspace. */
  readonly importRestrictionKey?: (
    restriction: string,
    declaringFile: string,
  ) => string | undefined;
  /** Whether a viewer is within the boundary introduced by a publication. */
  readonly importRestrictionAdmits?: (
    restriction: string,
    declaringFile: string,
    importingFile: string,
    importingScope?: ScopeId,
    source?: ParsedImport,
  ) => boolean;
  /** Declarations the target module itself supplies under a given name. */
  readonly moduleItemsNamed?: (
    targetModuleScope: ScopeId,
    name: string,
    workspaceIndex: WorkspaceIndex,
  ) => readonly SymbolDefinition[];
  /** Exact declarations selected when a path names a nested module or an alias. */
  readonly namedItems?: (
    parsedImport: ParsedImport,
    targetFile: string,
    importingFile: string,
    workspaceIndex: WorkspaceIndex,
  ) => readonly PublishedItem[] | undefined;
  /** Published names when the wildcard covers a particular scope within a file. */
  readonly wildcardItems?: (
    parsedImport: ParsedImport,
    targetFile: string,
    importingFile: string,
    workspaceIndex: WorkspaceIndex,
  ) => ReadonlyMap<string, readonly PublishedItem[]> | undefined;

  /**
   * Export names a wildcard re-export never carries into the re-exporting
   * module's closure, although the source module publishes them and a named
   * re-export may still forward them. ECMAScript: `export * from M` skips
   * `M`'s default export. Scoped to re-export closures; wildcard import
   * bindings (phase 4) do not read it.
   */
  readonly wildcardReexportExcludedNames?: ReadonlySet<string>;

  /**
   * A named import / named re-export binds only to MODULE-LEVEL declarations
   * of the target file. Opt-in for languages whose `import { x }` can never
   * reach a class member: without it, a class method sharing a name with a
   * top-level value — or standing alone — wins the callable preference in
   * `findExportByName` and the import binds to a symbol the module cannot
   * export (a confident wrong edge). Languages that bind module-level members
   * by bare name (static members, module functions) leave it off.
   */
  readonly namedImportsBindTopLevelOnly?: boolean;

  /**
   * Merge `incoming` bindings into `existing` for a given name. Called
   * incrementally for each incoming group unless batching is enabled. Typical rules:
   *   - Python: local > imported > wildcard (last-write-wins within tier).
   *   - Rust: explicit `use` > glob; `pub use` overrides.
   * Return value replaces the bucket entirely — no implicit append.
   */
  mergeBindings(
    existing: readonly BindingRef[],
    incoming: readonly BindingRef[],
    scope: ScopeId,
  ): readonly BindingRef[];
  /** Opt in only when merging all ordered inputs once is equivalent to
   * folding over incoming groups. Avoids quadratic repeated-prefix merges. */
  readonly mergeBindingsAreAssociative?: boolean;
}

/** One SCC in the file-level import graph. */
export interface FinalizedScc {
  readonly files: readonly string[];
  /** True iff this SCC has ≥ 2 files OR a single file that self-imports. */
  readonly isCycle: boolean;
}

/**
 * Counters reported by `finalize`.
 *
 * **Counting granularity** — `totalEdges` is **per-generated-`ImportEdgeDraft`**,
 * which may exceed the number of `ParsedImport` records when
 * `resolveImportTarget` returns a multi-file array (e.g. Go package-scoped
 * imports fan out to every `.go` file in the target directory). A single
 * `wildcard` ParsedImport that expands to N exports also counts as one
 * linked edge here; the materialized output (`FinalizeOutput.imports`) will
 * have N edges for that input. `dynamic-unresolved` ParsedImports count as
 * linked (they pass through with no `linkStatus`), so `linkedEdges` ≠ "has a
 * BindingRef" — use the `bindings` map for that.
 *
 * In other words: `totalEdges >= input.parsedImports.length` summed
 * across files, and `linkedEdges + unresolvedEdges === totalEdges`.
 */
export interface FinalizeStats {
  readonly totalFiles: number;
  /** Total `ImportEdgeDraft` records generated (≥ ParsedImport count). */
  readonly totalEdges: number;
  /**
   * `ParsedImport`s whose finalized edge does NOT carry
   * `linkStatus: 'unresolved'`. Includes `dynamic-unresolved` pass-throughs.
   */
  readonly linkedEdges: number;
  /** `ParsedImport`s whose finalized edge carries `linkStatus: 'unresolved'`. */
  readonly unresolvedEdges: number;
  readonly sccCount: number;
  readonly largestSccSize: number;
  /**
   * Names a file re-exported through two or more `export *` sources that each
   * DECLARE the name, so the language names no winner. The finalize pass
   * refuses to bind them (they are absent from the file's re-export closure
   * AND from its wildcard-expanded module-scope bindings) instead of taking the
   * first-listed source and publishing the guess as `import-resolved`.
   * Reported so the caller can record the refusal — an importer of that name
   * stays unresolved, and the reason must be auditable rather than silent.
   */
  readonly ambiguousWildcardExports: readonly AmbiguousWildcardExport[];
  /** Candidate IDs refused by the wildcard bindings in each lexical scope. */
  readonly refusedWildcardBindings?: ReadonlyMap<ScopeId, ReadonlyMap<string, ReadonlySet<string>>>;
}

/** One refused `export *` collision — see `FinalizeStats.ambiguousWildcardExports`. */
export interface AmbiguousWildcardExport {
  readonly filePath: string;
  readonly name: string;
  /** Declaration IDs witnessing the conflict. */
  readonly candidateDefIds: readonly string[];
}

export interface FinalizeOutput {
  /** Linked `ImportEdge[]` keyed by binding scope (`fromScope`). Module scope
   *  for languages that bind file-wide; nested lexical scopes when
   *  `importsBindAtLexicalScope` is on. */
  readonly imports: ReadonlyMap<ScopeId, readonly ImportEdge[]>;
  /** Present only when at least one import was stored as a group
   *  (`FinalizeHooks.groupsWildcardTargets`): every scope of `imports`, in the
   *  same order, with its edges AND its groups in statement order. `imports`
   *  then holds the same scopes without the groups. */
  readonly importEntries?: ReadonlyMap<ScopeId, readonly ImportEntry[]>;
  /** Materialized bindings keyed by the same scopes as `imports`. */
  readonly bindings: ReadonlyMap<ScopeId, ReadonlyMap<string, readonly BindingRef[]>>;
  /** Authoritative public surface for providers with exclusive re-exports. */
  readonly moduleExports?: ExclusiveModuleExports;
  /** SCCs in reverse-topological order (leaves first). */
  readonly sccs: readonly FinalizedScc[];
  readonly stats: FinalizeStats;
}

// ─── Entry point ───────────────────────────────────────────────────────────

export function finalize(input: FinalizeInput, hooks: FinalizeHooks): FinalizeOutput {
  input.onProgress?.('imports-start');
  const namespacesOf = namespaceResolver(hooks);
  const byFilePath = new Map<string, FinalizeFile>();
  for (const f of input.files) byFilePath.set(f.filePath, f);

  // ── Phase 0: pre-resolve raw import targets (one syscall-equivalent per
  // (file, parsedImport)). Edges with no resolvable target become
  // `linkStatus: 'unresolved'` or, for dynamic-unresolved, pass through
  // with `targetFile: null`.
  const edgeIndex = new Map<string, ImportEdgeDraft[]>(); // filePath → drafts
  let totalEdges = 0;

  // Statements stored as one group (`groupsWildcardTargets`), per
  // file, only for files that have one. Empty unless a provider opts in.
  const groupIndex = new Map<string, ImportGroupDraft[]>();
  const groupable = importGrouping(hooks, byFilePath, input.workspaceIndex);

  for (const file of input.files) {
    const drafts: ImportEdgeDraft[] = [];
    for (const parsed of file.parsedImports) {
      for (const entry of makeEdgeDrafts(parsed, file, hooks, input.workspaceIndex, groupable)) {
        if (!isGroupSeed(entry)) {
          drafts.push(entry);
          totalEdges++;
          continue;
        }
        // A group stands where its per-file drafts would have stood: after the
        // `drafts.length` drafts written before it.
        const group: ImportGroupDraft = { ...entry, position: drafts.length };
        const groups = groupIndex.get(file.filePath);
        if (groups === undefined) groupIndex.set(file.filePath, [group]);
        else groups.push(group);
        totalEdges += group.targetFiles.length;
      }
    }
    edgeIndex.set(file.filePath, drafts);
  }
  input.onProgress?.('imports-end');

  // ── Phase 1: build file-level import graph (only resolvable edges form
  // graph edges; unresolvable ones are terminal and contribute no
  // fixpoint obligation).
  const graph = new Map<string, Set<string>>();
  for (const file of input.files) {
    graph.set(file.filePath, new Set());
  }
  for (const [fromFile, drafts] of edgeIndex) {
    const edges = graph.get(fromFile);
    if (edges === undefined) continue;
    for (const d of drafts) {
      if (d.targetFile !== null && byFilePath.has(d.targetFile)) {
        edges.add(d.targetFile);
      }
    }
  }

  // ── Phase 2: Tarjan SCC → reverse-topological list of SCCs.
  const sccs =
    groupIndex.size === 0
      ? tarjanSccs(graph)
      : tarjanSccs(graph, groupedNeighbours(edgeIndex, groupIndex, byFilePath));
  input.onProgress?.('scc-end');

  // ── Phase 2.5: prepare the per-file re-export closure (iterative,
  // SCC-condensed). Eliminates the recursive crawl that the per-edge
  // `tryFinalize` call site used to do; lookups are O(1) afterwards.
  // See `buildReexportClosures` for the algorithm.
  // A local import is a dependency of its file, not a re-export of that file.
  const moduleEdgeIndex = new Map<string, ImportEdgeDraft[]>();
  const reexportingFiles = new Set<string>();
  for (const file of input.files) {
    const drafts = (edgeIndex.get(file.filePath) ?? []).filter(
      (d) => d.fromScope === file.moduleScope,
    );
    moduleEdgeIndex.set(file.filePath, drafts);
    if (
      drafts.some(
        (draft) =>
          draft.targetFile !== null &&
          byFilePath.has(draft.targetFile) &&
          contributesReexportEdge(draft),
      ) ||
      // A grouped wildcard contributes the same re-export edges as its drafts.
      (groupIndex.get(file.filePath) ?? []).some(
        (group) =>
          group.fromScope === file.moduleScope &&
          group.source.kind === 'wildcard' &&
          group.source.reexportsName !== false &&
          group.targetFiles.some((targetFile) => byFilePath.has(targetFile)),
      )
    ) {
      reexportingFiles.add(file.filePath);
    }
  }
  const topLevelOnly = hooks.namedImportsBindTopLevelOnly === true;
  const moduleItemsNamed = hooks.moduleItemsNamed;
  const itemsNamed: ItemsNamed | undefined =
    moduleItemsNamed === undefined
      ? undefined
      : (moduleScope, name) => moduleItemsNamed(moduleScope, name, input.workspaceIndex);
  // Filtered wildcards keep their provider's name selection and propagation rules.
  const moduleExports =
    hooks.wildcardCollisionIsAmbiguous === true && hooks.filterWildcardNames === undefined
      ? buildExclusiveModuleExports(
          new Map(
            input.files.map((file) => [file.filePath, localExportsByName(file, topLevelOnly)]),
          ),
          moduleEdgeIndex,
          hooks.wildcardReexportExcludedNames,
          extendVia,
        )
      : undefined;
  const ambiguityByFile =
    moduleExports === undefined
      ? collectAmbiguityByFile(
          input.files,
          byFilePath,
          moduleEdgeIndex,
          hooks.wildcardCollisionIsAmbiguous === true,
          topLevelOnly,
          namespacesOf,
          itemsNamed,
        )
      : new Map<string, ReadonlyMap<string, ReexportAmbiguity>>();
  const ambiguousByFile = new Map<string, Set<string>>();
  // Names a file's own module scope must not bind either. With namespaces, a
  // wildcard-vs-wildcard collision there is the binding-scope rule's to judge
  // (`dropCollidingWildcardNames`), which keeps a `mod x` beside a `fn x`.
  const bindingAmbiguousByFile =
    hooks.wildcardCollisionNamespaces === undefined
      ? ambiguousByFile
      : new Map<string, ReadonlySet<string>>();
  for (const [filePath, byName] of ambiguityByFile) {
    // A wildcard collision refuses only its namespaces' keys (`closureAdmits`).
    const refused = [...byName.values()].flatMap((ambiguity) => [
      ...ambiguity.candidatesByKey.keys(),
    ]);
    ambiguousByFile.set(filePath, new Set(refused));
    if (bindingAmbiguousByFile === ambiguousByFile) continue;
    const named = [...byName].filter(([, ambiguity]) => ambiguity.kind !== 'wildcard');
    if (named.length > 0) bindingAmbiguousByFile.set(filePath, new Set(named.map(([n]) => n)));
  }
  for (const { filePath, name } of moduleExports?.ambiguities ?? []) {
    let names = ambiguousByFile.get(filePath);
    if (names === undefined) {
      names = new Set();
      ambiguousByFile.set(filePath, names);
    }
    names.add(name);
  }
  input.onProgress?.('ambiguity-end');
  // Direct imports and unfiltered wildcards never read these closures. Build
  // them once, on demand, so those workspaces do not allocate transitive tables
  // (and their provenance paths) that are discarded without a single lookup.
  let reexportClosures: ReadonlyMap<string, FileReexportClosure> | undefined;
  const getReexportClosures = (targetFile: string) => {
    // #3695: a terminal miss must not allocate unrelated wildcard closures.
    if (!reexportingFiles.has(targetFile)) {
      return EMPTY_REEXPORT_CLOSURES;
    }
    if (reexportClosures === undefined) {
      input.onProgress?.('reexports-start');
      reexportClosures = buildReexportClosures(
        input.files,
        byFilePath,
        // The closure builder reads per-file drafts. Hand it the drafts each
        // group stands for, one file at a time.
        groupIndex.size === 0
          ? moduleEdgeIndex
          : withGroupDrafts(moduleEdgeIndex, edgeIndex, groupIndex, byFilePath),
        ambiguousByFile,
        topLevelOnly,
        hooks.filterWildcardNames,
        hooks.wildcardReexportExcludedNames,
        input.workspaceIndex,
        namespacesOf,
        itemsNamed,
      );
      input.onProgress?.('reexports-end');
    }
    return reexportClosures;
  };

  // ── Phase 3: process SCCs in reverse-topological order (leaves first).
  // Within each SCC, run a bounded fixpoint that resolves intra-SCC edges.
  // Edges leaving the SCC are already resolved (their target SCC is
  // already finalized); edges inside the SCC may need multiple passes.
  const linkedByScope = new Map<ScopeId, readonly ImportEdge[]>();
  let linkedEdges = 0;
  // Every refused wildcard name, reported from the ambiguity map rather than from
  // the edges phase 4 happens to drop: a language whose `expandsWildcardTo`
  // returns nothing (TypeScript — `export *` never binds names locally) drops
  // no expanded edge, yet its importers were refused through the closure just
  // the same, and that refusal must still be visible. Named-vs-named conflicts
  // remain refused above but are not export-star collisions in this audit.
  const ambiguousWildcardExports = [
    ...(moduleExports?.ambiguities ?? []),
    ...reportedWildcardExports(
      ambiguityByFile,
      byFilePath,
      moduleEdgeIndex,
      namespacesOf,
      getReexportClosures,
    ),
  ];

  for (const scc of sccs) {
    const sccFiles = new Set(scc.files);
    const capacity = countEdgesWithin(edgeIndex, sccFiles);

    // Run the fixpoint up to `capacity` iterations. Each iteration tries to
    // resolve every still-unlinked edge in the SCC; stops early if a pass
    // makes no progress.
    let progressed = true;
    let iterations = 0;
    while (progressed && iterations < capacity) {
      progressed = false;
      iterations++;
      for (const filePath of scc.files) {
        const drafts = edgeIndex.get(filePath);
        if (drafts === undefined) continue;
        for (const draft of drafts) {
          if (draft.finalized !== null) continue;
          const finalized = tryFinalize(
            draft,
            byFilePath,
            getReexportClosures,
            topLevelOnly,
            moduleExports,
            namespacesOf,
          );
          if (finalized !== null) {
            draft.finalized = finalized;
            progressed = true;
          }
        }
      }
    }

    // Any drafts still not finalized within this SCC hit the cap → unresolved.
    for (const filePath of scc.files) {
      const drafts = edgeIndex.get(filePath);
      if (drafts === undefined) continue;
      for (const draft of drafts) {
        if (draft.finalized !== null) continue;
        draft.finalized = {
          ...draft.base,
          linkStatus: 'unresolved' as const,
        };
      }
    }
  }

  input.onProgress?.('link-end');
  // ── Phase 4: collect finalized `ImportEdge[]` per binding scope, preserving
  // input order within each file, and wildcard-expand where applicable.
  const entriesByScope =
    groupIndex.size === 0 ? undefined : new Map<ScopeId, readonly ImportEntry[]>();
  const refusedWildcardBindings = new Map<ScopeId, Map<string, Set<string>>>();
  const namespacesOfEdge = edgeNamespaces(input.files, namespacesOf);
  for (const file of input.files) {
    const drafts = edgeIndex.get(file.filePath);
    if (drafts === undefined) continue;
    const finalizedByScope = new Map<ScopeId, ImportEdge[]>([[file.moduleScope, []]]);
    // Edges and groups of each scope in statement order; only for a file that
    // has a group. Every other file's entries are its edge lists themselves.
    const groups = groupIndex.get(file.filePath);
    const entriesHere =
      groups === undefined ? undefined : new Map<ScopeId, ImportEntry[]>([[file.moduleScope, []]]);
    const entriesOf = (scopeId: ScopeId): ImportEntry[] | undefined => {
      if (entriesHere === undefined) return undefined;
      let entries = entriesHere.get(scopeId);
      if (entries === undefined) entriesHere.set(scopeId, (entries = []));
      return entries;
    };
    let draftsPlaced = 0;
    let nextGroup = 0;
    const placeGroups = (): void => {
      while (groups !== undefined && groups[nextGroup]?.position === draftsPlaced) {
        const group = groups[nextGroup++]!;
        // The scope is recorded even when a group is all it imports.
        if (!finalizedByScope.has(group.fromScope)) finalizedByScope.set(group.fromScope, []);
        entriesOf(group.fromScope)?.push({ via: group.via, targetFiles: group.targetFiles });
        linkedEdges += group.targetFiles.length;
      }
    };
    // Names this file's `export *` sources collide on (see
    // `collectAmbiguousWildcards`). Their expanded edges are dropped here, so
    // the file's own module scope does not bind an arbitrary winner either —
    // suppressing them only in the closure would leave this binding standing,
    // and it was this binding, not the closure, that produced the published
    // `import-resolved` guess.
    const ambiguousHere = bindingAmbiguousByFile.get(file.filePath) ?? EMPTY_NAME_SET;
    // The wildcard edge each expanded edge came from, for collision refusals.
    const expandedFrom = new Map<ImportEdge, ImportEdge>();
    const expansion = {
      byFilePath,
      getReexportClosures,
      namespacesOf,
      itemsNamed,
      importingFile: file.filePath,
      hooks,
      workspace: input.workspaceIndex,
    };
    for (const d of drafts) {
      placeGroups();
      draftsPlaced++;
      let finalized = finalizedByScope.get(d.fromScope);
      if (finalized === undefined) {
        finalized = [];
        finalizedByScope.set(d.fromScope, finalized);
      }
      const entries = entriesOf(d.fromScope);
      const edge = d.finalized;
      if (edge === null) {
        throw new Error(`Invariant violated: import edge was not finalized for ${file.filePath}`);
      }
      if (
        d.source.kind === 'wildcard' &&
        d.source.exportsOnly !== true &&
        edge.linkStatus !== 'unresolved'
      ) {
        // Produce one `wildcard-expanded` ImportEdge per exported name.
        const expanded = expandWildcard(edge, d, expansion);
        for (const e of expanded) {
          if (
            d.fromScope === file.moduleScope &&
            e.kind === 'wildcard-expanded' &&
            ambiguousHere.has(e.localName)
          )
            continue;
          if (hooks.wildcardCollisionIsAmbiguous === true) expandedFrom.set(e, edge);
          finalized.push(e);
          entries?.push(e);
        }
      } else {
        finalized.push(edge);
        entries?.push(edge);
        for (const e of namespaceCompanionEdges(d, edge, expansion)) {
          finalized.push(e);
          entries?.push(e);
        }
      }
      if (edge.linkStatus !== 'unresolved') linkedEdges++;
    }
    placeGroups();
    for (const [scopeId, edges] of finalizedByScope) {
      const frozen = Object.freeze(
        hooks.wildcardCollisionIsAmbiguous === true
          ? dropCollidingWildcardNames(
              edges,
              expandedFrom,
              namespacesOfEdge,
              file.filePath,
              scopeId,
              refusedWildcardBindings,
            )
          : edges,
      );
      linkedByScope.set(scopeId, frozen);
      entriesByScope?.set(scopeId, Object.freeze(entriesHere?.get(scopeId) ?? frozen));
    }
  }

  input.onProgress?.('wildcards-end');
  // ── Phase 5: materialize bindings (local + scoped imports + wildcards),
  // delegating precedence to `provider.mergeBindings`.
  const bindingsByScope = materializeBindings(input.files, linkedByScope, hooks);
  input.onProgress?.('bindings-end');

  // ── Stats.
  const sccCount = sccs.length;
  let largestSccSize = 0;
  for (const scc of sccs) {
    if (scc.files.length > largestSccSize) largestSccSize = scc.files.length;
  }
  const stats: FinalizeStats = {
    totalFiles: input.files.length,
    totalEdges,
    linkedEdges,
    unresolvedEdges: totalEdges - linkedEdges,
    sccCount,
    largestSccSize,
    ambiguousWildcardExports: Object.freeze(ambiguousWildcardExports),
    ...(refusedWildcardBindings.size && { refusedWildcardBindings }),
  };

  return Object.freeze({
    imports: linkedByScope,
    ...(entriesByScope === undefined ? {} : { importEntries: entriesByScope }),
    bindings: bindingsByScope,
    ...(moduleExports === undefined ? {} : { moduleExports }),
    sccs,
    stats,
  });
}

// ─── Internal: edge drafting (phase 0) ──────────────────────────────────────

interface ImportEdgeDraft {
  readonly source: ParsedImport;
  readonly fromFile: string;
  readonly fromScope: ScopeId;
  readonly targetFile: string | null;
  readonly base: ImportEdge;
  readonly restriction?: ClosureRestriction;
  readonly selectedNames?: ReadonlyMap<string, readonly PublishedItem[]>;
  readonly selectedItems?: readonly PublishedItem[];
  finalized: ImportEdge | null;
}

/** A statement, or a run of its files, stored once for a list of files. */
interface ImportGroupSeed {
  readonly source: ParsedImport;
  readonly fromScope: ScopeId;
  /** The array `resolveImportTarget` returned, or a run of it shared by every
   *  importer of that array; by reference. */
  readonly targetFiles: readonly string[];
  /** The statement as an edge that names no single file. */
  readonly via: ImportEdge;
}

interface ImportGroupDraft extends ImportGroupSeed {
  /** How many of the file's drafts are written before this statement. */
  readonly position: number;
}

const isGroupSeed = (entry: ImportEdgeDraft | ImportGroupSeed): entry is ImportGroupSeed =>
  'targetFiles' in entry;

/**
 * How to store this statement, resolved to `targetFiles`: `undefined` keeps one
 * edge per file; otherwise the statement's files in order, as runs stored as
 * one group each (an array, shared by every importer of the same list) and
 * single files kept as ordinary per-file edges (a string).
 */
type GroupableImport = (
  parsed: ParsedImport,
  targetFiles: readonly string[],
  fromFile: string,
) => readonly (readonly string[] | string)[] | undefined;

/** The `ParsedImport` kinds finalize can store as groups. */
export type GroupedImportKind = Extract<ParsedImport['kind'], 'namespace' | 'wildcard'>;

const WILDCARD_GROUPS: ReadonlySet<GroupedImportKind> = new Set(['wildcard']);

/**
 * `targetFiles` in order, each file `binds` accepts on its own and the runs
 * of files between them as groups; `undefined` when no file binds.
 */
function splitAtBindingFiles(
  targetFiles: readonly string[],
  binds: (targetFile: string) => boolean,
): (readonly string[] | string)[] | undefined {
  const segments: (readonly string[] | string)[] = [];
  let run: string[] = [];
  let any = false;
  for (const targetFile of targetFiles) {
    if (!binds(targetFile)) {
      run.push(targetFile);
      continue;
    }
    any = true;
    if (run.length > 0) segments.push(run);
    run = [];
    segments.push(targetFile);
  }
  if (run.length > 0) segments.push(run);
  return any ? segments : undefined;
}

/**
 * The grouping rule of `FinalizeHooks.groupsWildcardTargets`, or `undefined`
 * when the provider did not opt in or its wildcards take part in name rules.
 */
function importGrouping(
  hooks: FinalizeHooks,
  byFilePath: ReadonlyMap<string, FinalizeFile>,
  workspace: WorkspaceIndex,
): GroupableImport | undefined {
  if (
    hooks.groupsWildcardTargets !== true ||
    hooks.filterWildcardNames !== undefined ||
    hooks.wildcardCollisionIsAmbiguous === true
  )
    return undefined;
  const kinds = hooks.groupedImportKinds ?? WILDCARD_GROUPS;
  const topLevelOnly = hooks.namedImportsBindTopLevelOnly === true;
  // Both answers are properties of the list (and, for a namespace import, of
  // the name), and a resolver hands the same list to every importer of a
  // package: decide each once, and share the runs it produces.
  const wholeList = new WeakMap<readonly string[], readonly (readonly string[])[] | undefined>();
  const splitByName = new WeakMap<
    readonly string[],
    Map<string, readonly (readonly string[] | string)[]>
  >();
  // A wildcard groups only when no file of the list binds a name through it.
  const wildcardPlan = (targetFiles: readonly string[]) => {
    if (wholeList.has(targetFiles)) return wholeList.get(targetFiles);
    const nameless = targetFiles.every((targetFile) => {
      const target = byFilePath.get(targetFile);
      return (
        target === undefined || hooks.expandsWildcardTo(target.moduleScope, workspace).length === 0
      );
    });
    const plan = nameless ? [targetFiles] : undefined;
    wholeList.set(targetFiles, plan);
    return plan;
  };
  // A namespace edge binds only through a file that exports a definition under
  // the imported name (see `tryFinalize`). Those files keep their per-file edge;
  // the runs of files between them bind nothing and are grouped.
  const namespacePlan = (targetFiles: readonly string[], importedName: string) => {
    let byName = splitByName.get(targetFiles);
    if (byName === undefined) {
      byName = new Map();
      splitByName.set(targetFiles, byName);
    }
    let plan = byName.get(importedName);
    if (plan === undefined) {
      const binds = (targetFile: string): boolean => {
        const target = byFilePath.get(targetFile);
        return (
          target !== undefined && findExportByName(target, importedName, topLevelOnly) !== undefined
        );
      };
      // Nothing binds: the list itself is the one group, shared by reference.
      plan = splitAtBindingFiles(targetFiles, binds) ?? [targetFiles];
      byName.set(importedName, plan);
    }
    return plan;
  };
  return (parsed, targetFiles, fromFile) => {
    if (targetFiles.length === 0) return undefined;
    let plan: readonly (readonly string[] | string)[] | undefined;
    if (parsed.kind === 'namespace' && kinds.has('namespace'))
      plan = namespacePlan(targetFiles, parsed.importedName);
    else if (parsed.kind === 'wildcard' && kinds.has('wildcard')) plan = wildcardPlan(targetFiles);
    if (
      plan === undefined ||
      targetFiles.some(
        (targetFile) => hooks.isNamespaceImport?.(parsed, targetFile, fromFile) === true,
      )
    )
      return undefined;
    return plan;
  };
}

/**
 * Cycle-analysis neighbours of a file that has grouped wildcards: its draft
 * targets and its group lists, merged in statement order. The first time each
 * neighbour appears is where the per-file drafts would have put it, and a
 * repeat is a no-op for Tarjan, so the traversal is the same.
 */
function groupedNeighbours(
  edgeIndex: ReadonlyMap<string, ImportEdgeDraft[]>,
  groupIndex: ReadonlyMap<string, readonly ImportGroupDraft[]>,
  byFilePath: ReadonlyMap<string, FinalizeFile>,
): GroupedNeighbours {
  return {
    childrenOf(node) {
      const groups = groupIndex.get(node);
      if (groups === undefined) return undefined;
      const drafts = edgeIndex.get(node) ?? [];
      return (function* (): Generator<string> {
        let nextGroup = 0;
        for (let placed = 0; placed <= drafts.length; placed++) {
          while (groups[nextGroup]?.position === placed) {
            for (const targetFile of groups[nextGroup++]!.targetFiles)
              if (byFilePath.has(targetFile)) yield targetFile;
          }
          if (placed === drafts.length) break;
          const targetFile = drafts[placed]?.targetFile;
          if (targetFile != null && byFilePath.has(targetFile)) yield targetFile;
        }
      })();
    },
    reachesSelf: (node) =>
      (groupIndex.get(node) ?? []).some((group) => group.targetFiles.includes(node)),
  };
}

interface GroupedNeighbours {
  /** The node's neighbours in order, or `undefined` when it has no group. */
  childrenOf(node: string): Iterator<string> | undefined;
  /** Does one of the node's groups list the node itself? */
  reachesSelf(node: string): boolean;
}

/** Per-file drafts, as the re-export closure builder reads them. */
interface DraftsByFile {
  get(filePath: string): readonly ImportEdgeDraft[] | undefined;
}

/**
 * The module-scope drafts of a file, with each of its module-scope groups
 * written out as the drafts it stands for, in statement order. Written out per
 * lookup and not kept: the closure builder reads one file at a time, so it
 * holds one file's drafts, never one per (importer, listed file) pair.
 */
function withGroupDrafts(
  moduleEdgeIndex: ReadonlyMap<string, ImportEdgeDraft[]>,
  edgeIndex: ReadonlyMap<string, ImportEdgeDraft[]>,
  groupIndex: ReadonlyMap<string, readonly ImportGroupDraft[]>,
  byFilePath: ReadonlyMap<string, FinalizeFile>,
): DraftsByFile {
  return {
    get(filePath) {
      const groups = groupIndex.get(filePath);
      const moduleScope = byFilePath.get(filePath)?.moduleScope;
      if (groups === undefined || moduleScope === undefined) return moduleEdgeIndex.get(filePath);
      const drafts = edgeIndex.get(filePath) ?? [];
      const merged: ImportEdgeDraft[] = [];
      let nextGroup = 0;
      for (let placed = 0; placed <= drafts.length; placed++) {
        while (groups[nextGroup]?.position === placed) {
          const group = groups[nextGroup++]!;
          // A namespace import republishes nothing (`contributesReexportEdge`).
          if (
            group.fromScope !== moduleScope ||
            group.source.kind !== 'wildcard' ||
            group.source.reexportsName === false
          )
            continue;
          for (const targetFile of group.targetFiles) {
            merged.push({
              source: group.source,
              fromFile: filePath,
              fromScope: group.fromScope,
              targetFile,
              base: { ...group.via, targetFile },
              finalized: null,
            });
          }
        }
        if (placed === drafts.length) break;
        const draft = drafts[placed];
        if (draft !== undefined && draft.fromScope === moduleScope) merged.push(draft);
      }
      return merged;
    },
  };
}

function makeEdgeDrafts(
  parsed: ParsedImport,
  file: FinalizeFile,
  hooks: FinalizeHooks,
  workspace: WorkspaceIndex,
  groupable?: GroupableImport,
): (ImportEdgeDraft | ImportGroupSeed)[] {
  const fromScope =
    (parsed.bindsAtLexicalScope ?? hooks.importsBindAtLexicalScope) === true
      ? (parsed.declaredAtScope ?? file.moduleScope)
      : file.moduleScope;
  // Dynamic-unresolved passes through — no `BindingRef`, no target file.
  if (parsed.kind === 'dynamic-unresolved') {
    const base: ImportEdge = {
      localName: parsed.localName,
      ...(parsed.atRange !== undefined ? { atRange: parsed.atRange } : {}),
      targetFile: null,
      targetExportedName: '',
      kind: 'dynamic-unresolved',
    };
    return [
      {
        source: parsed,
        fromFile: file.filePath,
        fromScope,
        targetFile: null,
        base,
        finalized: base, // already fully finalized
      },
    ];
  }

  const targetFile = hooks.resolveImportTarget(
    parsed.targetRaw ?? '',
    file.filePath,
    workspace,
    parsed,
  );

  // Edge is unresolvable at the file level — mark unresolved now.
  if (targetFile === null) {
    const base: ImportEdge = {
      localName: extractLocalName(parsed),
      ...(parsed.atRange !== undefined ? { atRange: parsed.atRange } : {}),
      targetFile: null,
      targetExportedName: extractExportedName(parsed),
      kind: edgeKindFor(parsed),
      ...(parsed.kind === 'namespace' && parsed.explicitAlias === true
        ? { explicitAlias: true }
        : {}),
      ...(parsed.nameFilters === undefined ? {} : { nameFilters: parsed.nameFilters }),
      ...typeOnlyFor(parsed),
      ...runsOnlyWhenCalledFor(parsed),
      linkStatus: 'unresolved',
    };
    return [
      {
        source: parsed,
        fromFile: file.filePath,
        fromScope,
        targetFile: null,
        base,
        finalized: base,
      },
    ];
  }

  // Resolvable at the file level; intra-SCC fixpoint may still fail to fill
  // in `targetDefId` (e.g., symbol not exported from target). Side-effect
  // and resolved-dynamic imports are terminal at the file level — no
  // `targetDefId` needed since they materialize no `BindingRef`. Pre-
  // finalize them here so the fixpoint loop skips them entirely.
  // Annotated rather than inferred: `isArray`'s `arg is any[]` predicate widens
  // the true branch to a MUTABLE array, and a resolver may hand back a cached,
  // frozen candidate list (Kotlin's `dirChildren` buckets do). Only `.map` is
  // wanted here, so pinning `readonly` makes an in-place `.sort()`/`.push()` —
  // which would reorder that resolver's index for the rest of the run — a
  // compile error rather than a runtime TypeError.
  const targetFiles: readonly string[] = Array.isArray(targetFile) ? targetFile : [targetFile];
  const isFileLevelTerminal = parsed.kind === 'side-effect' || parsed.kind === 'dynamic-resolved';
  const draftFor = (tf: string): ImportEdgeDraft => {
    const base: ImportEdge = {
      localName: extractLocalName(parsed),
      ...(parsed.atRange !== undefined ? { atRange: parsed.atRange } : {}),
      targetFile: tf,
      ...(parsed.nameFilters === undefined ? {} : { nameFilters: parsed.nameFilters }),
      targetExportedName: extractExportedName(parsed),
      kind:
        hooks.isNamespaceImport?.(parsed, tf, file.filePath) === true
          ? 'namespace'
          : edgeKindFor(parsed),
      ...(parsed.kind === 'namespace' && parsed.explicitAlias === true
        ? { explicitAlias: true }
        : {}),
      ...typeOnlyFor(parsed),
      ...runsOnlyWhenCalledFor(parsed),
    };
    return {
      source: parsed,
      fromFile: file.filePath,
      fromScope,
      targetFile: tf,
      base,
      restriction: publicationRestriction(parsed, file.filePath, hooks),
      ...selectedImportItems(parsed, tf, file.filePath, hooks, workspace),
      finalized: isFileLevelTerminal ? base : null,
    };
  };
  const plan =
    groupable !== undefined && typeof targetFile !== 'string'
      ? groupable(parsed, targetFile, file.filePath)
      : undefined;
  if (plan === undefined) return targetFiles.map((targetFile) => draftFor(targetFile));
  // The statement as an edge that names no single file. A namespace statement
  // keeps what its per-file edges would carry.
  const via: ImportEdge = {
    localName: extractLocalName(parsed),
    ...(parsed.atRange !== undefined ? { atRange: parsed.atRange } : {}),
    targetFile: null,
    ...(parsed.kind === 'namespace' && parsed.nameFilters !== undefined
      ? { nameFilters: parsed.nameFilters }
      : {}),
    targetExportedName: extractExportedName(parsed),
    kind: edgeKindFor(parsed),
    ...(parsed.kind === 'namespace' && parsed.explicitAlias === true
      ? { explicitAlias: true }
      : {}),
    ...typeOnlyFor(parsed),
    ...runsOnlyWhenCalledFor(parsed),
    // Only a module import's statement edge is listed by `statementsAt`; a
    // wildcard group stays invisible to readers that select imports.
    ...(parsed.kind === 'namespace' ? { groupsFiles: true as const } : {}),
  };
  // One `via` object per group: `ImportVisibility.groupTargets` answers by it.
  return plan.map((segment) =>
    typeof segment === 'string'
      ? draftFor(segment)
      : { source: parsed, fromScope, targetFiles: segment, via: { ...via } },
  );
}

function selectedImportItems(
  source: ParsedImport,
  target: string,
  from: string,
  hooks: FinalizeHooks,
  workspace: WorkspaceIndex,
): Pick<ImportEdgeDraft, 'selectedItems' | 'selectedNames'> | undefined {
  if (source.kind === 'wildcard') {
    const selectedNames = hooks.wildcardItems?.(source, target, from, workspace);
    return selectedNames && { selectedNames };
  }
  if (!hooks.namedItems) return undefined;
  const selectedItems = hooks.namedItems(source, target, from, workspace);
  return selectedItems && { selectedItems };
}

function edgeKindFor(parsed: ParsedImport): ImportEdge['kind'] {
  if (parsed.kind === 'wildcard') return 'wildcard-expanded';
  return parsed.kind;
}

/**
 * Carry `ParsedImport.typeOnly` onto the edge — the erasure fact `check
 * --cycles` needs and cannot re-derive, because `kind` is identical for the
 * erased and the runtime spelling of the same import (`import type D` and
 * `import D` both arrive as `alias`).
 *
 * `'typeOnly' in parsed` rather than a switch over the erasable kinds: `in`
 * narrows the union to the variants that declare the property. That is
 * also the safer shape — an enumeration has to be updated when a variant gains
 * the property or the fact silently stops reaching the edge, while this form
 * handles a new variant correctly whether or not it declares one.
 *
 * Returns a spreadable object rather than a `boolean` so an edge that is not
 * type-only keeps the exact property set it had before this field existed.
 * Every `finalized` edge is built by spreading `base`, so setting it here is
 * enough for all of them.
 */
function typeOnlyFor(parsed: ParsedImport): { typeOnly?: true } {
  return 'typeOnly' in parsed && parsed.typeOnly === true ? { typeOnly: true } : {};
}

/**
 * Carry runtime-presence flags and source provenance onto a derived edge.
 *
 * `expandWildcard` builds each `wildcard-expanded` edge from scratch rather
 * than spreading the source (three fields differ per exported name), so every
 * field it does not name is dropped. Keep presence flags and the source range
 * together here so wildcard expansion preserves both runtime policy and the
 * location used to select the owning import claim.
 */
function carriedPresenceFlags(
  edge: Pick<ImportEdge, 'typeOnly' | 'runsOnlyWhenCalled' | 'atRange'>,
): {
  typeOnly?: true;
  runsOnlyWhenCalled?: true;
  atRange?: ImportEdge['atRange'];
} {
  return {
    ...(edge.typeOnly === true ? { typeOnly: true } : {}),
    ...(edge.runsOnlyWhenCalled === true ? { runsOnlyWhenCalled: true } : {}),
    ...(edge.atRange !== undefined ? { atRange: edge.atRange } : {}),
  };
}

/**
 * Carry `ParsedImport.runsOnlyWhenCalled` onto the edge — the position fact
 * `check --cycles` needs and, unlike every other property of an import, cannot
 * look up for itself.
 *
 * The scope an import was written in does not survive to here:
 * `FinalizeFile.parsedImports` is a flat per-file list, and Phase 4 publishes
 * the finalized edges under `file.moduleScope` (see `linkedByScope.set` above),
 * so the consumer's map is keyed by the Module scope for every file. Walking
 * that map's key to look for an enclosing `Function` therefore always starts —
 * and ends — at a `Module`. Only the extractor still knows, so the edge has to
 * carry what it decided.
 *
 * No `in` guard, unlike {@link typeOnlyFor}: position is a property of where
 * the statement sits, so every variant declares `runsOnlyWhenCalled` and
 * `parsed.runsOnlyWhenCalled` compiles against the whole union. A new variant
 * that omits it is a build break here, which is the right outcome.
 *
 * Returns a spreadable object rather than a `boolean` so an edge that is not
 * deferred keeps the exact property set it had before this field existed.
 */
function runsOnlyWhenCalledFor(parsed: ParsedImport): { runsOnlyWhenCalled?: true } {
  return parsed.runsOnlyWhenCalled === true ? { runsOnlyWhenCalled: true } : {};
}

function extractLocalName(parsed: ParsedImport): string {
  switch (parsed.kind) {
    case 'wildcard':
    case 'side-effect':
    case 'dynamic-resolved':
      return '';
    default:
      return parsed.localName;
  }
}

function extractExportedName(parsed: ParsedImport): string {
  switch (parsed.kind) {
    case 'named':
    case 'alias':
    case 'namespace':
    case 'reexport':
      return parsed.importedName;
    case 'wildcard':
    case 'dynamic-unresolved':
    case 'dynamic-resolved':
    case 'side-effect':
      return '';
  }
}

// ─── Internal: per-edge finalization (phase 3) ─────────────────────────────

function finalizeExportDependency(
  draft: ImportEdgeDraft,
  targetFile: string,
  targetModule: FinalizeFile,
  moduleExports: ExclusiveModuleExports,
): ImportEdge {
  const named = draft.source.kind === 'reexport';
  const inherited = named ? moduleExports.get(targetFile, draft.source.importedName) : undefined;
  return {
    ...draft.base,
    kind: 'side-effect',
    localName: '',
    targetExportedName: named ? draft.source.importedName : '',
    targetModuleScope: targetModule.moduleScope,
    // Rename needs the resolved exported token while lexical lookup does
    // not bind this dependency to a local name.
    ...(inherited ? { targetDefId: inherited.def.nodeId } : {}),
    ...(named && inherited === undefined ? { linkStatus: 'unresolved' as const } : {}),
    ...(inherited?.typeOnly ? { typeOnly: true } : {}),
  };
}

function finalizePublishedImport(
  draft: ImportEdgeDraft,
  targetFile: string,
  targetModule: FinalizeFile,
  importedName: string,
  byFilePath: ReadonlyMap<string, FinalizeFile>,
  moduleExports: ExclusiveModuleExports,
): ImportEdge | null {
  const published = moduleExports.get(targetFile, importedName);
  if (published === undefined) return null;
  const namespaceTarget = published.namespaceTargetFile;
  const via =
    published.via.length > 0 || draft.source.kind === 'reexport'
      ? extendVia(targetFile, published.via)
      : undefined;
  return {
    ...draft.base,
    targetModuleScope:
      (namespaceTarget === undefined ? undefined : byFilePath.get(namespaceTarget)?.moduleScope) ??
      targetModule.moduleScope,
    targetDefId: published.def.nodeId,
    ...(published.typeOnly ? { typeOnly: true } : {}),
    ...(via === undefined ? {} : { transitiveVia: via }),
    ...(namespaceTarget === undefined
      ? {}
      : { kind: 'namespace', namespaceTargetFile: namespaceTarget }),
  };
}

function tryFinalize(
  draft: ImportEdgeDraft,
  byFilePath: Map<string, FinalizeFile>,
  getReexportClosures: (targetFile: string) => ReadonlyMap<string, FileReexportClosure>,
  topLevelOnly: boolean,
  moduleExports: ExclusiveModuleExports | undefined,
  namespacesOf: NamespacesOf,
): ImportEdge | null {
  const targetFile = draft.targetFile;
  if (targetFile === null) return draft.base; // already terminal

  const targetModule = byFilePath.get(targetFile);
  if (targetModule === undefined) return draft.base; // external target — leave as-is

  // A published name is not a local binding. Retain the statement's actual
  // file dependency, even when its publication is ambiguous or absent.
  if (draft.source.exportsOnly === true && moduleExports !== undefined) {
    return finalizeExportDependency(draft, targetFile, targetModule, moduleExports);
  }

  // Wildcards finalize at the file level; their per-name expansion happens
  // in phase 4. At this stage we just record the target module scope.
  if (draft.source.kind === 'wildcard') {
    return {
      ...draft.base,
      targetModuleScope: targetModule.moduleScope,
    };
  }

  // Namespace imports alias the target *module*; they don't name a
  // specific export. Link the module scope unconditionally. If the target
  // also exposes a def whose simple name matches `importedName` (some
  // languages emit a synthetic module-def), pick it up as the `targetDefId`
  // so consumers can reach the module as a symbol — but its absence is not
  // a failure.
  if (draft.base.kind === 'namespace') {
    const moduleDef = findExportByName(
      targetModule,
      extractExportedName(draft.source),
      topLevelOnly,
    );
    return {
      ...draft.base,
      targetModuleScope: targetModule.moduleScope,
      ...(moduleDef !== undefined ? { targetDefId: moduleDef.nodeId } : {}),
    };
  }

  // named / alias / reexport: look up the imported name in the target's
  // local defs. Multi-hop re-export chains settle iteratively — each hop
  // resolves once its prior hop is finalized.
  const importedName = extractExportedName(draft.source);
  if (moduleExports !== undefined) {
    return finalizePublishedImport(
      draft,
      targetFile,
      targetModule,
      importedName,
      byFilePath,
      moduleExports,
    );
  }
  return finalizeNamedSelection(
    draft,
    targetModule,
    importedName,
    targetFile,
    topLevelOnly,
    getReexportClosures,
    namespacesOf,
  );
}

function finalizeNamedSelection(
  draft: ImportEdgeDraft,
  targetModule: FinalizeFile,
  importedName: string,
  targetFile: string,
  topLevelOnly: boolean,
  getReexportClosures: (targetFile: string) => ReadonlyMap<string, FileReexportClosure>,
  namespacesOf: NamespacesOf,
): ImportEdge | null {
  let candidates =
    draft.selectedItems?.map(asClosureDef) ??
    ownNamedCandidates(targetModule, importedName, topLevelOnly);
  if (!draft.selectedItems && !candidates.length) {
    const entry = lookupReexportedName(getReexportClosures(targetFile), targetFile, importedName);
    if (!entry) return null;
    candidates = [entry, ...(entry.alsoDefs ?? [])];
  }
  const visible = candidates.find(
    (candidate) =>
      !namespacesOf ||
      namespacesOf(candidate, draft.fromFile, draft.fromScope, draft.source).length > 0,
  );
  if (!visible) return { ...draft.base, targetFile: null, linkStatus: 'unresolved' };
  const via =
    visible.via.length || draft.source.kind === 'reexport'
      ? extendVia(targetFile, visible.via)
      : undefined;
  return resolvedDefinitionEdge(draft, targetModule, visible.def, via);
}

function ownNamedCandidates(
  target: FinalizeFile,
  name: string,
  topLevelOnly: boolean,
): readonly ClosureDef[] {
  const def = findExportByName(target, name, topLevelOnly);
  return def ? [asClosureDef(def)] : [];
}

/**
 * The same statement bound to every other def its name carries in a namespace
 * the bound one does not hold: Rust's `use m::x` imports each `x` that `m`
 * publishes, its own `mod x` and `fn x` alike, and those it re-exports
 * (`ReexportClosureEntry.alsoDefs`). The bound def stays first, whatever the
 * importer sees of it; the others join only where `importingFile` sees them.
 */
function namespaceCompanionEdges(
  draft: ImportEdgeDraft,
  edge: ImportEdge,
  {
    byFilePath,
    getReexportClosures,
    namespacesOf,
    itemsNamed,
    importingFile,
  }: ImportExpansionContext,
): readonly ImportEdge[] {
  const importingScope = draft.fromScope;
  if (namespacesOf === undefined) return [];
  const targetFile = draft.targetFile;
  if (targetFile === null || edge.targetDefId === undefined) return [];
  if (draft.source.kind === 'wildcard' || draft.base.kind === 'namespace') return [];
  if (draft.source.exportsOnly === true) return [];
  const target = byFilePath.get(targetFile);
  if (target === undefined) return [];
  const importedName = extractExportedName(draft.source);
  const candidates =
    draft.selectedItems?.map(asClosureDef) ??
    namedDefs(target, importedName, itemsNamed, getReexportClosures(targetFile).get(targetFile));
  const bound = candidates.find((candidate) => candidate.def.nodeId === edge.targetDefId);
  if (bound === undefined) return [];
  const entry = namespaceEntry(
    candidates,
    namespacesOf,
    importingFile,
    importingScope,
    bound,
    draft.source,
  );
  return (entry?.alsoDefs ?? []).map((also) => {
    const companion = { ...edge, targetDefId: also.def.nodeId };
    // The target's own item is reached without a re-export hop.
    if (also.via === OWN_ITEM_VIA) Reflect.deleteProperty(companion, 'transitiveVia');
    else Object.assign(companion, { transitiveVia: extendVia(targetFile, also.via) });
    return companion;
  });
}

/**
 * Every def `target` publishes under `name`, as closure defs: its own items
 * first (`FinalizeHooks.moduleItemsNamed`), then what its closure re-exports.
 * Without the hook, or for a def the module does not declare itself (an
 * inline module's item a named import reaches), the simple-name winner stands.
 */
function namedDefs(
  target: FinalizeFile,
  name: string,
  itemsNamed: ItemsNamed | undefined,
  targetClosure: ReadonlyMap<string, ReexportClosureEntry> | undefined,
  winner?: SymbolDefinition,
): readonly ClosureDef[] {
  let own = itemsNamed?.(target.moduleScope, name) ?? [];
  if (own.length === 0 && winner !== undefined) own = [winner];
  const inherited = targetClosure?.get(name);
  return [
    ...own.map((def) => ({ def, via: OWN_ITEM_VIA })),
    ...(inherited === undefined ? [] : [inherited, ...(inherited.alsoDefs ?? [])]),
  ];
}

function resolvedDefinitionEdge(
  draft: ImportEdgeDraft,
  targetModule: FinalizeFile,
  definition: SymbolDefinition,
  transitiveVia: readonly string[] | undefined,
): ImportEdge {
  return {
    ...draft.base,
    targetModuleScope: targetModule.moduleScope,
    targetDefId: definition.nodeId,
    ...(transitiveVia !== undefined ? { transitiveVia } : {}),
  };
}

// ─── Internal: re-export closure (phase 2.5) ───────────────────────────────

/**
 * Per-file map of `name → terminal def + via path` — i.e. every name
 * importable from this file via its named/wildcard re-export chain
 * (excluding the file's own `localDefs`, which the caller checks first
 * via `findExportByName`). `via` is the ordered list of intermediate
 * files traversed to reach the def.
 *
 * Built once per finalize pass. Lookups are O(1).
 */
type ClosureRestriction = {
  readonly filePath: string;
  readonly visibility: string;
  readonly domain?: string;
};
type ClosureDef = ImportItem & { readonly via: readonly string[] };
type NamespacesOf = ReturnType<typeof namespaceResolver>;

function asClosureDef(item: PublishedItem): ClosureDef {
  return { ...('def' in item ? item : { def: item }), via: OWN_ITEM_VIA };
}

function namespaceResolver(hooks: FinalizeHooks) {
  const namespace = hooks.wildcardCollisionNamespaces;
  if (!namespace) return undefined;
  return (
    item: PublishedItem,
    file: string,
    scope?: ScopeId,
    source?: ParsedImport,
  ): readonly string[] => {
    if (!('def' in item)) return namespace(item, file, scope, source);
    if (
      item.restrictions?.some(
        (r) =>
          hooks.importRestrictionAdmits?.(r.visibility, r.filePath, file, scope, source) === false,
      )
    )
      return [];
    const available = namespace(item.def, file, scope, source);
    const offered = item.namespaces;
    return offered ? available.filter((ns) => offered.includes(ns)) : available;
  };
}

/** `FinalizeHooks.moduleItemsNamed` over this pass's workspace. */
type ItemsNamed = (moduleScope: ScopeId, name: string) => readonly SymbolDefinition[];
/** The `via` of a module's own declaration: reached without a re-export hop. */
const OWN_ITEM_VIA: readonly string[] = Object.freeze([]);
/**
 * `alsoDefs`: declarations the name also carries in other namespaces
 * (`FinalizeHooks.wildcardCollisionNamespaces`), e.g. a Rust `mod x` and
 * `fn x` republished under one name. Absent without that hook.
 */
type ReexportClosureEntry = ClosureDef & { readonly alsoDefs?: readonly ClosureDef[] };
type FileReexportClosure = ReadonlyMap<string, ReexportClosureEntry>;
const EMPTY_REEXPORT_CLOSURES: ReadonlyMap<string, FileReexportClosure> = new Map();

/**
 * Build per-file re-export closures.
 *
 * **Algorithm.** Iterative SCC-condensed reverse-topological propagation,
 * structurally identical to how `finalize` itself processes the file-
 * level import graph. Replaces the legacy recursive
 * `followReexportChain` crawl with a bounded, stack-safe pass:
 *
 *   1. **Sub-graph.** Build a directed graph whose edges are `wildcard`
 *      drafts, `reexport` drafts, and `named`/`alias` drafts flagged
 *      `reexportsName` by their provider. `namespace`/`reexport-namespace`
 *      are terminal — their target def lives in `localDefs` — and are
 *      excluded on `base.kind`, after any `isNamespaceImport`
 *      reclassification.
 *
 *      The flagged-named case is what languages with no dedicated
 *      re-export form need (today: Python, whose module-level
 *      `from m import x` both binds and republishes). For those providers
 *      the sub-graph is close to the file-level named-import graph, NOT a
 *      sparse barrel graph — measured ~20× more edges on the CPython
 *      stdlib — so read every bound below with that input class in mind.
 *   2. **SCC condensation.** Run the same iterative `tarjanSccs` over
 *      the sub-graph. Output is in reverse-topological order (leaves
 *      first), so when we process an SCC every out-of-SCC neighbor
 *      already has its closure populated.
 *   3. **Per-SCC propagation.**
 *        * Acyclic singleton: one pass — read neighbors' (already
 *          fully populated) closures.
 *        * Cyclic SCC (cycle ≥ 2 files, or self-loop): bounded
 *          fixpoint inside the SCC, capped at `|SCC| + 1` iterations
 *          (each iteration propagates names one hop further around
 *          the cycle; first-wins precedence keeps the map monotone
 *          so the fixpoint converges in at most |SCC| hops).
 *
 * **Precedence semantics.**
 *   * Named re-exports take precedence over wildcards.
 *   * Within each kind, declaration order wins (first match for a
 *     given exported name is kept; later drafts skip). This is only sound
 *     where the language makes a duplicate export illegal — true for TS
 *     and Rust `kind: 'reexport'`, false for the flagged-named form, where
 *     the module namespace rebinds (last write wins) and `if`/`try` pairs
 *     execute exactly one branch. For those, an in-file collision on the
 *     same published name with two different in-workspace targets is
 *     genuinely ambiguous and is dropped instead of guessed — see
 *     `collectAmbiguousReexports`.
 *
 * **Complexity.**
 *   * Pre-pass: O(V + E_re) for SCC, plus O(|SCC| × Σ drafts) per cyclic
 *     SCC. Tree-shaped barrel graphs collapse to O(E_re) total; the
 *     flagged-named input class does not — the CPython stdlib produces 10
 *     cyclic SCCs here where TypeScript-shaped input produced none.
 *   * Per-edge lookup at finalize time: O(1). Target `localDefs` are
 *     indexed by simple name on first use (`findExportByName`), so the
 *     per-hop cost is O(1) rather than a linear scan of the target file.
 *   * `transitiveVia` preserves the exact file path chain for diagnostics
 *     and graph provenance. Building those arrays copies the inherited path,
 *     which is Θ(depth²) in a single-name chain, and Θ(|SCC|²) for a cyclic
 *     SCC whose chain tracks the cycle. `MAX_REEXPORT_DEPTH = 100` bounded
 *     this until it was removed in `fc919ad6` for shallow TypeScript
 *     barrels; **nothing bounds it now**, and the flagged-named class feeds
 *     it far deeper input. Real `__init__.py` chains measure ≤ ~6, so this
 *     is a known unenforced assumption, not a live regression.
 *   * Pathological deep chains that previously needed
 *     `MAX_REEXPORT_DEPTH=100` to bound stack growth now resolve
 *     in full and are bounded only by available memory — the
 *     iterative formulation has no call-stack ceiling.
 */
function buildReexportClosures(
  files: readonly FinalizeFile[],
  byFilePath: ReadonlyMap<string, FinalizeFile>,
  edgeIndex: DraftsByFile,
  ambiguous: ReadonlyMap<string, ReadonlySet<string>>,
  topLevelOnly: boolean,
  filterWildcardNames: FinalizeHooks['filterWildcardNames'],
  excludedNames: FinalizeHooks['wildcardReexportExcludedNames'],
  workspace: WorkspaceIndex,
  namespacesOf: NamespacesOf,
  itemsNamed: ItemsNamed | undefined,
): ReadonlyMap<string, FileReexportClosure> {
  const closures = new Map<string, Map<string, ReexportClosureEntry>>();
  for (const file of files) closures.set(file.filePath, new Map());
  const sources: PublicationSources = {
    closures,
    topLevelOnly,
    itemsNamed,
    excludedNames,
    filterWildcardNames,
    workspace,
    directHops: new WeakMap(),
  };

  // ── Step 1: build the re-export sub-graph (only resolvable wildcard /
  // reexport / flagged-named targets contribute edges). The per-file
  // ambiguous-name sets arrive precomputed (`collectAmbiguityByFile`) because
  // phase 4 consults the same sets when it expands wildcards into module
  // scope — one source of truth for "this name has no winner".
  const subGraph = new Map<string, Set<string>>();
  for (const file of files) {
    const targets = new Set<string>();
    const drafts = edgeIndex.get(file.filePath);
    if (drafts !== undefined) {
      for (const d of drafts) {
        if (!contributesReexportEdge(d)) continue;
        if (d.targetFile === null) continue;
        if (!byFilePath.has(d.targetFile)) continue;
        targets.add(d.targetFile);
      }
    }
    subGraph.set(file.filePath, targets);
  }

  // ── Step 2: SCC over the sub-graph. Reuses the same iterative Tarjan
  // implementation that drives the file-level finalize loop, so any
  // call-stack-safety guarantees there transfer here unchanged.
  const subSccs = tarjanSccs(subGraph);

  // ── Step 3: process SCCs in reverse-topological order. Acyclic
  // singletons settle in one pass; cyclic SCCs run a bounded fixpoint.
  for (const scc of subSccs) {
    if (!scc.isCycle) {
      const filePath = scc.files[0];
      if (filePath !== undefined) {
        populateFileClosure(
          filePath,
          byFilePath,
          edgeIndex,
          closures.get(filePath),
          ambiguous,
          namespacesOf,
          sources,
        );
      }
      continue;
    }
    // Cap = |SCC| + 1. With first-wins precedence each name needs at
    // most |SCC| iterations to propagate fully around the cycle; the
    // extra iteration confirms no progress and breaks the loop.
    const cap = scc.files.length + 1;
    let progressed = true;
    let iter = 0;
    while (progressed && iter < cap) {
      progressed = false;
      iter++;
      for (const filePath of scc.files) {
        if (
          populateFileClosure(
            filePath,
            byFilePath,
            edgeIndex,
            closures.get(filePath),
            ambiguous,
            namespacesOf,
            sources,
          )
        ) {
          progressed = true;
        }
      }
    }
  }

  return closures;
}

/**
 * Does this import republish names from its target under the *importing* file,
 * making it an edge in the re-export sub-graph?
 *
 * `reexport` and `wildcard` are the explicit forms; `named`/`alias` drafts
 * flagged `reexportsName` cover providers whose ordinary import syntax also
 * republishes (see that field on `ParsedImport` for the contract).
 *
 * Tested on `base.kind`, not `source.kind`: `isNamespaceImport` can reclassify
 * a `named` draft to `namespace` (Python's `from . import submodule`), and a
 * namespace import aliases the target *module* — it publishes no name, so
 * admitting it would republish whatever def happens to share the module's
 * simple name.
 */
function contributesReexportEdge(draft: ImportEdgeDraft): boolean {
  if (draft.base.kind === 'namespace') return false;
  if (draft.source.kind === 'wildcard') return draft.source.reexportsName !== false;
  return isNamedReexport(draft);
}

/**
 * Named (non-wildcard) re-export. The narrowed type lets `populateFileClosure`
 * read `localName` (the name this file publishes) and `importedName` (the name
 * the target exports) without re-discriminating on `kind`.
 */
function isNamedReexport(draft: ImportEdgeDraft): draft is ImportEdgeDraft & {
  readonly source: Extract<ParsedImport, { kind: 'named' | 'alias' | 'reexport' }>;
} {
  if (draft.base.kind === 'namespace') return false;
  const source = draft.source;
  if (source.kind === 'reexport') return true;
  return (source.kind === 'named' || source.kind === 'alias') && source.reexportsName === true;
}

/**
 * Names this file publishes ambiguously, which the closure must decline to
 * answer for rather than guess at.
 *
 * Declaration-order first-wins is sound only where a duplicate export is
 * illegal — two `export { X } from …` is a TypeScript compile error, so the
 * rule never fires. The flagged-named form has no such guarantee: CPython's
 * module namespace rebinds, so
 *
 *     from .v1 import Client   # legacy, left behind
 *     from .v2 import Client   # the actual public Client
 *
 * binds `v2`, and first-wins would attribute every `from pkg import Client` in
 * the repo to the dead implementation. Last-wins is not the answer either —
 * for the equally common `try:`/`except ImportError:` and `if
 * sys.version_info` pairs exactly one branch runs, and which one is not
 * decidable here. So both directions are wrong on real code and the entry is
 * dropped: the importer stays unresolved, which is exactly the pre-#2864
 * answer, and the file-level IMPORTS edge is unaffected.
 *
 * Computed once per file from data phase 0 froze (`edgeIndex`, `targetFile`)
 * and never revised, so the closure map stays monotone and the `|SCC| + 1`
 * fixpoint cap keeps the meaning it has above. A set that could grow mid-
 * fixpoint would need retraction to propagate to files that already inherited
 * the name, and would break both.
 *
 * Only two flagged drafts resolving to two *different in-workspace files*
 * count. Duplicates of the same target are harmless, and an unresolvable
 * target (`null` — the `try: import ujson / except: import json` shape, both
 * external) never entered the closure to begin with.
 *
 * ponytail: named-vs-named only. Wildcard-vs-wildcard collisions are also
 * first-wins today, but their inherited half depends on target closures that
 * are still filling in, so detecting them needs a set that grows during the
 * fixpoint — the thing this pre-pass exists to avoid.
 */
/**
 * Per-file set of re-exported names that have NO decidable winner, from both
 * detectors: `collectAmbiguousReexports` (flagged-named vs flagged-named) and
 * `collectAmbiguousWildcards` (`export *` vs `export *`, direct declarations).
 * Fixed for the whole run; consulted by the closure fixpoint AND by phase 4's
 * wildcard expansion, so a refused name is absent from BOTH the exports an
 * importer can reach and the module-scope bindings the file itself sees.
 */
interface ReexportAmbiguity {
  readonly kind: 'named' | 'wildcard';
  readonly candidatesByKey: ReadonlyMap<string, readonly string[]>;
}

function collectAmbiguityByFile(
  files: readonly FinalizeFile[],
  byFilePath: ReadonlyMap<string, FinalizeFile>,
  edgeIndex: ReadonlyMap<string, ImportEdgeDraft[]>,
  wildcardCollisionIsAmbiguous: boolean,
  topLevelOnly: boolean,
  namespacesOf: NamespacesOf,
  itemsNamed: ItemsNamed | undefined,
): ReadonlyMap<string, ReadonlyMap<string, ReexportAmbiguity>> {
  const out = new Map<string, ReadonlyMap<string, ReexportAmbiguity>>();
  for (const file of files) {
    const drafts = edgeIndex.get(file.filePath);
    if (drafts === undefined) continue;
    const byName = new Map<string, ReexportAmbiguity>();
    for (const name of collectAmbiguousReexports(drafts, byFilePath)) {
      byName.set(name, {
        kind: 'named',
        candidatesByKey: new Map([
          [name, namedReexportCandidates(drafts, byFilePath, name, topLevelOnly)],
        ]),
      });
    }
    // Wildcard-vs-wildcard is a language rule (`FinalizeHooks.
    // wildcardCollisionIsAmbiguous`): ECMAScript excludes the name, C++
    // overloads it. Without the opt-in this half stays first-wins.
    if (wildcardCollisionIsAmbiguous) {
      for (const [name, candidatesByKey] of collectAmbiguousWildcards(
        file,
        drafts,
        byFilePath,
        namespacesOf,
        itemsNamed,
      )) {
        if (byName.has(name)) continue;
        byName.set(name, {
          kind: 'wildcard',
          candidatesByKey,
        });
      }
    }
    if (byName.size === 0) continue;
    out.set(file.filePath, byName);
  }
  return out;
}

/** The declarations a flagged-named collision on `localName` points at. */
function namedReexportCandidates(
  drafts: readonly ImportEdgeDraft[],
  byFilePath: ReadonlyMap<string, FinalizeFile>,
  localName: string,
  topLevelOnly: boolean,
): readonly string[] {
  const ids: string[] = [];
  for (const draft of drafts) {
    if (!isNamedReexport(draft) || draft.source.localName !== localName) continue;
    const targetFile = draft.targetFile;
    if (targetFile === null) continue;
    const target = byFilePath.get(targetFile);
    if (target === undefined) continue;
    const def = findExportByName(target, draft.source.importedName, topLevelOnly);
    if (def !== undefined && !ids.includes(def.nodeId)) ids.push(def.nodeId);
  }
  return Object.freeze(ids);
}

/**
 * `export * from './a'; export * from './b'` where BOTH `a` and `b` declare
 * `collide`: the language names no winner (ECMAScript excludes the name from
 * the module's exports entirely; a direct `import { collide }` of it is a
 * SyntaxError-class ambiguity). First-wins here published the `a` binding as
 * `import-resolved` at full confidence — a definite target for a call that has
 * none, which is the incorrect-context-over-missing-context failure in its
 * purest form. The name is refused instead and reported.
 *
 * Decidable in this pre-pass because it reads only the targets' own
 * `localDefs` — nothing that fills in during the closure fixpoint. Collisions
 * that arrive TRANSITIVELY (two wildcards whose targets each re-export the
 * name from somewhere else) are still first-wins; detecting them needs a set
 * that grows mid-fixpoint, the thing this pre-pass exists to avoid.
 *
 * A name the file DECLARES itself, or re-exports by NAME, is excluded: an
 * explicit export shadows every `export *`, so those collisions are legal and
 * resolved by precedence, not ambiguous.
 *
 * Only MODULE-LEVEL, EXPORT-SHAPED declarations can collide. `localDefs` also
 * carries class members, properties and parameters (a `Property:value` on two
 * unrelated classes, an interface field named `move`), which no `export *`
 * publishes. Counting those produced thousands of phantom collisions on a real
 * monorepo (2,640 on grafana) and — the dangerous half — would have refused a
 * genuinely exported `move()` because some class elsewhere had a `move`
 * property. The wildcard closure loop tolerates the wider set because nobody
 * imports a property by name; a refusal cannot afford the same tolerance.
 *
 * Export evidence, when the language supplies it (`SymbolDefinition.isExported`,
 * tri-state), settles the rest: a def marked `false` is module-private and is
 * neither a provider here nor published by the closure
 * (`indexTopLevelExportsByName`), so a private `function foo` beside an exported
 * one no longer refuses the export — and, the half that matters more, cannot be
 * the first-listed winner the closure binds either. A def marked `true` counts
 * whatever its label, `Variable` included: the closure publishes a `Variable`,
 * so two sources each exporting `const alpha` are a real collision and must be
 * refused rather than first-wins.
 *
 * Without evidence (`isExported` undefined — most languages) `Variable` is
 * excluded from the COLLISION set only: the typical top-level `const` in a
 * barrel's sources is module-private (`const category = ['Axis']` in fourteen
 * option-builder files), so counting it would refuse a real exported constant
 * of the same name for nothing. Residual risk, accepted, for that evidence-free
 * case: a non-exported `function`/`class` sharing its name with an exported one
 * behind the same barrel is counted as a collision and the export is refused —
 * a missing edge, never a wrong one. `ownerId` is only set for class members, so
 * a callable nested in an object literal (`showIf: (cfg) => …` across fourteen
 * option-builder files) still counts as a provider when unmarked. Measured
 * before the export marker existed: grafana@871af0720 refuses 52 names (from
 * 2,640 before the member exclusion), discourse@3f71fa15c 5.
 */

/** Labels that are never a module export, whatever their owner. */
const NON_EXPORTABLE_MEMBER_LABELS: readonly string[] = [
  'Property',
  'Method',
  'Constructor',
  'Parameter',
  'Field',
];
/** Labels excluded from the collision set when no export evidence is present. */
const UNMARKED_NON_COLLIDING_LABELS: ReadonlySet<string> = new Set([
  ...NON_EXPORTABLE_MEMBER_LABELS,
  'Variable',
]);
/**
 * Labels a module can never export by name: class/interface members and
 * parameters. Filtered by LABEL, not `ownerId` — `ownerId` is populated in a
 * later pass and is not reliable while the closure is built.
 */
const MEMBER_LABELS: ReadonlySet<string> = new Set(NON_EXPORTABLE_MEMBER_LABELS);

/**
 * A declaration `export *` could publish, for COLLISION purposes: top-level, of
 * an exportable kind, and not marked module-private. With export evidence the
 * label rule yields to the marker (an exported `Variable` collides; a private
 * `function` does not); without it `Variable` is left out — see the header.
 */
function isWildcardPublishable(def: SymbolDefinition): boolean {
  // Explicit evidence wins over the label: a CommonJS `module.exports = {
  // alpha() {} }` member is labeled Method and IS the module's export.
  if (def.isExported === true) return true;
  if (def.isExported === false) return false;
  if (def.ownerId !== undefined) return false;
  return !UNMARKED_NON_COLLIDING_LABELS.has(def.type);
}

/**
 * Can a declaration of the barrel's OWN shadow a name its `export *` sources
 * collide on? Only a module-level binding can — ECMAScript's explicit-export
 * precedence is about the module's own exports. A class MEMBER named `clash`
 * (`export class Unrelated { clash() {} }`) is not such a binding and must not
 * switch the collision check off; it did, and a confident edge to one source's
 * `clash` was emitted where the import should have been refused.
 */
function canShadowWildcard(def: SymbolDefinition): boolean {
  if (def.isExported === true) return true;
  if (def.isExported === false) return false;
  if (def.ownerId !== undefined) return false;
  return !MEMBER_LABELS.has(def.type);
}
type WildcardProviders = Map<string, { name: string; byTarget: Map<string, Set<string>> }>;

function wildcardKeys(
  name: string,
  item: PublishedItem,
  file: FinalizeFile,
  namespacesOf: NamespacesOf,
): readonly string[] {
  return namespacesOf
    ? namespacesOf(item, file.filePath, file.moduleScope).map((ns) => name + '\0' + ns)
    : [name];
}

/** Locals and explicit imports take precedence only in the namespaces they occupy. */
function explicitWildcardKeys(
  file: FinalizeFile,
  drafts: readonly ImportEdgeDraft[],
  files: ReadonlyMap<string, FinalizeFile>,
  namespacesOf: NamespacesOf,
): Set<string> {
  const keys = new Set<string>();
  const occupy = (name: string, item: PublishedItem) => {
    for (const key of wildcardKeys(name, item, file, namespacesOf)) keys.add(key);
  };
  for (const def of file.localDefs) {
    const name = deriveSimpleName(def);
    if (name && canShadowWildcard(def)) occupy(name, def);
  }
  for (const draft of drafts) {
    if (!isNamedReexport(draft)) continue;
    const name = draft.source.localName;
    if (!namespacesOf) {
      keys.add(name);
      continue;
    }
    const target = draft.targetFile && files.get(draft.targetFile);
    const defs =
      draft.selectedItems ??
      (target ? ownNamedCandidates(target, draft.source.importedName, false) : []);
    for (const def of defs) occupy(name, def);
  }
  return keys;
}

function recordWildcardSource(
  providers: WildcardProviders,
  key: string,
  name: string,
  id: string,
  file: string,
): void {
  let provider = providers.get(key);
  if (!provider) {
    provider = { name, byTarget: new Map() };
    providers.set(key, provider);
  }
  const ids = provider.byTarget.get(file);
  if (ids) ids.add(id);
  else provider.byTarget.set(file, new Set([id]));
}

function gatherWildcardSources(
  target: FinalizeFile,
  itemsNamed: ItemsNamed | undefined,
  record: (name: string, item: PublishedItem) => void,
): void {
  for (const def of target.localDefs) {
    if (!isWildcardPublishable(def)) continue;
    const name = deriveSimpleName(def);
    if (!name) continue;
    if (itemsNamed?.(target.moduleScope, name).some((item) => item.nodeId === def.nodeId) === false)
      continue;
    record(name, def);
  }
}

function conflictingWildcardSources(
  providers: WildcardProviders,
): ReadonlyMap<string, WildcardCollision> {
  const conflicting = new Map<string, WildcardCollision>();
  for (const [key, { name, byTarget }] of providers) {
    if (byTarget.size < 2) continue;
    const ids = new Set([...byTarget.values()].flatMap((set) => [...set]));
    if (ids.size < 2) continue;
    const collision = conflicting.get(name) ?? new Map<string, readonly string[]>();
    collision.set(key, [...ids]);
    conflicting.set(name, collision);
  }
  return conflicting;
}

function collectAmbiguousWildcards(
  file: FinalizeFile,
  drafts: readonly ImportEdgeDraft[],
  byFilePath: ReadonlyMap<string, FinalizeFile>,
  namespacesOf: NamespacesOf,
  itemsNamed: ItemsNamed | undefined,
): ReadonlyMap<string, WildcardCollision> {
  const shadowed = explicitWildcardKeys(file, drafts, byFilePath, namespacesOf);
  const providers: WildcardProviders = new Map();
  for (const draft of drafts) {
    if (
      draft.source.kind !== 'wildcard' ||
      draft.source.reexportsName === false ||
      !draft.targetFile
    )
      continue;
    const target = byFilePath.get(draft.targetFile);
    if (!target) continue;
    const record = (name: string, item: PublishedItem) => {
      const id = 'def' in item ? item.def.nodeId : item.nodeId;
      for (const key of wildcardKeys(name, item, file, namespacesOf)) {
        if (!shadowed.has(key)) recordWildcardSource(providers, key, name, id, target.filePath);
      }
    };
    if (draft.selectedNames) {
      for (const [name, items] of draft.selectedNames) for (const item of items) record(name, item);
    } else gatherWildcardSources(target, itemsNamed, record);
  }
  return conflictingWildcardSources(providers);
}

/** The distinct declarations competing for each refused namespace key. */
type WildcardCollision = Map<string, readonly string[]>;

function wildcardWitnesses(
  name: string,
  ambiguity: ReexportAmbiguity,
  entry: ReexportClosureEntry | undefined,
  file: FinalizeFile,
  namespacesOf: NamespacesOf,
): string[] {
  const items = entry ? [entry, ...(entry.alsoDefs ?? [])] : [];
  const occupied = new Set(items.flatMap((item) => wildcardKeys(name, item, file, namespacesOf)));
  return [
    ...new Set(
      [...ambiguity.candidatesByKey].flatMap(([key, ids]) => (occupied.has(key) ? [] : ids)),
    ),
  ];
}

function reportedWildcardExports(
  ambiguities: ReadonlyMap<string, ReadonlyMap<string, ReexportAmbiguity>>,
  files: ReadonlyMap<string, FinalizeFile>,
  drafts: DraftsByFile,
  namespacesOf: NamespacesOf,
  getClosures: (file: string) => ReadonlyMap<string, FileReexportClosure>,
): AmbiguousWildcardExport[] {
  const reported: AmbiguousWildcardExport[] = [];
  for (const [filePath, byName] of ambiguities) {
    for (const [name, ambiguity] of byName) {
      if (ambiguity.kind !== 'wildcard') continue;
      const named =
        namespacesOf &&
        drafts.get(filePath)?.some((d) => isNamedReexport(d) && d.source.localName === name);
      // A wildcard cannot publish a refused namespace. Any surviving entry
      // there therefore came through the explicit name, possibly several hops away.
      const entry = named ? getClosures(filePath).get(filePath)?.get(name) : undefined;
      const candidates = wildcardWitnesses(
        name,
        ambiguity,
        entry,
        files.get(filePath)!,
        namespacesOf,
      );
      if (candidates.length) reported.push({ filePath, name, candidateDefIds: candidates });
    }
  }
  return reported;
}

function collectAmbiguousReexports(
  drafts: readonly ImportEdgeDraft[],
  byFilePath: ReadonlyMap<string, FinalizeFile>,
): ReadonlySet<string> {
  const firstTarget = new Map<string, string>();
  const conflicting = new Set<string>();
  for (const draft of drafts) {
    if (!isNamedReexport(draft)) continue;
    if (draft.source.kind === 'reexport') continue; // explicit form: duplicates are illegal upstream
    const targetFile = draft.targetFile;
    if (targetFile === null || !byFilePath.has(targetFile)) continue;
    const localName = draft.source.localName;
    const seen = firstTarget.get(localName);
    if (seen === undefined) firstTarget.set(localName, targetFile);
    else if (seen !== targetFile) conflicting.add(localName);
  }
  return conflicting;
}

interface PublicationSources {
  readonly closures: ReadonlyMap<string, FileReexportClosure>;
  readonly directHops: WeakMap<SymbolDefinition, ClosureDef>;
  readonly topLevelOnly: boolean;
  readonly itemsNamed: ItemsNamed | undefined;
  readonly filterWildcardNames: FinalizeHooks['filterWildcardNames'];
  readonly excludedNames: FinalizeHooks['wildcardReexportExcludedNames'];
  readonly workspace: WorkspaceIndex;
}

/** Resolve the declarations a named publication carries across this particular hop. */
function namedPublicationDefs(
  name: string,
  draft: ImportEdgeDraft,
  target: FinalizeFile,
  sources: PublicationSources,
): readonly ClosureDef[] {
  const file = target.filePath;
  const hop = (def: ClosureDef) => hopFrom(file, def, draft.restriction);
  if (sources.itemsNamed !== undefined) {
    // A provider-selected list is authoritative, including an empty one.
    if (draft.selectedItems !== undefined)
      return draft.selectedItems.map((item) => hop(asClosureDef(item)));
    const winner = findExportByName(target, name, sources.topLevelOnly);
    return namedDefs(target, name, sources.itemsNamed, sources.closures.get(file), winner).map(hop);
  }
  const direct = findExportByName(target, name, sources.topLevelOnly);
  if (direct !== undefined) return [hop(asClosureDef(direct))];
  const inherited = sources.closures.get(file)?.get(name);
  return inherited === undefined ? [] : inheritedDefs(file, inherited, draft.restriction);
}

type PlaceClosureDefs = (name: string, defs: readonly ClosureDef[], draft: ImportEdgeDraft) => void;

// Importers of the same wildcard can share the immutable first hop. Provider
// metadata and visibility restrictions belong to a particular path.
function wildcardHop(
  file: string,
  item: PublishedItem,
  restriction: ClosureRestriction | undefined,
  directHops: WeakMap<SymbolDefinition, ClosureDef>,
): ClosureDef {
  if (restriction || 'def' in item) return hopFrom(file, asClosureDef(item), restriction);
  const cached = directHops.get(item);
  if (cached?.via[0] === file) return cached;
  const hop = hopFrom(file, asClosureDef(item));
  directHops.set(item, hop);
  return hop;
}

/** Publish the target's own module declarations before its inherited names. */
function publishWildcardSurface(
  draft: ImportEdgeDraft,
  target: FinalizeFile,
  sources: PublicationSources,
  available: (name: string) => boolean,
  place: PlaceClosureDefs,
): void {
  const file = target.filePath;
  const publishOwn = (name: string, items: readonly PublishedItem[]) => {
    place(
      name,
      items.map((item) => wildcardHop(file, item, draft.restriction, sources.directHops)),
      draft,
    );
  };
  if (draft.selectedNames !== undefined) {
    for (const [name, items] of draft.selectedNames) publishOwn(name, items);
    return;
  }

  // Use the same callable-preferred index and top-level export rule as named imports.
  const local = localExportsByName(target, sources.topLevelOnly);
  const inherited = sources.closures.get(file);
  const allowed =
    sources.filterWildcardNames &&
    new Set(
      sources.filterWildcardNames(
        target.moduleScope,
        [...new Set([...local.keys(), ...(inherited?.keys() ?? [])])],
        sources.workspace,
        inherited,
      ),
    );
  const included = (name: string) =>
    (allowed?.has(name) ?? true) && !sources.excludedNames?.has(name) && available(name);
  for (const [name, def] of local) {
    if (included(name)) publishOwn(name, sources.itemsNamed?.(target.moduleScope, name) ?? [def]);
  }
  if (inherited === undefined) return;
  for (const [name, entry] of inherited) {
    if (included(name)) place(name, inheritedDefs(file, entry, draft.restriction), draft);
  }
}

/**
 * Populate one file's re-export closure for one pass. Returns `true`
 * iff the closure grew (signalling fixpoint progress to the caller).
 *
 * Walks the file's drafts in declaration order, named re-exports first
 * (precedence), then wildcards. For each draft, attempts:
 *   1. **Direct hit** — name exists in the target file's `localDefs`.
 *   2. **Inherited** — name exists in the target file's already-populated
 *      closure (which encodes the target's own re-export chain).
 *
 * `closures.get(targetFile)` may itself still be empty for in-SCC
 * targets on the first iteration; the outer fixpoint loop handles
 * that by re-invoking this function.
 */
function populateFileClosure(
  filePath: string,
  byFilePath: ReadonlyMap<string, FinalizeFile>,
  edgeIndex: DraftsByFile,
  myClosure: Map<string, ReexportClosureEntry> | undefined,
  ambiguousByFile: ReadonlyMap<string, ReadonlySet<string>>,
  namespacesOf: NamespacesOf,
  sources: PublicationSources,
): boolean {
  if (myClosure === undefined) return false;
  const drafts = edgeIndex.get(filePath);
  if (drafts === undefined) return false;
  let grew = false;
  const ambiguous = ambiguousByFile.get(filePath) ?? EMPTY_NAME_SET;
  const fileScope = byFilePath.get(filePath)?.moduleScope;
  const available = (name: string) =>
    !ambiguous.has(name) && (namespacesOf !== undefined || !myClosure.has(name));
  const admission = { ambiguous, namespacesOf, file: filePath, scope: fileScope };
  const place: PlaceClosureDefs = (name, defs, draft) => {
    let entry = myClosure.get(name);
    for (const def of defs) {
      const candidate = admittedCandidate(def, name, draft.source, admission);
      if (!candidate) continue;
      const next =
        entry === undefined
          ? candidate
          : withNamespaceCompanion(
              entry,
              candidate,
              namespacesOf,
              filePath,
              fileScope,
              draft.source,
            );
      if (next === entry) continue;
      entry = next;
      grew = true;
    }
    if (entry !== undefined) myClosure.set(name, entry);
  };
  const targetOf = (draft: ImportEdgeDraft) =>
    draft.targetFile === null ? undefined : byFilePath.get(draft.targetFile);

  // Named publications occupy their namespaces first. Every pass sees the current
  // contents of its neighbors, including earlier publications in the same cycle.
  for (const draft of drafts) {
    if (!isNamedReexport(draft)) continue;
    const target = targetOf(draft);
    const { localName, importedName } = draft.source;
    if (target !== undefined && available(localName))
      place(localName, namedPublicationDefs(importedName, draft, target, sources), draft);
  }
  for (const draft of drafts) {
    if (draft.source.kind !== 'wildcard' || draft.source.reexportsName === false) continue;
    const target = targetOf(draft);
    if (target !== undefined) publishWildcardSurface(draft, target, sources, available, place);
  }
  return grew;
}

function publicationRestriction(
  source: ParsedImport,
  filePath: string,
  hooks: FinalizeHooks,
): ClosureRestriction | undefined {
  const visibility = source.restrictedVisibility;
  if (visibility === undefined) return undefined;
  return { filePath, visibility, domain: hooks.importRestrictionKey?.(visibility, filePath) };
}

function equivalentBoundaries(a: ClosureRestriction, b: ClosureRestriction): boolean {
  if (a.domain !== undefined && b.domain !== undefined) return a.domain === b.domain;
  return a.filePath === b.filePath && a.visibility === b.visibility;
}

function admittedCandidate(
  candidate: ClosureDef,
  name: string,
  source: ParsedImport,
  {
    ambiguous,
    namespacesOf,
    file,
    scope,
  }: {
    readonly ambiguous: ReadonlySet<string>;
    readonly namespacesOf: NamespacesOf;
    readonly file: string;
    readonly scope: ScopeId | undefined;
  },
): ClosureDef | undefined {
  if (!namespacesOf) return candidate;
  const available = namespacesOf(candidate, file, scope, source);
  const surviving =
    source.kind !== 'wildcard'
      ? available
      : available.filter((ns) => !ambiguous.has(`${name}\0${ns}`));
  if (!surviving.length) return undefined;
  return surviving.length === available.length
    ? candidate
    : {
        ...candidate,
        namespaces: surviving,
        ambiguousNamespaces: collisionNamespaces(candidate, available, surviving),
      };
}

function collisionNamespaces(
  item: { readonly ambiguousNamespaces?: readonly string[] },
  available: readonly string[],
  surviving: readonly string[],
): readonly string[] {
  return [
    ...(item.ambiguousNamespaces ?? []),
    ...available.filter((ns) => !surviving.includes(ns)),
  ];
}

/** Every def an inherited closure entry carries, one hop further from `head`. */
function inheritedDefs(
  head: string,
  entry: ReexportClosureEntry,
  restrictedFrom?: ClosureRestriction,
): readonly ClosureDef[] {
  return [entry, ...(entry.alsoDefs ?? [])].map((d) => hopFrom(head, d, restrictedFrom));
}

/** `d` reached from `head`: a declaration of `head` itself, or one more hop. */
function hopFrom(head: string, d: ClosureDef, restrictedFrom?: ClosureRestriction): ClosureDef {
  const restrictions = d.restrictions ?? [];
  const addRestriction =
    restrictedFrom && !restrictions.some((r) => equivalentBoundaries(r, restrictedFrom));
  return {
    def: d.def,
    namespaces: d.namespaces,
    ambiguousNamespaces: d.ambiguousNamespaces,
    restrictions: addRestriction ? [...restrictions, restrictedFrom] : d.restrictions,
    via: d.via === OWN_ITEM_VIA ? Object.freeze([head]) : extendVia(head, d.via),
  };
}

function coversPath(existing: ClosureDef, incoming: ClosureDef): boolean {
  if (incoming.ambiguousNamespaces?.some((ns) => !existing.ambiguousNamespaces?.includes(ns)))
    return false;
  if (existing.namespaces && !incoming.namespaces?.every((ns) => existing.namespaces!.includes(ns)))
    return false;
  return (existing.restrictions ?? []).every((a) =>
    incoming.restrictions?.some((b) => equivalentBoundaries(a, b)),
  );
}

/**
 * `entry` with `candidate` beside it when the candidate sits only in namespaces
 * none of the entry's defs hold, as `filePath` sees them; else `entry` itself.
 */
function withNamespaceCompanion(
  entry: ReexportClosureEntry,
  candidate: ClosureDef,
  namespacesOf: NamespacesOf,
  filePath: string,
  fileScope?: ScopeId,
  source?: ParsedImport,
): ReexportClosureEntry {
  if (namespacesOf === undefined) return entry;
  const held = [entry, ...(entry.alsoDefs ?? [])];
  const same = held.filter((item) => item.def.nodeId === candidate.def.nodeId);
  if (same.length) {
    if (same.some((item) => coversPath(item, candidate))) return entry;
    return { ...entry, alsoDefs: [...(entry.alsoDefs ?? []), candidate] };
  }
  const occupied = new Set(held.flatMap((d) => namespacesOf(d, filePath, fileScope, source)));
  const wanted = namespacesOf(candidate, filePath, fileScope, source);
  const surviving = wanted.filter((ns) => !occupied.has(ns));
  if (!surviving.length) return entry;
  const available =
    surviving.length === wanted.length ? candidate : { ...candidate, namespaces: surviving };
  return { ...entry, alsoDefs: Object.freeze([...(entry.alsoDefs ?? []), available]) };
}

/**
 * `defs` as one entry for `viewer`: `first` (else the first def it sees), with
 * each later def it sees beside it in namespaces still free. Without
 * namespaces, the first alone.
 */
function namespaceEntry(
  defs: readonly ClosureDef[],
  namespacesOf: NamespacesOf,
  viewer: string,
  viewerScope?: ScopeId,
  first?: ClosureDef,
  source?: ParsedImport,
): ReexportClosureEntry | undefined {
  let entry: ReexportClosureEntry | undefined = first;
  for (const candidate of defs) {
    if (namespacesOf && !namespacesOf(candidate, viewer, viewerScope, source).length) continue;
    entry =
      entry === undefined
        ? candidate
        : withNamespaceCompanion(entry, candidate, namespacesOf, viewer, viewerScope, source);
  }
  return entry;
}

/**
 * Longest `transitiveVia` chain kept intact. Beyond this the tail is replaced
 * by {@link VIA_TRUNCATED}, so the entry still says "this came through a long
 * chain" without carrying it.
 *
 * Reinstates a bound the algorithm lost. Each hop copies the inherited path,
 * so an uncapped chain is Θ(depth²) in both time and retained memory, and
 * Θ(|SCC|²) for a cycle whose chain tracks it. `MAX_REEXPORT_DEPTH = 100`
 * covered this until `fc919ad6` removed it — correctly, for the TypeScript
 * barrels that were then the only input, which are shallow. Admitting
 * flagged-named imports changes the input class, so the bound comes back.
 *
 * 32 against a measured real-world worst case of ~6 for `__init__.py` chains:
 * five times the deepest chain anyone has, and it turns the quadratic into
 * O(depth × 32). Safe to truncate because `ImportEdge.transitiveVia` has no
 * production reader — it is diagnostic provenance, emitted and typed but not
 * consumed by graph emission (`emitImportEdges` dedups on source→target and
 * drops it).
 */
const MAX_VIA_LENGTH = 32;
const VIA_TRUNCATED = '…';

function extendVia(head: string, inherited: readonly string[]): readonly string[] {
  if (inherited.length + 1 <= MAX_VIA_LENGTH) return Object.freeze([head, ...inherited]);
  // Already truncated one hop down: re-truncating keeps the array at the cap
  // rather than growing it by one per hop, which is the whole point.
  return Object.freeze([head, ...inherited.slice(0, MAX_VIA_LENGTH - 2), VIA_TRUNCATED]);
}

/**
 * O(1) lookup into a precomputed re-export closure. Replaces the legacy
 * recursive `followReexportChain` traversal with a single map indexing.
 */
function lookupReexportedName(
  closures: ReadonlyMap<string, FileReexportClosure>,
  filePath: string,
  name: string,
): ReexportClosureEntry | null {
  return closures.get(filePath)?.get(name) ?? null;
}

/**
 * The "simple" (unqualified) name of a def, for import-name matching.
 *
 * Canonical source: `def.qualifiedName` — the tail after the last `.` (or
 * the whole string if no dot). Defs without a qualifiedName can't be
 * resolved by name here and return `null`; callers treat that as "name
 * not exported" and either retry in a later fixpoint iteration or mark
 * the edge unresolved.
 */
function deriveSimpleName(def: SymbolDefinition): string | null {
  const q = def.qualifiedName;
  if (q === undefined || q.length === 0) return null;
  const dot = q.lastIndexOf('.');
  return dot === -1 ? q : q.slice(dot + 1);
}

function findExportByName(
  file: FinalizeFile,
  name: string,
  /**
   * `true` (a `namedImportsBindTopLevelOnly` language): consult only
   * module-level declarations, so a class member can neither outrank a
   * top-level value nor bind on its own. Phase-4 wildcard expansion keeps
   * the wide index — that is the path languages use to bind members.
   */
  topLevelOnly: boolean = false,
): SymbolDefinition | undefined {
  // GENERIC RULE (applies to every language using this finalize
  // algorithm): when MULTIPLE `SymbolDefinition`s share the same simple
  // name in `localDefs`, prefer callable / type-like defs over plain
  // value defs (`Variable`, `Property`, …). The CALLER side of an
  // import almost always wants the callable, not a value shadow that
  // happens to share the name — and without a deterministic
  // preference, capture order silently decides which def the import
  // binds to.
  //
  // The single-def case is unchanged: when only one def has the name,
  // it's returned regardless of its type (the `fallback` path below).
  //
  // TypeScript is the first known language where this matters in
  // practice: `const fn = () => {}` emits BOTH a `Function` def (from
  // `@declaration.function` on the inner arrow) AND a `Variable` def
  // (from the generic `@declaration.variable` pattern matching the
  // wrapping `lexical_declaration`), and consumers of `import { fn }`
  // need to bind to the callable. Other migrated languages don't
  // currently produce dual emits of this shape, so the rule is a no-op
  // for them today; future languages get the same correctness
  // guarantee for free if they ever do.
  //
  // See `gitnexus/tools/compiler-conformance/typescript/test/resolution/typescript-hof-callbacks.test.ts`
  // for the cross-file regression this rule prevents.
  return localExportsByName(file, topLevelOnly).get(name);
}

function localExportsByName(
  file: FinalizeFile,
  topLevelOnly: boolean,
): ReadonlyMap<string, SymbolDefinition> {
  return (
    file.localExports ??
    (topLevelOnly ? indexTopLevelExportsByName(file.localDefs) : indexExportsByName(file.localDefs))
  );
}

/**
 * `simple name → winning def` for one file's `localDefs`, built once and
 * memoized on the array itself.
 *
 * Every caller of `findExportByName` sits in a loop that revisits the same
 * target files: the phase-3 fixpoint rescans a target once per iteration, and
 * `populateFileClosure` scans once per admitted re-export — which for a
 * provider setting `reexportsName` is every named import in the file, where it
 * used to be zero. Keeping the scan turned that into O(edges × defs).
 *
 * Safe to key on identity because `FinalizeFile.localDefs` is documented static
 * input that the fixpoint never mutates; a `WeakMap` ties each index to its
 * array's lifetime with no cross-pass state to invalidate. Same shape as the
 * `defById` map `materializeBindings` already builds for the same reason.
 */
const EXPORTS_BY_NAME = new WeakMap<
  readonly SymbolDefinition[],
  ReadonlyMap<string, SymbolDefinition>
>();

export function indexExportsByName(
  defs: readonly SymbolDefinition[],
): ReadonlyMap<string, SymbolDefinition> {
  const cached = EXPORTS_BY_NAME.get(defs);
  if (cached !== undefined) return cached;
  const index = new Map<string, SymbolDefinition>();
  for (const d of defs) {
    const name = deriveSimpleName(d);
    if (name === null) continue;
    const existing = index.get(name);
    // First match wins within a tier; a callable displaces a stored value
    // shadow but never another callable — identical to the linear scan's
    // "first callable if any, else first match".
    if (existing === undefined) index.set(name, d);
    else if (!isCallableOrTypeLike(existing.type) && isCallableOrTypeLike(d.type))
      index.set(name, d);
  }
  EXPORTS_BY_NAME.set(defs, index);
  return index;
}

/**
 * `indexExportsByName` restricted to declarations a module publishes by name:
 * members (by LABEL — `ownerId` is stamped by a later reconcile pass and is not
 * reliable while the closure is built) are skipped unless the language marked
 * them exported (a CommonJS `module.exports = { alpha() {} }` member), and so
 * is any def the language marked module-private (`isExported === false`) — a
 * function nested inside another function carries the Function label and used
 * to displace the real exported value of the same name here; a barrel cannot
 * republish what its source never exported, and binding it would put a private
 * `function foo` in front of the exported one another source provides.
 * `Variable` stays, since a barrel legitimately republishes a `const`. Same
 * memoization contract.
 */
const TOP_LEVEL_EXPORTS_BY_NAME = new WeakMap<
  readonly SymbolDefinition[],
  ReadonlyMap<string, SymbolDefinition>
>();

export function indexTopLevelExportsByName(
  defs: readonly SymbolDefinition[],
): ReadonlyMap<string, SymbolDefinition> {
  const cached = TOP_LEVEL_EXPORTS_BY_NAME.get(defs);
  if (cached !== undefined) return cached;
  const index = new Map<string, SymbolDefinition>();
  for (const d of defs) {
    // Evidence over label, both ways: a marked-private def (a function nested
    // in another function carries the Function label too) is skipped, and a
    // marked-exported member (`module.exports = { alpha() {} }`) is admitted.
    if (d.isExported === false) continue;
    if (d.isExported !== true && MEMBER_LABELS.has(d.type)) continue;
    const name = deriveSimpleName(d);
    if (name === null) continue;
    const existing = index.get(name);
    if (existing === undefined) index.set(name, d);
    else if (!isCallableOrTypeLike(existing.type) && isCallableOrTypeLike(d.type))
      index.set(name, d);
  }
  TOP_LEVEL_EXPORTS_BY_NAME.set(defs, index);
  return index;
}

const EMPTY_NAME_SET: ReadonlySet<string> = new Set();

const CALLABLE_OR_TYPE_LIKE: ReadonlySet<string> = new Set([
  'Function',
  'Method',
  'Constructor',
  'Class',
  'Interface',
  'Enum',
  'Struct',
  'Union',
  'Record',
  'Trait',
  'Namespace',
  'Module',
  'TypeAlias',
  'Type',
  'Typedef',
]);

function isCallableOrTypeLike(type: string): boolean {
  return CALLABLE_OR_TYPE_LIKE.has(type);
}

function countEdgesWithin(edgeIndex: Map<string, ImportEdgeDraft[]>, files: Set<string>): number {
  let n = 0;
  for (const filePath of files) {
    const drafts = edgeIndex.get(filePath);
    if (drafts === undefined) continue;
    for (const d of drafts) {
      if (d.targetFile !== null && files.has(d.targetFile)) n++;
    }
  }
  // Guarantee at least one pass even for a trivial SCC (ensures deterministic
  // fixpoint termination even when a single-file SCC has zero intra-SCC edges
  // but still needs one settle pass).
  return Math.max(n, 1);
}

// ─── Internal: wildcard expansion (phase 4) ────────────────────────────────

/**
 * Does an import statement's ordered filter list (`ParsedImport.nameFilters`)
 * admit `name`? Every filter must: a `show` admits only the names it lists, a
 * `hide` admits every name it does not list. No filters admits every name.
 */
export function importNameFiltersAllow(
  filters: ParsedImport['nameFilters'],
  name: string,
): boolean {
  if (filters === undefined) return true;
  for (const filter of filters) {
    if (filter.names.includes(name) !== (filter.kind === 'show')) return false;
  }
  return true;
}

function publishedWildcardNames(
  edge: ImportEdge & { targetModuleScope: ScopeId },
  nested: ReadonlyMap<string, readonly PublishedItem[]> | undefined,
  target: FinalizeFile,
  closure: FileReexportClosure | undefined,
  hooks: FinalizeHooks,
  workspace: WorkspaceIndex,
): readonly string[] {
  let published: readonly string[];
  if (nested) published = [...nested.keys()];
  else if (hooks.filterWildcardNames) {
    const names = new Set([
      ...localExportsByName(target, false).keys(),
      ...(closure?.keys() ?? []),
    ]);
    published = hooks.filterWildcardNames(edge.targetModuleScope, [...names], workspace, closure);
  } else published = hooks.expandsWildcardTo(edge.targetModuleScope, workspace);
  return edge.nameFilters
    ? published.filter((name) => importNameFiltersAllow(edge.nameFilters, name))
    : published;
}

function expandedEdge(
  edge: ImportEdge,
  targetFile: string,
  targetModuleScope: ScopeId,
  name: string,
  item: ClosureDef,
): ImportEdge {
  const { def } = item;
  const via = item.via === OWN_ITEM_VIA ? undefined : item.via;
  return {
    ...(item.namespaces && { bindingNamespaces: item.namespaces }),
    ...(item.ambiguousNamespaces && { ambiguousNamespaces: item.ambiguousNamespaces }),
    localName: name,
    targetFile,
    targetExportedName: name,
    kind: 'wildcard-expanded',
    targetModuleScope,
    targetDefId: def.nodeId,
    ...(via === undefined ? {} : { transitiveVia: extendVia(targetFile, via) }),
    ...carriedPresenceFlags(edge),
  };
}

interface ImportExpansionContext {
  readonly byFilePath: ReadonlyMap<string, FinalizeFile>;
  readonly getReexportClosures: (targetFile: string) => ReadonlyMap<string, FileReexportClosure>;
  readonly namespacesOf: NamespacesOf;
  readonly itemsNamed: ItemsNamed | undefined;
  readonly importingFile: string;
  readonly hooks: FinalizeHooks;
  readonly workspace: WorkspaceIndex;
}

function expandWildcard(
  edge: ImportEdge,
  draft: ImportEdgeDraft,
  {
    namespacesOf,
    byFilePath,
    hooks,
    workspace,
    getReexportClosures,
    itemsNamed,
    importingFile,
  }: ImportExpansionContext,
): readonly ImportEdge[] {
  const importingScope = draft.fromScope;
  if (edge.targetModuleScope === undefined || edge.targetFile === null) {
    return [edge]; // unresolvable wildcard survives as a single unlinked edge
  }
  const target = byFilePath.get(edge.targetFile);
  if (target === undefined) return [edge];

  const nestedItems = draft.selectedNames;
  const targetClosure =
    hooks.filterWildcardNames === undefined || nestedItems !== undefined
      ? undefined
      : getReexportClosures(edge.targetFile).get(edge.targetFile);
  const names = publishedWildcardNames(
    { ...edge, targetModuleScope: edge.targetModuleScope },
    nestedItems,
    target,
    targetClosure,
    hooks,
    workspace,
  );
  if (!names.length) return [edge];

  const expanded: ImportEdge[] = [];
  const localExports = localExportsByName(target, false);
  const targetFile = edge.targetFile;
  const targetModuleScope = edge.targetModuleScope;
  for (const name of names) {
    // The module's own items win their namespaces; what it re-exports fills the
    // others. A def the importer cannot see is not brought in. Where the
    // provider names a module's own items, a same-name def it leaves out (an
    // inline module's item) is not one, so the simple-name winner does not stand.
    const winner = itemsNamed === undefined ? localExports.get(name) : undefined;
    const entry = namespaceEntry(
      nestedItems === undefined
        ? namedDefs(target, name, itemsNamed, targetClosure, winner)
        : (nestedItems.get(name) ?? []).map(asClosureDef),
      namespacesOf,
      importingFile,
      importingScope,
      undefined,
      draft.source,
    );
    if (entry === undefined) continue;
    for (const item of [entry, ...(entry.alsoDefs ?? [])]) {
      expanded.push(expandedEdge(edge, targetFile, targetModuleScope, name, item));
    }
  }
  // Every name hidden from this importer: the statement still imports the file.
  return expanded.length === 0 ? [edge] : expanded;
}

/**
 * A wildcard binds only unambiguous namespaces. Explicit and local bindings
 * take precedence. Multiple paths to the same declaration do not collide.
 * If every binding is refused, retain the original file dependency.
 */
function dropCollidingWildcardNames(
  edges: ImportEdge[],
  expandedFrom: ReadonlyMap<ImportEdge, ImportEdge>,
  namespacesOf:
    | ((edge: ImportEdge, importingFile: string, importingScope?: ScopeId) => readonly string[])
    | undefined,
  importingFile: string,
  importingScope: ScopeId,
  refusals: Map<ScopeId, Map<string, Set<string>>>,
): ImportEdge[] {
  const colliding = collidingWildcardKeys(edges, (edge) => [edge.localName]);
  if (colliding.size === 0) return edges;
  // Rare, so namespaces are looked up only for the names that collide at all.
  const competing = edges.filter(
    (edge) => edge.kind === 'wildcard-expanded' && colliding.has(edge.localName),
  );
  const narrowed = new Map<ImportEdge, ImportEdge>();
  const refused = new Set(competing);
  if (namespacesOf !== undefined) {
    const namespaces = new Map(
      competing.map((edge) => [edge, namespacesOf(edge, importingFile, importingScope)]),
    );
    const key = (edge: ImportEdge, ns: string) => `${edge.localName}\0${ns}`;
    const ambiguous = collidingWildcardKeys(competing, (edge) =>
      (namespaces.get(edge) ?? []).map((ns) => key(edge, ns)),
    );
    for (const [edge, available] of namespaces) {
      const remaining = available.filter((ns) => !ambiguous.has(key(edge, ns)));
      if (remaining.length === 0) continue;
      refused.delete(edge);
      if (remaining.length < available.length)
        narrowed.set(edge, {
          ...edge,
          bindingNamespaces: remaining,
          ambiguousNamespaces: collisionNamespaces(edge, available, remaining),
        });
    }
  }
  if (refused.size > 0) recordWildcardRefusals(refusals, importingScope, refused);
  const kept = refused.size > 0 ? retainWildcardFileEdges(edges, expandedFrom, refused) : edges;
  return narrowed.size > 0 ? kept.map((edge) => narrowed.get(edge) ?? edge) : kept;
}

function retainWildcardFileEdges(
  edges: readonly ImportEdge[],
  expandedFrom: ReadonlyMap<ImportEdge, ImportEdge>,
  refused: ReadonlySet<ImportEdge>,
): ImportEdge[] {
  const surviving = new Set(
    edges.filter((edge) => !refused.has(edge)).map((e) => expandedFrom.get(e)),
  );
  const kept: ImportEdge[] = [];
  for (const edge of edges) {
    if (!refused.has(edge)) {
      kept.push(edge);
      continue;
    }
    const origin = expandedFrom.get(edge);
    if (origin !== undefined && !surviving.has(origin)) {
      surviving.add(origin);
      kept.push(origin);
    }
  }
  return kept;
}

function recordWildcardRefusals(
  scopes: Map<ScopeId, Map<string, Set<string>>>,
  scope: ScopeId,
  refused: ReadonlySet<ImportEdge>,
): void {
  const names = scopes.get(scope) ?? new Map<string, Set<string>>();
  scopes.set(scope, names);
  for (const edge of refused) {
    if (edge.targetDefId === undefined) continue;
    const ids = names.get(edge.localName) ?? new Set<string>();
    ids.add(edge.targetDefId);
    names.set(edge.localName, ids);
  }
}

/** Keys that two wildcard-expanded edges bind to different declarations. */
function collidingWildcardKeys(
  edges: readonly ImportEdge[],
  keysOf: (edge: ImportEdge) => readonly string[],
): ReadonlySet<string> {
  const defsByKey = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.kind !== 'wildcard-expanded' || edge.targetDefId === undefined) continue;
    for (const key of keysOf(edge)) {
      const defs = defsByKey.get(key) ?? new Set<string>();
      defs.add(edge.targetDefId);
      defsByKey.set(key, defs);
    }
  }
  const colliding = new Set<string>();
  for (const [key, defs] of defsByKey) if (defs.size > 1) colliding.add(key);
  return colliding;
}

/**
 * An edge's namespaces under the provider's `wildcardCollisionNamespaces`. The
 * def index is built on first use: a wildcard edge's def may come through a
 * re-export closure from a file other than `targetFile`.
 */
function edgeNamespaces(
  files: readonly FinalizeFile[],
  namespacesOf: NamespacesOf,
):
  | ((edge: ImportEdge, importingFile: string, importingScope?: ScopeId) => readonly string[])
  | undefined {
  if (namespacesOf === undefined) return undefined;
  let defById: Map<string, SymbolDefinition> | undefined;
  return (edge, importingFile, importingScope) => {
    defById ??= new Map(
      files.flatMap((file) => file.localDefs.map((def) => [def.nodeId, def] as const)),
    );
    const def = edge.targetDefId === undefined ? undefined : defById.get(edge.targetDefId);
    return (
      edge.bindingNamespaces ??
      (def === undefined ? [''] : namespacesOf(def, importingFile, importingScope))
    );
  };
}

// ─── Internal: bindings materialization (phase 5) ───────────────────────────

function materializeBindings(
  files: readonly FinalizeFile[],
  linkedByScope: ReadonlyMap<ScopeId, readonly ImportEdge[]>,
  hooks: FinalizeHooks,
): ReadonlyMap<ScopeId, ReadonlyMap<string, readonly BindingRef[]>> {
  const buckets = new Map<ScopeId, Map<string, readonly BindingRef[]>>();
  const append = (
    bucket: Map<string, readonly BindingRef[]>,
    name: string,
    incoming: readonly BindingRef[],
    scopeId: ScopeId,
  ) => {
    if (!hooks.mergeBindingsAreAssociative) {
      bucket.set(name, hooks.mergeBindings(bucket.get(name) ?? [], incoming, scopeId));
      return;
    }
    // In batch mode every array is created here and remains private until frozen.
    let refs = bucket.get(name) as BindingRef[] | undefined;
    if (refs === undefined) bucket.set(name, (refs = []));
    for (const ref of incoming) refs.push(ref);
  };

  // Build a `nodeId → SymbolDefinition` index once across all files
  // (O(N_files × D_defs)) so the per-edge lookup below is O(1) instead
  // of a full linear scan. At realistic TypeScript monorepo scale
  // (~5k files × ~50 defs × ~100k linked import edges) this is the
  // difference between ~25 s and a few ms inside finalize. The map
  // is local to this pass — no cross-pass state leaks.
  const defById = new Map<string, SymbolDefinition>();
  for (const f of files) {
    for (const d of f.localDefs) defById.set(d.nodeId, d);
  }

  for (const file of files) {
    const scopeBindings = new Map<string, readonly BindingRef[]>();

    // Start with declarations genuinely bound at module scope. Preserve the
    // extractor's binding names and refs: structural ownership is different
    // from lexical visibility for top-level functions/classes.
    if (file.moduleBindings !== undefined) {
      for (const [name, incoming] of file.moduleBindings) {
        append(scopeBindings, name, incoming, file.moduleScope);
      }
      // Some language enrichers synthesize members after scope extraction
      // (for example Lombok accessors). They have no lexical scope binding to
      // project, but existing dispatch/index consumers still need them in the
      // finalized lookup surface. Legacy resolvers also depend on
      // class-owned definitions for implicit receiver, constructor, inherited,
      // and partial-class lookup. Providers with strictly lexical bare-name
      // lookup disable this compatibility surface. It can disappear once
      // those providers project their implicit member surfaces explicitly.
      const allowOwnedCompatibility = hooks.ownedMembersBindAtModuleScope !== false;
      for (const def of file.localDefs) {
        if (def.isSynthetic !== true && !(allowOwnedCompatibility && def.ownerId !== undefined))
          continue;
        const name = deriveSimpleName(def);
        if (name === null) continue;
        const incoming: BindingRef[] = [{ def, origin: 'local' }];
        append(scopeBindings, name, incoming, file.moduleScope);
      }
    } else {
      // Compatibility for direct/legacy callers that predate scope bindings.
      for (const def of file.localDefs) {
        const name = deriveSimpleName(def);
        if (name === null) continue;
        const incoming: BindingRef[] = [{ def, origin: 'local' }];
        append(scopeBindings, name, incoming, file.moduleScope);
      }
    }

    buckets.set(file.moduleScope, scopeBindings);
  }

  // Layer imports into their binding scope; lexical locals already live in
  // the scope tree and must not be copied into unrelated scope buckets.
  for (const [scopeId, imports] of linkedByScope) {
    let scopeBindings = buckets.get(scopeId);
    if (scopeBindings === undefined) {
      scopeBindings = new Map();
      buckets.set(scopeId, scopeBindings);
    }
    for (const edge of imports) {
      if (
        edge.kind === 'side-effect' ||
        edge.targetDefId === undefined ||
        edge.linkStatus === 'unresolved'
      )
        continue;
      const def = defById.get(edge.targetDefId);
      if (def === undefined) continue;

      const origin: BindingRef['origin'] =
        edge.kind === 'namespace'
          ? 'namespace'
          : edge.kind === 'wildcard-expanded'
            ? 'wildcard'
            : edge.kind === 'reexport'
              ? 'reexport'
              : 'import';
      const fallback = deriveSimpleName(def);
      const name = edge.localName.length > 0 ? edge.localName : fallback;
      if (name === null) continue;
      const incoming: BindingRef[] = [{ def, origin, via: edge }];
      append(scopeBindings, name, incoming, scopeId);
    }
  }

  const out = new Map<ScopeId, ReadonlyMap<string, readonly BindingRef[]>>();
  for (const [scopeId, scopeBindings] of buckets) {
    // Freeze nested buckets for immutability.
    const frozen = new Map<string, readonly BindingRef[]>();
    for (const [name, refs] of scopeBindings) {
      const merged = hooks.mergeBindingsAreAssociative
        ? hooks.mergeBindings([], refs, scopeId)
        : refs;
      frozen.set(name, Object.freeze(merged.slice()));
    }
    out.set(scopeId, frozen);
  }

  return out;
}

// ─── Internal: Tarjan SCC ──────────────────────────────────────────────────

/**
 * Iterative Tarjan SCC. Returns SCCs in **reverse-topological** order
 * (leaves first — a property Tarjan gives for free, and the order
 * `finalize` wants so leaves are fully resolved before their dependents).
 */
function tarjanSccs(
  graph: ReadonlyMap<string, ReadonlySet<string>>,
  grouped?: GroupedNeighbours,
): FinalizedScc[] {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: FinalizedScc[] = [];
  let idx = 0;

  // Iterative DFS to avoid stack overflow on deep import chains.
  const allNodes = Array.from(graph.keys()).sort(); // deterministic order
  const iterStack: Array<{ node: string; children: Iterator<string>; entered: boolean }> = [];

  for (const root of allNodes) {
    if (index.has(root)) continue;
    iterStack.push({
      node: root,
      children: grouped?.childrenOf(root) ?? (graph.get(root) ?? new Set<string>()).values(),
      entered: false,
    });
    while (iterStack.length > 0) {
      const frame = iterStack[iterStack.length - 1];
      if (frame === undefined) break;

      if (!frame.entered) {
        frame.entered = true;
        index.set(frame.node, idx);
        lowlink.set(frame.node, idx);
        idx++;
        stack.push(frame.node);
        onStack.add(frame.node);
      }

      const nextChild = frame.children.next();
      if (nextChild.done) {
        // Post-visit: compute SCC membership if frame.node is a root.
        if (lowlink.get(frame.node) === index.get(frame.node)) {
          const scc: string[] = [];
          let selfInCycle = false;
          while (true) {
            const w = stack.pop();
            if (w === undefined) {
              throw new Error(`Invariant violated: Tarjan stack exhausted at ${frame.node}`);
            }
            onStack.delete(w);
            scc.push(w);
            // A single-file self-loop counts as a cycle.
            if (w === frame.node) {
              selfInCycle = (graph.get(w) ?? new Set()).has(w) || grouped?.reachesSelf(w) === true;
              break;
            }
          }
          const isCycle = scc.length > 1 || selfInCycle;
          sccs.push({ files: Object.freeze(scc), isCycle });
        }
        iterStack.pop();
        // Propagate lowlink to parent.
        if (iterStack.length > 0) {
          const parent = iterStack[iterStack.length - 1];
          if (parent !== undefined) {
            lowlink.set(
              parent.node,
              Math.min(
                requiredNumber(lowlink, parent.node, 'lowlink'),
                requiredNumber(lowlink, frame.node, 'lowlink'),
              ),
            );
          }
        }
        continue;
      }

      const child = nextChild.value;
      if (!index.has(child)) {
        iterStack.push({
          node: child,
          children: grouped?.childrenOf(child) ?? (graph.get(child) ?? new Set<string>()).values(),
          entered: false,
        });
      } else if (onStack.has(child)) {
        lowlink.set(
          frame.node,
          Math.min(
            requiredNumber(lowlink, frame.node, 'lowlink'),
            requiredNumber(index, child, 'index'),
          ),
        );
      }
    }
  }

  return sccs;
}

function requiredNumber(map: ReadonlyMap<string, number>, key: string, label: string): number {
  const value = map.get(key);
  if (value === undefined) {
    throw new Error(`Invariant violated: missing Tarjan ${label} for ${key}`);
  }
  return value;
}
