/**
 * `ScopeExtractor` — the central, source-agnostic driver that turns a
 * language provider's `CaptureMatch[]` into a `ParsedFile`
 * (RFC §5.3 + §3.2 Phase 1; Ring 2 PKG #919).
 *
 * Exactly one entry point: `extract(matches, filePath, provider) → ParsedFile`.
 * Runs a seven-pass pipeline over the matches. Each pass is internal; the
 * public contract is the output `ParsedFile`.
 *
 * ## Design principles
 *
 *   - **Source-agnostic.** Consumes `CaptureMatch[]` from providers;
 *     doesn't know whether they came from tree-sitter queries or COBOL's
 *     regex tagger. No `Tree` / `SyntaxNode` types leak into this file.
 *   - **One AST walk per language.** Providers do the AST walk inside
 *     their `emitScopeCaptures` hook; this driver does zero further
 *     traversal — it consumes captures only.
 *   - **Pure-ish.** The extractor itself is pure (same matches →
 *     same ParsedFile) when providers are pure. No side effects, no I/O.
 *   - **Centralized invariant enforcement.** Structural invariants on the
 *     scope tree (non-module has parent; parent contains child; siblings
 *     don't overlap) are enforced by `buildScopeTree` from Ring 2 SHARED
 *     (#912). Malformed inputs throw `ScopeTreeInvariantError`.
 *
 * ## The seven passes
 *
 *   1. **Build scope tree.** Walk `@scope.*` matches. For each, consult
 *      `provider.resolveScopeKind` (default: suffix of the capture name).
 *      Derive parent by lexical-range containment. Hand the resulting
 *      `Scope[]` to `buildScopeTree` for validation.
 *   2. **Attach declarations + local bindings.** Walk `@declaration.*`
 *      matches. For each, build a `SymbolDefinition` and attach it to
 *      `provider.bindingScopeFor` (default: innermost containing scope)
 *      as `ownedDefs` + a local `BindingRef { origin: 'local' }`.
 *   3. **Collect raw imports.** Walk `@import.*` matches. Call
 *      `provider.interpretImport` per match; attach the returned
 *      `ParsedImport` to the ParsedFile — not to any `Scope`.
 *      `provider.importOwningScope` is declared on `LanguageProvider` and
 *      implemented by a dozen providers, but has no call site anywhere; this
 *      step's output is a flat per-file list.
 *
 *      One scope fact is read before that list flattens it away:
 *      `runsOnlyWhenCalled`, set when the statement sits anywhere inside a
 *      `Function`. It is decided here because here is the last stage that can
 *      — finalize receives the flat list, and its consumer receives a map
 *      keyed by the file's Module scope only (see
 *      `ParsedImport.runsOnlyWhenCalled`). This is a position fact, not a
 *      syntax one, so it is decided centrally for every language rather than
 *      per provider — with one capability a provider may declare to opt out
 *      of it entirely, `importsExecuteWhereWritten: false`, because position
 *      cannot defer an import that never executes (C/C++ `#include`, Rust
 *      `use`, COBOL `COPY`). Providers still decide their own *syntactic* nesting
 *      facts in their capture emitters, where the node is in hand (see
 *      `languages/python/import-decomposer.ts`).
 *   4. **Collect type bindings.** Walk `@type-binding.*` matches. Call
 *      `provider.interpretTypeBinding` per match. Attach the resulting
 *      `TypeRef` to the innermost containing scope's `typeBindings`
 *      (or override via `provider.bindingScopeFor` if set).
 *   5. **Collect reference sites.** Walk `@reference.*` matches. Emit
 *      one `ReferenceSite` per match. Classify call form via
 *      `provider.classifyCallForm` (default: the capture's sub-tag if
 *      present; else `'free'`).
 *   6. **Collect callable-value-flow facts.** Independent of Pass 5 so
 *      existing reference-site extraction stays byte-identical.
 *   7. **Preserve call-result assignment identity.** Untyped
 *      `let lhs = call()` facts used by exact-callee return-type replay.
 *
 * ## What gets attached where
 *
 *   - `Scope.bindings`     — **local bindings only** at this stage (Pass 2).
 *                            Finalize (#915) merges imports/wildcards on top.
 *   - `Scope.ownedDefs`    — declarations structurally owned by this scope.
 *   - `Scope.typeBindings` — local type facts (parameter annotations, `self`).
 *   - `Scope.imports`      — empty here. Populated by the finalize algorithm
 *                            when it resolves `ParsedImport.targetRaw`.
 *   - `ParsedFile.parsedImports` — every raw import in this file.
 *   - `ParsedFile.localDefs`     — flattened union of `Scope.ownedDefs`.
 *   - `ParsedFile.referenceSites` — pre-resolution usage facts.
 */

import type {
  BindingRef,
  CallableFlowExpectedSignature,
  CallableFlowOperand,
  CallableFlowPassingMode,
  CallableFlowSite,
  CallResultAssignmentSite,
  Capture,
  CaptureMatch,
  ImportEdge,
  ParameterTypeClass,
  ParsedFile,
  ParsedImport,
  ReferenceSite,
  ReferenceKind,
  Range,
  Scope,
  ScopeId,
  ScopeKind,
  SymbolDefinition,
  TypeBindingTakeover,
  TypeRef,
} from 'gitnexus-shared';
import {
  buildPositionIndex,
  buildScopeTree,
  canParentScope,
  lookupLexicalName,
  makeScopeId,
} from 'gitnexus-shared';
import type { LanguageProvider } from './language-provider.js';
import { isValidReceiverChain } from './utils/receiver-chain-codec.js';
import {
  extractTemplateArguments,
  stripTrailingCallSuffix,
  typeApplicationArguments,
} from './utils/template-arguments.js';
import { parseTypeParameterList } from './utils/type-parameters.js';
import { followedStep, type AwaitedFollow } from './utils/type-ref-chain.js';

// ─── Narrow hook surface the extractor actually uses ───────────────────────

/**
 * The subset of `LanguageProvider` members that `extract()` reads — the hooks
 * it calls plus the capability flags it consults. Declared as its own type so:
 *
 *   - Tests can implement just these members without faking the whole
 *     `LanguageProvider` interface (which is ~40 fields including the
 *     legacy-DAG surface).
 *   - The extractor's dependency contract stays explicit — adding a new
 *     hook read requires updating this type.
 *
 * Real callers pass a full `LanguageProvider` — structural typing makes it
 * a `ScopeExtractorHooks` for free.
 */
export type ScopeExtractorHooks = Pick<
  LanguageProvider,
  | 'resolveScopeKind'
  | 'scopeOwnsReceivers'
  | 'bindingScopeFor'
  | 'interpretImport'
  | 'importOwningScope'
  | 'importsExecuteWhereWritten'
  | 'interpretTypeBinding'
  | 'classifyCallForm'
  | 'elementTypeOf'
  // Only `rename.canonicalName`: one name's spellings share its type facts.
  | 'rename'
>;

// ─── Public entry point ─────────────────────────────────────────────────────

/**
 * Drive the seven extraction passes and return a `ParsedFile`.
 *
 * Throws `ScopeTreeInvariantError` (from #912) when the provider emits
 * captures that violate structural scope invariants (e.g., overlapping
 * sibling scopes). When no `@scope.module` capture is present, a
 * synthetic Module scope is created spanning all captures, and orphan
 * non-Module scopes are re-parented under it. This enables indexing of
 * files where tree-sitter produces an ERROR root (e.g., complex .phtml
 * templates with mixed PHP/HTML/JS).
 */
export function extract(
  matches: readonly CaptureMatch[],
  filePath: string,
  provider: ScopeExtractorHooks,
): ParsedFile {
  // Partition matches by topic up front — one linear pass over the input.
  const partitioned = partitionByTopic(matches);

  // ── Pass 1: build the scope tree ─────────────────────────────────────
  const scopeDrafts = pass1BuildScopes(partitioned.scope, filePath, provider);
  const moduleScope = ensureModuleScope(scopeDrafts, filePath, matches);
  // Re-parent orphan drafts (parent === null, non-Module) under the
  // Module scope. Replaces drafts with new ones carrying the correct
  // parent — runs before content passes so bindings/ownedDefs are empty.
  for (let i = 0; i < scopeDrafts.length; i++) {
    const d = scopeDrafts[i];
    if (d.parent === null && d.kind !== 'Module') {
      scopeDrafts[i] = { ...d, parent: moduleScope.id };
    }
  }
  const scopes = scopeDrafts.map(draftToScope);
  // buildScopeTree validates invariants (throws on violation) and exposes
  // the lookup contract consumed by Passes 2-5.
  //
  // **Snapshot semantics.** Both `scopeTree` and `positionIndex` are built
  // from the post-Pass-1 `scopes` — parent/range/kind are accurate, but
  // `bindings`, `ownedDefs`, and `typeBindings` are all empty here. Later
  // passes write into the *drafts*, not into these snapshots; any hook
  // that reads `scope.bindings` etc. via the `scopeTree` argument sees a
  // structural view only. This is by design — hooks use scopeTree for
  // "what's the parent chain?" queries, not for content queries.
  const scopeTree = buildScopeTree(scopes);
  const positionIndex = buildPositionIndex(scopes);

  // ── Pass 2: attach declarations + local bindings ────────────────────
  const localDefs: SymbolDefinition[] = [];
  pass2AttachDeclarations(
    partitioned.declaration,
    scopeDrafts,
    positionIndex,
    localDefs,
    filePath,
    provider,
    scopeTree,
  );

  // ── Pass 3: collect raw imports ─────────────────────────────────────
  const parsedImports: ParsedImport[] = [];
  pass3CollectImports(
    partitioned.import_,
    positionIndex,
    filePath,
    parsedImports,
    provider,
    scopeTree,
  );

  // ── Pass 4: collect type bindings ───────────────────────────────────
  pass4CollectTypeBindings(
    partitioned.typeBinding,
    scopeDrafts,
    positionIndex,
    filePath,
    provider,
    scopeTree,
  );

  // ── Pass 5: collect reference sites ─────────────────────────────────
  const referenceSites: ReferenceSite[] = [];
  pass5CollectReferences(
    partitioned.reference,
    positionIndex,
    filePath,
    referenceSites,
    provider,
    scopeTree,
  );

  // ── Pass 6: collect normalized callable-value-flow facts ───────────
  // Kept after (and independent from) Pass 5 so existing reference-site
  // extraction remains byte-identical.
  const callableFlowSites: CallableFlowSite[] = [];
  pass6CollectCallableFlows(partitioned.callableFlow, positionIndex, filePath, callableFlowSites);

  // ── Pass 7: preserve call-result assignment identity ───────────────
  const callResultAssignmentSites: CallResultAssignmentSite[] = [];
  pass7CollectCallResultAssignments(
    partitioned.callResultAssignment,
    positionIndex,
    filePath,
    callResultAssignmentSites,
  );

  // Freeze Scope drafts into final shape and return.
  const frozenScopes = scopeDrafts.map(draftToScope);
  return Object.freeze({
    filePath,
    moduleScope: moduleScope.id,
    scopes: Object.freeze(frozenScopes),
    parsedImports: Object.freeze(parsedImports.slice()),
    localDefs: Object.freeze(localDefs.slice()),
    referenceSites: Object.freeze(referenceSites.slice()),
    ...(partitioned.propertyResets.length
      ? { propertyOwnerResets: partitioned.propertyResets }
      : {}),
    ...(partitioned.propertyLoops.length
      ? { propertyLoopChildren: partitioned.propertyLoops }
      : {}),
    ...(callableFlowSites.length > 0
      ? { callableFlowSites: Object.freeze(callableFlowSites.slice()) }
      : {}),
    ...(callResultAssignmentSites.length > 0
      ? { callResultAssignmentSites: Object.freeze(callResultAssignmentSites.slice()) }
      : {}),
  });
}

// ─── Internal: partitioning by topic ───────────────────────────────────────

interface Partitioned {
  readonly scope: readonly CaptureMatch[];
  readonly declaration: readonly CaptureMatch[];
  readonly import_: readonly CaptureMatch[];
  readonly typeBinding: readonly CaptureMatch[];
  readonly reference: readonly CaptureMatch[];
  readonly callableFlow: readonly CaptureMatch[];
  readonly callResultAssignment: readonly CaptureMatch[];
  readonly propertyResets: { declaration: Range; write: Range }[];
  readonly propertyLoops: { parent: Range; child: Range }[];
}

/**
 * Bucket each match by every topic represented by its anchor captures. An
 * emitter may deliberately group a lexical scope and its declaration in one
 * match so both passes observe the exact same source range.
 *
 * A match may contain additional captures (e.g., `@import.source`,
 * `@declaration.class.name`) that are used by the provider hooks to
 * decode details. Those live inside the `CaptureMatch` and are surfaced
 * to hooks verbatim — the extractor itself only routes by anchor.
 */
function partitionByTopic(matches: readonly CaptureMatch[]): Partitioned {
  const scope: CaptureMatch[] = [];
  const declaration: CaptureMatch[] = [];
  const import_: CaptureMatch[] = [];
  const typeBinding: CaptureMatch[] = [];
  const reference: CaptureMatch[] = [];
  const callableFlow: CaptureMatch[] = [];
  const callResultAssignment: CaptureMatch[] = [];
  const propertyResets: Partitioned['propertyResets'] = [];
  const propertyLoops: { parent: Range; child: Range }[] = [];

  for (const match of matches) {
    if (match['@property-owner.reset'] && match['@property-owner.declaration']) {
      propertyResets.push({
        declaration: match['@property-owner.declaration'].range,
        write: match['@property-owner.reset'].range,
      });
      continue;
    }
    if (match['@property-loop.child'] && match['@property-loop.parent']) {
      propertyLoops.push({
        parent: match['@property-loop.parent'].range,
        child: match['@property-loop.child'].range,
      });
      continue;
    }
    for (const topic of topicsOf(match)) {
      switch (topic) {
        case 'scope':
          scope.push(match);
          break;
        case 'declaration':
          declaration.push(match);
          break;
        case 'import':
          import_.push(match);
          break;
        case 'type-binding':
          typeBinding.push(match);
          break;
        case 'reference':
          reference.push(match);
          break;
        case 'callable-flow':
          callableFlow.push(match);
          break;
        case 'call-result-assignment':
          callResultAssignment.push(match);
          break;
      }
    }
  }

  return {
    scope,
    declaration,
    import_,
    typeBinding,
    reference,
    callableFlow,
    callResultAssignment,
    propertyLoops,
    propertyResets,
  };
}

type Topic =
  | 'scope'
  | 'declaration'
  | 'import'
  | 'type-binding'
  | 'reference'
  | 'callable-flow'
  | 'call-result-assignment';

function topicsOf(match: CaptureMatch): ReadonlySet<Topic> {
  const topics = new Set<Topic>();
  for (const name of Object.keys(match)) {
    if (name.startsWith('@scope.')) topics.add('scope');
    else if (name.startsWith('@declaration.')) topics.add('declaration');
    else if (name.startsWith('@import.')) topics.add('import');
    else if (name.startsWith('@type-binding.')) topics.add('type-binding');
    else if (name.startsWith('@reference.')) topics.add('reference');
    else if (name.startsWith('@callable-flow.')) topics.add('callable-flow');
    else if (name.startsWith('@call-result-assignment.')) topics.add('call-result-assignment');
  }
  return topics;
}

// ─── Internal: Scope draft model ───────────────────────────────────────────

/**
 * Mutable Scope record used during extraction. The final `Scope` (readonly,
 * returned in `ParsedFile.scopes`) is produced by `draftToScope` at the end
 * of each pass's writes.
 */
interface ScopeDraft {
  readonly typeParameters?: Scope['typeParameters'];
  readonly id: ScopeId;
  readonly parent: ScopeId | null;
  readonly kind: ScopeKind;
  readonly range: Range;
  readonly filePath: string;
  readonly bindings: Map<string, BindingRef[]>;
  readonly ownedDefs: SymbolDefinition[];
  readonly imports: ImportEdge[];
  readonly typeBindings: Map<string, TypeRef>;
  /** See `Scope.typeBindingTakeovers` — set at the end of pass 4 when needed. */
  typeBindingTakeovers?: Map<string, TypeBindingTakeover[]>;
  readonly nameClaims?: readonly import('gitnexus-shared').NameClaim[];
  readonly lookupPolicy?: import('gitnexus-shared').ScopeLookupPolicy;
  readonly lexicalNames?: ReadonlySet<string>;
  /** See `Scope.ownsReceivers` — set once at pass 1, never mutated. */
  readonly ownsReceivers?: ReadonlySet<string>;
}

function ensureModuleScope(
  scopeDrafts: ScopeDraft[],
  filePath: string,
  allMatches: readonly CaptureMatch[],
): ScopeDraft {
  const moduleScope = scopeDrafts.find((s) => s.kind === 'Module');
  if (moduleScope !== undefined) return moduleScope;

  // Synthesize a Module scope spanning all captures in the file.
  // Computed from ALL captures (scope, declaration, reference, etc.)
  // so the range covers top-level references that appear after the
  // last inner scope — not just inner Function/Class scopes.
  let endLine = 0;
  let endCol = 0;
  for (const match of allMatches) {
    for (const capture of Object.values(match)) {
      if (
        capture.range.endLine > endLine ||
        (capture.range.endLine === endLine && capture.range.endCol > endCol)
      ) {
        endLine = capture.range.endLine;
        endCol = capture.range.endCol;
      }
    }
  }
  const range: Range = { startLine: 0, startCol: 0, endLine, endCol };
  const synthetic = makeDraft(
    makeScopeId({ filePath, range, kind: 'Module' }),
    null,
    'Module',
    range,
    filePath,
  );

  scopeDrafts.push(synthetic);
  return synthetic;
}

function draftToScope(draft: ScopeDraft): Scope {
  const frozenBindings = new Map<string, readonly BindingRef[]>();
  for (const [name, refs] of draft.bindings) {
    frozenBindings.set(name, Object.freeze(refs.slice()));
  }
  return {
    ...(draft.typeParameters && { typeParameters: draft.typeParameters }),
    id: draft.id,
    parent: draft.parent,
    kind: draft.kind,
    range: draft.range,
    filePath: draft.filePath,
    bindings: frozenBindings,
    ownedDefs: Object.freeze(draft.ownedDefs.slice()),
    imports: Object.freeze(draft.imports.slice()),
    typeBindings: new Map(draft.typeBindings),
    ...(draft.typeBindingTakeovers !== undefined
      ? { typeBindingTakeovers: new Map(draft.typeBindingTakeovers) }
      : {}),
    lexicalNames: draft.lexicalNames,
    nameClaims: draft.nameClaims,
    lookupPolicy: draft.lookupPolicy,
    ownsReceivers: draft.ownsReceivers,
  };
}

// ─── Pass 1: build scope tree ──────────────────────────────────────────────

/**
 * Convert `@scope.*` matches into `ScopeDraft[]`. Parent relationships
 * are derived from range containment (outermost scope containing `range`
 * becomes the parent).
 */
function pass1BuildScopes(
  matches: readonly CaptureMatch[],
  filePath: string,
  provider: ScopeExtractorHooks,
): ScopeDraft[] {
  interface Candidate {
    readonly match: CaptureMatch;
    readonly range: Range;
    readonly kind: ScopeKind;
    readonly id: ScopeId;
  }

  const candidates: Candidate[] = [];
  for (const match of matches) {
    const anchor = anchorCaptureFor(match, '@scope.');
    if (anchor === undefined) continue;
    const kind = resolveKindForScopeMatch(match, anchor, provider);
    if (kind === null) continue;
    const id = makeScopeId({ filePath, range: anchor.range, kind });
    candidates.push({ match, range: anchor.range, kind, id });
  }

  // Sort by (startLine, startCol) ASC, (endLine, endCol) DESC so outer
  // scopes appear before their children for parent-resolution. When two
  // candidates have exactly equal ranges (e.g. a `compilation_unit` and
  // the only top-level scope in the file — see `canParentScope`), Module
  // sorts first so it lands on the stack ahead of the candidate that will
  // claim it as parent.
  candidates.sort((a, b) => {
    if (a.range.startLine !== b.range.startLine) return a.range.startLine - b.range.startLine;
    if (a.range.startCol !== b.range.startCol) return a.range.startCol - b.range.startCol;
    if (a.range.endLine !== b.range.endLine) return b.range.endLine - a.range.endLine;
    if (a.range.endCol !== b.range.endCol) return b.range.endCol - a.range.endCol;
    if (a.kind === b.kind) return 0;
    if (a.kind === 'Module') return -1;
    if (b.kind === 'Module') return 1;
    return 0;
  });

  const drafts: ScopeDraft[] = [];
  const stack: Candidate[] = []; // enclosing real scopes, outermost at [0]

  for (const cand of candidates) {
    // Pop the stack until the top can parent this candidate (strict
    // containment, plus the equal-range Module carve-out).
    while (
      stack.length > 0 &&
      !canParentScope(
        stack[stack.length - 1]!.range,
        cand.range,
        stack[stack.length - 1]!.kind,
        cand.kind,
      )
    ) {
      stack.pop();
    }

    const parent = stack.length > 0 ? stack[stack.length - 1]!.id : null;
    drafts.push(
      makeDraft(
        cand.id,
        parent,
        cand.kind,
        cand.range,
        filePath,
        provider.scopeOwnsReceivers?.(cand.match),
        parseScopeLexicalNames(cand.match),
        parseJsonCapture(cand.match['@scope.name-claims']) as ScopeDraft['nameClaims'],
        parseJsonCapture(cand.match['@scope.lookup-policy']) as ScopeDraft['lookupPolicy'],
        cand.match['@scope.type-parameters']?.text,
      ),
    );
    stack.push(cand);
  }

  return drafts;
}

function resolveKindForScopeMatch(
  match: CaptureMatch,
  anchor: { readonly name: string },
  provider: ScopeExtractorHooks,
): ScopeKind | null {
  // Provider override takes precedence.
  const override = provider.resolveScopeKind?.(match);
  if (override !== undefined && override !== null) return override;

  // Default: derive from capture name suffix (`@scope.function` → 'Function').
  const suffix = anchor.name.slice('@scope.'.length);
  switch (suffix.toLowerCase()) {
    case 'module':
      return 'Module';
    case 'namespace':
      return 'Namespace';
    case 'class':
      return 'Class';
    case 'function':
      return 'Function';
    case 'block':
      return 'Block';
    case 'expression':
      return 'Expression';
    case 'object':
      return 'Object';
    default:
      return null;
  }
}

function makeDraft(
  id: ScopeId,
  parent: ScopeId | null,
  kind: ScopeKind,
  range: Range,
  filePath: string,
  ownsReceivers?: ReadonlySet<string>,
  lexicalNames?: ReadonlySet<string>,
  nameClaims?: ScopeDraft['nameClaims'],
  lookupPolicy?: ScopeDraft['lookupPolicy'],
  typeParameterList?: string,
): ScopeDraft {
  return {
    id,
    parent,
    kind,
    range,
    filePath,
    typeParameters: (typeParameterList && parseTypeParameterList(typeParameterList)) || undefined,
    bindings: new Map(),
    ownedDefs: [],
    imports: [],
    typeBindings: new Map(),
    lexicalNames,
    nameClaims,
    lookupPolicy,
    ownsReceivers,
  };
}

function parseScopeLexicalNames(match: CaptureMatch): ReadonlySet<string> | undefined {
  const raw = match['@scope.lexical-names']?.text;
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const names = parsed.filter(
      (name): name is string => typeof name === 'string' && name.length > 0,
    );
    return names.length > 0 ? new Set(names) : undefined;
  } catch {
    return undefined;
  }
}

// ─── Pass 2: attach declarations + local bindings ──────────────────────────

function pass2AttachDeclarations(
  matches: readonly CaptureMatch[],
  drafts: readonly ScopeDraft[],
  positionIndex: ReturnType<typeof buildPositionIndex>,
  localDefs: SymbolDefinition[],
  filePath: string,
  provider: ScopeExtractorHooks,
  scopeTree: ReturnType<typeof buildScopeTree>,
): void {
  const draftById = new Map<ScopeId, ScopeDraft>();
  for (const d of drafts) draftById.set(d.id, d);

  // First def seen per `nodeId`, for the duplicate backfill below. Two query
  // patterns can legitimately match ONE declaration — a C++ templated struct
  // matches both the standalone `struct_specifier` rule and the
  // `template_declaration` rule that wraps it — and both mint the same def id.
  const firstDefByNodeId = new Map<string, SymbolDefinition>();

  for (const match of matches) {
    const anchor = anchorCaptureFor(match, '@declaration.');
    if (anchor === undefined) continue;

    const def = buildDefFromDeclarationMatch(match, anchor, filePath, firstDefByNodeId);
    if (def === undefined) continue;

    // ── Duplicate-declaration backfill ───────────────────────────────────────
    // `buildDefIndex` is FIRST-WRITE-WINS, so when one declaration produces two
    // defs under one id, whichever match tree-sitter reported first is the one
    // resolution sees. That was harmless while the twins were byte-identical.
    // It stops being harmless the moment one twin can carry a field the other
    // structurally cannot: a C++ `template <class T> struct Vec` has its
    // parameter list on the ENCLOSING `template_declaration`, so the standalone
    // `struct_specifier` twin can never see it, and match order would silently
    // decide whether `Vec` remembers `T`. Source order deciding a resolution
    // fact is the failure mode this subsystem rejects everywhere else.
    //
    // Copying the field onto BOTH twins makes the outcome identical whichever
    // one wins. Deliberately narrow — only metadata whose asymmetric twins have
    // executable regressions (`typeParameters` and `returnType`). Widening this
    // to "merge all metadata" would change what every existing duplicate
    // resolves to, which is a different change with a different blast radius
    // and no evidence behind it yet.
    const first = firstDefByNodeId.get(def.nodeId);
    if (first === undefined) {
      firstDefByNodeId.set(def.nodeId, def);
    } else {
      if (first.typeParameters === undefined && def.typeParameters !== undefined) {
        first.typeParameters = def.typeParameters;
      } else if (def.typeParameters === undefined && first.typeParameters !== undefined) {
        def.typeParameters = first.typeParameters;
      }
      if (first.returnType === undefined && def.returnType !== undefined) {
        first.returnType = def.returnType;
      } else if (def.returnType === undefined && first.returnType !== undefined) {
        def.returnType = first.returnType;
      }
    }

    // Find the innermost scope that contains the declaration's anchor range.
    const innermostId = positionIndex.atPosition(
      filePath,
      anchor.range.startLine,
      anchor.range.startCol,
    );
    if (innermostId === undefined) continue;
    const innermost = draftById.get(innermostId);
    if (innermost === undefined) continue;

    // Ownership: attach the def to the innermost scope's `ownedDefs` — that
    // is the structural owner. `def.ownerId` is NOT populated here — the
    // extractor has no clean path to the parent's own DefId mid-extraction
    // (the parent declaration may not yet have been processed, or may live
    // in a different scope entirely). Providers that need `ownerId` should
    // set it directly from the declaration hook (e.g., derive from the
    // `@declaration.owner` capture or the parent scope id); otherwise
    // `finalize` populates method/field `ownerId` via `MethodDispatchIndex`
    // (#914) in a follow-up pass that sees every def already in place.
    innermost.ownedDefs.push(def);
    localDefs.push(def);

    // Binding visibility: default to innermost; allow hoisting via
    // `provider.bindingScopeFor`. `draftToScope(innermost)` here is a
    // **structural** snapshot — parent/range/kind only. Hooks MUST NOT
    // rely on `scope.bindings`, `ownedDefs`, or `typeBindings` being
    // populated during Pass 2: those fields are written across passes,
    // so reading them mid-extraction yields a partial view. The
    // `scopeTree` argument is similarly snapshot-before-mutation.
    //
    // Auto-hoist for scope-creating declarations: when the declaration's
    // anchor range is the same node that produced `innermost` (e.g. a
    // `function_definition` is both `@scope.function` and the
    // `@declaration.function` anchor), the name is visible OUTSIDE the
    // body, not inside. Hoisting to the parent scope is what every
    // mainstream language wants for function/class declarations. Hooks
    // can override by returning a non-null scope id.
    const autoHostedId =
      innermost.parent !== null && rangesEqual(anchor.range, innermost.range)
        ? innermost.parent
        : innermost.id;
    const bindingScopeId =
      provider.bindingScopeFor?.(match, draftToScope(innermost), scopeTree) ?? autoHostedId;
    const bindingHost = draftById.get(bindingScopeId) ?? innermost;

    const nameKey = deriveDeclarationName(match, def);
    if (nameKey === undefined) continue;

    const existing = bindingHost.bindings.get(nameKey) ?? [];
    existing.push({ def, origin: 'local', declarationRange: anchor.range });
    bindingHost.bindings.set(nameKey, existing);
  }
}

function parameterBindingCapture(
  match: CaptureMatch,
): Pick<SymbolDefinition, 'requiredParameterNames' | 'variadicParameter'> {
  if (!match['@declaration.required-parameter-names'] && !match['@declaration.variadic-index'])
    return {};
  const requiredParameterNames = parseJsonStringArrayCapture(
    match['@declaration.required-parameter-names'],
  );
  const labels = {
    ...(requiredParameterNames && { requiredParameterNames }),
  };
  const index = parseIntCapture(match['@declaration.variadic-index']);
  const name = match['@declaration.variadic-name']?.text;
  if (index === undefined || !name) return labels;
  const requiredAfter = parseJsonStringArrayCapture(match['@declaration.required-after-vararg']);
  const trailingLambdaName = match['@declaration.trailing-lambda-name']?.text;
  return {
    ...labels,
    variadicParameter: {
      index,
      name,
      ...(requiredAfter && { requiredAfter }),
      ...(trailingLambdaName && { trailingLambdaName }),
    },
  };
}

function buildDefFromDeclarationMatch(
  match: CaptureMatch,
  anchor: { readonly name: string; readonly range: Range; readonly text: string },
  filePath: string,
  claimed: ReadonlyMap<string, SymbolDefinition>,
): SymbolDefinition | undefined {
  // Anchor name pattern: `@declaration.<kind>` where <kind> maps to NodeLabel.
  const kindStr = anchor.name.slice('@declaration.'.length);
  const type = normalizeNodeLabel(kindStr);
  if (type === undefined) return undefined;

  const nameCap =
    match['@declaration.name'] ?? match[`@declaration.${kindStr}.name`] ?? match[anchor.name];
  if (nameCap === undefined) return undefined;

  const facts = match[anchor.name]?.declaration;
  const qualifiedName = facts?.qualifiedName ?? match['@declaration.qualified_name']?.text;
  const templateArguments =
    extractTemplateArguments(match['@declaration.template-arguments']?.text ?? '') ??
    extractTemplateArguments(qualifiedName ?? nameCap.text);

  // Optional arity metadata — producers (e.g. Python emit-captures)
  // synthesize these on function/method declarations. Their absence is
  // the normal case for other producers; readers treat undefined as
  // "unknown" per `SymbolDefinition` contract.
  const parameterCount = parseIntCapture(match['@declaration.parameter-count']);
  const requiredParameterCount = parseIntCapture(match['@declaration.required-parameter-count']);
  const parameterTypes = parseJsonStringArrayCapture(match['@declaration.parameter-types']);
  const parameterNames = parseJsonStringArrayCapture(
    match[constructionEvidenceTags.parameterNames],
  );
  const isOverloadSignature = match['@declaration.overload-signature'] !== undefined;
  // A signature can share the coarse types unless its provider normalized an
  // annotation or inserted a marker (such as a trailing variadic sentinel).
  const declaredParameterTypes =
    parseJsonStringArrayCapture(match['@declaration.declared-parameter-types']) ??
    (isOverloadSignature ? parameterTypes : undefined);
  const parameterTypeClasses = parseJsonParameterTypeClassesCapture(
    match['@declaration.parameter-type-classes'],
  );
  const declaredType = match['@declaration.field-type']?.text;
  const constantValue = match[constructionEvidenceTags.constantValue]?.text;
  const enumMembers = parseJsonStringArrayCapture(match[constructionEvidenceTags.enumMembers]);
  const returnType = facts?.returnType ?? match['@declaration.return-type']?.text;
  const untypedReturnKind = facts?.untypedReturnKind;
  const templateConstraints = parseJsonCapture(match['@declaration.template-constraints']);
  // The DECLARED parameters, a different axis from `templateArguments` above:
  // that reads the arguments written on the name, this reads the list the
  // declaration was written in terms of. A declaration can carry both, and for a
  // C++ partial specialization the pairing is the only thing that tells it apart
  // from a full specialization with the identical arguments.
  const typeParameters = parseTypeParameterList(match['@declaration.type-parameters']?.text ?? '');
  const isExplicit = parseBooleanCapture(match['@declaration.is-explicit']);
  const isDeleted = parseBooleanCapture(match['@declaration.is-deleted']);
  const isSynthetic = parseBooleanCapture(match['@declaration.is-synthetic']);
  const isForwardDeclaration = match['@declaration.forward'] !== undefined;
  const restrictedVisibility =
    facts?.restrictedVisibility ?? match['@declaration.restricted-visibility']?.text;
  const typeNamespaceOnly = match['@declaration.type-namespace-only'] !== undefined;
  const valueNamespaceRestrictions = parseJsonStringArrayCapture(
    match['@declaration.value-namespace-restrictions'],
  );
  const tupleConstructorArity = parseIntCapture(match['@declaration.tuple-constructor-arity']);
  // Tri-state on purpose: only a producer that saw the file's export surface
  // emits the marker, and both `true` and `false` are verdicts (see
  // `SymbolDefinition.isExported`). Absent stays absent.
  const isExported = parseBooleanCapture(match['@declaration.is-exported']);
  const isDefaultExport = parseBooleanCapture(match['@declaration.is-default-export']);
  const namedExports = parseJsonStringArrayCapture(match['@declaration.named-exports']);
  const typeOnlyExports = parseJsonStringArrayCapture(match['@declaration.type-only-exports']);
  const graphPosition = match['@declaration.graph-position']?.range;
  const literalMemberName = match['@declaration.literal-member-name']?.text;

  return {
    nodeId: declarationId(filePath, type, anchor.range, nameCap, graphPosition, claimed),
    nameRange: nameCap.range,
    declarationRange: anchor.range,
    filePath,
    type,
    ...(graphPosition !== undefined
      ? { graphPosition: { startLine: graphPosition.startLine, startCol: graphPosition.startCol } }
      : {}),
    ...(qualifiedName !== undefined ? { qualifiedName } : { qualifiedName: nameCap.text }),
    ...(literalMemberName !== undefined ? { literalMemberName } : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    ...(requiredParameterCount !== undefined ? { requiredParameterCount } : {}),
    ...parameterBindingCapture(match),
    ...(parameterTypes !== undefined ? { parameterTypes } : {}),
    ...(parameterNames !== undefined ? { parameterNames } : {}),
    ...(declaredParameterTypes !== undefined ? { declaredParameterTypes } : {}),
    ...(parameterTypeClasses !== undefined ? { parameterTypeClasses } : {}),
    ...(declaredType !== undefined ? { declaredType } : {}),
    ...(constantValue !== undefined && /^-?\d+$/u.test(constantValue) ? { constantValue } : {}),
    ...(enumMembers !== undefined ? { enumMembers } : {}),
    ...(returnType !== undefined ? { returnType } : {}),
    ...(untypedReturnKind !== undefined ? { untypedReturnKind } : {}),
    ...(templateArguments !== undefined ? { templateArguments } : {}),
    ...(typeParameters !== undefined ? { typeParameters } : {}),
    ...(templateConstraints !== undefined ? { templateConstraints } : {}),
    ...(isExplicit === true ? { isExplicit: true } : {}),
    ...(isOverloadSignature ? { isOverloadSignature: true } : {}),
    ...(isDeleted === true ? { isDeleted: true } : {}),
    ...(isSynthetic === true ? { isSynthetic: true } : {}),
    ...(isForwardDeclaration && { isForwardDeclaration }),
    ...(restrictedVisibility !== undefined ? { restrictedVisibility } : {}),
    ...(typeNamespaceOnly ? { typeNamespaceOnly: true as const } : {}),
    ...(valueNamespaceRestrictions && { valueNamespaceRestrictions }),
    ...(tupleConstructorArity !== undefined && { tupleConstructorArity }),
    ...(match['@declaration.property-owner-origin']
      ? { propertyOwnerOrigin: match['@declaration.property-owner-origin'].range }
      : {}),
    ...(match['@declaration.fresh-object'] !== undefined ? { freshObject: true as const } : {}),
    ...(match['@declaration.fresh-object-loop']
      ? { freshObjectLoop: match['@declaration.fresh-object-loop'].range }
      : {}),
    ...(isExported !== undefined ? { isExported } : {}),
    ...(isDefaultExport === true ? { isDefaultExport: true } : {}),
    ...(namedExports !== undefined ? { namedExports } : {}),
    ...(typeOnlyExports !== undefined ? { typeOnlyExports } : {}),
  };
}

/** Parse an opaque JSON payload synthesized by per-language captures
 *  (e.g. C++ `@declaration.template-constraints`). Producer owns the
 *  shape; shared code threads it through as `unknown` per the
 *  `SymbolDefinition.templateConstraints` contract. */
function parseJsonCapture(cap: { readonly text: string } | undefined): unknown {
  if (cap === undefined) return undefined;
  try {
    return JSON.parse(cap.text);
  } catch {
    return undefined;
  }
}

function parseIntCapture(cap: { readonly text: string } | undefined): number | undefined {
  if (cap === undefined) return undefined;
  const n = Number.parseInt(cap.text, 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseBooleanCapture(cap: { readonly text: string } | undefined): boolean | undefined {
  if (cap === undefined) return undefined;
  if (cap.text === 'true') return true;
  if (cap.text === 'false') return false;
  return undefined;
}

function isCvLevel(x: unknown): x is NonNullable<ParameterTypeClass['cvLevels']>[number] {
  return x === 'none' || x === 'const' || x === 'volatile' || x === 'const volatile';
}

/** Copy a present, non-empty string sidecar field; false when it is malformed. */
function attachNonEmptyString(
  shape: ParameterTypeClass,
  o: Record<string, unknown>,
  key: 'typeIdentity' | 'sourceArrayType' | 'explicitTypeArguments',
): boolean {
  const value = o[key];
  if (value === undefined) return true;
  if (typeof value !== 'string' || value === '') return false;
  shape[key] = value;
  return true;
}

/** Copy the reference, pointer-cv and pointee-kind fields; false when one is malformed. */
function attachReferenceFields(shape: ParameterTypeClass, o: Record<string, unknown>): boolean {
  if (o.referenceKind !== undefined) {
    if (o.referenceKind !== 'lvalue-ref' && o.referenceKind !== 'rvalue-ref') return false;
    shape.referenceKind = o.referenceKind;
  }
  if (o.pointerCv !== undefined) {
    if (!isCvLevel(o.pointerCv)) return false;
    shape.pointerCv = o.pointerCv;
  }
  if (o.pointeeKind !== undefined) {
    if (o.pointeeKind !== 'function' && o.pointeeKind !== 'array' && o.pointeeKind !== 'member') {
      return false;
    }
    shape.pointeeKind = o.pointeeKind;
  }
  return true;
}

/** Copy the template-argument and cv-level lists; false when one is malformed. */
function attachListFields(shape: ParameterTypeClass, o: Record<string, unknown>): boolean {
  if (o.templateArguments !== undefined) {
    if (
      !Array.isArray(o.templateArguments) ||
      !o.templateArguments.every((x): x is string => typeof x === 'string')
    )
      return false;
    shape.templateArguments = [...o.templateArguments];
  }
  if (o.cvLevels !== undefined) {
    if (
      !Array.isArray(o.cvLevels) ||
      o.cvLevels.length !== shape.pointerDepth ||
      !o.cvLevels.every(isCvLevel)
    )
      return false;
    shape.cvLevels = [...o.cvLevels];
  }
  return true;
}

/** Copy the optional sidecar fields of a parsed shape; false when one is malformed. */
function attachOptionalShapeFields(shape: ParameterTypeClass, o: Record<string, unknown>): boolean {
  if (
    !attachNonEmptyString(shape, o, 'typeIdentity') ||
    !attachNonEmptyString(shape, o, 'sourceArrayType') ||
    !attachNonEmptyString(shape, o, 'explicitTypeArguments') ||
    !attachReferenceFields(shape, o) ||
    !attachListFields(shape, o)
  ) {
    return false;
  }
  if (o.valueCategory !== undefined) {
    if (o.valueCategory !== 'lvalue' && o.valueCategory !== 'rvalue') return false;
    shape.valueCategory = o.valueCategory;
  }
  return (
    attachTrueFlag(shape, o, 'nullPointerConstant') &&
    attachTrueFlag(shape, o, 'maybeNullPointerConstant') &&
    attachTrueFlag(shape, o, 'forwardingReference') &&
    attachTrueFlag(shape, o, 'singleArgumentDeduction')
  );
}

/** Copy an optional flag that may only be `true`; false when it holds anything else. */
function attachTrueFlag(
  shape: ParameterTypeClass,
  o: Record<string, unknown>,
  key:
    | 'nullPointerConstant'
    | 'maybeNullPointerConstant'
    | 'forwardingReference'
    | 'singleArgumentDeduction',
): boolean {
  if (o[key] === undefined) return true;
  if (o[key] !== true) return false;
  shape[key] = true;
  return true;
}

function parseJsonParameterTypeClassesCapture(
  cap: { readonly text: string } | undefined,
): ParameterTypeClass[] | undefined {
  if (cap === undefined) return undefined;
  try {
    const parsed = JSON.parse(cap.text);
    if (!Array.isArray(parsed)) return undefined;
    const out: ParameterTypeClass[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') return undefined;
      const o = item as Record<string, unknown>;
      if (typeof o.base !== 'string') return undefined;
      if (
        o.cv !== 'none' &&
        o.cv !== 'const' &&
        o.cv !== 'volatile' &&
        o.cv !== 'const volatile' &&
        o.cv !== 'unknown'
      ) {
        return undefined;
      }
      if (
        o.indirection !== 'value' &&
        o.indirection !== 'lvalue-ref' &&
        o.indirection !== 'rvalue-ref' &&
        o.indirection !== 'pointer' &&
        o.indirection !== 'unknown'
      ) {
        return undefined;
      }
      if (
        typeof o.pointerDepth !== 'number' ||
        !Number.isSafeInteger(o.pointerDepth) ||
        o.pointerDepth < 0
      ) {
        return undefined;
      }
      const shape: ParameterTypeClass = {
        base: o.base,
        cv: o.cv,
        indirection: o.indirection,
        pointerDepth: o.pointerDepth,
      };
      if (!attachOptionalShapeFields(shape, o)) return undefined;
      out.push(shape);
    }
    return out;
  } catch {
    return undefined;
  }
}

function parseJsonStringArrayCapture(
  cap: { readonly text: string } | undefined,
): string[] | undefined {
  if (cap === undefined) return undefined;
  try {
    const parsed = JSON.parse(cap.text) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    return parsed.every((x): x is string => typeof x === 'string') ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function deriveDeclarationName(match: CaptureMatch, def: SymbolDefinition): string | undefined {
  // An explicit empty binding override retains the declaration's graph identity
  // without inventing a source-level name (for example, an anonymous callable).
  const bindingName = match['@declaration.binding-name'];
  if (bindingName !== undefined) return bindingName.text || undefined;
  const nameCap =
    match['@declaration.name'] ??
    match[
      Object.keys(match).find((k) => k.startsWith('@declaration.') && k.endsWith('.name')) ?? ''
    ];
  if (nameCap !== undefined) return nameCap.text;
  // Fall back to qualifiedName tail.
  const q = def.qualifiedName;
  if (q !== undefined && q.length > 0) {
    const dot = q.lastIndexOf('.');
    return dot === -1 ? q : q.slice(dot + 1);
  }
  return undefined;
}

/**
 * Map a lower-case declaration kind (from `@declaration.<kind>`) to a
 * graph `NodeLabel`. Silently returns `undefined` for kinds we don't
 * recognize — providers can emit richer captures without breaking the
 * driver.
 */
function normalizeNodeLabel(kindStr: string): SymbolDefinition['type'] | undefined {
  switch (kindStr.toLowerCase()) {
    case 'class':
      return 'Class';
    case 'protocol':
      return 'Protocol';
    case 'category':
      return 'Category';
    case 'interface':
      return 'Interface';
    case 'enum':
      return 'Enum';
    case 'struct':
      return 'Struct';
    case 'union':
      return 'Union';
    case 'trait':
      return 'Trait';
    case 'method':
      return 'Method';
    case 'function':
      return 'Function';
    case 'constructor':
      return 'Constructor';
    case 'field':
    case 'property':
      return 'Property';
    case 'variable':
      return 'Variable';
    // `const` / `let` declarations align with the legacy DAG parse phase,
    // which emits `Const` graph nodes via `@definition.const` capture for
    // `lexical_declaration`. Returning `'Const'` here lets resolveDefGraphId's
    // qualified-key path succeed for value receivers without relying on the
    // simple-key fallback (PR #1718 review Finding 1 / 2026-05-21-002 U4).
    case 'const':
      return 'Const';
    case 'typealias':
    case 'type_alias':
      return 'TypeAlias';
    case 'typedef':
      return 'Typedef';
    case 'record':
      return 'Record';
    case 'delegate':
      return 'Delegate';
    case 'annotation':
      return 'Annotation';
    case 'namespace':
      return 'Namespace';
    case 'program':
      return 'Module';
    case 'macro':
      return 'Macro';
    default:
      return undefined;
  }
}

/** Function-like labels: callable defs that must keep incoming CALLS edges. */
const NODE_BEARING_FUNCTION_LABELS: ReadonlySet<SymbolDefinition['type']> = new Set([
  'Function',
  'Method',
  'Constructor',
]);

/** Value labels: non-callable bindings (a `const`/`let`/`var` holds a value). */
const NODE_BEARING_VALUE_LABELS: ReadonlySet<SymbolDefinition['type']> = new Set([
  'Const',
  'Variable',
]);

/**
 * Collapse rule for the deferred node-creation migration (#1876).
 *
 * When graph-node creation moves from the legacy DAG onto the
 * registry-primary path, a single source binding can carry more than one
 * `SymbolDefinition` for the same name in the same scope — e.g. a direct
 * arrow `const fn = () => {}` is classified BOTH as a `Function` (the
 * arrow) and a `Variable` (the binding). Emitting one graph node per def
 * would reproduce exactly the duplicate-node bug this issue tracks.
 *
 * `selectNodeBearingDef` picks the ONE def that should bear the graph node
 * for such a binding group:
 *
 *   1. a function-like def (`Function` / `Method` / `Constructor`) if any —
 *      the binding is callable and must keep incoming `CALLS` edges;
 *   2. otherwise a value def (`Const` / `Variable`) — the binding holds a
 *      value (e.g. an array-method result after the U1/U2 narrowing);
 *   3. otherwise the first def — deterministic fallback for label sets this
 *      rule does not rank.
 *
 * INPUT CONTRACT: `group` must be the defs bound to ONE name within ONE
 * scope (a binding group). It deliberately does NOT dedup by range —
 * `SymbolDefinition` carries no range and `makeDefId` encodes only the
 * start position, so containment is uncomputable here; the caller forms the
 * group (e.g. from a scope's `ownedDefs` keyed by name) before calling.
 *
 * Pure. No production call site yet — this dead export is intentional and
 * tracked by #1876 (the deferred node-creation migration); it is the
 * executable contract that follow-up will consume, pinned today by the
 * scope-extractor unit test.
 */
export function selectNodeBearingDef(
  group: readonly SymbolDefinition[],
): SymbolDefinition | undefined {
  if (group.length === 0) return undefined;
  const functionLike = group.find((def) => NODE_BEARING_FUNCTION_LABELS.has(def.type));
  if (functionLike !== undefined) return functionLike;
  const value = group.find((def) => NODE_BEARING_VALUE_LABELS.has(def.type));
  if (value !== undefined) return value;
  return group[0];
}

/** One declaration can introduce the same name twice, as overloads do. Twin
 * matches share the name node, whereas a second symbol has its own position. */
function declarationId(
  filePath: string,
  type: SymbolDefinition['type'],
  range: Range,
  name: { readonly text: string; readonly range: Range },
  graphPosition: Range | undefined,
  claimed: ReadonlyMap<string, SymbolDefinition>,
): string {
  const id = makeDefId(filePath, range, type, name.text);
  const claimedName = claimed.get(id)?.nameRange;
  return graphPosition && claimedName && !rangesEqual(claimedName, name.range)
    ? makeDefId(filePath, graphPosition, type, name.text)
    : id;
}

function makeDefId(
  filePath: string,
  range: Range,
  type: SymbolDefinition['type'],
  name: string,
): string {
  return `def:${filePath}#${range.startLine}:${range.startCol}:${type}:${name}`;
}

// ─── Pass 3: collect raw imports ───────────────────────────────────────────

/**
 * Does this import run only when something calls the function it sits in?
 *
 * Walks the scope chain to the file root rather than reading the immediate
 * kind, because the immediate kind is not enough in either direction. A `Block`
 * at the top of a module (`if (FLAG) { require('./x'); }`) runs during
 * initialization; the same `Block` inside a function does not. `Class`,
 * `Namespace`, `Expression` and `Object` bodies execute where they are defined,
 * so they are initialization-time too. Only an enclosing `Function` — anywhere
 * up the chain — defers execution.
 *
 * Language-agnostic on purpose: it is what catches Python's
 * `def f(): from x import Y`, Ruby's `def f; require 'x'; end` and a CommonJS
 * `require()` in a function body, none of which any `kind` marks as deferred —
 * only their position says it.
 *
 * The rule is about EXECUTION, so it does not hold for a language whose
 * imports are not executed statements at all — a C/C++ `#include` (spliced by
 * the preprocessor before the program runs) or a Rust `use` (a compile-time
 * path alias). Both are legal inside a function body and neither is deferred
 * by sitting there, so a cycle they form is REAL. Marking one deferred would
 * make `check --cycles` drop that cycle, and suppressing a true cycle is the
 * failure direction that matters. Such a language opts out by declaring
 * `LanguageProvider.importsExecuteWhereWritten: false`, checked by the caller
 * — the capability is named on the provider rather than the language being
 * named here, because shared ingestion code must not branch on language
 * (AGENTS.md).
 *
 * Decided HERE and nowhere later because this is the last stage that knows the
 * answer — see `ParsedImport.runsOnlyWhenCalled` for why finalize and the graph
 * bridge cannot recover it.
 */
function runsOnlyWhenCalled(
  scopeTree: ReturnType<typeof buildScopeTree>,
  scopeId: ScopeId,
): boolean {
  // Inline rather than `utils/scope-tree-walk.ts`'s `walkToScope`, which is the
  // shared primitive for exactly this climb and IS the right call everywhere it
  // is used today — five `bindingScopeFor` hooks, all per-BINDING. This runs per
  // IMPORT on every file of every analyze, and `walkToScope` takes `...kinds`
  // and builds `new Set(kinds)` per call: measured on this host, 1.0 ns inline
  // against 32.3 ns through the helper for the module-level case that is ~99% of
  // imports, plus ~232 B of allocation each. Rewriting the helper's membership
  // test as `kinds.includes` takes it to 8.8 ns — still 8x, because the rest
  // array allocates regardless. Reuse loses to a two-field loop here; it would
  // not on a colder path.
  //
  // No depth cap: the chain is acyclic by construction, since `buildScopeTree`
  // only parents a scope to one that STRICTLY contains it.
  let current: ScopeId | null = scopeId;
  while (current !== null) {
    const scope = scopeTree.getScope(current);
    if (scope === undefined) return false;
    if (scope.kind === 'Function') return true;
    current = scope.parent;
  }
  return false;
}

function pass3CollectImports(
  matches: readonly CaptureMatch[],
  positionIndex: ReturnType<typeof buildPositionIndex>,
  filePath: string,
  parsedImports: ParsedImport[],
  provider: ScopeExtractorHooks,
  scopeTree: ReturnType<typeof buildScopeTree>,
): void {
  if (provider.interpretImport === undefined) return;
  // Hoisted: the capability is a property of the language, identical for every
  // match in the file. A provider that declares its imports do not execute
  // where they are written skips the execution-deferral walk — position cannot defer something that never
  // runs, and marking one deferred would hide a real cycle. Absent reads as
  // `true`, so an undeclared provider is unchanged. See
  // `LanguageProvider.importsExecuteWhereWritten`.
  const positionCanDefer = provider.importsExecuteWhereWritten !== false;
  for (const match of matches) {
    const anchor = anchorCaptureFor(match, '@import.');
    if (anchor === undefined) continue;
    const parsed = provider.interpretImport(match);
    if (parsed === null) continue;
    // The statement's own position, resolved to the innermost scope holding
    // it. Provenance is retained independently of execution timing. An
    // unlocatable anchor leaves the import unmarked, which reads as
    // "runs at initialization" — the fail-safe direction, since it can only
    // make `check --cycles` over-report.
    const inScopeId = positionIndex.atPosition(
      filePath,
      anchor.range.startLine,
      anchor.range.startCol,
    );
    const deferred =
      positionCanDefer && inScopeId !== undefined && runsOnlyWhenCalled(scopeTree, inScopeId);
    const innermost = inScopeId === undefined ? undefined : scopeTree.getScope(inScopeId);
    const owner =
      parsed.declaredAtScope ??
      (innermost === undefined
        ? undefined
        : (provider.importOwningScope?.(parsed, innermost, scopeTree) ?? inScopeId));
    parsedImports.push({
      ...parsed,
      atRange: parsed.atRange ?? anchor.range,
      ...(owner !== undefined ? { declaredAtScope: owner } : {}),
      ...(deferred ? { runsOnlyWhenCalled: true } : {}),
    });
  }
}

// ─── Pass 4: collect type bindings ─────────────────────────────────────────

/** Cap on the retained as-written annotation. Real container spellings are a
 *  handful of characters; a multi-line mapped/conditional type is neither a
 *  container any `elementTypeOf` parses nor worth keeping one copy of per
 *  binding on a kernel-scale repo. Over the cap the spelling is dropped, which
 *  makes an index step decline — the safe direction. */
const MAX_DECLARED_SPELLING_LENGTH = 256;

type Callee = Pick<TypeRef, 'spellsCallee'>;

/** Marks a spelling that only names the called function. */
function calleeMarker({ spellsCallee }: Callee): Callee {
  return spellsCallee ? { spellsCallee } : {};
}

function pass4CollectTypeBindings(
  matches: readonly CaptureMatch[],
  drafts: readonly ScopeDraft[],
  positionIndex: ReturnType<typeof buildPositionIndex>,
  filePath: string,
  provider: ScopeExtractorHooks,
  scopeTree: ReturnType<typeof buildScopeTree>,
): void {
  const draftById = new Map<ScopeId, ScopeDraft>();
  for (const d of drafts) draftById.set(d.id, d);
  // Every fact written for a name in a scope, in match order, kept only to
  // split off the declarations that own the name over a span (#4483). Keyed
  // by the provider's canonical spelling: two spellings of one name (`x`,
  // `` `x` ``) are one variable, so their facts are split together.
  const written = new Map<ScopeDraft, Map<string, WrittenTypeBinding[]>>();
  const canonicalName = provider.rename?.canonicalName;

  for (const match of matches) {
    const anchor = anchorCaptureFor(match, '@type-binding.');
    if (anchor === undefined) continue;

    const parsed = provider.interpretTypeBinding?.(match);
    if (parsed === null || parsed === undefined) continue;

    const innermostId = positionIndex.atPosition(
      filePath,
      anchor.range.startLine,
      anchor.range.startCol,
    );
    if (innermostId === undefined) continue;
    const innermost = draftById.get(innermostId);
    if (innermost === undefined) continue;

    // Auto-hoist for scope-creating type bindings (e.g. Python's
    // `@type-binding.return` whose anchor is the function_definition
    // itself). Same condition as Pass 2 — when the anchor coincides
    // with the innermost scope's range, the binding belongs in the
    // enclosing scope (callers, not the function body, look up the
    // return type by the function's name).
    const autoHostedId =
      innermost.parent !== null && rangesEqual(anchor.range, innermost.range)
        ? innermost.parent
        : innermost.id;
    // `bindingScopeFor` may hoist the type binding to an outer scope.
    const hostId =
      provider.bindingScopeFor?.(match, draftToScope(innermost), scopeTree) ?? autoHostedId;
    const host = draftById.get(hostId) ?? innermost;

    // The annotation as the source wrote it, kept only when the provider's
    // interpretation is not already it. `interpretTypeBinding` normalizes
    // container spellings away (`User[]` → `User`, `List[User]` → `User`,
    // `[]*User` → `User`), which makes a reduced container indistinguishable
    // from a class of the same name — and an index step folding on that
    // ambiguity typed `grid[0]` as `Grid`. Read at the one place the
    // distinction matters; see `TypeRef.declaredSpelling`.
    //
    // Read from the capture rather than from `ParsedTypeBinding` deliberately:
    // `@type-binding.type` is the shared anchor EVERY provider already reads to
    // build `rawTypeName`, so nothing has to be threaded through fourteen
    // interpreters (and none can forget to).
    // A provider may override when its grammar keeps part of the written type
    // outside `@type-binding.type` (C++ hangs `*` on the declarator).
    const writtenType = (parsed.declaredSpelling ?? match['@type-binding.type']?.text)?.trim();
    const declaredSpelling =
      writtenType !== undefined &&
      writtenType.length > 0 &&
      writtenType.length <= MAX_DECLARED_SPELLING_LENGTH &&
      writtenType !== parsed.rawTypeName
        ? writtenType
        : undefined;
    // The binding holds the AWAITED result of the callee it names — a generic
    // sub-tag any emitter may set; see `TypeRef.awaited`.
    const awaited = match['@type-binding.awaited'] !== undefined;
    // The binding is the receiver's own class — see `TypeRef.receiverRelative`.
    const receiverRelative = match['@type-binding.receiver-relative'] !== undefined;
    // Where the written type is looked up. A provider marks a type whose
    // evaluation is deferred past its declaration (`@type.lookup-deferred`),
    // and that one is read with no position: a name bound later in the file
    // is as visible to it as to a call inside a function body.
    const lookupPosition =
      match['@type.lookup-deferred'] === undefined
        ? { lookupPosition: { startLine: anchor.range.startLine, startCol: anchor.range.startCol } }
        : {};
    const lookupPurpose =
      parsed.lookupPurpose ??
      (parsed.source === 'constructor-inferred' || parsed.source === 'assignment-inferred'
        ? 'value'
        : 'type');
    const typeRef: TypeRef =
      declaredSpelling === undefined
        ? {
            rawName: parsed.rawTypeName,
            ...(awaited ? { awaited: true as const } : {}),
            ...(receiverRelative ? { receiverRelative: true as const } : {}),
            bindingRange: anchor.range,
            declaredAtScope: match['@type.lookup-scope']?.text ?? host.id,
            ...lookupPosition,
            lookupPurpose,
            source: parsed.source,
          }
        : {
            rawName: parsed.rawTypeName,
            declaredSpelling,
            ...(awaited ? { awaited: true as const } : {}),
            ...(receiverRelative ? { receiverRelative: true as const } : {}),
            ...calleeMarker(parsed),
            bindingRange: anchor.range,
            declaredAtScope: match['@type.lookup-scope']?.text ?? host.id,
            ...lookupPosition,
            lookupPurpose,
            source: parsed.source,
          };
    // A declaration whose value has no known type (`@type-binding.untyped`)
    // only hides other facts over its span; it is never the scope's fact.
    const untyped = match['@type-binding.untyped'] !== undefined;
    // Prefer stronger sources when multiple matches fire for the same
    // bound name in the same scope. Example: `u: User = find()` matches
    // both the annotation and constructor-inferred patterns; the explicit
    // annotation (stronger source) must win over the call-site guess
    // regardless of query-match arrival order.
    const existing = host.typeBindings.get(parsed.boundName);
    if (
      !untyped &&
      (existing === undefined ||
        typeBindingStrength(typeRef.source) >= typeBindingStrength(existing.source))
    ) {
      host.typeBindings.set(parsed.boundName, typeRef);
    }
    let byName = written.get(host);
    if (byName === undefined) {
      byName = new Map();
      written.set(host, byName);
    }
    const extent = match['@type-binding.extent']?.range;
    const resume = match['@type-binding.resume']?.range;
    const write = match['@type-binding.write'] !== undefined;
    const entry: WrittenTypeBinding = {
      typeRef,
      spelling: parsed.boundName,
      ...(extent === undefined ? {} : { extent }),
      ...(resume === undefined ? {} : { resume }),
      ...(untyped ? { untyped: true as const } : {}),
      ...(write ? { write: true as const } : {}),
    };
    const key = canonicalName === undefined ? parsed.boundName : canonicalName(parsed.boundName);
    const list = byName.get(key);
    if (list === undefined) byName.set(key, [entry]);
    else list.push(entry);
  }

  for (const [host, byName] of written) {
    for (const entries of byName.values()) {
      if (entries.length < 2 && !isPositional(entries[0])) continue;
      const split = splitTypeBindingTakeovers(entries);
      if (split === undefined) continue;
      // Every spelling written gets the same answer, keyed as written; a
      // provider that canonicalizes its scopes later merges them into one.
      for (const name of new Set(entries.map((entry) => entry.spelling))) {
        // Only block-confined facts: the name has no scope-wide fact at all.
        if (split.primary === undefined) host.typeBindings.delete(name);
        else host.typeBindings.set(name, split.primary);
        // None when the parameter's only later facts are writes.
        if (split.takeovers.length > 0) {
          host.typeBindingTakeovers ??= new Map();
          host.typeBindingTakeovers.set(name, [...split.takeovers]);
        }
      }
    }
  }

  // ── Transitive closure over identifier-chain type bindings ─────────
  // Captures like `(assignment left: (ident) right: (ident))` emit a
  // TypeRef whose `rawName` is the RHS identifier. When the RHS name is
  // itself a bound variable with a known type in the same scope (or a
  // parent scope), follow the chain so `alias` ultimately points at the
  // class type — not at another local variable name. Without this,
  // `resolveTypeRef` hits the chained name, sees it's a local Variable
  // (non-type kind), and strict-returns null.
  // An awaited binding takes what the followed return type yields under
  // `await` — the provider's route, bound here; see `followedStep`. No
  // `resolveQualified`: imports are not finalized here, so a qualified yield
  // (`models.User`) is left for the post-finalize follow, which can read the
  // producer's import.
  const elementTypeOf = provider.elementTypeOf;
  const awaited: AwaitedFollow | undefined =
    elementTypeOf === undefined
      ? undefined
      : { yields: (type) => elementTypeOf(type, { kind: 'await' }) };
  for (const draft of drafts) {
    for (const [name, ref] of draft.typeBindings) {
      const resolved = followChainedRef(ref, draftById, awaited);
      if (resolved !== ref) draft.typeBindings.set(name, resolved);
    }
    for (const takeovers of draft.typeBindingTakeovers?.values() ?? []) {
      for (let i = 0; i < takeovers.length; i++) {
        const takeover = takeovers[i];
        if (takeover.type === undefined) continue;
        const resolved = followChainedRef(takeover.type, draftById, awaited);
        if (resolved !== takeover.type) takeovers[i] = { ...takeover, type: resolved };
      }
    }
  }
}

/** One type fact pass 4 wrote for a name, with the block it is confined to. */
interface WrittenTypeBinding {
  readonly typeRef: TypeRef;
  /** The bound name as written, which keys the scope's maps. */
  readonly spelling: string;
  /** `@type-binding.extent`: the block that confines the declaration. */
  readonly extent?: Range;
  /** `@type-binding.resume`: the declaration owns the name again from the end
   *  of this node (the statement whose arm `extent` confined it to). */
  readonly resume?: Range;
  /** `@type-binding.untyped`: the declaration's value has no known type. */
  readonly untyped?: true;
  /** `@type-binding.write`: an assignment to a variable that keeps its
   *  declared type, which declares nothing. */
  readonly write?: true;
}

/** The fact owns the name only over a span: confined, or resumed after a join. */
function isPositional(entry: WrittenTypeBinding): boolean {
  return entry.extent !== undefined || entry.resume !== undefined;
}

/** Sources of a declaration that can take over a name from a position on. */
const TAKEOVER_SOURCES: ReadonlySet<TypeRef['source']> = new Set([
  'annotation',
  'constructor-inferred',
  'assignment-inferred',
]);

function startsAfter(a: Range, b: Range): boolean {
  return a.startLine > b.startLine || (a.startLine === b.startLine && a.startCol > b.startCol);
}

/** The fact the strength rule keeps among `entries` (ties: the later match). */
function strongestTypeBinding(entries: readonly WrittenTypeBinding[]): TypeRef {
  let best = entries[0].typeRef;
  for (const { typeRef } of entries)
    if (typeBindingStrength(typeRef.source) >= typeBindingStrength(best.source)) best = typeRef;
  return best;
}

/**
 * The one parameter fact among `open`, and the later local declarations that
 * reuse its name; `undefined` unless there is exactly one parameter fact and
 * every other fact is a local declaration that starts after it, so receivers,
 * decorators and return facts are never reordered.
 */
function splitParameter(
  open: readonly WrittenTypeBinding[],
): { parameter: TypeRef; later: WrittenTypeBinding[] } | undefined {
  let parameter: TypeRef | undefined;
  for (const { typeRef } of open) {
    if (typeRef.source !== 'parameter-annotation') continue;
    if (parameter !== undefined) return undefined;
    parameter = typeRef;
  }
  const parameterRange = parameter?.bindingRange;
  if (parameter === undefined || parameterRange === undefined) return undefined;
  // A write to the parameter that keeps its declared type declares nothing:
  // it neither takes over the name nor blocks a later declaration.
  const later = open.filter((entry) => entry.typeRef !== parameter && entry.write !== true);
  for (const { typeRef } of later) {
    const range = typeRef.bindingRange;
    if (
      range === undefined ||
      !TAKEOVER_SOURCES.has(typeRef.source) ||
      !startsAfter(range, parameterRange)
    )
      return undefined;
  }
  return { parameter, later };
}

/**
 * Split the facts written for one name in one scope into the scope's fact and
 * the declarations that own the name only over a span of source (#4483).
 *
 * A scope keeps one fact per name, picked by `typeBindingStrength`. That rule
 * settles several matches for ONE declaration (`u: User = find()`), but a
 * parameter and a later `let l = User()` are two declarations: the local owns
 * the name after it, the parameter before it. Strength alone typed every
 * reference with whichever was stronger: the parameter everywhere when the
 * local is inferred, the local everywhere (even before it) when it is
 * annotated. Likewise a declaration the provider confines to a block
 * (`@type-binding.extent`, for a language whose blocks are not scopes) owns
 * the name only inside that block, whatever its strength.
 *
 * So:
 *   - a parameter stays the scope's fact, and each later local declaration of
 *     its name owns the name from the end of its declaration (its anchor, so
 *     a provider ends the anchor where the name becomes bound) to the end of
 *     its block (or of the scope);
 *   - a block-confined declaration never becomes the scope's fact; it owns the
 *     name over its block, and a name with only such facts has no scope fact;
 *   - a match with `@type-binding.resume` continues a declaration after the
 *     statement whose arm confined it: it owns the name from the end of that
 *     statement, so sibling arms keep the earlier fact;
 *   - an `@type-binding.untyped` declaration owns its span with no type;
 *   - an `@type-binding.write` fact is an assignment in a language where a
 *     variable keeps its declared type (`l = User()` for `l: Address`): it
 *     declares nothing, so the parameter keeps the name.
 *
 * Returns `undefined`, leaving the strength rule's answer, when neither
 * applies, or when a confined fact is not a local declaration.
 */
function splitTypeBindingTakeovers(
  entries: readonly WrittenTypeBinding[],
): { primary: TypeRef | undefined; takeovers: TypeBindingTakeover[] } | undefined {
  const open = entries.filter((entry) => !isPositional(entry));
  const confined = entries.filter(isPositional);
  for (const { typeRef } of confined)
    if (typeRef.bindingRange === undefined || !TAKEOVER_SOURCES.has(typeRef.source))
      return undefined;

  const parameterSplit = splitParameter(open);
  if (parameterSplit === undefined && confined.length === 0) return undefined;
  const typed = open.filter((entry) => entry.untyped !== true);
  const primary =
    parameterSplit?.parameter ?? (typed.length > 0 ? strongestTypeBinding(typed) : undefined);

  const takeovers = typeBindingWindows([...(parameterSplit?.later ?? []), ...confined]);
  return { primary, takeovers };
}

function typeBindingWindows(entries: readonly WrittenTypeBinding[]): TypeBindingTakeover[] {
  // Several matches can fire for one declaration; they share its anchor, and
  // the strength rule picks among them as before (ties: the later match). A
  // continuation after a join is its own span of the same declaration.
  const byDeclaration = new Map<string, WrittenTypeBinding>();
  for (const entry of entries) {
    const range = entry.typeRef.bindingRange;
    const resume =
      entry.resume === undefined ? '' : `@${entry.resume.endLine}:${entry.resume.endCol}`;
    const key = `${range.startLine}:${range.startCol}-${range.endLine}:${range.endCol}${resume}`;
    const previous = byDeclaration.get(key);
    if (
      previous === undefined ||
      typeBindingStrength(entry.typeRef.source) >= typeBindingStrength(previous.typeRef.source)
    )
      byDeclaration.set(key, entry);
  }

  const takeovers: TypeBindingTakeover[] = [];
  for (const { typeRef, extent, resume, untyped } of byDeclaration.values()) {
    const range = typeRef.bindingRange;
    const start = resume ?? range;
    takeovers.push({
      from: { startLine: start.endLine, startCol: start.endCol },
      ...(extent === undefined
        ? {}
        : { until: { startLine: extent.endLine, startCol: extent.endCol } }),
      declaration: range,
      ...(untyped === true ? {} : { type: typeRef }),
    });
  }
  takeovers.sort(
    (a, b) => a.from.startLine - b.from.startLine || a.from.startCol - b.from.startCol,
  );
  return takeovers;
}

/** Max chain depth: practical programs rarely exceed 4-5 re-bindings;
 *  the cap just prevents runaway loops when providers emit cycles. */
const CHAIN_MAX_DEPTH = 16;

/**
 * Follow an identifier-chain TypeRef through successive typeBindings
 * lookups in the declaring scope and its ancestors. Returns the terminal
 * TypeRef (or the original if the chain dead-ends or cycles).
 */
function followChainedRef(
  start: TypeRef,
  draftById: ReadonlyMap<ScopeId, ScopeDraft>,
  awaited?: AwaitedFollow,
): TypeRef {
  let current = start;
  const visited = new Set<string>();
  for (let depth = 0; depth < CHAIN_MAX_DEPTH; depth++) {
    // A rawName containing a dot (`models.User`) goes through
    // `QualifiedNameIndex` at resolution time — don't follow it here.
    if (current.rawName.includes('.')) return current;

    const claim = lookupLexicalName(
      current.declaredAtScope,
      current.rawName,
      {
        scopes: { getScope: (id) => draftById.get(id) },
      },
      { position: current.lookupPosition, purpose: current.lookupPurpose },
    );
    const next = claim.typeBinding;

    // The import's target is unavailable during extraction. Keep its type name
    // for finalization instead of following a local callable's return annotation.
    if (
      current.lookupPurpose === 'type' &&
      next?.source === 'return-annotation' &&
      claim.claims.some((owner) => owner.kind === 'import')
    )
      return current;
    if (next === undefined) return current; // dead end — nothing to chain to
    if (next === current) return current; // self-ref
    if (visited.has(next.rawName)) return current; // cycle guard
    visited.add(next.rawName);
    // The await hop is the FIRST step only: callee → its awaited result.
    current = followedStep(start, next, depth === 0 ? awaited : undefined);
  }
  return current;
}

/**
 * Priority ordering when multiple `TypeRef`s compete for the same bound
 * name in the same scope. Higher number wins; ties keep the later match
 * (last-write-wins preserves historical order within a tier).
 *
 * Rationale: explicit variable and field annotations always beat bindings
 * derived from parameter annotations or inference because they reflect the
 * most specific user intent. `self`/`cls` are treated as strongly as other
 * declared types because they are language-required receiver types.
 */
function typeBindingStrength(source: TypeRef['source']): number {
  switch (source) {
    // A method decorator may change what the first parameter receives. An
    // annotation describes intent, not descriptor binding, so it cannot
    // override this uncertainty for that parameter.
    case 'decorator-unknown':
      return 4;
    case 'annotation':
      return 3;
    case 'parameter-annotation':
    case 'return-annotation':
    case 'self':
      return 2;
    case 'assignment-inferred':
    case 'constructor-inferred':
    case 'receiver-propagated':
      return 1;
    default:
      return 0;
  }
}

// ─── Pass 5: collect reference sites ───────────────────────────────────────

/** Interpret captures in a token region with a known enclosing source scope. */
export function referenceSitesInScope(
  matches: readonly CaptureMatch[],
  filePath: string,
  inScope: ScopeId,
  provider: ScopeExtractorHooks,
  scopeTree: ReturnType<typeof buildScopeTree>,
): ReferenceSite[] {
  const sites: ReferenceSite[] = [];
  pass5CollectReferences(
    matches,
    { atPosition: () => inScope },
    filePath,
    sites,
    provider,
    scopeTree,
  );
  return sites;
}

function argumentBindingCapture(
  match: CaptureMatch,
): Pick<
  ReferenceSite,
  | 'namedArguments'
  | 'namedArgumentPositions'
  | 'hasTrailingLambda'
  | 'singleScalarLiteral'
  | 'spreadArguments'
> {
  if (
    !match['@reference.named-arguments'] &&
    !match['@reference.trailing-lambda'] &&
    !match['@reference.single-scalar-literal'] &&
    !match['@reference.spread-count']
  )
    return {};
  const namedArguments = parseJsonStringArrayCapture(match['@reference.named-arguments']);
  const positions = parseJsonCapture(match['@reference.named-argument-positions']);
  const spreadCount = parseIntCapture(match['@reference.spread-count']);
  return {
    ...(namedArguments && { namedArguments }),
    ...(Array.isArray(positions) &&
      positions.length === namedArguments?.length &&
      positions.every(Number.isSafeInteger) && { namedArgumentPositions: positions }),
    ...(match['@reference.trailing-lambda'] && { hasTrailingLambda: true }),
    ...(match['@reference.single-scalar-literal'] && { singleScalarLiteral: true }),
    ...(spreadCount
      ? {
          spreadArguments: {
            count: spreadCount,
            firstPositional: parseIntCapture(match['@reference.first-positional-spread']),
            names: parseJsonStringArrayCapture(match['@reference.named-spreads']),
          },
        }
      : {}),
  };
}

function pass5CollectReferences(
  matches: readonly CaptureMatch[],
  positionIndex: Pick<ReturnType<typeof buildPositionIndex>, 'atPosition'>,
  filePath: string,
  referenceSites: ReferenceSite[],
  provider: ScopeExtractorHooks,
  scopeTree: ReturnType<typeof buildScopeTree>,
): void {
  for (const match of matches) {
    const anchor = anchorCaptureFor(match, '@reference.');
    if (anchor === undefined) continue;

    const kind = referenceKindFromAnchor(anchor.name);
    if (kind === undefined) continue;

    const nameCap = match['@reference.name'] ?? anchor;
    // Optional qualified form of the reference (e.g. a C++ base `Other::Inner`),
    // threaded to resolution so a same-tail nested base resolves to the correct
    // sibling via the full-path QualifiedNameIndex before the simple-tail walk
    // (#1982). Absent for unqualified references — resolution stays unchanged.
    const qualifiedCap = match['@reference.qualified-name'];
    const heritageKind = match['@reference.heritage-kind']?.text;
    // Generic ARGUMENTS written on a heritage reference (`: IValidator<string>`);
    // `inherits` only, because a call/read/write anchor spans the whole call
    // expression, whose `<…>` would be an argument list, a comparison, or
    // nothing at all — widening the kind would mint confident nonsense (#2912).
    const typeArguments =
      kind === 'inherits' ? heritageTypeArguments(match, anchor, nameCap) : undefined;
    const inScopeId = positionIndex.atPosition(
      filePath,
      anchor.range.startLine,
      anchor.range.startCol,
    );
    if (inScopeId === undefined) continue;

    const callForm =
      kind === 'call'
        ? classifyCallFormForMatch(match, anchor.name, provider, scopeTree, inScopeId)
        : undefined;
    const explicitReceiver = extractExplicitReceiver(match);
    const arity = extractArity(match);
    const argumentTypes = extractArgumentTypes(match);
    const argumentDetails = parseArgumentDetails(
      match[constructionEvidenceTags.argumentDetails],
      argumentTypes?.length,
    );
    const argumentTypeClasses = parseJsonParameterTypeClassesCapture(
      match['@reference.parameter-type-classes'],
    );

    // Object-literal key for value-ref sites (`{ key: fn }` / shorthand);
    // consumed by the property-dispatch pass (#2437).
    const propertyKeyCap = match['@reference.property-key'];
    // Object written on the left of a property assignment (`api.k = fn`).
    const propertyOwnerCap = match['@reference.property-owner'];
    const clobber = match['@reference.property-owner-clobber'] !== undefined;

    // Compact receiver chain, when the emitter produced one. Validated HERE as
    // well as at the store boundary: bounds applied only on load are a
    // recurring defect in this codebase — the writer keeps minting payloads the
    // reader keeps rejecting, which is a permanent warm-cache-miss reparse loop
    // that logs nothing.
    const receiverChain = extractReceiverChain(match);

    // Callee-position marker: a member-read capture that is actually the callee
    // of an enclosing call (`obj.f` in `obj.f()`). Recorded, not acted on —
    // whether the read is a phantom or a genuine func-typed-field read depends
    // on the resolved tail's kind, which only edge emission knows. Emitted by
    // languages whose read pattern has no call-position exclusion; absent
    // everywhere else, so the site stays byte-identical for them.
    const inCalleePosition = match['@reference.callee-position'] !== undefined;
    // Pointer-embedding marker: `struct S { *T }` rather than `struct S { T }`.
    // Recorded, not acted on — Go's method-set rules make the two forms differ
    // (see `ReferenceSite.embeddedAsPointer`), and only structural interface
    // detection knows what to do with that. Absent for every language without
    // pointer embedding, so their sites stay byte-identical.
    const embeddedAsPointer = match['@reference.embedded-pointer'] !== undefined;
    // Static-gating marker: the call sits in a branch the language layer proved
    // dead at index time (Zig `if (CONST_FALSE)`). Recorded on the site and
    // copied to the CALLS edge; absent everywhere else (see
    // `ReferenceSite.staticGated`).
    const staticGated = kind === 'call' && match['@reference.static-gated'] !== undefined;

    const site: ReferenceSite = {
      ...(clobber ? { name: '' } : { name: nameCap.text, nameRange: nameCap.range }),
      atRange: anchor.range,
      ...(match['@reference.lookup-purpose']?.text === 'type' ||
      match['@reference.lookup-purpose']?.text === 'value'
        ? { lookupPurpose: match['@reference.lookup-purpose'].text as 'type' | 'value' }
        : {}),
      inScope:
        kind === 'inherits' ? inScopeId : (match['@reference.lookup-scope']?.text ?? inScopeId),
      ...(kind === 'inherits' && match['@reference.lookup-scope'] !== undefined
        ? { lookupScope: match['@reference.lookup-scope'].text }
        : {}),
      ...(match['@reference.caller-scope'] !== undefined
        ? { callerScope: match['@reference.caller-scope'].text }
        : {}),
      kind,
      ...(qualifiedCap?.text !== undefined && qualifiedCap.text.length > 0
        ? { rawQualifiedName: qualifiedCap.text }
        : {}),
      ...(kind === 'inherits' && (heritageKind === 'EXTENDS' || heritageKind === 'IMPLEMENTS')
        ? { heritageKind }
        : {}),
      ...(typeArguments !== undefined ? { typeArguments } : {}),
      ...(propertyKeyCap?.text !== undefined && propertyKeyCap.text.length > 0
        ? { propertyKey: propertyKeyCap.text }
        : {}),
      ...(match['@reference.preceding-member-write']
        ? { precedingMemberWrite: match['@reference.preceding-member-write'].range }
        : {}),
      ...(propertyOwnerCap !== undefined
        ? {
            propertyOwner: {
              name: propertyOwnerCap.text,
              ...(match['@reference.property-loop']
                ? { loop: match['@reference.property-loop'].range }
                : {}),
              ...(match['@reference.property-owner-straight']
                ? {
                    straightLine:
                      match['@reference.property-owner-straight'].text === 'consecutive'
                        ? ('consecutive' as const)
                        : ('standalone' as const),
                  }
                : {}),
              ...(clobber ? { unknownValue: true as const } : {}),
            },
          }
        : {}),
      ...(callForm !== undefined ? { callForm } : {}),
      ...(explicitReceiver !== undefined ? { explicitReceiver } : {}),
      ...constructorInitializerEvidence(match),
      ...(arity !== undefined ? { arity } : {}),
      ...argumentBindingCapture(match),
      ...(argumentTypes !== undefined ? { argumentTypes } : {}),
      ...(argumentDetails !== undefined ? { argumentDetails } : {}),
      ...(argumentTypeClasses !== undefined ? { argumentTypeClasses } : {}),
      ...(receiverChain !== undefined ? { receiverChain } : {}),
      ...(inCalleePosition ? { inCalleePosition: true } : {}),
      ...(embeddedAsPointer ? { embeddedAsPointer: true } : {}),
      ...(staticGated ? { staticGated: true } : {}),
    };
    referenceSites.push(site);
  }
}

/**
 * The generic arguments a heritage reference was written with, by whichever of
 * the two routes this emitter uses (#2912).
 *
 * `@reference.type-arguments` is the explicit route, for an emitter whose anchor
 * is the bare NAME node (Rust's `impl Trait for S` anchors on the trait
 * identifier inside a `generic_type`). It wins where present: moving such an
 * anchor to cover the arguments would change the site's range, and that range is
 * part of every inheritance EDGE ID — a spelling detail must not renumber the
 * graph. Every other emitter already anchors on the whole base, so its spelling
 * is read directly and no query changed.
 */
function heritageTypeArguments(
  match: CaptureMatch,
  anchor: Capture,
  nameCap: Capture,
): readonly string[] | undefined {
  const explicit = match['@reference.type-arguments']?.text;
  if (explicit === '') return [];
  return explicit !== undefined
    ? typeApplicationArguments(explicit)
    : referenceTypeArguments(anchor.text, nameCap.text);
}

/**
 * Type arguments written on a heritage reference, read from the anchor's own
 * spelling — `IValidator<string>` → `['string']` (#2912).
 *
 * Two shapes are handled before the spelling is read as an application:
 *
 *   - A trailing CONSTRUCTOR INVOCATION is dropped. `record R : Base<int>(x)`
 *     and Kotlin `class C : Bar<Int>()` write a call in the heritage position;
 *     the call is not part of the type, and leaving it attached would make the
 *     list fail to close at the end and lose the arguments entirely.
 *   - The application's base must BE the referenced name (`Other::Inner<T>`
 *     ends with `Inner`). An anchor that spans more than the base type is not
 *     read at all rather than read wrongly.
 *
 * `undefined` for a non-generic base and for every spelling that is not exactly
 * one balanced argument list — absence is the "unknown" value that consumers
 * fail open on, so declining is always safe here.
 */
function referenceTypeArguments(
  anchorText: string,
  baseName: string,
): readonly string[] | undefined {
  const text = stripTrailingCallSuffix(anchorText.trim());
  const opener = text.search(OPENING_BRACKET);
  if (opener === -1) return undefined;
  if (!text.slice(0, opener).trimEnd().endsWith(baseName)) return undefined;
  return typeApplicationArguments(text);
}

const OPENING_BRACKET = /[<[]/;

function referenceKindFromAnchor(name: string): ReferenceKind | undefined {
  const suffix = name.slice('@reference.'.length);
  // Strip sub-tag after the kind (`@reference.call.member` → `call`).
  const firstDot = suffix.indexOf('.');
  const head = firstDot === -1 ? suffix : suffix.slice(0, firstDot);
  switch (head.toLowerCase()) {
    case 'call':
      return 'call';
    case 'read':
      return 'read';
    case 'write':
      return 'write';
    case 'type':
    case 'type_reference':
      return 'type-reference';
    case 'inherits':
      return 'inherits';
    case 'import_use':
    case 'import-use':
      return 'import-use';
    case 'macro':
      return 'macro';
    case 'value-ref':
      return 'value-ref';
    default:
      return undefined;
  }
}

function classifyCallFormForMatch(
  match: CaptureMatch,
  anchorName: string,
  provider: ScopeExtractorHooks,
  scopeTree: ReturnType<typeof buildScopeTree>,
  inScopeId: ScopeId,
): 'free' | 'member' | 'constructor' | 'index' {
  // Declarative sub-tag path first: `@reference.call.member` → 'member'.
  const suffix = anchorName.slice('@reference.call.'.length);
  switch (suffix.toLowerCase()) {
    case 'free':
      return 'free';
    case 'member':
      return 'member';
    case 'constructor':
      return 'constructor';
    case 'index':
      return 'index';
  }

  // Hook-based path: provider knows.
  const hook = provider.classifyCallForm;
  if (hook !== undefined) {
    const scope = scopeTree.getScope(inScopeId);
    if (scope !== undefined) return hook(match, scope);
  }

  return 'free';
}

function extractExplicitReceiver(match: CaptureMatch): { readonly name: string } | undefined {
  const cap = match['@reference.receiver'];
  if (cap === undefined) return undefined;
  return { name: cap.text };
}

/**
 * The compact receiver chain, when the language emitter synthesized one.
 *
 * Returns `undefined` for anything that does not decode, so a malformed or
 * over-bound payload degrades to the existing text cascade rather than
 * poisoning the durable store. Never throws — this runs per reference site.
 */
function extractReceiverChain(match: CaptureMatch): string | undefined {
  const cap = match['@reference.receiver-chain'];
  if (cap === undefined) return undefined;
  return isValidReceiverChain(cap.text) ? cap.text : undefined;
}

function constructorInitializerEvidence(
  match: CaptureMatch,
): Pick<ReferenceSite, 'constructorInitializer'> {
  const form = match[constructionEvidenceTags.initializer]?.text;
  return form === 'base' || form === 'self' ? { constructorInitializer: form } : {};
}

function extractArity(match: CaptureMatch): number | undefined {
  const cap = match['@reference.arity'];
  if (cap === undefined) return undefined;
  const n = Number.parseInt(cap.text, 10);
  return Number.isFinite(n) ? n : undefined;
}

function extractArgumentTypes(match: CaptureMatch): readonly string[] | undefined {
  const cap = match['@reference.parameter-types'];
  if (cap === undefined) return undefined;
  try {
    const parsed = JSON.parse(cap.text);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
  } catch {
    /* malformed — fall through */
  }
  return undefined;
}

function validArgumentSourcePosition(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    'startLine' in value &&
    Number.isSafeInteger(value.startLine) &&
    'startCol' in value &&
    Number.isSafeInteger(value.startCol)
  );
}

function validArgumentConversion(value: unknown): boolean {
  if (value === undefined) return true;
  if (
    !value ||
    typeof value !== 'object' ||
    !('source' in value) ||
    typeof value.source !== 'string'
  )
    return false;
  return (
    (!('sourceInteger' in value) ||
      (typeof value.sourceInteger === 'string' && /^-?\d{1,20}$/u.test(value.sourceInteger))) &&
    (!('sourceUnchecked' in value) || value.sourceUnchecked === true) &&
    (!('sourceVariable' in value) || value.sourceVariable === true) &&
    (!('sourceCall' in value) || validArgumentSourcePosition(value.sourceCall)) &&
    'steps' in value &&
    Array.isArray(value.steps) &&
    value.steps.length > 0 &&
    value.steps.every(
      (step) =>
        typeof step?.target === 'string' &&
        (step.conditional === undefined || step.conditional === true),
    )
  );
}

function validConstantBranches(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((v) => typeof v === 'string' && /^-?\d+$/u.test(v))
  );
}

function validElementConstants(value: unknown, depth = 0): boolean {
  if (!Array.isArray(value) || value.length === 0 || depth >= 16) return false;
  return value.every(
    (item) =>
      item === null ||
      (typeof item === 'string' && /^-?\d{1,20}$/u.test(item)) ||
      validElementConstants(item, depth + 1),
  );
}

function parseArgumentDetails(
  cap: Capture | undefined,
  count: number | undefined,
): ReferenceSite['argumentDetails'] {
  const items = parseJsonCapture(cap);
  if (!Array.isArray(items) || items.length !== count) return undefined;
  return items.every(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (item.name === undefined || typeof item.name === 'string') &&
      (item.mode === undefined || typeof item.mode === 'string') &&
      (item.invalidReason === undefined || typeof item.invalidReason === 'string') &&
      (item.stackAllocated === undefined || item.stackAllocated === true) &&
      validConstantBranches(item.constantBranches) &&
      (item.elementConstants === undefined || validElementConstants(item.elementConstants)) &&
      (item.requiredBuiltin === undefined || typeof item.requiredBuiltin === 'string') &&
      validArgumentConversion(item.conversion) &&
      (item.lookup === undefined ||
        (item.lookup !== null &&
          typeof item.lookup === 'object' &&
          ['value', 'call', 'sequence'].includes(item.lookup.kind) &&
          typeof item.lookup.name === 'string' &&
          (item.lookup.inputType === undefined || typeof item.lookup.inputType === 'string') &&
          (item.lookup.qualifier === undefined || typeof item.lookup.qualifier === 'string') &&
          (item.lookup.fallbackType === undefined ||
            typeof item.lookup.fallbackType === 'string'))) &&
      (item.constantValue === undefined ||
        (typeof item.constantValue === 'string' && /^-?\d+$/u.test(item.constantValue))),
  )
    ? items
    : undefined;
}

// ─── Pass 6: collect callable-value-flow facts ─────────────────────────────

const CALLABLE_FLOW_KINDS = [
  'seed',
  'copy',
  'alias',
  'address',
  'store',
  'load',
  'formal',
  'argument',
  'invoke',
] as const;

type CallableFlowKind = (typeof CALLABLE_FLOW_KINDS)[number];

function pass6CollectCallableFlows(
  matches: readonly CaptureMatch[],
  positionIndex: ReturnType<typeof buildPositionIndex>,
  filePath: string,
  out: CallableFlowSite[],
): void {
  for (const match of matches) {
    const kind = callableFlowKind(match);
    if (kind === undefined) continue;
    const anchor = match[`@callable-flow.${kind}`];
    if (anchor === undefined) continue;

    switch (kind) {
      case 'seed': {
        const destination = callableFlowOperand(match, 'destination', positionIndex, filePath);
        const target = match['@callable-flow.target'];
        const targetName = match['@callable-flow.target-name']?.text ?? target?.text;
        if (destination === undefined || target === undefined || !nonEmpty(targetName)) continue;
        const expectedSignature = callableFlowExpectedSignature(match);
        out.push({
          kind,
          destination,
          targetName,
          targetRange: target.range,
          ...(nonEmpty(match['@callable-flow.target-qualified-name']?.text)
            ? { targetQualifiedName: match['@callable-flow.target-qualified-name']!.text }
            : {}),
          ...(expectedSignature !== undefined ? { expectedSignature } : {}),
        });
        break;
      }
      case 'copy':
      case 'alias': {
        const source = callableFlowOperand(match, 'source', positionIndex, filePath);
        const destination = callableFlowOperand(match, 'destination', positionIndex, filePath);
        if (source === undefined || destination === undefined) continue;
        out.push({ kind, source, destination });
        break;
      }
      case 'address': {
        const source = callableFlowOperand(match, 'source', positionIndex, filePath);
        const destination = callableFlowOperand(match, 'destination', positionIndex, filePath);
        if (source === undefined || destination === undefined) continue;
        out.push({ kind, source, destination });
        break;
      }
      case 'store': {
        const source = callableFlowOperand(match, 'source', positionIndex, filePath);
        const pointer = callableFlowOperand(match, 'pointer', positionIndex, filePath);
        if (source === undefined || pointer === undefined) continue;
        out.push({ kind, source, pointer });
        break;
      }
      case 'load': {
        const pointer = callableFlowOperand(match, 'pointer', positionIndex, filePath);
        const destination = callableFlowOperand(match, 'destination', positionIndex, filePath);
        if (pointer === undefined || destination === undefined) continue;
        out.push({ kind, pointer, destination });
        break;
      }
      case 'formal': {
        const owner = match['@callable-flow.owner'];
        const binding = callableFlowOperand(match, 'binding', positionIndex, filePath);
        const parameterIndex = parseNonNegativeInt(match['@callable-flow.parameter-index']?.text);
        const passingMode = parseCallablePassingMode(match['@callable-flow.passing-mode']?.text);
        if (
          owner === undefined ||
          !nonEmpty(owner.text) ||
          binding === undefined ||
          parameterIndex === undefined ||
          passingMode === undefined
        ) {
          continue;
        }
        const expectedSignature = callableFlowExpectedSignature(match);
        out.push({
          kind,
          ownerName: owner.text,
          ownerRange: owner.range,
          parameterIndex,
          binding,
          passingMode,
          ...(expectedSignature !== undefined ? { expectedSignature } : {}),
        });
        break;
      }
      case 'argument': {
        const source = callableFlowOperand(match, 'source', positionIndex, filePath);
        const parameterIndex = parseNonNegativeInt(match['@callable-flow.parameter-index']?.text);
        if (source === undefined || parameterIndex === undefined) continue;
        out.push({
          kind,
          callSite: anchor.range,
          parameterIndex,
          source,
          ...(nonEmpty(match['@callable-flow.direct-callee-name']?.text)
            ? { directCalleeName: match['@callable-flow.direct-callee-name']!.text }
            : {}),
        });
        break;
      }
      case 'invoke': {
        const callee = callableFlowOperand(match, 'callee', positionIndex, filePath);
        const inScope = positionIndex.atPosition(
          filePath,
          anchor.range.startLine,
          anchor.range.startCol,
        );
        const invocationKind = parseCallableInvocationKind(
          match['@callable-flow.invocation-kind']?.text,
        );
        if (callee === undefined || inScope === undefined || invocationKind === undefined) continue;
        const receiver = callableFlowOperand(match, 'receiver', positionIndex, filePath);
        const arity = parseNonNegativeInt(match['@callable-flow.arity']?.text);
        out.push({
          kind,
          callSite: anchor.range,
          inScope,
          callee,
          invocationKind,
          ...(receiver !== undefined ? { receiver } : {}),
          ...(arity !== undefined ? { arity } : {}),
        });
        break;
      }
    }
  }
}

// ─── Pass 7: collect call-result assignment identity ──────────────────────

function pass7CollectCallResultAssignments(
  matches: readonly CaptureMatch[],
  positionIndex: ReturnType<typeof buildPositionIndex>,
  filePath: string,
  out: CallResultAssignmentSite[],
): void {
  for (const match of matches) {
    const call = match['@call-result-assignment.call'];
    const lhs = match['@call-result-assignment.lhs'];
    if (call === undefined || lhs === undefined || !nonEmpty(lhs.text)) continue;
    // The binding belongs to the scope that declares the assigned name. That
    // is the call's scope unless the provider anchors a copy elsewhere (an
    // alias in a nested block that still carries an outer call's result).
    const anchor = match['@call-result-assignment.scope'] ?? call;
    const inScope = positionIndex.atPosition(
      filePath,
      anchor.range.startLine,
      anchor.range.startCol,
    );
    if (inScope === undefined) continue;
    const element = match['@call-result-assignment.element']?.text;
    out.push({
      callSite: call.range,
      inScope,
      lhs: lhs.text,
      ...(nonEmpty(element) ? { element } : {}),
    });
  }
}

function callableFlowKind(match: CaptureMatch): CallableFlowKind | undefined {
  return CALLABLE_FLOW_KINDS.find((kind) => match[`@callable-flow.${kind}`] !== undefined);
}

function callableFlowOperand(
  match: CaptureMatch,
  role: 'source' | 'destination' | 'pointer' | 'binding' | 'callee' | 'receiver',
  positionIndex: ReturnType<typeof buildPositionIndex>,
  filePath: string,
): CallableFlowOperand | undefined {
  const cap = match[`@callable-flow.${role}`];
  if (cap === undefined || !nonEmpty(cap.text)) return undefined;
  const inScope = positionIndex.atPosition(filePath, cap.range.startLine, cap.range.startCol);
  if (inScope === undefined) return undefined;
  const expressionKind = parseCallableOperandKind(match[`@callable-flow.${role}-kind`]?.text);
  const indirection = parseNonNegativeInt(match[`@callable-flow.${role}-indirection`]?.text);
  if (indirection !== undefined && indirection > 16) return undefined;
  return {
    name: cap.text,
    inScope,
    atRange: cap.range,
    indirection: indirection ?? 0,
    addressOf: match[`@callable-flow.${role}-address`]?.text === 'true',
    ...(expressionKind !== undefined ? { expressionKind } : {}),
    ...(nonEmpty(match[`@callable-flow.${role}-qualified-name`]?.text)
      ? { qualifiedName: match[`@callable-flow.${role}-qualified-name`]!.text }
      : {}),
  };
}

function callableFlowExpectedSignature(
  match: CaptureMatch,
): CallableFlowExpectedSignature | undefined {
  const parameterCount = parseNonNegativeInt(match['@callable-flow.expected-arity']?.text);
  const parameterTypes = parseJsonStringArray(match['@callable-flow.expected-types']?.text);
  const parameterTypeClasses = parseJsonParameterTypeClassesCapture(
    match['@callable-flow.expected-type-classes'],
  );
  const isConst = parseBooleanText(match['@callable-flow.expected-const']?.text);
  if (
    parameterCount === undefined &&
    parameterTypes === undefined &&
    parameterTypeClasses === undefined &&
    isConst === undefined
  ) {
    return undefined;
  }
  return {
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    ...(parameterTypes !== undefined ? { parameterTypes } : {}),
    ...(parameterTypeClasses !== undefined ? { parameterTypeClasses } : {}),
    ...(isConst !== undefined ? { isConst } : {}),
  };
}

function parseCallableOperandKind(
  text: string | undefined,
): 'binding' | 'callable-designator' | 'bound-member' | 'anonymous-callable' | undefined {
  switch (text) {
    case 'binding':
    case 'callable-designator':
    case 'bound-member':
    case 'anonymous-callable':
      return text;
    default:
      return undefined;
  }
}

function parseBooleanText(text: string | undefined): boolean | undefined {
  if (text === 'true') return true;
  if (text === 'false') return false;
  return undefined;
}

function parseJsonStringArray(text: string | undefined): readonly string[] | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) && parsed.every((value) => typeof value === 'string')
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function parseNonNegativeInt(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const value = Number.parseInt(text, 10);
  return Number.isSafeInteger(value) ? value : undefined;
}

function parseCallablePassingMode(text: string | undefined): CallableFlowPassingMode | undefined {
  switch (text) {
    case 'value':
    case 'reference':
    case 'pointer':
      return text;
    default:
      return undefined;
  }
}

function parseCallableInvocationKind(
  text: string | undefined,
): 'indirect' | 'member-pointer' | 'callable-object' | undefined {
  switch (text) {
    case 'indirect':
    case 'member-pointer':
    case 'callable-object':
      return text;
    default:
      return undefined;
  }
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

// ─── Internal: range + capture utilities ───────────────────────────────────

function rangesEqual(a: Range, b: Range): boolean {
  return (
    a.startLine === b.startLine &&
    a.startCol === b.startCol &&
    a.endLine === b.endLine &&
    a.endCol === b.endCol
  );
}

const constructionEvidenceTags = {
  argumentDetails: '@reference.argument-details',
  initializer: '@reference.constructor-initializer',
  parameterNames: '@declaration.parameter-names',
  constantValue: '@declaration.constant-value',
  enumMembers: '@declaration.enum-members',
} as const;
const constructionSubtags: ReadonlySet<string> = new Set(Object.values(constructionEvidenceTags));

/**
 * Capture names that are never anchors — they are sub-tags nested inside a
 * larger anchor (e.g., the receiver expression inside a `@reference.call`
 * may span more source than the called name, but is not the call itself).
 *
 * The list is maintained here centrally rather than per-pass because the
 * set is small and stable; adding a new sub-tag convention is a one-line
 * change.
 */
const KNOWN_SUB_TAGS: ReadonlySet<string> = new Set<string>([
  '@scope.lexical-names',
  '@scope.type-parameters',
  '@declaration.name',
  '@declaration.qualified_name',
  '@declaration.literal-member-name',
  '@declaration.graph-position',
  '@declaration.is-synthetic',
  '@declaration.forward',
  '@declaration.is-exported',
  '@declaration.var-owner',
  '@declaration.property-owner-origin',
  '@declaration.fresh-object',
  '@declaration.fresh-object-loop',
  '@declaration.global',
  '@declaration.lexical-method',
  '@import.name',
  '@import.source',
  '@import.alias',
  '@import.exports-only',
  '@import.name-filters',
  // Provider-set marker, not a statement anchor. Listed for the same reason as
  // its siblings: it is emitted on a sub-node of the import statement, and the
  // anchor must stay `@import.statement` regardless of relative span.
  '@import.publishes',
  '@type-binding.name',
  '@type-binding.type',
  '@type-binding.nullable-field',
  '@type-binding.awaited',
  // The block that confines a declaration (#4483); usually wider than the anchor.
  '@type-binding.extent',
  // The statement after which a confined declaration owns its name again, and
  // the marker for a declaration with no known type (#4483).
  '@type-binding.resume',
  '@type-binding.untyped',
  // An assignment that keeps the variable's declared type (#4483).
  '@type-binding.write',
  '@reference.name',
  '@reference.caller-scope',
  '@reference.lookup-scope',
  '@reference.lookup-purpose',
  '@reference.heritage-kind',
  '@reference.receiver-chain',
  '@reference.qualified-name',
  // The generic arguments a heritage base was written with, when the emitter's
  // anchor is the bare name and cannot carry them (#2912). A sub-tag for the
  // usual reason: it spans a sibling node of the anchor, never the site itself.
  '@reference.type-arguments',
  '@reference.property-key',
  '@reference.property-owner',
  '@reference.preceding-member-write',
  '@reference.property-owner-straight',
  '@reference.property-owner-clobber',
  '@reference.property-loop',
  '@reference.callee-position',
  '@reference.embedded-pointer',
  '@reference.static-gated',
  '@reference.receiver',
  '@reference.operator',
  '@reference.arity',
  '@reference.parameter-types',
  '@reference.spread-count',
  '@reference.first-positional-spread',
  '@reference.named-spreads',
  '@declaration.required-parameter-names',
  '@declaration.variadic-index',
  '@declaration.variadic-name',
  '@reference.named-arguments',
  '@reference.named-argument-positions',
  '@reference.trailing-lambda',
  '@reference.single-scalar-literal',
  '@declaration.required-after-vararg',
  '@declaration.trailing-lambda-name',
  '@reference.parameter-type-classes',
  '@declaration.tuple-constructor-arity',
  '@declaration.value-namespace-restrictions',
  '@declaration.type-namespace-only',
  '@declaration.parameter-count',
  '@declaration.required-parameter-count',
  '@declaration.parameter-types',
  '@declaration.declared-parameter-types',
  '@declaration.parameter-type-classes',
  '@declaration.return-type',
  '@declaration.template-constraints',
  // MUST be listed, and the failure it prevents is silent def LOSS rather than
  // a missing field. `anchorCaptureFor` picks the broadest-span `@declaration.*`
  // capture that is not a known sub-tag; a type-parameter list is normally
  // narrower than the declaration that owns it, but a C++ `template <class A,
  // class B, …>` or a multi-line Java `<T extends A & B>` written above a short
  // declaration can out-span it. The anchor would then be `type-parameters`,
  // `normalizeNodeLabel` would return undefined for it, and the whole class def
  // would be dropped rather than merely losing its parameters.
  '@declaration.type-parameters',
  '@declaration.overload-signature',
  '@declaration.is-explicit',
  '@declaration.is-deleted',
  // Synthesized on the HOC default-export function node itself, the same span as
  // its `@declaration.function` anchor; listing it keeps the anchor choice from
  // depending on capture key order.
  '@declaration.is-default-export',
  '@declaration.named-exports',
  '@declaration.type-only-exports',
]);

/**
 * Return the anchor capture for a match — the one whose name begins with
 * `prefix` AND is not in the known-sub-tag set. When multiple candidates
 * remain, the broadest-ranged one wins: tree-sitter queries often tag
 * both a whole statement and a sub-token under the same topic
 * (`@scope.function` + `@scope.function.name`); the anchor is the
 * statement-level one.
 */
function anchorCaptureFor(
  match: CaptureMatch,
  prefix: string,
): { readonly name: string; readonly range: Range; readonly text: string } | undefined {
  let best: { readonly name: string; readonly range: Range; readonly text: string } | undefined;
  let bestSpan = -1;
  for (const name of Object.keys(match)) {
    if (!name.startsWith(prefix)) continue;
    if (KNOWN_SUB_TAGS.has(name) || constructionSubtags.has(name)) continue;
    const cap = match[name]!;
    const span =
      (cap.range.endLine - cap.range.startLine) * 1_000_000 +
      (cap.range.endCol - cap.range.startCol);
    if (span > bestSpan) {
      bestSpan = span;
      best = cap;
    }
  }
  return best;
}
