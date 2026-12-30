/**
 * Receiver-bound CALLS / ACCESSES emit pass — generic 8-case
 * dispatcher consuming `ScopeResolver` for the language-specific bits
 * (super recognizer, field-fallback toggle).
 *
 * **Contract Invariant I4 — case order is load-bearing.** The cases
 * are evaluated in this order; the FIRST that emits an edge wins:
 *
 *   1. **super branch** — `provider.isSuperReceiver(receiverName)` →
 *      MRO walk skipping self
 *   2. **Case 0 (compound)** — receiver has `.` or `(` → compound resolver.
 *      Also emits the interface-dispatch fan-out when the folded receiver type
 *      is an Interface (#2829) — see Case 4, which does the same.
 *   3. **Case 0.5 (implicit `this` receiver)** — GATED: fires only when
 *      the language sets `resolveThisViaEnclosingClass === true` AND the
 *      receiver is literally `this` → enclosing-class + MRO chain walk
 *      with C++ member-name-hiding semantics. Languages that leave the
 *      toggle unset skip this case entirely; their `this` sites fall
 *      through to Case 4 via the synthesized `this` typeBinding (which
 *      emits the interface-dispatch fan-out that this case does not —
 *      as do Cases 0 since #2829 and 3b since #2832; Case 0.5 remains
 *      the only fold-or-walk case without it).
 *   4. **Case 1 (namespace)** — receiver in `namespaceTargets` → exported def
 *   5. **Case 2 (class-name / static receiver)** — receiver resolves to a
 *      class-like binding (Class/Interface/Struct/Record/Enum/Trait) → MRO
 *      walk on that class. Also handles static-style invocations
 *      (`ILogger.Warn(...)`) with kind-aware reason/confidence for
 *      read/write ACCESSES.
 *   6. **Case 3 (dotted typeBinding for namespace prefix)** —
 *      `typeRef.rawName` like `models.User`
 *   7. **Case 3b (chain-typebinding)** — `typeRef.rawName` has a dot
 *      but not a namespace prefix → compound resolver. Also emits the
 *      interface-dispatch fan-out when the folded receiver type is an
 *      Interface (#2832) — same call Cases 0 and 4 make.
 *   8. **Case 4 (simple typeBinding)** — `typeRef.rawName` has no dot →
 *      MRO walk + `findOwnedMember`, then an opt-in concrete-subtype fan-out
 *      when the normal member is missing
 *   9. **Case 5 (value-receiver bridge)** — receiver is a `Const`/`Variable`
 *      whose `nodeId` is referenced as an `ownerId` in `model.methods`
 *      (object-literal services). Last-resort fallback for lowercase
 *      receivers with no class-like or type-binding match. Mirrors
 *      the legacy DAG bridge in `call-processor.ts`.
 *  10. **Case 6 (class-level member receiver)** — `Holder.repo.save(u)`,
 *      where the receiver's head is a CLASS and the one hop past it is a
 *      class-level (`isStatic`) field. Types the receiver from that field
 *      DEF's declared type rather than from a `typeBindings` entry, which
 *      is the thing a per-scope binding map cannot hold for a class that
 *      declares both a static and an instance member of one name. Gated on
 *      Case 0 having declined the same receiver, so it only ever adds an
 *      edge where there was none. Emits the interface-dispatch fan-out
 *      alongside Cases 0, 3b and 4.
 *
 * Reordering or merging cases changes resolution semantics.
 *
 * **Contract Invariant I5 — pre-seeding `seen` is forbidden.** The
 * orchestrator runs this pass FIRST (before `emitReferencesViaLookup`)
 * and consumes the populated `handledSites` set. Pre-seeding `seen`
 * from the shared resolver's emissions (an old optimization) actively
 * suppresses correct emissions for sites the shared resolver also
 * resolved to a wrong target.
 */

import { indexAccessRoute, IndexOperandCheck } from './index-access.js';
import { rejectIndexSite } from '../reference-site-skip.js';
import {
  declaredNamespaceClass,
  declaredNamespaceValue,
} from '../scope/published-namespace-member.js';
import { rangesEqual } from 'gitnexus-shared/scope-resolution/scope-tree.js';
import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import type {
  CallResultAssignmentSite,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import {
  declarationSlotsAt,
  EdgeConfidence,
  importEdgeFiles,
  importEdgeNamesFiles,
  typeBindingTakeoverAt,
} from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { CALL_TARGET_TYPES } from '../../model/symbol-table.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
  UnionReceiver,
} from '../contract/scope-resolver.js';
import { LINKABLE_LABELS, type GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';
import { createNamespaceTargetCache } from '../scope/namespace-target-cache.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  qualifiedNameFallbackIds,
  findEnclosingClassDef,
  inspectOwnedReceiver,
  findExportedDef,
  namespaceImportAllowsMember,
  findExportedDefIncludingImportedNames,
  findOwnedMember,
  findReceiverTypeBinding,
  findUntypedReceiverBinder,
  lookupNameClaim,
  hasExplicitNameClaim,
  findValueBindingInScope,
  isClassLike,
  isNamespaceNameShadowed,
  type ClassBindingLookup,
  type DecorationStripper,
  resolveClassBindingForName,
} from '../scope/walkers.js';
import {
  tryEmitEdge,
  tryEmitEdgeWithExplicitTargetId,
  type CalleeIdCaptureCtx,
} from '../graph-bridge/edges.js';
import { constructionSiteReason } from './free-call-fallback.js';
import { bindQualifiedCalleeResolver, typeRefLookupPurpose } from './imported-return-types.js';
import type { CalleeIdSink } from '../graph-bridge/callee-id-sink.js';
import {
  elementOfIndexStep,
  foldReceiverChainPosition,
  classOfQualifiedTypeSpelling,
  resolveCompoundReceiverClass,
  resolveCompoundReceiverTyped,
  invokedMemberBinding,
  methodResultForBinding,
  type FoldedReceiverPosition,
  type TypedCompoundReceiver,
  type IndexedElement,
} from '../passes/compound-receiver.js';
import {
  erasedTypeApplication,
  stripTemplateArguments,
  typeApplicationArguments,
} from '../../utils/template-arguments.js';
import {
  heritageTypeArgumentsKey,
  stepHeritageInstantiation,
  type GroundedTypeArgument,
  type HeritageTypeArguments,
} from '../utils/generic-instantiation.js';
import { inferredMethodResultsForFile } from './inferred-method-results.js';
import { resolveCallerGraphId, resolveDefGraphId } from '../graph-bridge/ids.js';
import { withCachedNameLookups } from '../scope/name-lookup-cache.js';
import {
  narrowOverloads,
  narrowOverloadCandidates,
  narrowOverloadCandidatesOrUnknown,
  isOverloadAmbiguousAfterNormalization,
  suppressionReasonForOverload,
} from './overload-narrowing.js';
import {
  classifyReceiverShape,
  type ReceiverOrigin,
  type ResolutionOutcomeRecorder,
  type ResolutionOutcome,
} from '../resolution-outcome.js';
import {
  callSuppressionIdentities,
  callResultBindingKey,
  providerCallOutcome,
  recordCallSuppression,
  selectedInvocationRejection,
  selectedCallKey,
  type CallOutcomeContext,
} from './provider-call-outcome.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import type { DecodedReceiverChain } from '../../utils/receiver-chain-codec.js';
import {
  canCacheLookupsWith,
  sourceBindingForDefinition,
  type SourceBindingRecorder,
} from '../source-binding-resolution.js';

/** Reads and writes of a resolved member are receiver accesses; other kinds keep the baseline. */
const receiverAccessConfidence = (kind: ReferenceSite['kind']): number =>
  kind === 'write' || kind === 'read'
    ? EdgeConfidence.resolvedReceiverMemberAccess
    : EdgeConfidence.resolvedReference;

/** Subset of `ScopeResolver` consumed by this pass. Accepting the
 *  subset rather than the full provider keeps tests and partial
 *  refactors lighter — callers only need to populate what we read. */
/** Split `text` at the dots that sit at nesting depth 0 and outside string
 *  literals — `@import("a.zig").Outer.Inner` → three segments, not four;
 *  `List(u8).Node` → two. The chain walk's segmenter. */
function splitTopLevelDots(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '(' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '>') depth--;
    else if (ch === '.' && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.filter((s) => s.length > 0);
}

/** Index of the last depth-0, outside-string dot of `text`, or -1. */
function lastTopLevelDot(text: string): number {
  let depth = 0;
  let inString = false;
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '(' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '>') depth--;
    else if (ch === '.' && depth === 0) last = i;
  }
  return last;
}

function trailingIndexStart(steps: DecodedReceiverChain['steps']) {
  let start = steps.length;
  while (start > 0 && steps[start - 1]?.kind === 'index') start--;
  return start;
}

/** The type a selected producer's result has after the receiver chain's
 *  trailing index steps (`make()[0][1]`): one {@link elementOfIndexStep} per
 *  step, each read where the previous type was declared. Undefined when a step
 *  has no element. A chain without trailing index steps returns `returned`
 *  unchanged, at the scope it was declared in. */
function elementAfterTrailingIndexSteps(
  returned: TypeRef,
  input: SiteReceiverInput,
  validating = false,
): IndexedElement | undefined {
  const { site, chain, scopes, index, options } = input;
  if (chain?.truncated) return undefined;
  const steps = chain?.steps ?? [];
  const start = trailingIndexStart(steps);

  let type: IndexedElement | undefined = {
    spelling: returned.declaredSpelling ?? returned.rawName,
    scope: returned.declaredAtScope,
  };
  let fromSubscript = false;
  // The operand ordinal belongs to the whole receiver, including the indexes
  // before the producer call. Consume the trailing operands in source order.
  let indexOrdinal = steps.slice(0, start).filter((step) => step.kind === 'index').length;
  for (const step of steps.slice(start)) {
    if (step.kind !== 'index' || type === undefined) return undefined;
    const position = fromSubscript ? undefined : returned.lookupPosition;
    const indexRoute = indexAccessRoute(
      step.operand,
      site,
      scopes,
      { declaredAtScope: type.scope, lookupPosition: position },
      options.indexOperandCheck,
      validating,
    );
    type = elementOfIndexStep(type.spelling, type.scope, position, scopes, index, {
      ...options,
      elementTypeOf: validating ? input.validate : options.elementTypeOf,
      indexOrdinal,
      indexRoute,
    });
    indexOrdinal++;
    fromSubscript ||= type?.fromSubscript === true;
  }
  return type === undefined || !fromSubscript ? type : { ...type, fromSubscript: true };
}

type FoldOptions = NonNullable<Parameters<typeof foldReceiverChainPosition>[4]>;

function classOfProducedElement(
  spelling: string,
  returned: TypeRef,
  scopes: ScopeResolutionIndexes,
  options: FoldOptions,
): SymbolDefinition | undefined {
  const lookup = {
    purpose: 'type' as const,
    position: returned.lookupPosition,
    qualifiedTypeSpellings: options.qualifiedTypeSpellings,
    matchTemplateSpecializations: options.matchTemplateSpecializations,
  };
  const annotated = returned.bindingRange !== undefined && spelling === returned.declaredSpelling;
  const projected = spelling !== (returned.declaredSpelling ?? returned.rawName);
  if ((annotated || projected) && spelling.includes('.')) {
    const qualified = classOfQualifiedTypeSpelling(
      annotated
        ? returned
        : {
            rawName: spelling,
            declaredSpelling: spelling,
            declaredAtScope: returned.declaredAtScope,
            lookupPosition: returned.lookupPosition,
            lookupPurpose: 'type',
            source: 'annotation',
          },
      scopes,
      options.qualifiedTypeLookupSpelling,
      { ...lookup, onNameFallback: options.onNameFallback },
      options.namespaceMemberVisible,
    );
    // A qualified miss is conclusive at the producer's declaration.
    if (qualified !== undefined) return qualified ?? undefined;
  }
  return resolveClassBindingForName(
    returned.declaredAtScope,
    spelling,
    scopes,
    options.stripTypePreservingDecoration,
    lookup,
  );
}

interface SiteReceiverInput {
  readonly site: ReferenceSite & {
    readonly explicitReceiver: NonNullable<ReferenceSite['explicitReceiver']>;
  };
  readonly chain: DecodedReceiverChain | undefined;
  readonly scopes: ScopeResolutionIndexes;
  readonly index: WorkspaceResolutionIndex;
  readonly options: FoldOptions;
  readonly firstField?: FoldedReceiverPosition | null;
  readonly publishedClass?: SymbolDefinition;
  readonly validate: ScopeResolver['indexValidationElementType'];
  readonly resolveReceiverChainOwner: ScopeResolver['resolveReceiverChainOwner'];
  readonly producer: ReturnType<NonNullable<ScopeResolver['receiverCallSite']>>;
  readonly returned?: TypeRef;
}

// A producer proves the return type, but a grouped receiver may have
// ended an optional chain. Validate indexes on its input independently.
function indexedProducerInput(chain: DecodedReceiverChain) {
  const end = trailingIndexStart(chain.steps) - 1;
  if (end <= 0 || !chain.steps.some((step, i) => i < end && step.kind === 'index')) return;
  return { ...chain, steps: chain.steps.slice(0, end) };
}

/** The validation pass observes intermediate types without choosing a
 * dispatch target. Only a proven rejection blocks normal member lookup. */
function permitsIndexLookup(input: SiteReceiverInput): boolean {
  const { site, chain, scopes, index, options, validate, returned } = input;
  const check = options.indexOperandCheck;
  if (check?.rejected) return false;
  if (!check || !chain || !validate) return true;
  const prefix = returned ? indexedProducerInput(chain) : chain;
  if (prefix) {
    foldReceiverChainPosition(
      prefix,
      site.inScope,
      scopes,
      index,
      {
        ...options,
        elementTypeOf: validate,
        onNameFallback: undefined,
        validatingIndexOperands: true,
      },
      input.firstField ?? undefined,
    );
  }
  if (returned && !check.blocksMemberLookup) elementAfterTrailingIndexSteps(returned, input, true);
  if (check.blocksMemberLookup) return false;
  check.finishValidation();
  return true;
}

function resolveDirectReceiver(input: SiteReceiverInput): TypedCompoundReceiver | undefined {
  const { site, chain, scopes, index, options, firstField } = input;
  const owner = input.resolveReceiverChainOwner?.(site, scopes);
  if (owner) return owner;
  // A published class is a static receiver. Never fold it as an instance
  // field chain when the provider has no more specific owner.
  if (input.publishedClass) return;
  if (chain && firstField !== undefined) {
    if (firstField === null) return;
    const position = foldReceiverChainPosition(
      chain,
      site.inScope,
      scopes,
      index,
      options,
      firstField,
    );
    return position?.def && { def: position.def, declaredSpelling: position.declaredType };
  }
  return resolveCompoundReceiverTyped(
    site.explicitReceiver.name,
    site.inScope,
    scopes,
    index,
    options,
  );
}

function resolveSiteReceiver(
  input: SiteReceiverInput,
): (TypedCompoundReceiver & { readonly addressable?: boolean }) | undefined {
  if (!permitsIndexLookup(input)) return undefined;
  const { scopes, options, producer, returned } = input;
  if (!producer) return resolveDirectReceiver(input);
  if (!returned) return undefined;
  // A provider can project both the type and addressability of a selected
  // result. Validate every index first, then honor a declined projection.
  if (producer.projectIndexedResult) {
    const projection = producer.projectIndexedResult(returned);
    if (!projection) return undefined;
    const { spelling, addressable } = projection;
    const def = classOfProducedElement(spelling, returned, scopes, options);
    return def && { def, declaredSpelling: spelling, addressable };
  }
  const produced = elementAfterTrailingIndexSteps(returned, input);
  if (!produced) return undefined;
  const { spelling } = produced;
  const origin = produced.fromSubscript
    ? { ...returned, declaredAtScope: produced.scope, lookupPosition: undefined }
    : returned;
  const def = produced.definition ?? classOfProducedElement(spelling, origin, scopes, options);
  if (def) return { def, declaredSpelling: spelling };
}

function fieldReceiverType(declaredType: unknown, initializerType: unknown) {
  const declared = typeof declaredType === 'string' && declaredType.trim();
  if (declared) return { name: declared, purpose: 'type' as const };
  const inferred = typeof initializerType === 'string' && initializerType.trim();
  if (inferred) return { name: inferred, purpose: 'value' as const };
}

function unresolvedReceiverOutcome(
  site: ReferenceSite & { readonly kind: 'call' | 'read' | 'write' },
  filePath: string,
  chain: DecodedReceiverChain | undefined,
  receiverOrigin: ReceiverOrigin,
): ResolutionOutcome {
  return {
    kind: 'suppressed',
    reason: 'receiver-unresolved',
    candidateIds: [],
    phase: 'receiver-bound-calls',
    filePath,
    name: site.name,
    range: site.atRange,
    siteKind: site.kind,
    receiverShape: classifyReceiverShape(chain),
    receiverOrigin,
  };
}

type ReceiverBoundProviderSubset = Pick<
  ScopeResolver,
  | 'isMethodReturnUnavailable'
  | 'isSuperReceiver'
  | 'isSuperReceiverInContext'
  | 'fieldFallbackOnMethodLookup'
  | 'collapseMemberCallsByCallerTarget'
  | 'elementTypeOf'
  | 'indexValidationElementType'
  | 'indexedTypeName'
  | 'subscriptMemberName'
  | 'isGlobalNameFallbackPlausible'
  | 'unionMembersOf'
  | 'hoistTypeBindingsToModule'
  | 'reportedUnboundReceiverNames'
  | 'reportUnboundReceiverCalls'
  | 'hoistedTypeBindingsRequireOwner'
  | 'stripReceiverCastExpressions'
  | 'castsAreTypeAssertions'
  | 'constructionSyntax'
  | 'isTypeApplicationCall'
  | 'stripTypePreservingDecoration'
  | 'qualifiedTypeLookupSpelling'
  | 'resolveQualifiedReceiverMember'
  | 'resolveExternalReceiverMember'
  | 'namespaceReceiverPaths'
  | 'namespaceBindingIdentity'
  | 'namespaceSkipsEnclosingClasses'
  | 'createReceiverNamespaceResolver'
  | 'selectReceiverTypeOwner'
  | 'resolveDeclaredReceiverMember'
  | 'resolveReceiverMember'
  | 'invocationRejection'
  | 'receiverMemberLookupCoversAllCalls'
  | 'resolveReceiverChainOwner'
  | 'receiverCallSite'
  | 'interfaceMembersAreTypeOnly'
  | 'resolveSelectedMethodImplementation'
  | 'suppressReceiverLookup'
  | 'isModuleExportAssignment'
  | 'resolveThisViaEnclosingClass'
  | 'resolveMissingReceiverMembersFromSubtypes'
  | 'missingReceiverSubtypeCandidateCompatibility'
  | 'arityCompatibility'
  | 'conversionRankFn'
  | 'conversionOnlyArgTypePrefixes'
  | 'constraintCompatibility'
  | 'matchTemplateSpecializations'
  | 'isStaticOnly'
  | 'normalizeTypeArgument'
  | 'markConstructionSites'
  | 'namespaceExportsIncludeImportedNames'
  | 'isNamespaceMemberVisible'
  | 'isBareClassReceiverCandidate'
  | 'importsBindAtLexicalScope'
  | 'resolveNamespaceChains'
  | 'resolveNamespaceCall'
  | 'resolveQualifiedCallee'
  | 'resolveQualifiedTypeSpellings'
  | 'splitQualifiedCallee'
> &
  Partial<Pick<ScopeResolver, 'languageProvider'>>;

/** A bare, undecorated identifier and nothing else — see {@link isBareTypeName}. */
const BARE_TYPE_NAME_RE = /^[A-Za-z_$][\w$]*$/;
const CALLABLE_TYPES: ReadonlySet<SymbolDefinition['type']> = new Set<SymbolDefinition['type']>([
  'Function',
  'Method',
]);

/**
 * A type name a built-in test may be asked about: a bare, undecorated
 * identifier and nothing else.
 *
 * `Promise<User>`, `[]Repo` and `Option<Repo>` all name a built-in CONTAINER
 * whose ELEMENT is very often in-program, and an await/index/unwrap step is
 * exactly how a receiver chain reaches that element. Answering "external"
 * because the outer spelling matched a built-in would relabel a real in-program
 * drop, which is the failure this whole function exists to stop. A decorated or
 * dotted spelling is likewise not a built-in name, it merely contains one.
 */
function isBareTypeName(rawName: string): boolean {
  return BARE_TYPE_NAME_RE.test(rawName);
}

/**
 * What {@link classifyReceiverOrigin} may consult beyond the scope indexes.
 *
 * Every member is optional, and a missing one can only WITHHOLD an `external`
 * verdict — never produce one. Built once per pass by
 * {@link buildReceiverOriginEvidence}, which the classifier unit tests call too,
 * so the hooks a test exercises are the hooks the pass threads.
 */
export interface ReceiverOriginEvidence {
  /** The language's type-preserving decoration stripper. Without it a Go
   *  pointer receiver — `func (h *Host)` binds `h` to the literal `*Host` —
   *  resolves to no class and the whole method body's drops were reported as
   *  external. Same hook the three receiver-chain lookups in
   *  `compound-receiver.ts` already receive. */
  readonly stripTypePreservingDecoration?: DecorationStripper;
  /** Classify qualified declared types with the same provider policy as resolution. */
  readonly qualifiedTypeSpellings?: boolean;
  /** `LanguageProvider.isBuiltInName`, threaded through the pass options the
   *  same way `emitFreeCallFallback` receives it. Languages that declare no
   *  built-in set simply never produce an `external` verdict from it, which is
   *  the safe default. */
  readonly isBuiltInName?: (name: string) => boolean;
  /** `LanguageProvider.externalReceiverNames` — host globals, platform
   *  namespaces and library types, read as evidence only where the program
   *  binds nothing by that name. */
  readonly externalReceiverNames?: ReadonlySet<string>;
  /** Is every import binding `localName` in `filePath` an import of a module the
   *  language reserves for its runtime or standard library? Answered from the
   *  import SPECIFIERS (`LanguageProvider.isExternalModuleSpecifier`); whether
   *  the import resolved is the classifier's to check, from the import edges. */
  readonly importsLibraryModule?: (filePath: string, localName: string) => boolean;
  /** `foldReceiverChainPosition` under the pass's own compound-receiver
   *  options, minus ancestor-hoisted bindings: where a minted receiver chain
   *  lands when every step is typed by a declaration its owner makes. */
  readonly foldChainPosition?: (
    chain: DecodedReceiverChain,
    inScope: ScopeId,
    indexOperandPosition?: TypeRef['lookupPosition'],
  ) => FoldedReceiverPosition | undefined;
  /** Does the program declare anything by this simple name? A program member
   *  can be the target of a call on a LIBRARY type wherever the language lets
   *  code add members to a type it does not own (extension methods, trait
   *  impls), so a type-derived verdict declines whenever the dropped member's
   *  name is one the program declares. */
  readonly programDeclaresName?: (name: string) => boolean;
}

/**
 * Build the {@link ReceiverOriginEvidence} for one language run.
 *
 * The per-file import table and the declared-name set are built on first use,
 * not here: both exist only to answer questions about DROPPED sites, and a run
 * that drops nothing should not pay a walk over every import and definition.
 */
export function buildReceiverOriginEvidence(input: {
  /** Complete workspace graph, including declarations from other language passes. */
  readonly graph?: KnowledgeGraph;
  readonly parsedFiles: readonly ParsedFile[];
  readonly scopes: ScopeResolutionIndexes;
  readonly index: WorkspaceResolutionIndex;
  /** The options the pass hands `resolveCompoundReceiverClass`, so the fold
   *  here types a subset of what the fold there types — see `foldChainPosition`
   *  below for the one branch it leaves out. */
  readonly foldOptions: NonNullable<Parameters<typeof foldReceiverChainPosition>[4]>;
  readonly stripTypePreservingDecoration?: DecorationStripper;
  readonly qualifiedTypeSpellings?: boolean;
  readonly isBuiltInName?: (name: string) => boolean;
  readonly externalReceiverNames?: ReadonlySet<string>;
  readonly isExternalModuleSpecifier?: (specifier: string) => boolean;
}): ReceiverOriginEvidence {
  const { parsedFiles, scopes, index, foldOptions, isExternalModuleSpecifier } = input;
  let libraryImports: ReadonlyMap<string, ReadonlyMap<string, boolean>> | undefined;
  let declaredNames: ReadonlySet<string> | undefined;
  return {
    stripTypePreservingDecoration: input.stripTypePreservingDecoration,
    qualifiedTypeSpellings: input.qualifiedTypeSpellings,
    isBuiltInName: input.isBuiltInName,
    externalReceiverNames: input.externalReceiverNames,
    importsLibraryModule:
      isExternalModuleSpecifier === undefined
        ? undefined
        : (filePath, localName) =>
            (libraryImports ??= indexLibraryImports(parsedFiles, isExternalModuleSpecifier))
              .get(filePath)
              ?.get(localName) === true,
    // Never through bindings hoisted onto an ancestor scope. That branch serves
    // languages that store method return types on the module, but it answers
    // with ANY same-named binding there — another class's member in the same
    // file, or another file's in a shared package scope — so it can type a
    // step against the wrong owner. Resolution tolerates that (a wrong owner
    // that is a program class is still checked against its members); an
    // `external` verdict built on it would not be checked at all.
    foldChainPosition: (chain, inScope, indexOperandPosition) =>
      foldReceiverChainPosition(chain, inScope, scopes, index, {
        ...foldOptions,
        hoistTypeBindingsToModule: false,
        indexOperandPosition,
      }),
    programDeclaresName: (name) =>
      (declaredNames ??= indexDeclaredNames(scopes, input.graph)).has(name),
  };
}

/**
 * Per file, per local name: is EVERY import binding that name an import of a
 * library module? One non-library import of the same name (a relative module,
 * a third-party package, a dynamic import) answers `false` for all of them.
 */
function indexLibraryImports(
  parsedFiles: readonly ParsedFile[],
  isExternalModuleSpecifier: (specifier: string) => boolean,
): ReadonlyMap<string, ReadonlyMap<string, boolean>> {
  const byFile = new Map<string, Map<string, boolean>>();
  for (const parsed of parsedFiles) {
    let byName: Map<string, boolean> | undefined;
    for (const imp of parsed.parsedImports) {
      // Wildcard, side-effect and resolved dynamic imports bind no local name.
      if (!('localName' in imp)) continue;
      const library = imp.kind !== 'dynamic-unresolved' && isExternalModuleSpecifier(imp.targetRaw);
      byName ??= new Map();
      byName.set(imp.localName, (byName.get(imp.localName) ?? true) && library);
    }
    if (byName !== undefined) byFile.set(parsed.filePath, byName);
  }
  return byFile;
}

/** Every simple name the program declares, from the qualified-name index. */
function indexDeclaredNames(
  scopes: ScopeResolutionIndexes,
  graph?: KnowledgeGraph,
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const qualifiedName of scopes.qualifiedNames.byQualifiedName.keys()) {
    names.add(
      qualifiedName.slice(
        Math.max(qualifiedName.lastIndexOf('.'), qualifiedName.lastIndexOf(':')) + 1,
      ),
    );
  }
  // Scope indexes cover one language only. Interoperating files can declare
  // the program member that a library-rooted receiver eventually reaches.
  graph?.forEachNode((node) => {
    if (LINKABLE_LABELS.has(node.label)) names.add(node.properties.name);
  });
  return names;
}

/**
 * Does this declared type spelling name a LIBRARY type the program does not
 * declare? Asked of the head only — `Dictionary<string, User>` is a
 * `Dictionary`, whatever its arguments — and only after the language's own
 * decoration stripper, so `List<Post>?` and `*Build` are read by their types.
 */
function namesLibraryType(
  spelling: string,
  declaredAtScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  evidence: ReceiverOriginEvidence,
): boolean {
  const strip = evidence.stripTypePreservingDecoration;
  const head = stripTemplateArguments(strip?.(spelling) ?? spelling).trim();
  if (!isBareTypeName(head)) return false;
  if (evidence.isBuiltInName?.(head) !== true && evidence.externalReceiverNames?.has(head) !== true)
    return false;
  // The program's own type by that name wins, wherever it is declared.
  if (scopes.qualifiedNames.has(head)) return false;
  return resolveClassBindingForName(declaredAtScope, head, scopes, strip) === undefined;
}

/**
 * How the program binds a receiver's base name at the site — the question
 * base-name evidence must answer first, because a name the program binds is
 * the program's own however familiar it looks.
 *
 * - `unbound` — nothing on the scope chain claims the name: a global.
 * - `library-import` — claimed only by imports that resolved to no file in the
 *   program and that name a library module (`import os`,
 *   `const std = @import("std")`).
 * - `unresolved-import` — claimed only by imports that resolved to no file, at
 *   least one from a module the language does not reserve. Not evidence: an
 *   unresolved third-party package and an in-program module the resolver
 *   missed look the same here.
 * - `bound` — anything else: a parameter, a local, a resolved import.
 *
 * Exported for the reader-parity tests, which compare grouped and per-file
 * import storage.
 */
export function baseRooting(
  inScope: ScopeId,
  base: string,
  scopes: ScopeResolutionIndexes,
  evidence: ReceiverOriginEvidence,
): 'unbound' | 'library-import' | 'unresolved-import' | 'bound' {
  const claim = lookupNameClaim(inScope, base, scopes);
  if (claim.status === 'absent') return 'unbound';
  const owner = claim.scope;
  if (owner === undefined || claim.bindings.length > 0) return 'bound';
  const edges = claim.imports;
  if (edges.length === 0 || edges.some((edge) => importEdgeNamesFiles(edge))) return 'bound';
  return evidence.importsLibraryModule?.(owner.filePath, base) === true
    ? 'library-import'
    : 'unresolved-import';
}

/** The files a module scope imports as a namespace under `name`, in
 * statement order, each once. */
export function namespaceImportTargets(
  moduleScope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
): readonly string[] {
  // A module import can name hundreds of files: dedupe through a set, not by
  // scanning the list, while keeping first-seen order.
  const out: string[] = [];
  const seen = new Set<string>();
  for (const edge of scopes.imports.statementsAt(moduleScope) ?? []) {
    if (edge.kind !== 'namespace' || edge.localName !== name) continue;
    for (const targetFile of importEdgeFiles(edge, scopes.imports)) {
      if (seen.has(targetFile)) continue;
      seen.add(targetFile);
      out.push(targetFile);
    }
  }
  return out;
}

/** An assigned selector reads its qualifier as a value at the assignment. */
function namespaceFilesForBinding(
  binding: TypeRef,
  qualifier: string,
  namespaceTargets: ReadonlyMap<string, readonly string[]>,
  scopes: ScopeResolutionIndexes,
  skipEnclosingClasses?: boolean,
): readonly string[] | undefined {
  const files = namespaceTargets.get(qualifier);
  if (files === undefined || typeRefLookupPurpose(binding) !== 'value') return files;
  return isNamespaceNameShadowed(
    qualifier,
    binding.declaredAtScope,
    scopes,
    skipEnclosingClasses,
    binding.lookupPosition,
  )
    ? undefined
    : files;
}

/**
 * Is this dropped receiver rooted inside the analyzed program?
 *
 * Asks of the receiver's BASE — the leftmost name the chain hangs off — what
 * this index can DEMONSTRATE. Three answers, and the asymmetry between them is
 * the whole point:
 *
 * - `in-program` — the base's declared type resolves here, or the base itself is
 *   a class, a qualified name, or a value this program declares. A real edge was
 *   lost; the hedge must fire.
 * - `external` — POSITIVE evidence that the target is outside. Four kinds, each
 *   supplied by the language provider and each void wherever the program binds
 *   the name itself:
 *   - the base is a name the language owns and the program binds nothing by
 *     (`console.log`, `document.body.appendChild`, `System.out.println`);
 *   - the base is bound only by an unresolved import of a library module
 *     (`os.environ.setdefault`, `std.sort.pdq`);
 *   - the base's bare declared type is a built-in (`String raw` ⇒ `raw.trim()`);
 *   - every step of the receiver chain is typed by a program declaration and the
 *     last one is declared as a library type (`this.data.Keys` with
 *     `Dictionary<string, User> data`) — provided the program declares no member
 *     by the dropped name, which in a language with extension members could be
 *     the real target.
 *   These reach code no index contains, so there is no node an edge could have
 *   pointed at and nothing was lost.
 * - `unknown` — everything else. An absence of evidence is NOT evidence of
 *   externality: an unannotated parameter (`function f(svc) { svc.a().b(); }`)
 *   is recorded nowhere in the scope model at all, and calling that "external"
 *   published `epistemic: 'exact'` over a genuinely missing in-program caller —
 *   strictly worse than hedging, because it is a confident wrong answer rather
 *   than an admitted gap. `unknown` counts WITH `in-program` in
 *   `summarizeUnresolvedReceivers`, which is the safe direction.
 *
 * Uses the AST-derived chain base when one was minted, and falls back to the
 * head of the receiver text otherwise — never a regex over the source line.
 *
 * Exported for the unit tests that pin the three-way split; the pass is its only
 * production caller.
 */
export function classifyReceiverOrigin(
  decoded: DecodedReceiverChain | undefined,
  inScope: string,
  receiverName: string,
  memberName: string,
  scopes: ScopeResolutionIndexes,
  evidence: ReceiverOriginEvidence = {},
  indexOperandPosition?: TypeRef['lookupPosition'],
): ReceiverOrigin {
  // The chain's base is authoritative. Without one, take the head of the
  // receiver text up to the first member/call punctuation.
  const base = decoded?.baseReceiverName ?? /^[A-Za-z_$][\w$]*/.exec(receiverName)?.[0];
  if (base === undefined || base.length === 0) return 'unknown';
  const strip = evidence.stripTypePreservingDecoration;
  const isBuiltIn = evidence.isBuiltInName;

  // A chain the program typed all the way to a library type: every hop was a
  // declaration the program wrote, and the last names a type it does not have.
  // Asked first because the base of such a chain is usually in-program (`this`).
  // The verdict says the member lives on a LIBRARY type, and a program member of
  // the same name may have been added to that type (an extension method, a
  // trait impl), so it holds only when the program declares no such name.
  if (
    decoded !== undefined &&
    decoded.steps.length > 0 &&
    evidence.foldChainPosition !== undefined
  ) {
    const position = evidence.foldChainPosition(decoded, inScope, indexOperandPosition);
    if (
      position !== undefined &&
      position.def === undefined &&
      position.declaredType !== undefined &&
      position.declaredAtScope !== undefined &&
      namesLibraryType(position.declaredType, position.declaredAtScope, scopes, evidence) &&
      evidence.programDeclaresName?.(memberName) === false
    ) {
      return 'external';
    }
  }

  // The base's declared TYPE, when it has one, is the strongest signal about
  // where the member lives: `inputs.stream()` has an in-program base bound to
  // `List<String>`, whose `stream` is in the JDK.
  const binding = findReceiverTypeBinding(inScope, base, scopes);
  if (binding !== undefined) {
    // `resolveClassBindingForName`, not a bare lookup: it also strips template
    // arguments, so an in-program generic base (`Box<String> b; b.open()`)
    // resolves instead of being mislabelled and dropped from the hedge.
    if (
      resolveClassBindingForName(binding.declaredAtScope, binding.rawName, scopes, strip, {
        qualifiedTypeSpellings: evidence.qualifiedTypeSpellings,
      }) !== undefined
    ) {
      return 'in-program';
    }
    // The declared type is not one this index contains. That is only proof of
    // externality when the language itself names it — otherwise the type merely
    // failed to resolve (an alias, an inferred callable, a generic parameter),
    // and we fall through to ask what the index knows about the base itself.
    if (isBareTypeName(binding.rawName) && isBuiltIn?.(binding.rawName) === true) {
      return 'external';
    }
  }
  // Anything else this index knows by that name (namespace, module, free fn).
  // O(1), so it goes ahead of the scope-chain walks below: all three checks are
  // arms of the same `in-program` disjunction and none has a side effect, so
  // answering from the index first is free and changes no verdict.
  if (scopes.qualifiedNames.has(base)) return 'in-program';
  // A type the program declares, used as a static receiver.
  if (findClassBindingInScope(inScope, base, scopes, strip) !== undefined) return 'in-program';
  // A VALUE the program declares — an object-literal service, a local whose
  // initializer we could not type (`const loc = makeIt(); loc.getUser().save()`),
  // a field. The type channel had nothing usable to say about these, but the
  // program demonstrably declares the name, so the lost edge is in-program and
  // failing to type it is a resolver defect. This is the channel Case 5 already
  // dispatches on; consulting it here keeps the diagnostic honest about the
  // same population.
  if (findValueBindingInScope(inScope, base, scopes) !== undefined) return 'in-program';

  // Everything below is evidence about the base's NAME, which says nothing once
  // the program has bound that name itself: a parameter declared `document: Doc`
  // or left untyped is the program's `document`, not the host's.
  if (binding !== undefined) return 'unknown';
  const rooting = baseRooting(inScope, base, scopes, evidence);
  if (rooting === 'library-import')
    return evidence.programDeclaresName?.(memberName) === false ? 'external' : 'unknown';
  // An import the resolver could not follow is the program naming SOMETHING —
  // possibly a module of its own — so a familiar spelling proves nothing there.
  if (rooting !== 'unbound') return 'unknown';
  if (isBuiltIn?.(base) === true || evidence.externalReceiverNames?.has(base) === true) {
    return evidence.programDeclaresName?.(memberName) === false ? 'external' : 'unknown';
  }
  return 'unknown';
}

/**
 * Upper bound on how many implementors ONE interface member may fan out to at a
 * single call site (#2829).
 *
 * Mirrors `MAX_PROPERTY_DISPATCH_FANOUT` in `property-dispatch.ts`, deliberately
 * including its reporting half: a bare cap would silently discard valid dispatch
 * targets, which is the same false-safe silence #2813 was filed about. The
 * default matches that sibling's 32 — the fan-out is a per-call-site product, so
 * an interface with hundreds of implementors (mock proliferation is the usual
 * cause) multiplies the graph without adding information a reader can act on.
 *
 * Override with `GITNEXUS_MAX_INTERFACE_DISPATCH_FANOUT` for a repo with
 * legitimately high implementor counts.
 */
export const MAX_INTERFACE_DISPATCH_FANOUT = (() => {
  const env = Number(process.env.GITNEXUS_MAX_INTERFACE_DISPATCH_FANOUT);
  return Number.isInteger(env) && env >= 1 ? env : 32;
})();

/** Bound on the sample of over-cap interface members kept for the warning. */
const MAX_REPORTED_SKIPPED_INTERFACES = 20;

/**
 * Keep every proven subtype target while making omitted coverage explicit.
 * `recordUnresolved` intentionally depends on candidate coverage, not edge
 * emission: collapse-mode dedup can make every `tryEmitEdge` return false even
 * though the site is already known and complete.
 */
export function prepareSubtypeDispatchCoverage<T extends { readonly nodeId: string }>(
  targets: readonly T[],
  missingCandidateIds: Iterable<string>,
  maxTargets: number,
): {
  readonly targets: readonly T[];
  readonly droppedTargets: readonly T[];
  readonly missingCandidateIds: readonly string[];
  readonly partialCoverage: boolean;
  readonly recordUnresolved: boolean;
} {
  const keptTargets = targets.slice(0, maxTargets);
  const droppedTargets = targets.slice(maxTargets);
  const missing = new Set(missingCandidateIds);
  for (const target of droppedTargets) missing.add(target.nodeId);
  const partialCoverage = missing.size > 0;
  return {
    targets: keptTargets,
    droppedTargets,
    missingCandidateIds: [...missing],
    partialCoverage,
    recordUnresolved: partialCoverage || targets.length === 0,
  };
}

/** What `emitReceiverBoundCalls` reports back to the orchestrator. */
export interface ReceiverBoundResult {
  /** CALLS/ACCESSES edges emitted by this pass. */
  readonly emitted: number;
  /** Dispatch targets DROPPED because a member exceeded the fan-out cap. */
  readonly dispatchFanoutSkipped: number;
  /** Bounded sample naming which interface members lost targets. */
  readonly dispatchFanoutSkippedNames: readonly string[];
}

export function emitReceiverBoundCalls(
  graph: KnowledgeGraph,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  handledSites: Set<string>,
  provider: ReceiverBoundProviderSubset,
  index: WorkspaceResolutionIndex,
  model: SemanticModel,
  options: ReceiverBoundOptions = {},
): ReceiverBoundResult {
  const run = () =>
    emitReceiverBoundCallsInPass(
      graph,
      scopes,
      parsedFiles,
      nodeLookup,
      handledSites,
      provider,
      index,
      model,
      options,
    );
  // Either callback may change lookup indexes between receiver sites.
  return options.onSelectedCall === undefined && canCacheLookupsWith(options.recordSourceBinding)
    ? withCachedNameLookups(scopes, run)
    : run();
}

interface ReceiverBoundOptions {
  /** Value definitions excluded from published ACCESSES edges by the graph bridge. */
  readonly functionLocalValueDefIds?: ReadonlySet<string>;
  /** Only these files have call sites to revisit. Declarations from all files remain visible. */
  readonly siteFiles?: readonly ParsedFile[];
  /** Stable pass identity for provider indexes shared with return propagation. */
  readonly allFilePaths?: ReadonlySet<string>;
  readonly recordResolutionOutcome?: ResolutionOutcomeRecorder;
  readonly recordSourceBinding?: SourceBindingRecorder;
  /** Compile-time primaries, separate from runtime fanout in calleeIdSink. */
  readonly selectedCalls?: Map<string, SymbolDefinition | null>;
  /** Full call ranges to exclude from property dispatch, including replay. */
  readonly resolvedCallSites?: Set<string>;
  /** Apply only assignments fed by this newly selected compile-time primary. */
  readonly onSelectedCall?: (key: string, definition: SymbolDefinition | null) => void;
  /** A rejected call can still establish the type of a declared argument. */
  readonly onInferredArgument?: (key: string, name: string, type: TypeRef) => void;
  /** Full source identity to the legacy handled-site key, finalized after replay. */
  readonly pendingCallReceivers?: Map<string, string>;
  readonly callResultProducers?: ReadonlyMap<string, CallResultAssignmentSite>;
  /** Resolved-callee-id capture sink (#2227 U2). Threaded in under `--pdg`
   *  OR for callable-flow's direct-target index (#2437, position-filtered);
   *  `undefined` ⇒ zero overhead, byte-identity (R4). Per-file capture
   *  contexts are built from this + `parsed.filePath` in the loop. */
  readonly calleeIdSink?: CalleeIdSink;
  /** `LanguageProvider.isBuiltInName`. Passed through the options bag rather
   *  than widened into `ReceiverBoundProviderSubset`, mirroring how
   *  `emitFreeCallFallback` receives the same hook — the subset exists to keep
   *  test providers small, and this pass reads nothing else off the language
   *  provider. Consumed ONLY by `classifyReceiverOrigin`, so leaving it unset
   *  degrades a drop's label to `unknown` (the safe direction) and changes no
   *  edge. */
  readonly isBuiltInName?: (name: string) => boolean;
  /** `LanguageProvider.externalReceiverNames`. Classifies receiver origins
   *  and prevents fallback by member name on unbound host globals. */
  readonly externalReceiverNames?: ReadonlySet<string>;
  /** `LanguageProvider.isExternalModuleSpecifier`. Same contract again. */
  readonly isExternalModuleSpecifier?: (specifier: string) => boolean;
  /** The provider's opaque workspace config, for its visibility rule when an
   *  index step checks whether the program declares a container's type (#4461). */
  readonly resolutionConfig?: unknown;
  /** The generic arguments each heritage clause instantiated its base with,
   *  from the passes that emitted those heritage edges — the inheritance
   *  pre-pass, and the language resolvers that emit their own (Rust `impl T
   *  for S`, Dart `implements` / `with`) (#2912). Read
   *  ONLY by the interface-dispatch fan-out, to refuse an implementor of an
   *  incompatible instantiation. Absent ⇒ every heritage instantiation reads
   *  as unknown ⇒ the pre-#2912 fan-out, unchanged. */
  readonly heritageTypeArguments?: HeritageTypeArguments;
  /** Classes whose written inheritance includes a base the graph could not
   * prove. A later inherited member cannot be selected across that gap. */
  readonly unresolvedInheritanceByClass?: ReadonlySet<string>;
}

function isReceiverSite(site: ReferenceSite): site is ReferenceSite & {
  readonly kind: 'call' | 'read' | 'write';
  readonly explicitReceiver: NonNullable<ReferenceSite['explicitReceiver']>;
} {
  return (
    site.explicitReceiver !== undefined &&
    (site.kind === 'call' || site.kind === 'read' || site.kind === 'write')
  );
}

/** An assignment cannot replace the value read by its own initializer.
 * A callback parameter, however, belongs to a scope inside the call and
 * depends on that call's selection throughout the callback body. */
function callBindingVisibleAt(
  assignment: CallResultAssignmentSite,
  owner: Scope,
  use: Range,
): boolean {
  const call = assignment.callSite;
  // An unresolved producer can hold back only reads of its own binding.
  // A later declaration of the same name has an independent receiver.
  const takeovers = owner.typeBindingTakeovers?.get(assignment.lhs);
  if (takeovers) {
    const active = typeBindingTakeoverAt(owner, assignment.lhs, use);
    const slots = declarationSlotsAt(takeovers, call);
    if (slots ? !slots.some((i) => takeovers[i] === active) : active !== undefined) return false;
  }
  if (
    call.endLine < use.startLine ||
    (call.endLine === use.startLine && call.endCol <= use.startCol)
  )
    return true;
  if (assignment.element === undefined) return false;
  const scope = owner.range;
  return (
    (call.startLine < scope.startLine ||
      (call.startLine === scope.startLine && call.startCol <= scope.startCol)) &&
    (scope.endLine < call.endLine ||
      (scope.endLine === call.endLine && scope.endCol <= call.endCol))
  );
}

function reportsUnboundReceiver(
  provider: ReceiverBoundProviderSubset,
  receiverName: string,
  site: ReferenceSite,
): boolean | undefined {
  return (
    provider.reportedUnboundReceiverNames?.has(receiverName) ||
    (site.kind === 'call' && provider.reportUnboundReceiverCalls)
  );
}

/** A dot in a type argument qualifies that argument, not the receiver's outer type. */
export function receiverQualifier(
  raw: string | undefined,
  unionOwner: SymbolDefinition | undefined,
): string | undefined {
  if (unionOwner || !raw?.includes('.')) return undefined;
  const segments = splitTopLevelDots(raw);
  return segments.length > 1 ? segments[0] : undefined;
}

// A copied receiver can share its original object's member declarations.
// Confirm the provider's origin where the copy was made, before any shadowing.
function valueReceiverOwner(
  value: SymbolDefinition,
  binding: TypeRef | undefined,
  scopes: ScopeResolutionIndexes,
) {
  const origin = value.propertyOwnerOrigin;
  if (!origin || binding?.source !== 'assignment-inferred' || binding.lookupPurpose !== 'value')
    return value;
  // A registration can span independent execution scopes. Only a local
  // copy witnesses the same declaration when selecting an object member.
  let local = false;
  const owner = findValueBindingInScope(
    binding.declaredAtScope,
    binding.rawName,
    scopes,
    (claim) => {
      local = claim.scope?.id === binding.declaredAtScope;
    },
  );
  if (
    local &&
    owner?.freshObject &&
    owner.filePath === value.filePath &&
    owner.nameRange &&
    rangesEqual(owner.nameRange, origin)
  )
    return owner;
  return value;
}

function emitReceiverBoundCallsInPass(
  graph: KnowledgeGraph,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  handledSites: Set<string>,
  provider: ReceiverBoundProviderSubset,
  index: WorkspaceResolutionIndex,
  model: SemanticModel,
  options: ReceiverBoundOptions,
): ReceiverBoundResult {
  // Files without receiver sites still supply classes, inherited members and
  // namespace targets to the workspace indexes when any receiver needs them.
  const siteFiles = options.siteFiles ?? parsedFiles;
  const firstFile = siteFiles.findIndex((file) => file.referenceSites.some(isReceiverSite));
  if (firstFile === -1) {
    return { emitted: 0, dispatchFanoutSkipped: 0, dispatchFanoutSkippedNames: [] };
  }
  let emitted = 0;
  let dispatchFanoutSkipped = 0;
  const dispatchFanoutSkippedNames: string[] = [];
  // Per-pass dedup so the multiple cases don't double-emit if two of
  // them resolve the same site to the same target. NEVER pre-seed
  // from the reference index — see Contract Invariant I5.
  const seen = new Set<string>();
  const outcomeContext: CallOutcomeContext = {
    graph,
    scopes,
    nodeLookup,
    model,
  };
  const suppressProviderResult = (
    result: ReceiverMemberResolution | undefined,
    site: ReferenceSite,
    filePath: string,
  ): boolean => {
    if (result === undefined || result.kind === 'resolved') return false;
    // Clear the unavailable return before retaining any separately inferred local.
    recordCallSuppression(result, site, filePath, 'receiver-bound-calls', outcomeContext, options);
    if (result.kind === 'inapplicable' && result.inferredArgument) {
      const { name, type } = result.inferredArgument;
      options.onInferredArgument?.(selectedCallKey(filePath, site.atRange), name, type);
    }
    handledSites.add(`${filePath}:${site.atRange.startLine}:${site.atRange.startCol}`);
    return true;
  };
  const suppressSelectedInvocation = (
    filePath: string,
    site: ReferenceSite,
    definition: SymbolDefinition,
  ): boolean =>
    suppressDeletedCallTarget(
      options.recordResolutionOutcome,
      filePath,
      site,
      definition,
      options.recordSourceBinding,
    ) ||
    suppressProviderResult(
      selectedInvocationRejection(provider.invocationRejection, definition, site, filePath, scopes),
      site,
      filePath,
    );
  // Active only while a source site is being resolved; nested class/chain
  // lookups report a name guess at the actual decision that made it.
  let onNameFallback: (() => void) | undefined;
  const fieldFallback = provider.fieldFallbackOnMethodLookup ?? true;
  const collapse = provider.collapseMemberCallsByCallerTarget === true;
  const hoistTypeBindingsToModule = provider.hoistTypeBindingsToModule === true;
  // Namespace-member lookup for Case 1 / Case 3: local exports only, unless
  // the provider publishes imported names too (hub modules — see
  // `ScopeResolver.namespaceExportsIncludeImportedNames`).
  //
  // A language that states which module members a qualifier can reach
  // (`ScopeResolver.isNamespaceMemberVisible`) has the rest filtered here, so
  // Case 1, the chain walk and Case 3 all see one answer.
  const memberVisibleToQualifier = provider.isNamespaceMemberVisible;
  const namespaceMemberVisible =
    memberVisibleToQualifier === undefined
      ? undefined
      : (member: SymbolDefinition): boolean => memberVisibleToQualifier({ member });
  const lookupNamespaceMember = (targetFile: string, name: string): SymbolDefinition | undefined =>
    provider.namespaceExportsIncludeImportedNames === true
      ? findExportedDefIncludingImportedNames(
          targetFile,
          name,
          index,
          scopes,
          namespaceMemberVisible,
        )
      : findExportedDef(targetFile, name, index, namespaceMemberVisible);
  // A class-like member `name` unique across `files`, or nothing — two
  // same-named classes behind one handle would mint a confident wrong edge.
  const uniqueClassAcross = (
    files: readonly string[],
    name: string,
  ): SymbolDefinition | undefined => {
    let picked: SymbolDefinition | undefined;
    for (const file of files) {
      const def = lookupNamespaceMember(file, name);
      if (def === undefined || !isClassLike(def.type)) continue;
      if (picked !== undefined && picked.nodeId !== def.nodeId) return undefined;
      picked = def;
    }
    return picked;
  };

  // #3498: whether a receiver's binding is a namespace function call
  // (`x = ns.f()`): `f` is in the program, so the result type it failed to
  // provide is a loss, not completeness.
  const bindsNamespaceCallable = (
    typeRef: TypeRef,
    namespaceTargets: ReadonlyMap<string, readonly string[]>,
  ): boolean => {
    const [, head, member] = TWO_PART_RECEIVER_RE.exec(typeRef.rawName) ?? [];
    if (head === undefined || member === undefined) return false;
    return (namespaceTargets.get(head) ?? []).some((file) => {
      const def = lookupNamespaceMember(file, member);
      return def !== undefined && CALLABLE_TYPES.has(def.type);
    });
  };
  const resolveProviderQualifiedCallee = bindQualifiedCalleeResolver(
    provider.resolveQualifiedCallee,
    scopes,
    index,
    parsedFiles,
    options.allFilePaths,
  );
  const bindsQualifiedCallable = (typeRef: TypeRef): boolean => {
    const definition = resolveProviderQualifiedCallee?.(
      typeRef.rawName,
      typeRef.declaredAtScope,
      typeRef.lookupPosition,
    );
    return definition !== undefined && CALLABLE_TYPES.has(definition.type);
  };
  // A class-like def NESTED in `owner` (`A.Item` inside `A`): its qualified
  // name is the owner's plus the segment — the identity the structure phase
  // and `populateClassOwnedMembers` agree on — so the qualified-name index
  // answers directly; same file as the owner, unique or nothing. Only the
  // chain walk reads this: `findOwnedMember` knows methods and fields, and a
  // nested type is neither.
  const findNestedClass = (owner: SymbolDefinition, name: string): SymbolDefinition | undefined => {
    if (owner.qualifiedName === undefined || owner.qualifiedName.length === 0) return undefined;
    let picked: SymbolDefinition | undefined;
    for (const id of scopes.qualifiedNames.get(`${owner.qualifiedName}.${name}`)) {
      const def = scopes.defs.get(id);
      if (def === undefined || !isClassLike(def.type) || def.filePath !== owner.filePath) continue;
      if (picked !== undefined && picked.nodeId !== def.nodeId) return undefined;
      picked = def;
    }
    return picked;
  };
  // Namespace CHAIN walk (`ScopeResolver.resolveNamespaceChains`): resolve
  // every segment of a qualified prefix from its verified namespace root —
  // or, failing a namespace, from a class binding in scope (`Outer.Inner`).
  // The cursor is either "these module files" or "this class"; a hop from a
  // module is a class-like member of it (→ class) or a namespace-import edge
  // its module scope binds under the segment — a republished module,
  // `pub const sub = @import("sub.zig");` (→ files); a hop from a class is a
  // nested class-like. Anything ambiguous resolves nothing.
  const walkChains = provider.resolveNamespaceChains === true || scopes.moduleExports !== undefined;
  const namespaceImportTargetsOf = (file: string, name: string): readonly string[] => {
    if (scopes.moduleExports !== undefined) {
      const exported = scopes.moduleExports.get(file, name);
      const namespaceTarget = exported?.typeOnly ? undefined : exported?.namespaceTargetFile;
      return namespaceTarget === undefined ? [] : [namespaceTarget];
    }
    const moduleScope = index.moduleScopeByFile.get(file);
    return moduleScope === undefined ? [] : namespaceImportTargets(moduleScope.id, name, scopes);
  };
  type ChainCursor =
    | { readonly files: readonly string[] }
    | { readonly classDef: SymbolDefinition };
  const resolveNamespaceChain = (
    prefix: string,
    inScope: ScopeId,
    namespaceTargets: ReadonlyMap<string, readonly string[]>,
    position?: TypeRef['lookupPosition'],
  ): ChainCursor | undefined => {
    const segments = splitTopLevelDots(prefix);
    if (segments.length === 0) return undefined;
    let cursor: ChainCursor | undefined;
    let rest: readonly string[] = [];
    // The LONGEST namespace key wins: a provider may bind dotted handles
    // (`namespaceReceiverPaths`) and an inline `@import("x.zig")` handle
    // carries a dot of its own inside the quotes.
    for (let k = segments.length; k >= 1; k--) {
      const key = segments.slice(0, k).join('.');
      const files = namespaceTargets.get(key);
      if (files === undefined) continue;
      if (
        isNamespaceNameShadowed(
          key,
          inScope,
          scopes,
          provider.namespaceSkipsEnclosingClasses,
          position,
        )
      )
        return undefined;
      cursor = {
        files:
          segments[k] === undefined
            ? files
            : files.filter((file) =>
                namespaceImportAllowsMember(inScope, key, segments[k]!, scopes, position, file),
              ),
      };
      rest = segments.slice(k);
      break;
    }
    if (cursor === undefined) {
      if (provider.resolveNamespaceChains !== true) return undefined;
      const head = findClassBindingInScope(inScope, segments[0]!, scopes, undefined, {
        onNameFallback,
      });
      if (head === undefined || !isClassLike(head.type)) return undefined;
      cursor = { classDef: head };
      rest = segments.slice(1);
    }
    for (const segment of rest) {
      if (segment.includes('(') || segment.includes('[')) return undefined;
      if ('files' in cursor) {
        const asClass = uniqueClassAcross(cursor.files, segment);
        const asModule: string[] = [];
        for (const file of cursor.files) {
          for (const target of namespaceImportTargetsOf(file, segment)) {
            if (!asModule.includes(target)) asModule.push(target);
          }
        }
        if (asClass !== undefined && asModule.length > 0) return undefined; // both — refuse
        if (asClass !== undefined) cursor = { classDef: asClass };
        else if (asModule.length > 0) cursor = { files: asModule };
        else return undefined;
      } else {
        const nested = findNestedClass(cursor.classDef, segment);
        if (nested === undefined) return undefined;
        cursor = { classDef: nested };
      }
    }
    return cursor;
  };
  // `ns.Type` as a receiver, where `ns` is a verified namespace of the current
  // file and `Type` a class-like member of it — or, with the chain walk, any
  // `a.b.c.Type` whose prefix resolves. Unique or nothing.
  const resolveNamespaceQualifiedClass = (
    receiverName: string,
    inScope: ScopeId,
    namespaceTargets: ReadonlyMap<string, readonly string[]>,
    position?: TypeRef['lookupPosition'],
  ): SymbolDefinition | undefined => {
    const dot = walkChains ? lastTopLevelDot(receiverName) : receiverName.lastIndexOf('.');
    if (dot <= 0 || dot === receiverName.length - 1) return undefined;
    const head = receiverName.slice(0, dot);
    const tail = receiverName.slice(dot + 1);
    if (tail.includes('(') || tail.includes('[')) return undefined;
    if (walkChains) {
      const cursor = resolveNamespaceChain(head, inScope, namespaceTargets, position);
      if (cursor === undefined) return undefined;
      return 'classDef' in cursor
        ? findNestedClass(cursor.classDef, tail)
        : uniqueClassAcross(cursor.files, tail);
    }
    const files = namespaceTargets.get(head);
    if (
      files === undefined ||
      isNamespaceNameShadowed(
        head,
        inScope,
        scopes,
        provider.namespaceSkipsEnclosingClasses,
        position,
      )
    )
      return undefined;
    return uniqueClassAcross(
      files.filter((file) =>
        namespaceImportAllowsMember(inScope, head, tail, scopes, position, file),
      ),
      tail,
    );
  };
  // A qualified callee as the free-call head of a compound receiver
  // (`rp::make().m()`, or `x` bound to `rp::make`): the definition the
  // qualified CALL resolves to, so its declared return type can type the
  // receiver. Asked without call-site arity, so an ambiguous answer is none.
  const splitQualifiedCallee = provider.splitQualifiedCallee;
  const resolveQualifiedReceiverMember = provider.resolveQualifiedReceiverMember;
  const resolveQualifiedCallee =
    resolveProviderQualifiedCallee ??
    (splitQualifiedCallee === undefined || resolveQualifiedReceiverMember === undefined
      ? undefined
      : (
          callee: string,
          inScope: ScopeId,
          position?: TypeRef['lookupPosition'],
        ): SymbolDefinition | undefined => {
          const parts = splitQualifiedCallee(callee, inScope, scopes, position);
          if (parts === undefined) return undefined;
          const def = resolveQualifiedReceiverMember(
            parts.receiver,
            parts.member,
            inScope,
            scopes,
            parsedFiles,
          );
          return def === 'ambiguous' ? undefined : def;
        });
  const stableTypeBindings =
    options.onSelectedCall === undefined && options.recordSourceBinding === undefined;
  // Case 4 reads each simple binding at its declaration position. Its lookup
  // omits the compound fold's decoration stripper, so it has its own answers.
  const simpleTypeOwners = stableTypeBindings
    ? new WeakMap<TypeRef, SymbolDefinition | null>()
    : undefined;
  const unionOwnerAt = (
    ref:
      | Pick<
          TypeRef,
          'rawName' | 'declaredSpelling' | 'declaredAtScope' | 'lookupPosition' | 'lookupPurpose'
        >
      | undefined,
    callerFile: string,
    site: ReferenceSite,
    memberName: string,
  ): SymbolDefinition | undefined => {
    if (!ref || site.kind !== 'call' || provider.unionMembersOf === undefined) return undefined;
    const { declaredAtScope, lookupPosition: position, lookupPurpose: purpose = 'type' } = ref;
    const union = provider.unionMembersOf(ref.declaredSpelling ?? ref.rawName, {
      declaredAtScope,
      position,
      classOfArm: (arm) =>
        resolveClassBindingForName(declaredAtScope, arm, scopes, undefined, {
          position,
          purpose,
          onNameFallback,
          qualifiedTypeSpellings: provider.resolveQualifiedTypeSpellings === true,
        }),
      callerFile,
      site,
      scopes,
      parsedFiles,
      incompleteBases: options.unresolvedInheritanceByClass,
    });
    if (union === undefined) return undefined;
    return sharedMemberOwnerOfUnion(
      union,
      (ownerId) => pickFirstNonStaticOnly(ownerId, memberName, site, model, provider),
      scopes,
      options.unresolvedInheritanceByClass,
    );
  };
  const unionReceiverSharingMember = (
    callerFile: string,
    site: ReferenceSite,
    memberName: string,
    foldOptions: NonNullable<Parameters<typeof foldReceiverChainPosition>[4]>,
  ): { def: SymbolDefinition; declaredSpelling: undefined } | undefined => {
    if (site.kind !== 'call' || provider.unionMembersOf === undefined) return undefined;
    const chain = decodeReceiverChain(site.receiverChain);
    if (chain === undefined) return undefined;
    const position = foldReceiverChainPosition(chain, site.inScope, scopes, index, foldOptions);
    if (position?.declaredType === undefined || position.declaredAtScope === undefined) {
      return undefined;
    }
    const def = unionOwnerAt(
      {
        rawName: position.declaredType,
        declaredAtScope: position.declaredAtScope,
        lookupPosition: position.lookupPosition,
      },
      callerFile,
      site,
      memberName,
    );
    return def === undefined ? undefined : { def, declaredSpelling: undefined };
  };
  const classBindingOfSimpleType = (
    ref: TypeRef,
    spelling: string,
    lookup: ClassBindingLookup,
  ): SymbolDefinition | undefined => {
    const cached = simpleTypeOwners?.get(ref);
    if (cached !== undefined) return cached ?? undefined;
    const owner = resolveClassBindingForName(
      ref.declaredAtScope,
      spelling,
      scopes,
      undefined,
      lookup,
    );
    simpleTypeOwners?.set(ref, owner ?? null);
    return owner;
  };
  // An index step takes a workspace-wide unique-name match for a container's
  // type as the program's own type only when the language's visibility rule
  // says the indexing file can see it (#4461). A module import can expose a
  // container declaration without introducing an individual name binding.
  const isGlobalNameFallbackPlausible = provider.isGlobalNameFallbackPlausible;
  const parsedFileByPath =
    provider.indexedTypeName === undefined || isGlobalNameFallbackPlausible === undefined
      ? undefined
      : new Map(parsedFiles.map((file) => [file.filePath, file]));
  const indexedTypeVisible =
    parsedFileByPath === undefined || isGlobalNameFallbackPlausible === undefined
      ? undefined
      : (fromScope: ScopeId, candidate: SymbolDefinition, spelling: string): boolean => {
          const callerParsed = parsedFileByPath.get(
            scopes.scopeTree.getScope(fromScope)?.filePath ?? '',
          );
          if (callerParsed === undefined) return false;
          const separator = spelling.lastIndexOf('.');
          return isGlobalNameFallbackPlausible({
            scopes,
            callerParsed,
            candidate,
            resolutionConfig: options.resolutionConfig,
            parsedFileOf: (filePath) => parsedFileByPath.get(filePath),
            site: {
              name: spelling.slice(separator + 1),
              inScope: fromScope,
              ...(separator < 0 ? {} : { rawQualifiedName: spelling }),
            },
          });
        };
  const resolveReceiverMember = provider.resolveReceiverMember;
  const receiverBindingIsStatic = (binding: TypeRef): boolean | undefined => {
    const id = resolveCallerGraphId(binding.declaredAtScope, scopes, nodeLookup);
    return id === undefined ? undefined : graph.getNode(id)?.properties.isStatic;
  };
  const compoundOpts = {
    receiverBindingIsInstance: (binding: TypeRef) => receiverBindingIsStatic(binding) === false,
    fieldFallback,
    declaredReceiverOwners: stableTypeBindings
      ? new WeakMap<TypeRef, SymbolDefinition | null>()
      : undefined,
    elementTypeOf: provider.elementTypeOf,
    namespaceExportsIncludeImportedNames: provider.namespaceExportsIncludeImportedNames === true,
    namespaceMemberVisible,
    namespaceSkipsEnclosingClasses: provider.namespaceSkipsEnclosingClasses,
    hoistTypeBindingsToModule,
    hoistedTypeBindingsRequireOwner: provider.hoistedTypeBindingsRequireOwner === true,
    indexedTypeName: provider.indexedTypeName,
    subscriptMemberName: provider.subscriptMemberName,
    resolveIndexedMember:
      provider.subscriptMemberName === undefined || resolveReceiverMember === undefined
        ? undefined
        : (owner: SymbolDefinition, name: string, site: ReferenceSite) =>
            resolveReceiverMember(owner, name, site, scopes, model),
    indexedTypeVisible,
    isMethodReturnUnavailable:
      provider.isMethodReturnUnavailable &&
      ((method: SymbolDefinition) =>
        provider.isMethodReturnUnavailable?.(method, scopes, model) === true),
    lookupOwnedMethods: (ownerId: string, memberName: string) =>
      model.methods.lookupAllByOwner(ownerId, memberName),
    stripReceiverCastExpressions: provider.stripReceiverCastExpressions === true,
    castsAreTypeAssertions: provider.castsAreTypeAssertions === true,
    constructionSyntax: provider.constructionSyntax,
    isTypeApplicationCall: provider.isTypeApplicationCall,
    stripTypePreservingDecoration: provider.stripTypePreservingDecoration,
    qualifiedTypeLookupSpelling: provider.qualifiedTypeLookupSpelling,
    resolveThisViaEnclosingClass: provider.resolveThisViaEnclosingClass,
    qualifiedTypeSpellings: provider.resolveQualifiedTypeSpellings === true,
    matchTemplateSpecializations: provider.matchTemplateSpecializations,
    resolveQualifiedCallee,
  };
  // Loop-invariant: every hook comes off the pass arguments, so the evidence for
  // `classifyReceiverOrigin` is built once here rather than per dropped site.
  // The fold reuses `compoundOpts`, so the classifier never types a chain that
  // resolution could not have typed.
  const receiverOriginEvidence = buildReceiverOriginEvidence({
    graph,
    parsedFiles,
    scopes,
    index,
    foldOptions: compoundOpts,
    stripTypePreservingDecoration: provider.stripTypePreservingDecoration,
    isBuiltInName: options.isBuiltInName,
    externalReceiverNames: options.externalReceiverNames,
    isExternalModuleSpecifier: options.isExternalModuleSpecifier,
    qualifiedTypeSpellings: provider.resolveQualifiedTypeSpellings === true,
  });

  // Maps class-like graph ids back to ALL scope definitions that resolved to
  // them. Same-file partial declarations share one graph id but keep distinct
  // DefIds, and `pickOverload` keys member lookup by those DefIds. Preserving
  // every part makes dispatch independent of declaration order.
  const graphIdToClassDefs = new Map<string, SymbolDefinition[]>();
  // The same correspondence read the other way, so the dispatch walk can name a
  // heritage EDGE (which is keyed by graph ids) from the two DEFS it holds.
  const classGraphIdByDefId = new Map<string, string>();
  /**
   * Does THIS language record generic type parameters (#2912)?
   *
   * `SymbolDefinition.typeParameters` is absent both for a non-generic
   * declaration and for every declaration in a language whose captures do not
   * emit `@declaration.type-parameters`, and instantiation filtering needs the
   * two told apart: in the second case a heritage argument `T` is a type
   * VARIABLE that would otherwise read as a concrete type named "T", and
   * `class Box<T> : IValidator<T>` would be pruned out of every instantiation.
   *
   * Evidence rather than a declared capability, because the evidence is exactly
   * as good and costs nothing: one run resolves one language (`phase.ts` loops
   * per language), so a single generic declaration anywhere in it proves the
   * captures record parameters. A run where none exists cannot be harmed by the
   * answer — with no generic declaration there is no type variable to mistake.
   */
  let languageCapturesTypeParameters = false;
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type)) continue;
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (graphId === undefined) continue;
      let defs = graphIdToClassDefs.get(graphId);
      if (defs === undefined) {
        defs = [];
        graphIdToClassDefs.set(graphId, defs);
      }
      defs.push(def);
      classGraphIdByDefId.set(def.nodeId, graphId);
      if (def.typeParameters !== undefined && def.typeParameters.length > 0) {
        languageCapturesTypeParameters = true;
      }
    }
  }
  // Direct subtypes of a type, keyed by the SUPERtype's def id.
  //
  // Follow both IMPLEMENTS and EXTENDS (#2829). An interface can extend
  // another interface, and a concrete class can inherit its implementation
  // through an abstract base. In both cases dispatch must walk through the
  // intermediate type to find the executable method.
  const subtypesBySupertypeDefId = new Map<string, SymbolDefinition[]>();
  const addSubtype = (superId: string, sub: SymbolDefinition): void => {
    let list = subtypesBySupertypeDefId.get(superId);
    if (list === undefined) {
      list = [];
      subtypesBySupertypeDefId.set(superId, list);
    }
    list.push(sub);
  };
  for (const relType of ['IMPLEMENTS', 'EXTENDS'] as const) {
    for (const rel of graph.iterRelationshipsByType(relType)) {
      const superDefs = graphIdToClassDefs.get(rel.targetId);
      const subDefs = graphIdToClassDefs.get(rel.sourceId);
      if (superDefs === undefined || subDefs === undefined) continue;
      for (const superDef of superDefs) {
        for (const subDef of subDefs) addSubtype(superDef.nodeId, subDef);
      }
    }
  }

  /**
   * Is this member a bodiless DECLARATION rather than an implementation?
   *
   * An interface method, and an `abstract` method on an abstract base, are
   * both declarations: dispatching to them names something with no body while
   * the executable target sits further down the hierarchy. `isAbstract` lives
   * on the graph NODE (the structure phase sets it), not on `SymbolDefinition`,
   * so this resolves the def to its node. A def that cannot be resolved is
   * treated as NOT abstract — the fail-open direction, matching how the rest of
   * this pass treats an unresolvable lookup.
   */
  const isDeclarationOnly = (def: SymbolDefinition): boolean => {
    const graphId = resolveDefGraphId(def.filePath, def, nodeLookup);
    if (graphId === undefined) return false;
    return graph.getNode(graphId)?.properties.isAbstract === true;
  };

  /**
   * Can an INSTANCE-typed receiver reach this member? A static member cannot be,
   * ever — `class C implements I { static save() {} }` does not satisfy `I`
   * (TypeScript rejects it outright as TS2420, "Property 'save' is missing"), so
   * an edge to it from an `I`-typed receiver names a target no dispatch can
   * produce. Every comparable tool draws the same line: tsserver partitions
   * static from instance results, clangd gates on `isVirtual()` (C++ forbids
   * virtual statics), jdtls filters abstract-or-static, and class-hierarchy
   * analysis expands only VIRTUAL call sites — a static call already has exactly
   * one target and needs no fan-out.
   *
   * Two sources answer this, and the order matters:
   *
   *   1. `provider.isStaticOnly` when the language declares it. It is the
   *      precise answer, because a language that needs the distinction defines
   *      it exactly — Kotlin marks only COMPANION-promoted defs, so a Kotlin
   *      `object Impl : Iface { override fun handle() }` is correctly kept: an
   *      `object` is a singleton INSTANCE and its members really are reachable
   *      through an `Iface`-typed receiver.
   *   2. Otherwise the graph node's `isStatic`. For every language that does not
   *      declare the hook, that flag comes from the member's own modifier (or,
   *      for Ruby, from `singleton_class` — `def self.foo`, which is likewise
   *      unreachable through an instance), so it means what we need here.
   *
   * Getting that order wrong is a live regression, not a hypothetical: the
   * method extractor derives `isStatic` from the OWNER type as well as the
   * member (`method-extractors/generic.ts`, `staticOwnerTypes`), and the JVM
   * config lists `object_declaration`. Reading the flag first would delete
   * Kotlin object implementations from the fan-out. A language that needs
   * precision declares the hook; that is the upgrade path.
   *
   * Unresolvable defs fail open (treated as reachable), matching
   * `isDeclarationOnly` and the rest of this pass.
   */
  const isUnreachableByInstanceDispatch = (def: SymbolDefinition): boolean => {
    const staticOnly = provider.isStaticOnly;
    if (staticOnly !== undefined) return staticOnly(def) === true;
    const graphId = resolveDefGraphId(def.filePath, def, nodeLookup);
    if (graphId === undefined) return false;
    return graph.getNode(graphId)?.properties.isStatic === true;
  };
  const separateReceiverKinds = provider.languageProvider?.separateStaticAndInstanceMethods;
  const excludeFromInstance = separateReceiverKinds
    ? isUnreachableByInstanceDispatch
    : provider.isStaticOnly;
  const excludeFromClass = (method: SymbolDefinition) => !isUnreachableByInstanceDispatch(method);
  const findFoldedMember = (
    ownerId: string,
    memberName: string,
    site: ReferenceSite,
    selected?: SymbolDefinition,
  ): { member?: SymbolDefinition; ambiguousOwnerId?: string } => {
    if (selected) return { member: selected };
    for (const id of [ownerId, ...scopes.methodDispatch.mroFor(ownerId)]) {
      const member =
        site.kind === 'call' || separateReceiverKinds
          ? pickFirstNonStaticOnly(id, memberName, site, model, provider, excludeFromInstance)
          : findOwnedMember(id, memberName, model);
      if (member === OVERLOAD_AMBIGUOUS) return { ambiguousOwnerId: id };
      // An excluded member cannot hide an instance member farther up the MRO.
      if (member !== undefined && member !== STATIC_ONLY_FILTERED) return { member };
    }
    return {};
  };

  const missingReceiverSubtypeDecision = (
    typeRef: TypeRef,
    site: ReferenceSite,
  ): boolean | 'suppress' => {
    const predicate = provider.resolveMissingReceiverMembersFromSubtypes;
    if (predicate === undefined) return false;
    const callerGraphId = resolveCallerGraphId(
      site.callerScope ?? site.inScope,
      scopes,
      nodeLookup,
      site.atRange,
    );
    const callerIsStatic =
      callerGraphId === undefined ? undefined : graph.getNode(callerGraphId)?.properties.isStatic;
    return predicate(typeRef, {
      callerIsStatic,
      receiverBindingIsStatic: receiverBindingIsStatic(typeRef),
      memberName: site.name,
      callArity: site.arity,
    });
  };

  /**
   * What does this written type argument NAME, as seen from `scopeId` (#2912)?
   *
   * The scope is load-bearing: a heritage argument is resolved from the
   * declaring class's own scope and a receiver argument from the call site's,
   * because a name means what it means where it was WRITTEN. Resolving both
   * makes `Models.User` and an imported `User` one type, which a string
   * comparison could only get wrong.
   *
   * Neither answer is an error: a name that binds nothing and is not built in
   * comes back ungrounded, which the matcher reads as "unknown" and keeps.
   *
   * A TYPE PARAMETER is reported as such rather than left to the ungrounded
   * path, because `resolveClassBindingForName` answers a bounded one with its
   * BOUND's declaration — grounded, and the wrong thing to compare.
   */
  const groundTypeArgument = (name: string, scopeId: string | undefined): GroundedTypeArgument => {
    const def =
      scopeId === undefined ? undefined : resolveClassBindingForName(scopeId, name, scopes);
    return {
      ...(def !== undefined ? { definitionId: def.nodeId } : {}),
      builtIn: options.isBuiltInName?.(name) === true,
      ...(scopeId !== undefined && bindsTypeParameter(scopeId, name, scopes)
        ? { typeVariable: true }
        : {}),
    };
  };

  /**
   * Emit secondary CALLS edges with reason='interface-dispatch' when the primary
   * receiver-typed edge targeted an Interface's method.
   *
   * Walks the SUBTYPE CLOSURE of the interface rather than its direct
   * implementors (#2829). Two shapes made the depth-1 walk both wrong and
   * incomplete, each reproduced in plain Java:
   *
   *   interface ReadCloser extends Reader { int read(String p); }   // re-declares
   *   abstract class AbstractHandler implements Handler { public abstract void handle(String s); }
   *
   * In both, the depth-1 list contains a type whose `read`/`handle` is a bodiless
   * declaration, so the fan-out emitted an edge to *that* — while the only class
   * with a body (`FileRC`, `RealHandler`) is one hop further down and received
   * nothing at all. Descending and skipping declarations fixes both directions
   * at once: the wrong edge disappears and the real implementation gains one.
   *
   * Descent continues THROUGH a type that supplied a concrete member, because an
   * override further down is an equally real runtime target — dispatch is an
   * over-approximation by design, and stopping early would silently prefer the
   * base.
   *
   * The closure is walked carrying the receiver's generic INSTANTIATION (#2912).
   * `IValidator<string>` and `IValidator<int>` are one declaration and therefore
   * one subtype list, so without the substitution a `IValidator<string>` call
   * reaches `IntValidator.Check(int)` — a target no dispatch can produce. Each
   * hop unifies the arguments the subtype wrote against the ones the supertype
   * is known to hold; an incompatible hop is skipped BEFORE the visit is
   * recorded, so a type reachable by a second, compatible path still gets its
   * edge, and skipped WITHOUT descending, because its own subtypes inherit the
   * mismatch.
   * Every uncertainty keeps the target — see `generic-instantiation.ts`.
   *
   * When a collected target is the enclosing caller itself (decorator holding
   * its own interface-typed delegate, recursive structure walking an
   * interface-typed child, …), the edge is KEPT and emitted with reason
   * `interface-dispatch-self` so cycle/impact consumers can filter the
   * over-approx self-loop without losing a nested-decorator target (#2836).
   */
  const emitInterfaceDispatchFor = (
    ownerDef: SymbolDefinition,
    memberName: string,
    primaryMemberDef: SymbolDefinition,
    site: ParsedFile['referenceSites'][number],
    confidence: number,
    calleeCapture: CalleeIdCaptureCtx | undefined,
    /** The receiver's declared type AS WRITTEN (`IValidator<string>`), or
     *  `undefined` where the case could not recover it — which restores the
     *  unfiltered fan-out for that site rather than guessing.
     *
     *  The SPELLING rather than the parsed arguments, so the parse happens after
     *  the two gates below rather than at every resolved receiver site: all five
     *  cases call this unconditionally, and the overwhelming majority of
     *  receivers are concrete classes that return at the first line. */
    receiverTypeSpelling: string | undefined,
    callerFilePath: string,
  ): number => {
    // A provider may select an interface declaration from a concrete receiver.
    // Runtime fan-out follows that selected declaration's owner.
    const concreteReceiver = ownerDef.type === 'Interface' ? undefined : ownerDef;
    const selectedOwner =
      primaryMemberDef.ownerId === undefined
        ? undefined
        : scopes.defs.get(primaryMemberDef.ownerId);
    if (concreteReceiver !== undefined && selectedOwner?.type === 'Interface')
      ownerDef = selectedOwner;
    if (ownerDef.type !== 'Interface') return 0;
    if (subtypesBySupertypeDefId.get(ownerDef.nodeId) === undefined) return 0;
    const receiverTypeArguments =
      receiverTypeSpelling === undefined
        ? undefined
        : typeApplicationArguments(receiverTypeSpelling);
    // Captures only `site`, so it is built once per SITE rather than once per
    // subtype visited. Its partner below cannot be: it is keyed by the subtype.
    const resolveSupertypeArgument = (name: string): GroundedTypeArgument =>
      groundTypeArgument(name, site.inScope);

    // Collect concrete targets across the closure first, so the cap below counts
    // real dispatch targets rather than types visited. Source-written owners
    // rank ahead of synthesized owners so a large anonymous implementation
    // family cannot consume the whole budget. Within each group, the priority
    // counts concrete implementations already encountered on the path: the
    // first implementation under an abstract branch ranks ahead of deeper
    // overrides. Carrying that count through this existing walk avoids a reverse
    // traversal per target at every call site.
    type DispatchTarget = {
      readonly member: SymbolDefinition;
      readonly syntheticOwnerPriority: number;
      readonly ancestorImplementationCount: number;
      readonly discoveryOrder: number;
    };
    type DispatchTraversal = {
      readonly typeId: string;
      readonly ancestorImplementationCount: number;
      /** The instantiation this type is known to hold ON THIS PATH (#2912), or
       *  `undefined` where it is not known — which restores the unfiltered
       *  fan-out for the subtree below it rather than guessing. */
      readonly typeArguments: readonly string[] | undefined;
    };
    const targetByMemberId = new Map<string, DispatchTarget>();
    const unresolvedDispatchCandidates = new Set<string>();
    const unresolvedDispatchOwners = new Set<string>();
    let hasUnresolvedDispatch = false;
    let dispatchCandidatesComplete = true;
    const bestIncomingCount = new Map<string, number>([[ownerDef.nodeId, 0]]);
    const queue: DispatchTraversal[] = [
      {
        typeId: ownerDef.nodeId,
        ancestorImplementationCount: 0,
        typeArguments: receiverTypeArguments,
      },
    ];
    let head = 0;
    let discoveryOrder = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      // The whole instantiation apparatus hangs off ONE question: is the
      // supertype's own instantiation known? It is not for a non-generic
      // receiver, nor for any language that captures no heritage arguments, so
      // those walks skip every lookup below and emit exactly what they did
      // before #2912.
      const superGraphId =
        current.typeArguments === undefined ? undefined : classGraphIdByDefId.get(current.typeId);
      for (const subDef of subtypesBySupertypeDefId.get(current.typeId) ?? []) {
        // Preserve a proven concrete receiver branch when the provider selects
        // an interface signature; sibling implementations are not its targets.
        if (
          concreteReceiver !== undefined &&
          subDef.nodeId !== concreteReceiver.nodeId &&
          !scopes.methodDispatch.mroFor(concreteReceiver.nodeId).includes(subDef.nodeId) &&
          !scopes.methodDispatch.mroFor(subDef.nodeId).includes(concreteReceiver.nodeId)
        )
          continue;
        const previousIncomingCount = bestIncomingCount.get(subDef.nodeId);
        if (
          previousIncomingCount !== undefined &&
          previousIncomingCount <= current.ancestorImplementationCount
        ) {
          continue;
        }

        // What THIS heritage clause instantiated its base with. `superGraphId`
        // already answers "is the supertype's instantiation known?", so it gates
        // the whole lookup once instead of being re-asked at each step below.
        let subtypeArguments: readonly string[] | undefined;
        if (superGraphId !== undefined) {
          const subGraphId = classGraphIdByDefId.get(subDef.nodeId);
          const heritageArguments =
            subGraphId === undefined
              ? undefined
              : options.heritageTypeArguments?.get(
                  heritageTypeArgumentsKey(subGraphId, superGraphId),
                );
          if (heritageArguments !== undefined) {
            const subtypeScopeId = index.classScopeByDefId.get(subDef.nodeId)?.id;
            const step = stepHeritageInstantiation({
              supertypeArguments: current.typeArguments,
              heritageArguments,
              subtypeParameters: subDef.typeParameters,
              // The "this subtype declares parameters" disjunct an earlier
              // revision carried here could never decide: `subDef` comes out of
              // the same loop that sets this flag, from exactly these defs, so a
              // subtype with parameters has already set it.
              subtypeParametersComplete: languageCapturesTypeParameters,
              resolveSupertypeArgument,
              resolveHeritageArgument: (name) => groundTypeArgument(name, subtypeScopeId),
              normalize: provider.normalizeTypeArgument,
            });
            // Skipped BEFORE the visit is recorded, so a type reachable by a
            // second, compatible path still gets its edge; and without
            // descending, because its own subtypes inherit the mismatch.
            if (!step.compatible) continue;
            subtypeArguments = step.subtypeArguments;
          }
        }

        bestIncomingCount.set(subDef.nodeId, current.ancestorImplementationCount);

        const signatureResolution = provider.resolveSelectedMethodImplementation?.(
          primaryMemberDef,
          subDef,
          scopes,
          model,
        );
        const implMember =
          provider.resolveSelectedMethodImplementation === undefined
            ? pickOverload(subDef.nodeId, memberName, site, model, provider)
            : signatureResolution?.kind === 'resolved'
              ? signatureResolution.definition
              : undefined;
        const implementationGraphId =
          signatureResolution?.kind === 'resolved'
            ? resolveDefGraphId(
                signatureResolution.definition.filePath,
                signatureResolution.definition,
                nodeLookup,
              )
            : undefined;
        const implementationUnmapped =
          signatureResolution?.kind === 'resolved' &&
          (implementationGraphId === undefined ||
            graph.getNode(implementationGraphId) === undefined);
        if (
          signatureResolution?.kind === 'unknown' ||
          signatureResolution?.kind === 'ambiguous' ||
          implementationUnmapped
        ) {
          hasUnresolvedDispatch = true;
          if (signatureResolution?.kind === 'resolved') {
            unresolvedDispatchCandidates.add(signatureResolution.definition.nodeId);
            dispatchCandidatesComplete = false;
          } else if (signatureResolution !== undefined) {
            for (const id of signatureResolution.candidateIds) unresolvedDispatchCandidates.add(id);
            if (signatureResolution.candidateSetComplete === false)
              dispatchCandidatesComplete = false;
          }
          const ownerGraphId = resolveDefGraphId(subDef.filePath, subDef, nodeLookup);
          if (ownerGraphId === undefined || graph.getNode(ownerGraphId) === undefined)
            dispatchCandidatesComplete = false;
          else unresolvedDispatchOwners.add(ownerGraphId);
        }
        let descendantImplementationCount = current.ancestorImplementationCount;
        if (
          implMember !== undefined &&
          implMember !== OVERLOAD_AMBIGUOUS &&
          !implementationUnmapped &&
          implMember.isDeleted !== true &&
          implMember.nodeId !== primaryMemberDef.nodeId &&
          !(subDef.type === 'Interface' && provider.interfaceMembersAreTypeOnly) &&
          !isDeclarationOnly(implMember) &&
          !isUnreachableByInstanceDispatch(implMember)
        ) {
          const existing = targetByMemberId.get(implMember.nodeId);
          const syntheticOwnerPriority = subDef.isSynthetic === true ? 1 : 0;
          if (
            existing === undefined ||
            syntheticOwnerPriority < existing.syntheticOwnerPriority ||
            (syntheticOwnerPriority === existing.syntheticOwnerPriority &&
              current.ancestorImplementationCount < existing.ancestorImplementationCount)
          ) {
            targetByMemberId.set(implMember.nodeId, {
              member: implMember,
              syntheticOwnerPriority,
              ancestorImplementationCount: current.ancestorImplementationCount,
              discoveryOrder: existing?.discoveryOrder ?? discoveryOrder++,
            });
          }
          descendantImplementationCount++;
        }
        queue.push({
          typeId: subDef.nodeId,
          ancestorImplementationCount: descendantImplementationCount,
          typeArguments: subtypeArguments,
        });
      }
    }

    if (hasUnresolvedDispatch) {
      const outcome = providerCallOutcome(
        {
          kind: 'unknown',
          candidateIds: [...unresolvedDispatchCandidates],
          candidateSetComplete: dispatchCandidatesComplete,
          detail: 'An implementation of the selected signature could not be established.',
        },
        site,
        callerFilePath,
        'receiver-dispatch',
        outcomeContext,
      );
      if (outcome.kind === 'suppressed') {
        options.recordResolutionOutcome?.({
          ...outcome,
          candidateOwnerIds: [
            ...new Set([...(outcome.candidateOwnerIds ?? []), ...unresolvedDispatchOwners]),
          ],
        });
      }
    }

    const targets = [...targetByMemberId.values()]
      .sort(
        (left, right) =>
          left.syntheticOwnerPriority - right.syntheticOwnerPriority ||
          left.ancestorImplementationCount - right.ancestorImplementationCount ||
          left.discoveryOrder - right.discoveryOrder,
      )
      .map((target) => target.member);

    // Bounded, and NEVER silently (#2829). An interface with a very large
    // implementor set multiplies edges by every call site — Go, TypeScript and
    // Kotlin do not set `collapseMemberCallsByCallerTarget`, so the product is
    // per SITE. Truncating without saying so would recreate the false-safe
    // silence this whole issue is about, which is why the sibling
    // `MAX_PROPERTY_DISPATCH_FANOUT` reports its dropped keys too.
    if (targets.length > MAX_INTERFACE_DISPATCH_FANOUT) {
      dispatchFanoutSkipped += targets.length - MAX_INTERFACE_DISPATCH_FANOUT;
      if (dispatchFanoutSkippedNames.length < MAX_REPORTED_SKIPPED_INTERFACES) {
        const dropped = targets
          .slice(MAX_INTERFACE_DISPATCH_FANOUT, MAX_INTERFACE_DISPATCH_FANOUT + 5)
          .map((target) => target.qualifiedName ?? target.nodeId);
        const omitted = targets.length - MAX_INTERFACE_DISPATCH_FANOUT - dropped.length;
        dispatchFanoutSkippedNames.push(
          `${ownerDef.qualifiedName ?? ownerDef.nodeId}.${memberName} (${targets.length} targets; ` +
            `dropped: ${dropped.join(', ')}${omitted > 0 ? `, +${omitted} more` : ''})`,
        );
      }
      targets.length = MAX_INTERFACE_DISPATCH_FANOUT;
    }

    let n = 0;
    for (const implMember of targets) {
      const ok = tryEmitEdge(
        graph,
        scopes,
        nodeLookup,
        site,
        implMember,
        'interface-dispatch',
        seen,
        confidence,
        collapse,
        calleeCapture,
      );
      if (ok) n++;
    }
    return n;
  };

  // Undefined means absent; null means an untyped static declaration that
  // shadows ancestors. An annotation names a type; a constructor names a value.
  const declaredTypeOfClassLevelField = (
    ownerId: string,
    fieldName: string,
  ): { readonly name: string; readonly purpose: 'type' | 'value' } | null | undefined => {
    let declaresStatic = false;
    for (const candidate of model.fields.lookupAllByOwner(ownerId, fieldName)) {
      const graphId = resolveDefGraphId(candidate.filePath, candidate, nodeLookup);
      if (graphId === undefined) continue;
      const properties = graph.getNode(graphId)?.properties;
      if (properties?.isStatic !== true) continue;
      declaresStatic = true;
      const field = fieldReceiverType(properties.declaredType, properties.initializerType);
      if (field) return field;
    }
    const methods = separateReceiverKinds ? model.methods.lookupAllByOwner(ownerId, fieldName) : [];
    for (const method of methods) {
      if (excludeFromClass(method)) continue;
      if (method.declaredType) return { name: method.declaredType, purpose: 'type' };
      declaresStatic = true;
    }
    return declaresStatic ? null : undefined;
  };

  const classFieldPosition = (
    head: SymbolDefinition,
    name: string,
  ): FoldedReceiverPosition | undefined => {
    for (const ownerId of [head.nodeId, ...scopes.methodDispatch.mroFor(head.nodeId)]) {
      const declared = declaredTypeOfClassLevelField(ownerId, name);
      if (declared === undefined) continue;
      const scope = index.classScopeByDefId.get(ownerId)?.id;
      if (!declared || !scope) return;
      const def = resolveClassBindingForName(
        scope,
        declared.name,
        scopes,
        provider.stripTypePreservingDecoration,
        {
          onNameFallback,
          purpose: declared.purpose,
          qualifiedTypeSpellings: provider.resolveQualifiedTypeSpellings === true,
          matchTemplateSpecializations: provider.matchTemplateSpecializations,
        },
      );
      return {
        def,
        declaredType: declared.name,
        declaredAtScope: scope,
        lookupPosition: undefined,
      };
    }
  };

  const firstClassField = (
    site: ReferenceSite,
    chain: DecodedReceiverChain,
    owned: ReturnType<typeof inspectOwnedReceiver>,
  ) => {
    const first = chain.steps[0];
    if (first?.kind !== 'field' || chain.truncated) return;
    if (owned.kind === 'class-static') {
      const owner = findEnclosingClassDef(owned.scope.id, scopes, { stopAtUnnamedClass: true });
      return owner && classFieldPosition(owner, first.name);
    }
    const { bindings } = lookupNameClaim(site.inScope, chain.baseReceiverName, scopes, {
      position: site.atRange,
      purpose: 'value',
    });
    const owner = soleBindingDefinition(bindings);
    if (owner?.type !== 'Class') return;
    return classFieldPosition(owner, first.name) ?? null;
  };

  const resolveReceiverNamespace = provider.createReceiverNamespaceResolver?.(scopes, index);
  for (let fileIndex = firstFile; fileIndex < siteFiles.length; fileIndex++) {
    const parsed = siteFiles[fileIndex];
    const firstSite = parsed.referenceSites.findIndex(isReceiverSite);
    if (firstSite === -1) continue;
    const namespaceCache = createNamespaceTargetCache(
      parsed,
      scopes,
      {
        receiverPaths: provider.namespaceReceiverPaths,
        bindingIdentity: provider.namespaceBindingIdentity,
        skipEnclosingClasses: provider.namespaceSkipsEnclosingClasses,
        moduleFileExists: (filePath) => index.moduleScopeByFile.has(filePath),
      },
      provider.importsBindAtLexicalScope === true,
    );
    const namespaceTargetsAt = namespaceCache.at;
    const namespaceContext = (inScope?: ScopeId, position?: TypeRef['lookupPosition']) => {
      const namespaceTargets = namespaceTargetsAt(inScope, position);
      return {
        namespaceTargets,
        fileCompoundOpts: {
          ...compoundOpts,
          namespaceTargets,
          namespaceTargetsAt,
          lookupPosition: position,
          ...(walkChains
            ? {
                resolveQualifiedClass: (
                  qualifiedName: string,
                  scopeId: ScopeId,
                  lookupPosition?: TypeRef['lookupPosition'],
                ) =>
                  resolveNamespaceQualifiedClass(
                    qualifiedName,
                    scopeId,
                    lookupPosition === undefined
                      ? namespaceTargets
                      : namespaceTargetsAt(scopeId, lookupPosition),
                    lookupPosition,
                  ),
              }
            : {}),
        },
      };
    };
    const fileNamespaces = namespaceContext();
    const methodResultProof = inferredMethodResultsForFile(scopes, parsed);
    const resultForReceiver = (site: ReferenceSite) =>
      site.nameRange && methodResultProof?.(site.inScope, site.atRange, site.nameRange);
    // Per-file resolved-callee-id capture context (#2227 U2). Built once per
    // file; `undefined` when the sink is absent (pdg off) so the `tryEmitEdge`
    // capture is a no-op and emission stays byte-identical (R4).
    const calleeCapture: CalleeIdCaptureCtx | undefined =
      options.calleeIdSink !== undefined
        ? { sink: options.calleeIdSink, filePath: parsed.filePath }
        : undefined;

    // Duplicate captures of one site share a key and a member name. Distinct
    // calls can share only the key (`ns.make().m()` starts where `ns.make()`
    // does), so one's resolution must not hide the other's drop (#3498).
    const siteIdentitiesByKey = new Map<string, string | Set<string>>();
    // Producer dependencies are local to the call's file. A source range is
    // attempted once initially, then only when a producer it awaited resolves.
    // This handles reverse capture order without rescanning the workspace.
    const workQueue =
      options.selectedCalls === undefined ? undefined : parsed.referenceSites.slice(firstSite);
    const sites = workQueue ?? parsed.referenceSites;
    const waitingByProducer = new Map<string, Map<string, ReferenceSite>>();
    const waitForProducer = (producerKey: string, site: ReferenceSite): void => {
      if (options.selectedCalls === undefined || options.selectedCalls.has(producerKey)) return;
      let waiting = waitingByProducer.get(producerKey);
      if (waiting === undefined) waitingByProducer.set(producerKey, (waiting = new Map()));
      waiting.set(selectedCallKey(parsed.filePath, site.atRange), site);
    };
    const releaseConsumers = (producerKey: string): void => {
      const waiting = waitingByProducer.get(producerKey);
      if (waiting === undefined) return;
      waitingByProducer.delete(producerKey);
      for (const site of waiting.values()) workQueue?.push(site);
    };
    for (let i = workQueue === undefined ? firstSite : 0; i < sites.length; i++) {
      const site = sites[i];
      if (!isReceiverSite(site)) continue;
      // Primaries and terminal suppressions are stable across dependency
      // replay. Revisit only consumers whose producer was not known yet.
      if (
        site.kind === 'call' &&
        options.selectedCalls?.has(selectedCallKey(parsed.filePath, site.atRange))
      )
        continue;
      // A receiver-specific decision supersedes the provisional registry
      // answer even when it deliberately declines to emit an edge.
      options.recordSourceBinding?.(site, {
        status: 'unresolved',
        targetDefIds: [],
        basis: 'receiver',
      });
      let sourceBindingGrounded = true;
      let providerSelectedMember = false;
      onNameFallback =
        options.recordSourceBinding === undefined
          ? undefined
          : () => {
              sourceBindingGrounded = false;
            };
      const recordMember = (definition: SymbolDefinition): void => {
        if (site.kind === 'call') {
          const key = selectedCallKey(parsed.filePath, site.atRange);
          if (options.resolvedCallSites && CALL_TARGET_TYPES.has(definition.type)) {
            options.resolvedCallSites.add(key);
          }
          options.selectedCalls?.set(key, definition);
          options.onSelectedCall?.(key, definition);
          options.pendingCallReceivers?.delete(key);
          releaseConsumers(key);
        }
        if (providerSelectedMember && site.kind === 'call') {
          options.recordResolutionOutcome?.(
            providerCallOutcome(
              { kind: 'resolved', definition },
              site,
              parsed.filePath,
              'receiver-bound-calls',
              outcomeContext,
            ),
          );
        }
        options.recordSourceBinding?.(
          site,
          sourceBindingGrounded
            ? sourceBindingForDefinition(definition, 'receiver')
            : {
                status: 'unresolved',
                targetDefIds: [definition.nodeId],
                basis: 'receiver-name-fallback',
              },
        );
      };

      // Cases 0.5, 2, 4 and 6 emit a resolved member the same way. For read/write
      // ACCESSES, mirror the legacy DAG's reason convention so consumers asserting
      // `reason === 'write'` keep working. Returns the edge's confidence so
      // interface dispatch fans out at the same value. Case 5 keeps its own
      // emission because it targets an explicit node id.
      const emitResolvedMember = (memberDef: SymbolDefinition): number => {
        const reason =
          site.kind === 'write' || site.kind === 'read'
            ? site.kind
            : memberDef.filePath !== parsed.filePath
              ? 'import-resolved'
              : 'global';
        const confidence = receiverAccessConfidence(site.kind);
        recordMember(memberDef);
        const ok = tryEmitEdge(
          graph,
          scopes,
          nodeLookup,
          site,
          memberDef,
          reason,
          seen,
          confidence,
          collapse,
          calleeCapture,
        );
        if (ok) emitted++;
        return confidence;
      };

      const namespaces = namespaceCache.requiresLexicalLookup
        ? namespaceContext(site.inScope, site.atRange)
        : fileNamespaces;
      const { namespaceTargets } = namespaces;
      const fileCompoundOpts =
        onNameFallback === undefined
          ? namespaces.fileCompoundOpts
          : { ...namespaces.fileCompoundOpts, onNameFallback };

      const receiverName = site.explicitReceiver.name;
      const memberName = site.name;
      const siteKey = `${parsed.filePath}:${site.atRange.startLine}:${site.atRange.startCol}`;
      const handleDeclaredMember = (ref: TypeRef): boolean => {
        const result = provider.resolveDeclaredReceiverMember?.(
          ref,
          memberName,
          site,
          scopes,
          model,
        );
        if (result?.kind === 'dispatch') {
          if (result.declaration) {
            providerSelectedMember = true;
            emitResolvedMember(result.declaration);
          }
          // Secondary dispatch must never become the selected source binding
          // or supply the static return type to a downstream receiver.
          if (
            tryEmitEdge(
              graph,
              scopes,
              nodeLookup,
              site,
              result.implementation,
              'interface-dispatch',
              seen,
              receiverAccessConfidence(site.kind),
              collapse,
              calleeCapture,
            )
          )
            emitted++;
          handledSites.add(siteKey);
          return true;
        }
        if (result?.kind !== 'resolved')
          return suppressProviderResult(result, site, parsed.filePath);
        if (!suppressSelectedInvocation(parsed.filePath, site, result.definition)) {
          providerSelectedMember = true;
          emitResolvedMember(result.definition);
        }
        handledSites.add(siteKey);
        return true;
      };

      // A compound receiver and a local bound to the same chain have the same
      // member, overload and interface-dispatch semantics (#1756, #2813, #2832).
      // Fan-out uses the folded receiver type and its primary edge's confidence.
      const emitFoldedMember = (
        owner: SymbolDefinition,
        spelling: string | undefined,
        addressable?: boolean,
      ): boolean => {
        const memberSite =
          addressable === false
            ? {
                ...site,
                explicitReceiver: { ...site.explicitReceiver, addressable: false as const },
              }
            : site;
        const languageResolution =
          provider.receiverMemberLookupCoversAllCalls === true && site.kind === 'call'
            ? provider.resolveReceiverMember?.(
                owner,
                memberName,
                memberSite,
                scopes,
                model,
                excludeFromInstance,
              )
            : undefined;
        if (suppressProviderResult(languageResolution, site, parsed.filePath)) return true;
        providerSelectedMember = languageResolution?.kind === 'resolved';
        const { member, ambiguousOwnerId } = findFoldedMember(
          owner.nodeId,
          memberName,
          site,
          languageResolution?.kind === 'resolved' ? languageResolution.definition : undefined,
        );
        if (ambiguousOwnerId !== undefined) {
          recordReceiverOverloadSuppression(
            options.recordResolutionOutcome,
            parsed.filePath,
            site,
            ambiguousOwnerId,
            memberName,
            model,
            provider,
            options.recordSourceBinding,
            outcomeContext,
            excludeFromInstance,
          );
          handledSites.add(siteKey);
          return true;
        }
        if (member === undefined) return false;
        if (!suppressSelectedInvocation(parsed.filePath, site, member)) {
          recordMember(member);
          if (
            tryEmitEdge(
              graph,
              scopes,
              nodeLookup,
              site,
              member,
              member.filePath === parsed.filePath ? 'global' : 'import-resolved',
              seen,
              EdgeConfidence.resolvedReference,
              collapse,
              calleeCapture,
            )
          )
            emitted++;
          emitted += emitInterfaceDispatchFor(
            owner,
            memberName,
            member,
            site,
            EdgeConfidence.resolvedReference,
            calleeCapture,
            spelling,
            parsed.filePath,
          );
        }
        handledSites.add(siteKey);
        return true;
      };

      // A duplicate capture (or a call's own callee read) repeats the member
      // on the same receiver; an outer call that starts where its inner one
      // does (`a.f().f()`) has the inner call as its receiver.
      const earlierAtKey = recordSiteMember(
        siteIdentitiesByKey,
        siteKey,
        `${receiverName}.${memberName}`,
      );

      const decodedChain = decodeReceiverChain(site.receiverChain);
      const baseName = decodedChain?.baseReceiverName ?? receiverName.split(/[.([\s]/, 1)[0];

      if (
        site.kind === 'call' &&
        baseName !== undefined &&
        options.callResultProducers !== undefined
      ) {
        const claim = lookupNameClaim(site.inScope, baseName, scopes, {
          position: site.atRange,
          purpose: 'value',
        });
        let currentScopeId: ScopeId | null = site.inScope;
        let unresolvedAssignment = false;
        let selectedProducer: SymbolDefinition | null | undefined;
        let producerKey: string | undefined;
        while (currentScopeId !== null) {
          const currentScope = scopes.scopeTree.getScope(currentScopeId);
          if (currentScope === undefined) break;
          const assignment = options.callResultProducers.get(
            callResultBindingKey(currentScopeId, baseName),
          );
          if (assignment && callBindingVisibleAt(assignment, currentScope, site.atRange)) {
            producerKey = selectedCallKey(parsed.filePath, assignment.callSite);
            selectedProducer = options.selectedCalls?.get(producerKey);
            unresolvedAssignment =
              selectedProducer == null ||
              !index.declaredReturnTypeByCallableId.has(selectedProducer.nodeId);
            break;
          }
          // A nearer declaration owns the receiver even when it has no type.
          if (claim.scope?.id === currentScopeId || currentScope.typeBindings.has(baseName)) break;
          currentScopeId = currentScope.parent;
        }
        if (unresolvedAssignment) {
          if (producerKey !== undefined) waitForProducer(producerKey, site);
          options.pendingCallReceivers?.set(
            selectedCallKey(parsed.filePath, site.atRange),
            siteKey,
          );
          options.recordResolutionOutcome?.({
            kind: 'suppressed',
            reason: 'receiver-unresolved',
            candidateIds: [],
            phase: 'receiver-bound-calls',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
            siteKind: 'call',
            receiverOrigin: selectedProducer == null ? 'unknown' : 'in-program',
            receiverShape: classifyReceiverShape(decodeReceiverChain(site.receiverChain)),
          });
          continue;
        }
      }

      if (provider.suppressReceiverLookup !== undefined) {
        const baseTypeRef =
          baseName === undefined
            ? undefined
            : findReceiverTypeBinding(site.inScope, baseName, scopes, {
                position: site.atRange,
              });
        if (
          baseTypeRef !== undefined &&
          provider.suppressReceiverLookup(baseTypeRef, { site, parsed, scopes, index })
        ) {
          options.recordResolutionOutcome?.({
            kind: 'suppressed',
            reason: 'receiver-unresolved',
            candidateIds: [],
            phase: 'receiver-bound-calls',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
            siteKind: site.kind,
          });
          handledSites.add(siteKey);
          continue;
        }
      }

      const suppressOwnedButUnbound = (): void => {
        options.recordSourceBinding?.(site, {
          status: 'blocked',
          targetDefIds: [],
          basis: 'receiver-owned-but-unbound',
        });
        options.recordResolutionOutcome?.({
          kind: 'suppressed',
          phase: 'receiver-bound-calls',
          filePath: parsed.filePath,
          name: site.name,
          range: site.atRange,
          reason: 'receiver-owned-but-unbound',
          candidateIds: [],
          siteKind: site.kind,
        });
        handledSites.add(siteKey);
      };

      // ── owned-but-unbound / class-static owned receiver ──────────
      // The language declared this scope REBINDS the receiver and gave
      // it no type — a JS/TS ordinary `function`, whose `this` comes
      // from the call site (#2701), OR a class-static initializer block
      // (`ownsClassStaticReceiver`), whose `this` resolves strictly to
      // static members of its immediate enclosing class (+ MRO).
      // No-op for every language that leaves `Scope.ownsReceivers` unset.
      const ownedReceiver =
        baseName === undefined
          ? ({ kind: 'none' } as const)
          : inspectOwnedReceiver(site.inScope, baseName, scopes);
      if (ownedReceiver.kind === 'unbound') {
        suppressOwnedButUnbound();
        continue;
      }

      if (ownedReceiver.kind === 'class-static' && receiverName === baseName) {
        const result = resolveClassStaticMember({
          ownedScopeId: ownedReceiver.scope.id,
          memberName,
          site,
          filePath: parsed.filePath,
          scopes,
          model,
          provider,
          excludeFromClass,
          suppressProviderResult,
        });
        if (result.kind === 'no-enclosing-class') {
          suppressOwnedButUnbound();
          continue;
        }
        if (result.kind === 'handled') continue;
        if (result.kind === 'ambiguous') {
          recordReceiverOverloadSuppression(
            options.recordResolutionOutcome,
            parsed.filePath,
            site,
            result.ownerId,
            memberName,
            model,
            provider,
            options.recordSourceBinding,
            outcomeContext,
          );
          handledSites.add(siteKey);
          continue;
        }
        if (
          result.memberDef !== undefined &&
          !suppressSelectedInvocation(parsed.filePath, site, result.memberDef)
        ) {
          providerSelectedMember = result.providerSelected;
          const reason = edgeReasonForMember(site.kind, result.memberDef.filePath, parsed.filePath);
          const confidence = receiverAccessConfidence(site.kind);
          recordMember(result.memberDef);
          const ok = tryEmitEdge(
            graph,
            scopes,
            nodeLookup,
            site,
            result.memberDef,
            reason,
            seen,
            confidence,
            collapse,
            calleeCapture,
          );
          if (ok) emitted++;
        }
        // Always mark handled (whether static member resolved or was excluded
        // as instance-only / outer-class) so lexical fallback cannot leak.
        handledSites.add(siteKey);
        continue;
      }

      // ── super branch ─────────────────────────────────────────────
      // Languages with caller-context-dependent super classification
      // (C++) define `isSuperReceiverInContext`; we prefer it. Simple
      // text-only languages (Python, Java, PHP) use the plain hook.
      const isSuper =
        provider.isSuperReceiverInContext !== undefined
          ? provider.isSuperReceiverInContext(receiverName, site.inScope, scopes)
          : provider.isSuperReceiver(receiverName);
      if (isSuper) {
        const enclosingClass = findEnclosingClassDef(site.inScope, scopes, {
          stopAtUnnamedClass: separateReceiverKinds,
        });
        if (enclosingClass !== undefined) {
          // For super-receiver dispatch (`parent::`, `base.`, `super()`),
          // walk the inheritance-only ancestor chain when the language
          // exposes it. PHP's `parent::` semantically bypasses composed
          // traits; other languages without mixin augmentation have no
          // `extendsOnlyMroFor` and fall back to `mroFor`.
          const extendsOnly = scopes.methodDispatch.extendsOnlyMroFor;
          const ancestors =
            extendsOnly !== undefined
              ? extendsOnly(enclosingClass.nodeId)
              : scopes.methodDispatch.mroFor(enclosingClass.nodeId);
          const baseDef = ancestors.length > 0 ? scopes.defs.get(ancestors[0]!) : undefined;
          // A base lookup starts one owner higher, but keeps the receiver
          // side of the enclosing method. An opposite-side member cannot
          // shadow an inherited overload on this side.
          let excludeMember: typeof excludeFromInstance;
          if (separateReceiverKinds) {
            excludeMember = hasClassStaticReceiver(site.inScope, scopes)
              ? excludeFromClass
              : excludeFromInstance;
          }
          const languageResolution =
            provider.receiverMemberLookupCoversAllCalls === true &&
            site.kind === 'call' &&
            baseDef !== undefined
              ? provider.resolveReceiverMember?.(
                  baseDef,
                  memberName,
                  site,
                  scopes,
                  model,
                  excludeMember,
                )
              : undefined;
          if (suppressProviderResult(languageResolution, site, parsed.filePath)) continue;
          let memberDef =
            languageResolution?.kind === 'resolved' &&
            !excludeMember?.(languageResolution.dispatchMember ?? languageResolution.definition)
              ? languageResolution.definition
              : undefined;
          providerSelectedMember = memberDef !== undefined;
          let ambiguousOwnerId: string | undefined;
          for (const ownerId of memberDef === undefined ? ancestors : []) {
            const picked = excludeMember
              ? pickFirstNonStaticOnly(ownerId, memberName, site, model, provider, excludeMember)
              : site.kind === 'call'
                ? pickOverload(ownerId, memberName, site, model, provider)
                : findOwnedMember(ownerId, memberName, model);
            if (picked === STATIC_ONLY_FILTERED) continue;
            if (picked === OVERLOAD_AMBIGUOUS) {
              ambiguousOwnerId = ownerId;
              break;
            }
            if (picked !== undefined) {
              memberDef = picked;
              break;
            }
          }
          if (ambiguousOwnerId !== undefined) {
            recordReceiverOverloadSuppression(
              options.recordResolutionOutcome,
              parsed.filePath,
              site,
              ambiguousOwnerId,
              memberName,
              model,
              provider,
              options.recordSourceBinding,
              outcomeContext,
            );
            handledSites.add(siteKey);
            continue;
          }
          if (memberDef !== undefined) {
            if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
              handledSites.add(siteKey);
              continue;
            }
            // Super/base calls resolve through the MRO chain, not
            // through imports — the ancestor method is found by
            // walking `methodDispatch.mroFor(enclosingClass)`, which
            // is independent of whether a `using` / `import` directive
            // brought the ancestor into scope. We emit the canonical
            // `'global'` tier (ARCHITECTURE.md § Scope-Resolution
            // Pipeline — edge vocabulary).
            //
            // Known legacy-path asymmetry: the C# legacy DAG also
            // classifies `base.Save()` as `'global'` (same-graph); the
            // Python legacy DAG classifies `super().save()` as
            // `'import-resolved'` because Python's ancestor lookup
            // flows through `typeEnv.lookup(...)` which resolves the
            // superclass via its `import`/`from … import …` binding.
            // Closing that gap requires realigning the legacy tier
            // classifier and is tracked separately.
            recordMember(memberDef);
            const ok = tryEmitEdge(
              graph,
              scopes,
              nodeLookup,
              site,
              memberDef,
              'global',
              seen,
              EdgeConfidence.resolvedReference,
              collapse,
              calleeCapture,
            );
            if (ok) emitted++;
            // Always mark handled when the site was resolved, even
            // if the edge was deduplicated (collapse mode), so
            // `emitReferencesViaLookup` doesn't re-emit from the
            // reference index.
            handledSites.add(siteKey);
            continue;
          }
        }
        if (separateReceiverKinds) {
          // Do not retry an absent base member against the derived class.
          handledSites.add(siteKey);
          continue;
        }
      }

      // ── Case 0: compound receiver ────────────────────────────────
      // #2744: remember a compound receiver we could not type. Reported at
      // the end of the site loop, not here — a later case may still resolve
      // the site, and only a site that survives every case is a real drop.
      let compoundReceiverUnresolved = false;
      const receiverTypeId = site.explicitReceiver.typeId;
      if (receiverTypeId !== undefined) {
        const owner = receiverTypeId === null ? undefined : scopes.defs.get(receiverTypeId);
        if (owner) emitFoldedMember(owner, owner.qualifiedName);
        handledSites.add(siteKey);
        continue;
      }
      // The punctuation test is a C-family heuristic and it is the reason
      // `repos[0].save()` is INVISIBLE in all 14 languages: a subscript receiver
      // contains neither `.` nor `(`, so this case never fired, the fold was
      // never consulted, and no drop was recorded either — the call vanished
      // with the instrument blind to it. PHP `->` and `::` receivers are lost
      // the same way.
      //
      // A minted receiver chain is the STRUCTURAL answer to the same question:
      // the capture layer walked the real AST and found the receiver is an
      // expression, whatever punctuation it happens to be spelled with. Trusting
      // that instead of the text is the substitution this whole line of work
      // exists to make.
      // An evaluated local can carry the exact call that initialized it
      // even when the receiver is a bare name. Prefer that call to a
      // same-named binding in the surrounding scope.
      const producer = site.kind === 'call' ? provider.receiverCallSite?.(site, scopes) : undefined;
      let publishedClass: SymbolDefinition | undefined;
      if (
        producer !== undefined ||
        receiverName.includes('.') ||
        receiverName.includes('(') ||
        site.receiverChain !== undefined
      ) {
        const selected =
          producer === undefined
            ? undefined
            : options.selectedCalls?.get(selectedCallKey(parsed.filePath, producer.range));
        const returned =
          selected == null ? undefined : index.declaredReturnTypeByCallableId.get(selected.nodeId);
        const indexOperandCheck = IndexOperandCheck.forChain(decodedChain, site.name);
        // A selected method without a return annotation may still have a proven body result.
        const foldBody = selected?.untypedReturnKind !== undefined && returned === undefined;
        const boundResult =
          producer === undefined || foldBody ? resultForReceiver(site) : undefined;
        publishedClass =
          declaredNamespaceClass(receiverName, site.inScope, scopes, site.atRange) ?? undefined;
        let resolved = resolveSiteReceiver({
          site,
          publishedClass,
          chain: decodedChain,
          scopes,
          index,
          options: {
            ...fileCompoundOpts,
            receiverChain: site.receiverChain,
            subscriptSite: site,
            indexOperandPosition: site.atRange,
            indexOperandCheck,
            invokedMethodResult: boundResult,
            inferBoundMethodResults: boundResult,
          },
          firstField:
            separateReceiverKinds && decodedChain && producer === undefined
              ? firstClassField(site, decodedChain, ownedReceiver)
              : undefined,
          validate: provider.indexValidationElementType,
          resolveReceiverChainOwner: provider.resolveReceiverChainOwner,
          producer: foldBody ? undefined : producer,
          returned,
        });
        if (indexOperandCheck?.blocksMemberLookup) {
          // Other members and producer calls can start at the same position.
          rejectIndexSite(handledSites, siteKey, site);
          options.recordResolutionOutcome?.(
            unresolvedReceiverOutcome(
              site,
              parsed.filePath,
              decodedChain,
              classifyReceiverOrigin(
                decodedChain,
                site.inScope,
                receiverName,
                site.name,
                scopes,
                receiverOriginEvidence,
                site.atRange,
              ),
            ),
          );
          continue;
        }
        if (producer === undefined && resolved === undefined) {
          resolved = unionReceiverSharingMember(parsed.filePath, site, memberName, {
            ...fileCompoundOpts,
            receiverChain: site.receiverChain,
          });
        }
        if (emitCompoundMember(resolved, producer, returned)) continue;
        if (resolved?.fromMethodResult && site.kind === 'call') {
          suppressProviderResult(
            {
              kind: 'inapplicable',
              candidateIds: [],
              detail: `No member ${memberName} on the returned type ${resolved.def.qualifiedName ?? resolved.def.nodeId}.`,
            },
            site,
            parsed.filePath,
          );
          continue;
        }
        if (producer !== undefined) {
          // Only the selected result owns this member. A missing member must
          // not fall through to a different binding with the same name.
          // Leave the shared start key free for the producer until finalization.
          waitForProducer(selectedCallKey(parsed.filePath, producer.range), site);
          options.pendingCallReceivers?.set(
            selectedCallKey(parsed.filePath, site.atRange),
            siteKey,
          );
          options.recordResolutionOutcome?.({
            kind: 'suppressed',
            reason: 'receiver-unresolved',
            candidateIds: [],
            phase: 'receiver-bound-calls',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
            siteKind: 'call',
            receiverOrigin:
              returned !== undefined && options.isBuiltInName?.(returned.rawName) === true
                ? 'external'
                : selected == null
                  ? 'unknown'
                  : 'in-program',
            receiverShape: classifyReceiverShape(decodeReceiverChain(site.receiverChain)),
          });
          continue;
        }
        compoundReceiverUnresolved = resolved === undefined;
      }

      if (ownedReceiver.kind === 'class-static') {
        // Unresolved compound chain rooted at a class-static receiver (e.g.
        // `this.leak().foo()` or unmodeled `this.create().run()`): block
        // lexical fallback so no spurious edge leaks out of the static block.
        handledSites.add(siteKey);
        continue;
      }

      // ── Case 0.5: implicit `this` receiver ───────────────────────
      // C++ `this->member()` (and same-shape receivers in other OO
      // languages) should resolve against the enclosing class + MRO
      // even when there is no explicit `this` typeBinding in scope.
      //
      // **Static-only filter dependency (#1756 / U3):** this case does
      // NOT currently consult `provider.isStaticOnly`. Today it fires
      // only for C++ (the sole `resolveThisViaEnclosingClass === true`
      // language), which has no static-only semantics. Kotlin — the
      // current `isStaticOnly` consumer — leaves `resolveThisVia
      // EnclosingClass` unset, so Case 0.5 is dead code for Kotlin
      // crossover suppression and U3 leaves it untouched. If any
      // future language enables BOTH `resolveThisViaEnclosingClass`
      // AND `isStaticOnly`, the chain-walk below MUST adopt the
      // skip-and-walk-on filter pattern used by Cases 0, 3b, and 4.
      if (provider.resolveThisViaEnclosingClass === true && receiverName === 'this') {
        sourceBindingGrounded = true;
        const enclosingClass = findEnclosingClassDef(site.inScope, scopes);
        if (enclosingClass !== undefined) {
          const languageResolution = provider.resolveReceiverMember?.(
            enclosingClass,
            memberName,
            site,
            scopes,
            model,
          );
          if (suppressProviderResult(languageResolution, site, parsed.filePath)) continue;
          providerSelectedMember = languageResolution?.kind === 'resolved';
          if (languageResolution?.kind === 'resolved') {
            const memberDef = languageResolution.definition;
            if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
              handledSites.add(siteKey);
              continue;
            }
            emitResolvedMember(memberDef);
            handledSites.add(siteKey);
            continue;
          }

          const chain = [
            enclosingClass.nodeId,
            ...scopes.methodDispatch.mroFor(enclosingClass.nodeId),
          ];
          let memberDef: SymbolDefinition | undefined;
          let ambiguous = false;
          let hiddenByName = false;
          for (const ownerId of chain) {
            const methodOverloads = model.methods.lookupAllByOwner(ownerId, memberName);
            if (methodOverloads.length > 0) {
              const narrowed = narrowOverloadCandidatesOrUnknown(
                methodOverloads,
                site.arity,
                site.argumentTypes,
                {
                  argumentTypeClasses: site.argumentTypeClasses,
                  conversionRankFn: provider.conversionRankFn,
                  conversionOnlyArgTypePrefixes: provider.conversionOnlyArgTypePrefixes,
                  constraintCompatibility: provider.constraintCompatibility,
                },
              );
              if (
                narrowed === undefined ||
                isOverloadAmbiguousAfterNormalization(narrowed, site.arity)
              ) {
                ambiguous = true;
                break;
              }
              if (narrowed.length === 0) {
                // C++ name hiding: if the derived class declares `f`, base-class
                // overloads named `f` are hidden for member lookup
                // ([basic.lookup.classref]). A non-viable derived overload set
                // therefore terminates lookup instead of falling through to base.
                hiddenByName = true;
                break;
              }
              // Multiple tied survivors with distinct param types (e.g.
              // h(int,double) vs h(double,int) both scoring 2) → ambiguous.
              if (narrowed.length > 1) {
                ambiguous = true;
                break;
              }
              memberDef = narrowed[0] ?? methodOverloads[0];
              break;
            }

            // Field/property lookup intentionally runs only after the method
            // lookup above: in C++ member-name lookup, functions with this
            // name hide same-named base members; we therefore prefer method
            // candidates first and only target a field when no methods with
            // this name exist on the current owner.
            memberDef = model.fields.lookupFieldByOwner(ownerId, memberName);
            if (memberDef !== undefined) {
              break;
            }
          }
          if (ambiguous) {
            options.recordSourceBinding?.(site, {
              status: 'ambiguous',
              targetDefIds: [],
              basis: 'member-lookup-ambiguous',
            });
            handledSites.add(siteKey);
            continue;
          }
          if (hiddenByName) {
            options.recordSourceBinding?.(site, {
              status: 'blocked',
              targetDefIds: [],
              basis: 'member-name-hiding',
            });
            handledSites.add(siteKey);
            continue;
          }
          if (memberDef !== undefined) {
            if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
              handledSites.add(siteKey);
              continue;
            }
            emitResolvedMember(memberDef);
            handledSites.add(siteKey);
            continue;
          }
        }
      }

      // ── Case 1: namespace receiver ───────────────────────────────
      // `namespaceTargets` contains imports, so a local declaration that
      // shadows the import must suppress it — `def f(pkg): pkg.db.query()`
      // calls a method on the PARAMETER, and resolving it through the import
      // emits a wrong edge, not a missing one. The compound-receiver
      // construction path has applied this guard since #2770; Case 1 never did,
      // for dotted and single-segment receivers alike.
      // Map lookup FIRST: it is an O(1) miss for almost every site, and the
      // guard is a scope-chain walk (a Set allocation plus a linear `ownedDefs`
      // scan per level). Guarding before looking up would charge that walk to
      // every explicit-receiver site in every language, for a candidate set
      // that is usually empty. Mirrors the order the compound-receiver
      // construction path already uses.
      const namespaceCandidates = namespaceTargets.get(receiverName);
      let targetFiles: readonly string[] | undefined =
        namespaceCandidates !== undefined &&
        !isNamespaceNameShadowed(
          receiverName,
          site.inScope,
          scopes,
          provider.namespaceSkipsEnclosingClasses,
          site.atRange,
        )
          ? namespaceCandidates
          : undefined;
      const receiverNamespace =
        targetFiles === undefined ? resolveReceiverNamespace?.(site, parsed) : undefined;
      targetFiles ??= receiverNamespace?.targetFiles;
      // Chain walk: `hub.sub.helper()` / `hub.sub.Thing{}` — the receiver is
      // no handle of this file, but its segments reach a module (see
      // `resolveNamespaceChain`). A prefix that ends in a CLASS is Case 2's.
      if (targetFiles === undefined && walkChains && lastTopLevelDot(receiverName) > 0) {
        const cursor = resolveNamespaceChain(
          receiverName,
          site.inScope,
          namespaceTargets,
          site.atRange,
        );
        if (cursor !== undefined && 'files' in cursor) targetFiles = cursor.files;
      }
      if (targetFiles !== undefined && provider.resolveQualifiedReceiverMember === undefined) {
        targetFiles = targetFiles.filter((file) =>
          namespaceImportAllowsMember(
            site.inScope,
            receiverName,
            memberName,
            scopes,
            site.atRange,
            file,
          ),
        );
        sourceBindingGrounded = true;
        // Graph emission historically picks the first package-file hit. An
        // edit needs the complete candidate set at this same namespace tier.
        const namespaceMembers =
          options.recordSourceBinding === undefined
            ? undefined
            : new Map(
                targetFiles.map((targetFile) => [
                  targetFile,
                  lookupNamespaceMember(targetFile, memberName),
                ]),
              );
        const namespaceCandidateIds =
          namespaceMembers === undefined
            ? []
            : [
                ...new Set(
                  [...namespaceMembers.values()].flatMap((definition) =>
                    definition === undefined ? [] : [definition.nodeId],
                  ),
                ),
              ];
        let found = false;
        for (const targetFile of targetFiles) {
          const published =
            namespaceMembers === undefined
              ? lookupNamespaceMember(targetFile, memberName)
              : namespaceMembers.get(targetFile);
          if (published !== undefined) {
            const selected =
              site.kind === 'call' && targetFiles.length === 1
                ? provider.resolveNamespaceCall?.(published, site, scopes)
                : undefined;
            if (suppressProviderResult(selected, site, parsed.filePath)) {
              found = true;
              break;
            }
            const memberDef = selected?.kind === 'resolved' ? selected.definition : published;
            providerSelectedMember = selected?.kind === 'resolved';
            if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
              handledSites.add(siteKey);
              found = true;
              break;
            }
            if (namespaceCandidateIds.length > 1)
              options.recordSourceBinding?.(site, {
                status: 'ambiguous',
                targetDefIds: namespaceCandidateIds,
                basis: 'namespace-member',
              });
            else recordMember(memberDef);
            const ok = tryEmitEdge(
              graph,
              scopes,
              nodeLookup,
              site,
              memberDef,
              // A namespace-qualified construction site (`mod.T{…}`) resolves
              // here like `mod.fn()` does; the provider's opt-in marker keeps
              // it distinguishable from an invocation (see
              // `ScopeResolver.markConstructionSites`).
              constructionSiteReason(
                memberDef.filePath !== parsed.filePath ? 'import-resolved' : 'global',
                site,
                provider.markConstructionSites,
              ),
              seen,
              EdgeConfidence.resolvedReference,
              collapse,
              calleeCapture,
            );
            if (ok) emitted++;
            handledSites.add(siteKey);
            found = true;
            break;
          }
        }
        if (found) continue;
      }

      // ── Case 1.5: qualified namespace-receiver (language-specific) ───
      // Languages whose qualified-name semantics need workspace-wide
      // namespace-scope walking (C++ `outer::foo()`, including inline-
      // namespace transitive traversal) implement `resolveQualifiedReceiverMember`.
      // Runs before Case 2 so namespace receivers don't accidentally match a
      // class with the same simple name.
      const publications =
        targetFiles === undefined
          ? declaredNamespaceValue(receiverName, memberName, site.inScope, scopes, site.atRange)
          : undefined;
      let declared: SymbolDefinition | undefined;
      if (publications?.size === 1) declared = publications.values().next().value?.def;
      else if (publications && site.kind === 'call') {
        declared = overloadedNamespaceMember(publications, site, provider);
      }
      const callable = site.callForm === 'constructor' ? 'Class' : 'Function';
      if (
        publications !== undefined &&
        (!declared || (site.kind === 'call' && declared.type !== callable))
      ) {
        options.recordSourceBinding?.(site, {
          status: publications && publications.size > 1 ? 'ambiguous' : 'blocked',
          targetDefIds: publications && publications.size > 1 ? [...publications.keys()] : [],
          basis: 'namespace-member',
        });
        handledSites.add(siteKey);
        continue;
      }
      const extension = declared ?? provider.resolveExternalReceiverMember?.(site, scopes);
      if (extension || provider.resolveQualifiedReceiverMember !== undefined) {
        sourceBindingGrounded = true;
        const memberDef =
          extension ??
          provider.resolveQualifiedReceiverMember?.(
            receiverName,
            memberName,
            site.inScope,
            scopes,
            parsedFiles,
            site,
          );
        if (memberDef === 'ambiguous') {
          options.recordSourceBinding?.(site, {
            status: 'ambiguous',
            targetDefIds: [],
            basis: 'qualified-member-ambiguous',
          });
          // Same-name ambiguity across inline-namespace children (#1564):
          // suppress edge emission, mark site handled.
          options.recordResolutionOutcome?.({
            kind: 'suppressed',
            phase: 'receiver-bound-calls',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
            reason: 'inline-ns-ambiguous',
            candidateIds: [],
          });
          handledSites.add(siteKey);
          continue;
        }
        if (memberDef !== undefined) {
          if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
            handledSites.add(siteKey);
            continue;
          }
          recordMember(memberDef);
          if (
            declared &&
            (site.kind === 'read' || site.kind === 'write') &&
            options.functionLocalValueDefIds?.has(memberDef.nodeId)
          ) {
            handledSites.add(siteKey);
            continue;
          }
          const ok = tryEmitEdge(
            graph,
            scopes,
            nodeLookup,
            site,
            memberDef,
            memberDef.filePath !== parsed.filePath ? 'import-resolved' : 'global',
            seen,
            EdgeConfidence.resolvedReference,
            collapse,
            calleeCapture,
          );
          if (ok) emitted++;
          handledSites.add(siteKey);
          continue;
        }
      }

      // ── Case 2: class-name receiver ──────────────────────────────
      // A namespace-qualified class (`stdx.PRNG.from_seed()`, `terminal
      // .Terminal.init()`) binds nothing in the caller's scope chain; when the
      // head names a verified namespace, the tail is looked up as that
      // module's member — through the same lookup Case 1 / Case 3 use, so a
      // hub module (a file made only of re-exports) answers when the provider
      // opted in. Only a bare tail is walked here; `ns.Type.field.m()` is the
      // compound resolver's shape.
      sourceBindingGrounded = true;
      const classReceiverCandidate = provider.isBareClassReceiverCandidate;
      const classDef =
        publishedClass ??
        findClassBindingInScope(site.inScope, receiverName, scopes, undefined, {
          onNameFallback,
          position: site.atRange,
          purpose: 'value',
          classCandidateFilter:
            classReceiverCandidate === undefined
              ? undefined
              : (candidate) =>
                  classReceiverCandidate({
                    candidate,
                    spelling: receiverName,
                    inScope: site.inScope,
                    scopes,
                  }),
        }) ??
        (provider.matchTemplateSpecializations !== undefined && receiverName.includes('<')
          ? resolveClassBindingForName(site.inScope, receiverName, scopes, undefined, {
              onNameFallback,
              position: site.atRange,
              purpose: 'value',
              qualifiedTypeSpellings: provider.resolveQualifiedTypeSpellings === true,
              matchTemplateSpecializations: provider.matchTemplateSpecializations,
            })
          : undefined) ??
        resolveNamespaceQualifiedClass(receiverName, site.inScope, namespaceTargets, site.atRange);
      if (classDef !== undefined) {
        const languageResolution = provider.resolveReceiverMember?.(
          classDef,
          memberName,
          site,
          scopes,
          model,
          separateReceiverKinds ? excludeFromClass : undefined,
        );
        if (suppressProviderResult(languageResolution, site, parsed.filePath)) continue;
        providerSelectedMember = languageResolution?.kind === 'resolved';
        const chain = [classDef.nodeId, ...scopes.methodDispatch.mroFor(classDef.nodeId)];
        let memberDef: SymbolDefinition | undefined =
          languageResolution?.kind === 'resolved' ? languageResolution.definition : undefined;
        let ambiguousOwnerId: string | undefined;
        for (const ownerId of memberDef ? [] : chain) {
          let picked: ReturnType<typeof pickFirstNonStaticOnly>;
          if (separateReceiverKinds) {
            picked = pickFirstNonStaticOnly(
              ownerId,
              memberName,
              site,
              model,
              provider,
              excludeFromClass,
            );
          } else if (site.kind === 'call') {
            picked = pickOverload(ownerId, memberName, site, model, provider);
          } else {
            picked = findOwnedMember(ownerId, memberName, model);
          }
          if (picked === STATIC_ONLY_FILTERED) continue;
          if (picked === OVERLOAD_AMBIGUOUS) {
            ambiguousOwnerId = ownerId;
            break;
          }
          if (picked !== undefined) {
            memberDef = picked;
            // The MRO chain is most-derived-first ([classDef, ...ancestors]).
            // If the most-derived definition is arity-incompatible with the
            // call site, PHP throws ArgumentCountError at runtime — it does
            // NOT silently dispatch to an ancestor. Terminate the chain walk
            // so no edge is emitted, rather than falling through to an
            // arity-compatible ancestor (which would be a false positive).
            if (
              narrowOverloadCandidates([memberDef], site.arity, site.argumentTypes).length === 0
            ) {
              memberDef = undefined;
              break;
            }
            break;
          }
        }
        if (ambiguousOwnerId !== undefined) {
          recordReceiverOverloadSuppression(
            options.recordResolutionOutcome,
            parsed.filePath,
            site,
            ambiguousOwnerId,
            memberName,
            model,
            provider,
            options.recordSourceBinding,
            outcomeContext,
            separateReceiverKinds ? excludeFromClass : undefined,
          );
          handledSites.add(siteKey);
          continue;
        }
        // `A.Item{}` / `mod.Outer.Inner{}` — a construction whose member is a
        // type NESTED in the class the receiver names. Neither a method nor a
        // field, so the owner walk above cannot see it; the chain walk's
        // nested-class lookup can (`resolveNamespaceChains`).
        if (memberDef === undefined && walkChains && site.callForm === 'constructor') {
          const nested = findNestedClass(classDef, memberName);
          if (nested !== undefined) {
            if (suppressSelectedInvocation(parsed.filePath, site, nested)) {
              handledSites.add(siteKey);
              continue;
            }
            recordMember(nested);
            const ok = tryEmitEdge(
              graph,
              scopes,
              nodeLookup,
              site,
              nested,
              constructionSiteReason(
                nested.filePath !== parsed.filePath ? 'import-resolved' : 'global',
                site,
                provider.markConstructionSites,
              ),
              seen,
              EdgeConfidence.resolvedReference,
              collapse,
              calleeCapture,
            );
            if (ok) emitted++;
            handledSites.add(siteKey);
            continue;
          }
        }
        if (memberDef !== undefined) {
          if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
            handledSites.add(siteKey);
            continue;
          }
          emitResolvedMember(memberDef);
          handledSites.add(siteKey);
          continue;
        }
      }

      // ── Case 3: dotted typeBinding (`u: models.User`) ────────────
      const typeRef = findReceiverTypeBinding(site.inScope, receiverName, scopes, {
        position: site.atRange,
      });
      let unresolvedValue: TypeRef | undefined;
      function emitCompoundMember(
        resolved: ReturnType<typeof resolveSiteReceiver>,
        producer: SiteReceiverInput['producer'],
        returned: TypeRef | undefined,
      ) {
        if (resolved)
          return emitFoldedMember(resolved.def, resolved.declaredSpelling, resolved.addressable);
        // A selected return can own members without naming a class. Never
        // query the unprojected result for a field or indexed receiver.
        if (!returned || producer?.projectIndexedResult) return false;
        if (
          site.receiverChain !== undefined &&
          (!decodedChain || decodedChain.truncated || decodedChain.steps.at(-1)?.kind !== 'call')
        )
          return false;
        return handleDeclaredMember(returned);
      }
      if (typeRef && handleDeclaredMember(typeRef)) continue;
      // A union (`server: AsyncServer | SyncServer`) names no single class, so
      // none of the cases below can type it and no arm is ever picked. When
      // every arm reaches one declaration of the member, the receiver is typed
      // as the class declaring it and takes Case 4 from there; a dotted arm
      // (`models.A | models.B`, `typing.Union[A, B]`) must not be read as a
      // namespace chain by Case 3 / 3b first.
      const unionOwner = unionOwnerAt(typeRef, parsed.filePath, site, memberName);
      const chainHead = receiverQualifier(typeRef?.rawName, unionOwner);
      let bindingNamespaceFiles: readonly string[] | undefined;
      if (typeRef !== undefined && chainHead !== undefined) {
        sourceBindingGrounded = true;
        const className = typeRef.rawName.slice(chainHead.length + 1);
        const bindingNamespaces = namespaceTargetsAt(
          typeRef.declaredAtScope,
          typeRef.lookupPosition,
        );
        bindingNamespaceFiles = namespaceFilesForBinding(
          typeRef,
          chainHead,
          bindingNamespaces,
          scopes,
          provider.namespaceSkipsEnclosingClasses,
        );
        // With the chain walk the dotted type is resolved as a whole
        // (`x: mod.Outer.Inner`, `t: hub.sub.Thing`); the candidate list then
        // has one entry or none. Without it: the historical one-hop split.
        // A shadowed root must not be revived by a longer dotted handle.
        // A missing root may still be a class binding or a provider-specific prefix.
        const shadowedRoot =
          bindingNamespaces.has(chainHead) && bindingNamespaceFiles === undefined;
        const chainDef3 =
          walkChains && !shadowedRoot
            ? resolveNamespaceQualifiedClass(
                typeRef.rawName,
                typeRef.declaredAtScope,
                bindingNamespaces,
                typeRef.lookupPosition,
              )
            : undefined;
        const targetFiles3 = walkChains ? chainDef3 && [chainDef3.filePath] : bindingNamespaceFiles;
        if (targetFiles3 !== undefined && className.length > 0) {
          let found3 = false;
          for (const targetFile3 of targetFiles3) {
            if (
              !walkChains &&
              !namespaceImportAllowsMember(
                typeRef.declaredAtScope,
                chainHead,
                className,
                scopes,
                typeRef.lookupPosition,
                targetFile3,
              )
            )
              continue;
            const classDef3 = walkChains
              ? chainDef3
              : lookupNamespaceMember(targetFile3, className);
            if (classDef3 !== undefined) {
              const languageResolution =
                provider.receiverMemberLookupCoversAllCalls === true && site.kind === 'call'
                  ? provider.resolveReceiverMember?.(classDef3, memberName, site, scopes, model)
                  : undefined;
              if (suppressProviderResult(languageResolution, site, parsed.filePath)) {
                found3 = true;
                break;
              }
              providerSelectedMember = languageResolution?.kind === 'resolved';
              let picked: ReturnType<typeof pickOverload>;
              if (languageResolution?.kind === 'resolved') picked = languageResolution.definition;
              else if (site.kind === 'call') {
                picked = pickOverload(classDef3.nodeId, memberName, site, model, provider);
              } else picked = findOwnedMember(classDef3.nodeId, memberName, model);
              if (picked === OVERLOAD_AMBIGUOUS) {
                recordReceiverOverloadSuppression(
                  options.recordResolutionOutcome,
                  parsed.filePath,
                  site,
                  classDef3.nodeId,
                  memberName,
                  model,
                  provider,
                  options.recordSourceBinding,
                  outcomeContext,
                );
                handledSites.add(siteKey);
                found3 = true;
                break;
              }
              if (picked !== undefined) {
                const memberDef = picked;
                if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
                  handledSites.add(siteKey);
                  found3 = true;
                  break;
                }
                recordMember(memberDef);
                const ok = tryEmitEdge(
                  graph,
                  scopes,
                  nodeLookup,
                  site,
                  memberDef,
                  // Same marker rule as Case 1 / Case 2: a constructor-form site
                  // reached through a dotted type binding keeps its
                  // ` (constructor)` suffix when the provider opted in; for
                  // every other provider the string is unchanged.
                  constructionSiteReason(
                    memberDef.filePath !== parsed.filePath ? 'import-resolved' : 'global',
                    site,
                    provider.markConstructionSites,
                  ),
                  seen,
                  // Explicit defaults so the trailing capture ctx (#2227 U2) can
                  // be threaded without changing dedup/confidence behavior.
                  EdgeConfidence.resolvedReference,
                  false,
                  calleeCapture,
                );
                if (ok) {
                  emitted++;
                  handledSites.add(siteKey);
                }
                found3 = true;
                break;
              }
            }
          }
          if (found3) continue;
        }
      }

      // ── Case 3b: chain-typebinding (`city → user.get_city`) ──────
      // Also handles compound member-call rawNames (`city → addr.get_city()`)
      // where the rawName includes both `.` and `()` — Ruby's
      // member-call-return captures produce this shape.
      if (typeRef !== undefined && chainHead !== undefined && bindingNamespaceFiles === undefined) {
        sourceBindingGrounded = true;
        // A constructor-inferred binding records the callee of an actual call.
        // Looking up that spelling as a field first can bind an inherited method's
        // declared class instead of the instance on which it was invoked.
        const called = invokedMemberBinding(typeRef);
        const invoked = methodResultForBinding(
          typeRef,
          methodResultProof?.(typeRef.declaredAtScope, typeRef.bindingRange, undefined, () => {
            compoundReceiverUnresolved ||= site.kind === 'call';
          }),
        );
        const bindingOptions = {
          ...fileCompoundOpts,
          lookupPosition: typeRef.lookupPosition,
          inferBoundMethodResults: invoked,
        };
        let resolved = resolveCompoundReceiverTyped(
          called ?? typeRef.rawName,
          typeRef.declaredAtScope,
          scopes,
          index,
          bindingOptions,
        );
        if (resolved === undefined && !called && (!typeRef.rawName.includes('(') || invoked)) {
          resolved = resolveCompoundReceiverTyped(
            typeRef.rawName + '()',
            typeRef.declaredAtScope,
            scopes,
            index,
            { ...bindingOptions, useMethodBody: typeRef.source === 'constructor-inferred' },
          );
        }
        const ownerDef = resolved?.def;
        if (
          resolved !== undefined &&
          ownerDef !== undefined &&
          emitFoldedMember(ownerDef, resolved.declaredSpelling)
        ) {
          continue;
        }
      }

      // ── Case 4: simple typeBinding (`u: U`) ──────────────────────
      if (typeRef !== undefined && chainHead === undefined) {
        sourceBindingGrounded = true;
        // An awaitable WRAPPER spelling (`Future<User>`, kept whole by the
        // language so the un-awaited value is not typed as its result) names
        // no owner: the receiver is recorded as unresolved instead of being
        // erased to whatever workspace class shares the wrapper's name. Same
        // rule as `classOfDeclaredType` in `compound-receiver.ts`, which every
        // fold route goes through; this is the one lookup outside it.
        if (
          provider.elementTypeOf?.(typeRef.declaredSpelling ?? typeRef.rawName, {
            kind: 'await',
          }) !== undefined
        ) {
          options.recordResolutionOutcome?.({
            kind: 'suppressed',
            reason: 'receiver-unresolved',
            candidateIds: [],
            phase: 'receiver-bound-calls',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
            siteKind: site.kind,
          });
          handledSites.add(siteKey);
          continue;
        }
        // A `rawName` the capture layer reduced from a type application is
        // resolved through the application it was written as, so the erasure
        // takes the GROUNDED route rather than binding whatever the workspace
        // declares under that base name — see {@link erasedTypeApplication}.
        const typeApplication = erasedTypeApplication(typeRef);
        const typeLookup: ClassBindingLookup = {
          position: typeRef.lookupPosition,
          purpose: typeRef.lookupPurpose ?? 'type',
          onNameFallback,
          qualifiedTypeSpellings: provider.resolveQualifiedTypeSpellings === true,
          matchTemplateSpecializations: provider.matchTemplateSpecializations,
        };
        const selectedOwner = provider.selectReceiverTypeOwner?.(
          typeRef,
          site,
          scopes,
          model,
          isUnreachableByInstanceDispatch,
        );
        const qualifiedOwner =
          selectedOwner === null
            ? null
            : (selectedOwner ??
              classOfQualifiedTypeSpelling(
                typeRef,
                scopes,
                provider.qualifiedTypeLookupSpelling,
                typeLookup,
                namespaceMemberVisible,
              ));
        let rejectedContextType = false;
        let ownerDef =
          unionOwner ??
          (qualifiedOwner === undefined
            ? classBindingOfSimpleType(typeRef, typeApplication ?? typeRef.rawName, typeLookup)
            : (qualifiedOwner ?? undefined));
        // `findClassBindingInScope(..., typeRef.rawName)` only works when
        // rawName is itself a class symbol reachable through scope bindings.
        // For languages with namespace-style imports (Go), imported types
        // don't create bindings. Fall back to QualifiedNameIndex — single-
        // match wins; ambiguous/missing falls through.
        //
        // NOT for an erased base name. This fallback consults no scope, no
        // import and no module: it binds any name with exactly one workspace
        // definition. That is a defensible last resort for a name the source
        // WROTE — the file named it, so the only question is which declaration
        // it meant — and is not defensible for a name the capture layer
        // MANUFACTURED by erasing type arguments, where the file may never
        // have named it at all. The lookup above already answered that case on
        // grounds; re-asking it here without any would undo them.
        if (ownerDef === undefined && qualifiedOwner !== null && typeApplication === undefined) {
          const qnameIds = qualifiedNameFallbackIds(typeRef.rawName, site.inScope, scopes);
          // Do not let the final reference emitter reconnect a receiver whose
          // only name matches belong to context files outside this pass.
          rejectedContextType =
            qnameIds.length === 0 && scopes.qualifiedNames.get(typeRef.rawName).length > 0;
          if (qnameIds.length === 1) {
            const qdef = scopes.defs.get(qnameIds[0]!);
            if (qdef !== undefined && isClassLike(qdef.type)) {
              const claim = lookupNameClaim(typeRef.declaredAtScope, typeRef.rawName, scopes, {
                position: typeRef.lookupPosition,
                purpose: typeRef.lookupPurpose ?? 'type',
              });
              if (!hasExplicitNameClaim(claim, typeRef.rawName)) {
                ownerDef = qdef;
                sourceBindingGrounded = false;
              }
            }
          }
        }
        // Map for-of tuple bindings (`__MAP_TUPLE_i__:mapId`), callable
        // aliases (`getUser` → User), and other compound-friendly shapes
        // need the compound resolver keyed by the receiver identifier.
        //
        // Not asked for a receiver whose declared type IS an erased type
        // application the grounded lookup just refused. Those shapes are
        // alternatives to a declared type, not readings of one: this receiver
        // HAS a declared type, the question "which class does its base name
        // denote here" was already put and answered "cannot tell", and the
        // compound resolver reaches the same base name through its own
        // scope-free routes (its bare-identifier step re-runs the lookup on
        // `rawName`; its callable-alias step retries the same name as a
        // construction). Asking again by a route that cannot see the grounds
        // would make the refusal decorative.
        if (ownerDef === undefined && qualifiedOwner !== null && typeApplication === undefined) {
          ownerDef = resolveCompoundReceiverClass(
            receiverName,
            site.inScope,
            scopes,
            index,
            // Group A, same reasoning as Case 0 above.
            {
              ...fileCompoundOpts,
              receiverChain: site.receiverChain,
              indexOperandPosition: site.atRange,
            },
          );
        }
        // A context-only or qualified type could not resolve to a visible
        // declaration. Mark the site handled so the fallback reference emitter
        // cannot reconnect it by bare name. Record the unresolved receiver, but
        // omit receiverOrigin because no declaration was established.
        if (
          ownerDef === undefined &&
          (rejectedContextType || qualifiedOwner === null || typeApplication !== undefined)
        ) {
          options.recordResolutionOutcome?.({
            kind: 'suppressed',
            reason: 'receiver-unresolved',
            candidateIds: [],
            callerId: resolveCallerGraphId(
              site.callerScope ?? site.inScope,
              scopes,
              nodeLookup,
              site.atRange,
            ),
            phase: 'receiver-bound-calls',
            filePath: parsed.filePath,
            name: site.name,
            range: site.atRange,
            siteKind: site.kind,
          });
          handledSites.add(siteKey);
          continue;
        }
        if (ownerDef === undefined && typeRef.lookupPurpose === 'value') unresolvedValue = typeRef;
        if (ownerDef !== undefined) {
          const languageResolution = provider.resolveReceiverMember?.(
            ownerDef,
            memberName,
            site,
            scopes,
            model,
            excludeFromInstance,
          );
          if (suppressProviderResult(languageResolution, site, parsed.filePath)) continue;
          providerSelectedMember = languageResolution?.kind === 'resolved';
          const chain = [ownerDef.nodeId, ...scopes.methodDispatch.mroFor(ownerDef.nodeId)];
          let memberDef =
            languageResolution?.kind === 'resolved' ? languageResolution.definition : undefined;
          let ambiguous = false;
          let ambiguousOwnerId: string | undefined;
          // Track whether the chain walk filtered out any static-only
          // candidates. When it did and the chain ended with no
          // legitimate instance member, we mark the site as handled so
          // `emitReferencesViaLookup` doesn't re-emit a wrong target
          // from the pre-resolved reference index (which has no
          // static-only awareness).
          let allFilteredStaticOnly = false;
          // Static-only filter (#1756 / U2): the filter must run INSIDE
          // the chain walk and BEFORE arity narrowing.
          //
          // INSIDE: when a derived owner's only candidates are static-
          // only (Kotlin companion-promoted), `pickFirstNonStaticOnly`
          // returns `undefined` and the loop `continue`s to the next
          // ancestor in the MRO chain — giving a legitimate ancestor
          // instance method a chance to bind. The earlier after-chain
          // filter aborted the entire site instead, producing a false
          // negative whenever the most-derived owner shadowed an
          // ancestor's instance method with a static-only companion
          // member.
          //
          // BEFORE narrowing: filtering survivors of `lookupAllByOwner`
          // (rather than survivors of `narrowOverloadCandidates`) means
          // a same-arity static + instance pair on one owner doesn't
          // collapse to `OVERLOAD_AMBIGUOUS`. Kotlin compile-resolves
          // such a pair unambiguously to the instance method because
          // companion members are not legal instance-dispatch
          // candidates.
          for (const ownerId of memberDef === undefined ? chain : []) {
            const picked = pickFirstNonStaticOnly(
              ownerId,
              memberName,
              site,
              model,
              provider,
              excludeFromInstance,
            );
            if (picked === OVERLOAD_AMBIGUOUS) {
              ambiguous = true;
              ambiguousOwnerId = ownerId;
              break;
            }
            if (picked === STATIC_ONLY_FILTERED) {
              // At least one static-only candidate was filtered out at
              // this owner; remember so we can mark handled if the
              // chain ends with no legitimate match.
              allFilteredStaticOnly = true;
              continue;
            }
            if (picked !== undefined) {
              memberDef = picked;
              break;
            }
            // `picked === undefined` means this owner had no member of
            // this name at all. Walk on to the next ancestor in the
            // MRO chain.
          }
          if (ambiguous) {
            // Suppress and mark handled so `emitReferencesViaLookup`
            // doesn't re-emit the pre-resolved reference. See
            // OVERLOAD_AMBIGUOUS docstring for the upstream cause.
            recordReceiverOverloadSuppression(
              options.recordResolutionOutcome,
              parsed.filePath,
              site,
              ambiguousOwnerId ?? ownerDef.nodeId,
              memberName,
              model,
              provider,
              options.recordSourceBinding,
              outcomeContext,
              excludeFromInstance,
            );
            handledSites.add(siteKey);
            continue;
          }
          if (memberDef === undefined && allFilteredStaticOnly) {
            // The chain ended with no candidates because every viable
            // owner had only static-only members. Mark handled so
            // `emitReferencesViaLookup` doesn't re-emit a wrong target
            // from the pre-resolved reference index. Parallels the old
            // after-chain `isStaticOnly` suppression block.
            handledSites.add(siteKey);
            continue;
          }
          if (memberDef !== undefined) {
            if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
              handledSites.add(siteKey);
              continue;
            }
            const confidence = emitResolvedMember(memberDef);
            // Interface dispatch: when the primary owner is an
            // Interface, emit secondary CALLS edges to every
            // implementing class's same-named method.
            //
            // This case is the one that KNOWS the instantiation: the receiver
            // has a declared type, and `typeApplication` is that type restored
            // to its written `Base<Args>` spelling (`rawName` is the erasure).
            // A language whose `rawName` was never erased carries the arguments
            // itself, so both spellings are read (#2912).
            emitted += emitInterfaceDispatchFor(
              ownerDef,
              memberName,
              memberDef,
              site,
              confidence,
              calleeCapture,
              typeApplication ?? typeRef.rawName,
              parsed.filePath,
            );
            // Always mark handled when the site was resolved, even
            // if the edge was deduplicated (collapse mode), so
            // `emitReferencesViaLookup` doesn't re-emit from the
            // reference index.
            handledSites.add(siteKey);
            continue;
          }

          // Dynamic subtype dispatch for a receiver whose declared owner and
          // ancestors do not define the member. The provider predicate keeps
          // language syntax out of this shared pass; Python opts in only for
          // instance `self` calls made from mixin-style base classes.
          //
          // Multiple concrete subtype implementations are runtime alternatives,
          // not an overload ambiguity, so emit the same bounded fan-out used by
          // interface dispatch. An ambiguity *within* one subtype does not erase
          // proven targets from other subtypes; it marks the site's coverage as
          // partial so callers cannot mistake the emitted set for completeness.
          const subtypeDecision =
            site.kind === 'call' ? missingReceiverSubtypeDecision(typeRef, site) : false;
          if (subtypeDecision !== false) {
            if (subtypeDecision === 'suppress') {
              options.recordResolutionOutcome?.({
                kind: 'suppressed',
                reason: 'receiver-unresolved',
                receiverOrigin: 'in-program',
                candidateIds: [],
                phase: 'receiver-bound-calls',
                filePath: parsed.filePath,
                name: site.name,
                range: site.atRange,
                siteKind: site.kind,
              });
              handledSites.add(siteKey);
              continue;
            }
            const subtypeTargets = new Map<string, SymbolDefinition>();
            const ambiguousCandidateIds = new Set<string>();
            const unknownCompatibilityCandidateIds = new Set<string>();
            const incompleteInheritanceSubtypeIds = new Set<string>();
            const missingMemberSubtypeIds = new Set<string>();
            const visitedSubtypeIds = new Set<string>([ownerDef.nodeId]);
            const subtypeQueue = [ownerDef.nodeId];
            let subtypeHead = 0;

            while (subtypeHead < subtypeQueue.length) {
              const supertypeId = subtypeQueue[subtypeHead++]!;
              for (const subtype of subtypesBySupertypeDefId.get(supertypeId) ?? []) {
                if (visitedSubtypeIds.has(subtype.nodeId)) continue;
                visitedSubtypeIds.add(subtype.nodeId);
                subtypeQueue.push(subtype.nodeId);

                // Prefer a concrete override owned by this subtype. Otherwise
                // take the first inherited provider in MRO order. Python's
                // MRO is C3, so that first provider is the method CPython
                // binds. A later base that also defines the name is hidden,
                // the same way a class-body field hides a method.
                //
                //   class Worker(HookMixin, Helpers): ...
                //
                // `Helpers` is not itself a subtype of HookMixin, so the
                // subtype closure cannot discover it. The MRO is the bridge.
                let subtypeAmbiguous = false;
                let picked: SymbolDefinition | undefined;
                const effectiveOwners = [
                  subtype.nodeId,
                  ...scopes.methodDispatch.mroFor(subtype.nodeId),
                ];
                let unresolvedBaseBeforeOwner = false;
                for (const effectiveOwnerId of effectiveOwners) {
                  if (unresolvedBaseBeforeOwner) {
                    incompleteInheritanceSubtypeIds.add(subtype.nodeId);
                    break;
                  }
                  // A method on this owner still binds before its own bases.
                  // If no member binds here, an unresolved base may precede
                  // every later owner in the runtime MRO.
                  unresolvedBaseBeforeOwner =
                    options.unresolvedInheritanceByClass?.has(effectiveOwnerId) === true;
                  const overloads = model.methods.lookupAllByOwner(effectiveOwnerId, memberName);
                  const field = model.fields.lookupFieldByOwner(effectiveOwnerId, memberName);
                  if (field !== undefined) {
                    ambiguousCandidateIds.add(field.nodeId);
                    for (const overload of overloads) ambiguousCandidateIds.add(overload.nodeId);
                    subtypeAmbiguous = true;
                    break;
                  }
                  if (overloads.length === 0) continue;
                  const candidate = pickFirstNonStaticOnly(
                    effectiveOwnerId,
                    memberName,
                    site,
                    model,
                    provider,
                  );
                  if (candidate === OVERLOAD_AMBIGUOUS) {
                    for (const overload of overloads) ambiguousCandidateIds.add(overload.nodeId);
                    subtypeAmbiguous = true;
                    break;
                  }
                  if (candidate === STATIC_ONLY_FILTERED) continue;
                  if (candidate !== undefined) {
                    if (isDeclarationOnly(candidate)) {
                      // An abstract declaration still binds the name for this
                      // owner. Do not expose a concrete method hidden in a base;
                      // concrete descendants are visited as their own subtypes.
                      ambiguousCandidateIds.add(candidate.nodeId);
                      subtypeAmbiguous = true;
                      break;
                    }
                    if (provider.arityCompatibility(site, candidate) === 'incompatible') {
                      // The owner bound this name. Python-style lookup cannot
                      // skip an incompatible override and expose a hidden base.
                      subtypeAmbiguous = true;
                      break;
                    }
                    const subtypeCompatibility =
                      provider.missingReceiverSubtypeCandidateCompatibility?.(site, candidate, {
                        callerFilePath: parsed.filePath,
                      });
                    if (subtypeCompatibility === 'incompatible') {
                      subtypeAmbiguous = true;
                      break;
                    }
                    if (subtypeCompatibility === 'unknown') {
                      unknownCompatibilityCandidateIds.add(candidate.nodeId);
                      subtypeAmbiguous = true;
                      break;
                    }
                    if (
                      candidate.isDeleted === true ||
                      isUnreachableByInstanceDispatch(candidate)
                    ) {
                      continue;
                    }
                    // First compatible definition in MRO order. Do not keep
                    // scanning: a later base is not the runtime target.
                    picked = candidate;
                    break;
                  }
                }
                if (unresolvedBaseBeforeOwner && picked === undefined && !subtypeAmbiguous) {
                  // The final known owner can have a base absent from the
                  // indexed MRO, leaving this subtype's target unproven.
                  incompleteInheritanceSubtypeIds.add(subtype.nodeId);
                }
                if (subtypeAmbiguous) continue;
                if (picked === undefined) {
                  // This runtime subtype has no proven binding. Preserve
                  // partial coverage even when a sibling supplies a target.
                  missingMemberSubtypeIds.add(subtype.nodeId);
                  continue;
                }
                subtypeTargets.set(picked.nodeId, picked);
              }
            }

            if (ambiguousCandidateIds.size > 0) {
              options.recordResolutionOutcome?.({
                kind: 'suppressed',
                phase: 'receiver-bound-calls',
                filePath: parsed.filePath,
                name: site.name,
                range: site.atRange,
                reason: 'member-lookup-ambiguous',
                candidateIds: [...ambiguousCandidateIds],
                ...callSuppressionIdentities([...ambiguousCandidateIds], site, outcomeContext),
              });
            }

            const allTargets = [...subtypeTargets.values()];
            const coverage = prepareSubtypeDispatchCoverage(
              allTargets,
              new Set([
                ...ambiguousCandidateIds,
                ...unknownCompatibilityCandidateIds,
                ...incompleteInheritanceSubtypeIds,
                ...missingMemberSubtypeIds,
              ]),
              MAX_INTERFACE_DISPATCH_FANOUT,
            );
            const targets = coverage.targets;
            if (coverage.droppedTargets.length > 0) {
              dispatchFanoutSkipped += coverage.droppedTargets.length;
              if (dispatchFanoutSkippedNames.length < MAX_REPORTED_SKIPPED_INTERFACES) {
                const dropped = coverage.droppedTargets
                  .slice(0, 5)
                  .map((target) => target.qualifiedName ?? target.nodeId);
                const omitted = coverage.droppedTargets.length - dropped.length;
                dispatchFanoutSkippedNames.push(
                  `${ownerDef.qualifiedName ?? ownerDef.nodeId}.${memberName} (${allTargets.length} targets; ` +
                    `dropped: ${dropped.join(', ')}${omitted > 0 ? `, +${omitted} more` : ''})`,
                );
              }
            }

            for (const target of targets) {
              const ok = tryEmitEdge(
                graph,
                scopes,
                nodeLookup,
                site,
                target,
                'interface-dispatch',
                seen,
                EdgeConfidence.subtypeDispatch,
                collapse,
                calleeCapture,
              );
              if (ok) {
                emitted++;
              }
            }

            if (coverage.recordUnresolved) {
              options.recordResolutionOutcome?.({
                kind: 'suppressed',
                reason: 'receiver-unresolved',
                receiverOrigin: 'in-program',
                candidateIds: coverage.missingCandidateIds,
                phase: 'receiver-bound-calls',
                filePath: parsed.filePath,
                name: site.name,
                range: site.atRange,
                siteKind: site.kind,
              });
            }
            handledSites.add(siteKey);
            continue;
          }
        }
      }

      // ── Case 5: value-receiver bridge (object-literal services) ──
      // When prior cases couldn't resolve the receiver as a class or
      // type binding, fall back to value-binding resolution. Covers:
      //
      //   export const fooService = { getUser(id) {...} };
      //   import { fooService } from './service';
      //   fooService.getUser(id);   // ← resolve here
      //
      // `fooService` is a `Const`/`Variable` (not class-like, no typeBinding
      // for unannotated literals), so Cases 2-4 skip it. Scope-resolution
      // defs for non-class values carry a synthetic id, so we translate to
      // the canonical graph node ID via `resolveDefGraphId` before owner-
      // indexed lookup — the parser writes the graph node ID as `ownerId`
      // on the method symbol-table entry to match.
      //
      // Object-literal methods do not carry a `qualifiedName` (no class
      // owner to seed it), so the picked def cannot round-trip through
      // `tryEmitEdge` → `resolveDefGraphId`. We use
      // `tryEmitEdgeWithExplicitTargetId` instead, passing `picked.nodeId`
      // directly — same dedup-key shape, collapse-flag honoring, and
      // caller resolution as `tryEmitEdge`.
      sourceBindingGrounded = true;
      // An explicitly unbound bare receiver cannot acquire a declaration
      // through the graph's simple-name fallback. Typed cases ran above.
      const valueDef =
        site.propertyOwner?.name === '' &&
        !site.receiverChain &&
        site.explicitReceiver?.name === receiverName
          ? undefined
          : findValueBindingInScope(site.inScope, receiverName, scopes);
      if (valueDef !== undefined) {
        const valueOwner = valueReceiverOwner(valueDef, typeRef, scopes);
        const ownerGraphId =
          resolveDefGraphId(valueOwner.filePath, valueOwner, nodeLookup) ?? valueOwner.nodeId;
        const picked = pickOverload(ownerGraphId, memberName, site, model, provider);
        if (picked === OVERLOAD_AMBIGUOUS) {
          recordReceiverOverloadSuppression(
            options.recordResolutionOutcome,
            parsed.filePath,
            site,
            ownerGraphId,
            memberName,
            model,
            provider,
            options.recordSourceBinding,
            outcomeContext,
          );
          handledSites.add(siteKey);
          continue;
        }
        if (picked !== undefined) {
          if (suppressSelectedInvocation(parsed.filePath, site, picked)) {
            handledSites.add(siteKey);
            continue;
          }
          // Static-only filter (#1756 / U3): unlike Case 4 there's no
          // MRO chain to walk here — Case 5 dispatches on a single
          // owner via `pickOverload`. When the picked candidate is
          // static-only (Kotlin companion-promoted), suppress the
          // edge entirely and mark the site handled so
          // `emitReferencesViaLookup` doesn't re-emit a wrong target
          // from the pre-resolved reference index. Matches the after-
          // chain handled-marker semantic used by Case 4's
          // all-filtered fall-through.
          if (provider.isStaticOnly?.(picked) === true) {
            handledSites.add(siteKey);
            continue;
          }
          const reason =
            site.kind === 'write' || site.kind === 'read'
              ? site.kind
              : picked.filePath !== parsed.filePath
                ? 'import-resolved'
                : 'global';
          const confidence = receiverAccessConfidence(site.kind);
          recordMember(picked);
          const ok = tryEmitEdgeWithExplicitTargetId(
            graph,
            scopes,
            nodeLookup,
            site,
            picked.nodeId,
            reason,
            seen,
            confidence,
            collapse,
            calleeCapture,
          );
          if (ok) emitted++;
          handledSites.add(siteKey);
          continue;
        }
      }

      // ── Case 6: class-level (static) member receiver ─────────────
      // `Holder.repo.save(u)` — the receiver `Holder.repo` reaches a value
      // through a CLASS-LEVEL member. Both routes that type a compound
      // receiver (the structural fold and the text cascade) read the same
      // place for the `repo` hop: the owning class scope's `typeBindings`.
      // A scope has ONE `typeBindings` map with no static/instance split, so
      // a language that declares both `p` and `static p` cannot record both
      // — and at least two resolve that collision by not recording the
      // static one at all, leaving `Holder.repo` with nothing to type
      // against. A language that nests its class-level members in a scope of
      // their own (a companion/singleton body) lands in the same place from
      // the other direction: the binding exists, but not in the scope keyed
      // by the class the receiver names. Both were MEASURED as emitting no
      // edge at all, generic field and non-generic control alike.
      //
      // The definition side does not have that ambiguity: a class-level
      // member and an instance member of one name are two distinct defs, and
      // the graph node carries both `isStatic` and the member's declared
      // type. So this case types the receiver off the DEF rather than off a
      // typeBinding, and needs no scope-tree change to do it.
      //
      // ── WHY THIS CANNOT MINT A STATIC-TARGETED EDGE ────────────────────
      //
      // `Holder.repo` is a static FIELD whose TYPE is `Repo`; the value it
      // holds is an INSTANCE. So "reached through a class-level member" says
      // nothing about the target: `save` is looked up with the ordinary
      // `pickFirstNonStaticOnly` instance walk that Cases 0/3b/4 use, and a
      // static-only `save` is skipped exactly as it is there. A genuine
      // static CALL (`Repo.create()`) never arrives here — its receiver is a
      // bare class name with no dot, which Case 2 owns and this case's
      // two-part receiver requirement excludes.
      //
      // The `isStatic === true` requirement on the FIELD is the load-bearing
      // guard in the other direction: the head resolved to the class itself,
      // so only a class-level member is reachable through it, and an
      // instance field of the same name must not be substituted. That is a
      // POSITIVE selection among the defs that exist, never a filter that
      // deletes otherwise-valid targets — the distinction that matters for a
      // language whose singleton/companion members all carry `isStatic` from
      // their OWNER type, where the flag being set is precisely what makes
      // reaching them through the type name correct.
      //
      // Runs LAST, and only for a receiver Case 0 already declined
      // (`compoundReceiverUnresolved`): a site any earlier case resolved
      // keeps that answer, so this can only turn a missing edge into an edge
      // and never retarget an existing one. Contract Invariant I4 holds —
      // nothing above moved.
      if (compoundReceiverUnresolved) {
        sourceBindingGrounded = true;
        const staticMemberReceiver = splitClassLevelMemberReceiver(
          receiverName,
          site.receiverChain,
        );
        const headClass =
          staticMemberReceiver === undefined
            ? undefined
            : findClassBindingInScope(
                site.inScope,
                staticMemberReceiver.headName,
                scopes,
                undefined,
                { position: site.atRange, purpose: 'value', onNameFallback },
              );
        // The head must be the CLASS ITSELF, not a value that happens to
        // share its name — the same `currentIsClassConstant` test the text
        // cascade makes before it treats a head as a class constant. A head
        // with a type binding is an instance and its members are typed by
        // the routes above.
        if (
          staticMemberReceiver !== undefined &&
          headClass !== undefined &&
          findReceiverTypeBinding(site.inScope, staticMemberReceiver.headName, scopes, {
            position: site.atRange,
          }) === undefined
        ) {
          const field = classFieldPosition(headClass, staticMemberReceiver.memberName);
          const receiverClass = field?.def;
          if (receiverClass !== undefined) {
            const languageResolution =
              provider.receiverMemberLookupCoversAllCalls === true && site.kind === 'call'
                ? provider.resolveReceiverMember?.(receiverClass, memberName, site, scopes, model)
                : undefined;
            if (suppressProviderResult(languageResolution, site, parsed.filePath)) continue;
            providerSelectedMember = languageResolution?.kind === 'resolved';
            const chain = [
              receiverClass.nodeId,
              ...scopes.methodDispatch.mroFor(receiverClass.nodeId),
            ];
            let memberDef =
              languageResolution?.kind === 'resolved' ? languageResolution.definition : undefined;
            let ambiguousOwnerId: string | undefined;
            for (const ownerId of memberDef === undefined ? chain : []) {
              const picked = pickFirstNonStaticOnly(ownerId, memberName, site, model, provider);
              if (picked === OVERLOAD_AMBIGUOUS) {
                ambiguousOwnerId = ownerId;
                break;
              }
              // Same skip-and-walk-on as Case 4: a static-only candidate at
              // this owner must not block an ancestor's instance member.
              if (picked === STATIC_ONLY_FILTERED || picked === undefined) continue;
              memberDef = picked;
              break;
            }
            if (ambiguousOwnerId !== undefined) {
              recordReceiverOverloadSuppression(
                options.recordResolutionOutcome,
                parsed.filePath,
                site,
                ambiguousOwnerId,
                memberName,
                model,
                provider,
                options.recordSourceBinding,
                outcomeContext,
                provider.isStaticOnly,
              );
              handledSites.add(siteKey);
              continue;
            }
            if (memberDef !== undefined) {
              if (suppressSelectedInvocation(parsed.filePath, site, memberDef)) {
                handledSites.add(siteKey);
                continue;
              }
              const confidence = emitResolvedMember(memberDef);
              // The receiver's declared type can be an Interface exactly as
              // in Cases 0/3b/4 — an interface-typed static field is the
              // canonical service-locator shape — so it fans out the same
              // way. Omitting it would make the static spelling emit fewer
              // targets than the identical instance field, which is the very
              // spelling-dependence #2829/#2842 closed elsewhere.
              // The field's DECLARED type is the spelling the source wrote, so
              // its arguments are available here exactly as in Case 4 (#2912).
              emitted += emitInterfaceDispatchFor(
                receiverClass,
                memberName,
                memberDef,
                site,
                confidence,
                calleeCapture,
                field?.declaredType,
                parsed.filePath,
              );
              handledSites.add(siteKey);
              continue;
            }
          }
        }
      }

      // The member of an unshadowed host value cannot be a same-named local.
      // Only suppress fallback after exhausting exact receiver evidence above.
      if (
        site.kind !== 'call' &&
        options.externalReceiverNames?.has(receiverName) &&
        baseName !== undefined &&
        lookupNameClaim(site.inScope, baseName, scopes, {
          position: site.atRange,
          purpose: 'value',
        }).status === 'absent'
      ) {
        handledSites.add(siteKey);
        continue;
      }

      // #2744: the site survived every case with a compound receiver we could
      // not type, so the call is dropped with no candidate. Record it here —
      // after the cases, so a site a later case resolved is never reported —
      // keyed by the MEMBER name, which is the only thing still known about a
      // dropped site (its callee is unknown by definition, so the drop cannot
      // be attributed to any target symbol).
      // Every resolving case `continue`s, so a handled key here came from an
      // earlier site or pre-seeding; it hides this drop only when that site
      // was a duplicate capture of this one.
      const hiddenByEarlierSite = handledSites.has(siteKey) && earlierAtKey !== 'shared-key';
      if (
        !hiddenByEarlierSite &&
        (compoundReceiverUnresolved ||
          receiverNamespace !== undefined ||
          // #3498: a plain receiver bound to a namespace call the analyzer
          // could not type (`x = ns.untyped()`) is a drop too, not an exact miss.
          (typeRef !== undefined &&
            BARE_TYPE_NAME_RE.test(receiverName) &&
            (bindsNamespaceCallable(typeRef, namespaceTargets) ||
              bindsQualifiedCallable(typeRef)))) &&
        provider.isModuleExportAssignment?.(site, scopes, parsed) !== true
      ) {
        options.recordResolutionOutcome?.(
          unresolvedReceiverOutcome(
            site,
            parsed.filePath,
            decodedChain,
            receiverNamespace?.callResultOrigin.isDefinite === false
              ? 'unknown'
              : classifyReceiverOrigin(
                  receiverNamespace === undefined ? decodedChain : undefined,
                  receiverNamespace?.callResultOrigin.inScope ?? site.inScope,
                  receiverNamespace?.callResultOrigin.name ?? receiverName,
                  site.name,
                  scopes,
                  receiverOriginEvidence,
                  site.atRange,
                ),
          ),
        );
      }

      // DART-11: a bare receiver whose nearest binder declares it WITHOUT a
      // type. The type walk stopped at that binder (an enclosing scope's type
      // for the same spelling is not this receiver's type), so every case above
      // declined and this pass emitted nothing for the site. Record why, naming
      // the binder. Diagnostic only, and it does not claim the site: the
      // type-driven routes after this pass honour the same stop (`lookupCore`
      // skips the lexical step for a named receiver and its type step stops at
      // the binder; the PHP name fallback checks it itself), but a name-only
      // route can still add an edge — a tear-off read (`final t = cs.save;`)
      // keeps the member-name `ACCESSES` edge it had before this change.
      // Bare names only: a compound receiver keeps the #2744 drop above, whose
      // counts feed `unresolvedReceiverMembers`.
      if (!hiddenByEarlierSite && !compoundReceiverUnresolved && receiverNamespace === undefined) {
        recordUntypedReceiver(
          site,
          parsed.filePath,
          scopes,
          typeRef,
          unresolvedValue,
          provider,
          options.recordResolutionOutcome,
        );
      }
    }
  }

  return { emitted, dispatchFanoutSkipped, dispatchFanoutSkippedNames };
}

/** Explain a dropped simple receiver after all member resolution routes have run. */
function recordUntypedReceiver(
  site: ReferenceSite,
  filePath: string,
  scopes: ScopeResolutionIndexes,
  typeRef: TypeRef | undefined,
  unresolvedValue: TypeRef | undefined,
  provider: ReceiverBoundProviderSubset,
  record: ResolutionOutcomeRecorder | undefined,
): void {
  if (
    !record ||
    site.receiverChain !== undefined ||
    (typeRef !== undefined && unresolvedValue === undefined)
  )
    return;
  const name = site.explicitReceiver?.name;
  if (name === undefined) return;
  const binder = findUntypedReceiverBinder(
    site.inScope,
    name,
    scopes,
    { position: site.atRange },
    unresolvedValue,
  );
  const base = {
    kind: 'suppressed' as const,
    candidateIds: [],
    phase: 'receiver-bound-calls' as const,
    filePath,
    name: site.name,
    range: site.atRange,
    siteKind: site.kind,
  };
  if (binder !== undefined) {
    record({
      ...base,
      reason: 'receiver-type-unresolved',
      declineDetail: 'untyped-binder',
      binderScopeId: binder.id,
    });
  } else if (
    typeRef === undefined &&
    reportsUnboundReceiver(provider, name, site) &&
    BARE_TYPE_NAME_RE.test(name)
  ) {
    record({ ...base, reason: 'receiver-unresolved' });
  }
}

/** A receiver of the exact shape `<name>.<name>` — a head and ONE member
 *  hop — as split by {@link splitClassLevelMemberReceiver}. */
interface ClassLevelMemberReceiver {
  readonly headName: string;
  readonly memberName: string;
}

/**
 * Split a receiver into `Head` + one member hop, or decline.
 *
 * The STRUCTURE decides when the capture layer minted a chain: exactly one
 * step, and that step a FIELD. A `call` step is a different shape entirely
 * (`Holder.make().save()` — the value comes from a return type, which the
 * routes above already own), and an `await`/`index` step transforms the value
 * in a way a field's declared type does not describe.
 *
 * Without a chain the receiver TEXT answers, and only in the one spelling that
 * cannot be read two ways: two bare identifiers around a single dot. Anything
 * carrying a call, a subscript, a second dot or a decoration declines rather
 * than being parsed here — re-deriving structure from text is what the chain
 * exists to replace, and a second, looser text parser beside the cascade's own
 * would drift from it.
 */
function splitClassLevelMemberReceiver(
  receiverText: string,
  receiverChain: string | undefined,
): ClassLevelMemberReceiver | undefined {
  const decoded = decodeReceiverChain(receiverChain);
  if (decoded !== undefined) {
    if (decoded.truncated || decoded.steps.length !== 1) return undefined;
    const step = decoded.steps[0];
    if (step === undefined || step.kind !== 'field') return undefined;
    return { headName: decoded.baseReceiverName, memberName: step.name };
  }
  const match = TWO_PART_RECEIVER_RE.exec(receiverText);
  if (match === null) return undefined;
  const [, headName, memberName] = match;
  if (headName === undefined || memberName === undefined) return undefined;
  return { headName, memberName };
}

/** `Holder.repo` and nothing looser — see {@link splitClassLevelMemberReceiver}. */
const TWO_PART_RECEIVER_RE = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/;

/** How an earlier site in the same file relates to this one's position key. */
export type EarlierSiteAtKey = 'new-key' | 'shared-key' | 'repeated-site';

/** Record a site's identity (receiver and member) at its start `siteKey` and say
 *  what was there before: nothing, a different call starting at the same
 *  position, or this same site (a duplicate capture). One map entry per key;
 *  a Set only on a collision. */
export function recordSiteMember(
  identitiesByKey: Map<string, string | Set<string>>,
  siteKey: string,
  identity: string,
): EarlierSiteAtKey {
  const seen = identitiesByKey.get(siteKey);
  if (seen === undefined) {
    identitiesByKey.set(siteKey, identity);
    return 'new-key';
  }
  if (typeof seen === 'string') {
    if (seen === identity) return 'repeated-site';
    identitiesByKey.set(siteKey, new Set([seen, identity]));
    return 'shared-key';
  }
  if (seen.has(identity)) return 'repeated-site';
  seen.add(identity);
  return 'shared-key';
}

/** Resolve a member by name on a class def, narrowing by argument
 *  types when multiple overloads share the name. Falls back to the
 *  first-seen def (legacy `findOwnedMember` semantics) when there's
 *  no narrowing signal or when `argumentTypes` is unavailable. */
function pickOverload(
  ownerId: string,
  memberName: string,
  site: ParsedFile['referenceSites'][number],
  model: SemanticModel,
  provider: ReceiverBoundProviderSubset,
): SymbolDefinition | typeof OVERLOAD_AMBIGUOUS | undefined {
  const overloads = model.methods.lookupAllByOwner(ownerId, memberName);
  if (overloads.length === 0) {
    // Non-callable member (field / property / variable) — ACCESSES
    // write/read sites target these too. Fall back to the field
    // registry so owner-scoped attribute access resolves.
    return model.fields.lookupFieldByOwner(ownerId, memberName);
  }
  return pickReceiverOverload(overloads, site, provider);
}

/** Only signatures of one lexical declaration form an overload family.
 * An export collision across bodies or local aliases stays ambiguous. */
function overloadedNamespaceMember(
  members: NonNullable<ReturnType<typeof declaredNamespaceValue>>,
  site: ReferenceSite,
  provider: ReceiverBoundProviderSubset,
) {
  const first = members.values().next().value;
  if (!first) return;
  const signatures: SymbolDefinition[] = [];
  for (const { scope, local, def } of members.values()) {
    if (scope !== first.scope || local !== first.local || def.type !== 'Function') return;
    if (def.isOverloadSignature) signatures.push(def);
  }
  if (signatures.length + 1 < members.size) return;
  const selected = pickReceiverOverload(signatures, site, provider);
  if (selected !== OVERLOAD_AMBIGUOUS) return selected;
}

/** Only a single proven survivor can authorize the receiver edge. */
function pickReceiverOverload(
  overloads: readonly SymbolDefinition[],
  site: ParsedFile['referenceSites'][number],
  provider: ReceiverBoundProviderSubset,
): SymbolDefinition | typeof OVERLOAD_AMBIGUOUS | undefined {
  const rank = provider.conversionRankFn;
  const candidates = narrowOverloadCandidatesOrUnknown(overloads, site.arity, site.argumentTypes, {
    argumentTypeClasses: site.argumentTypeClasses,
    conversionRankFn:
      overloads.length === 1 && rank?.rankOverloadedReceiversOnly ? undefined : rank,
    conversionOnlyArgTypePrefixes: provider.conversionOnlyArgTypePrefixes,
    constraintCompatibility: provider.constraintCompatibility,
  });
  return candidates?.length === 1 ? candidates[0] : OVERLOAD_AMBIGUOUS;
}

/**
 * Sentinel returned by `pickOverload` when narrowing leaves >1 candidate
 * sharing identical normalized parameter-types. Callers should suppress
 * the CALLS edge AND mark the site as handled so `emitReferencesViaLookup`
 * does not re-emit from the pre-resolved reference index. See
 * `pickOverload` JSDoc for the upstream cause (per-language normalizer
 * collapses distinct types in arity-metadata).
 */
export const OVERLOAD_AMBIGUOUS = Symbol('overload-ambiguous');

/**
 * All members with this name on the queried owner were excluded for the
 * receiver. The chain walk continues with the next owner. Instance lookup
 * remembers this result to suppress a later fallback to an excluded member.
 */
const STATIC_ONLY_FILTERED = Symbol('static-only-filtered');

/** A static method and an instance field (or the reverse) may legally share a name. */
function pickDataMember(
  methods: readonly SymbolDefinition[],
  fields: readonly SymbolDefinition[],
  exclude: (candidate: SymbolDefinition) => boolean | undefined,
): SymbolDefinition | typeof STATIC_ONLY_FILTERED | undefined {
  const field = fields.find((candidate) => !exclude(candidate));
  if (field) return field;
  const method = methods.find((candidate) => !exclude(candidate));
  if (method) return method;
  return fields.length || methods.length ? STATIC_ONLY_FILTERED : undefined;
}

/**
 * Looks up a member on one owner and applies `excludeMember` before
 * narrowing overloads. The default predicate excludes static-only members
 * for instance calls. A class receiver can supply the opposite predicate
 * to select static members. Providers that separate both receiver kinds
 * apply the predicate to fields that could shadow an inherited method.
 *
 * Returns `undefined` for an absent member and `STATIC_ONLY_FILTERED` when
 * the predicate excludes every candidate. An ambiguous set of surviving
 * overloads returns `OVERLOAD_AMBIGUOUS`.
 */
function pickFirstNonStaticOnly(
  ownerId: string,
  memberName: string,
  site: ParsedFile['referenceSites'][number],
  model: SemanticModel,
  provider: ReceiverBoundProviderSubset,
  excludeMember = provider.isStaticOnly,
  filterFieldsByExclude = false,
): SymbolDefinition | typeof OVERLOAD_AMBIGUOUS | typeof STATIC_ONLY_FILTERED | undefined {
  const rawOverloads = model.methods.lookupAllByOwner(ownerId, memberName);
  if (
    site.kind !== 'call' &&
    provider.languageProvider?.separateStaticAndInstanceMethods &&
    excludeMember
  ) {
    return pickDataMember(
      rawOverloads,
      model.fields.lookupAllByOwner(ownerId, memberName),
      excludeMember,
    );
  }
  if (rawOverloads.length === 0) {
    const fields = model.fields.lookupAllByOwner(ownerId, memberName);
    if (!fields.length) return undefined;
    // Reads and writes are filtered as calls are (#4216): a value of the
    // owner's type does not carry a static field either, so `c.count` on
    // `c: C` is not `static count`, and `op.eq` on `op: FilterOp` is not the
    // enum member (the field extractor marks enum members static).
    if (
      excludeMember &&
      (filterFieldsByExclude || provider.languageProvider?.separateStaticAndInstanceMethods)
    )
      return fields.find((field) => !excludeMember(field)) ?? STATIC_ONLY_FILTERED;
    return fields[0];
  }
  const overloads =
    excludeMember === undefined
      ? rawOverloads
      : rawOverloads.filter((candidate) => excludeMember(candidate) !== true);
  if (overloads.length === 0) {
    // Every candidate was static-only; the caller (Case 4 chain walk)
    // should walk on to the next owner AND remember that filtering
    // happened so it can mark the site handled if the whole chain
    // ends with no legitimate match.
    return STATIC_ONLY_FILTERED;
  }
  return pickReceiverOverload(overloads, site, provider);
}

type UnionArmMember =
  | SymbolDefinition
  | typeof OVERLOAD_AMBIGUOUS
  | typeof STATIC_ONLY_FILTERED
  | undefined;

/**
 * The class that declares a member for EVERY arm of a union receiver type.
 *
 * An incomplete MRO prefix cannot prove a common declaration. The
 * answer is the owner of the member when all arms stop at one declaration,
 * so the caller's own chain walk then finds that declaration on its first
 * step. `undefined` when an arm names no visible class, when an arm has no
 * such member or an ambiguous one, or when two arms stop at different
 * declarations (each overrides it): a union is not a reason to guess.
 */
function sharedMemberOwnerOfUnion(
  union: UnionReceiver,
  memberOnOwner: (ownerId: string) => UnionArmMember,
  scopes: ScopeResolutionIndexes,
  incompleteBases: ReadonlySet<string> | undefined,
): SymbolDefinition | undefined {
  if (union.arms.length < 2) return undefined;
  let shared: { ownerId: string; member: SymbolDefinition } | undefined;
  for (const arm of union.arms) {
    const found = memberDeclarationOnArm(arm, memberOnOwner, scopes, incompleteBases);
    if (found === undefined || (shared && shared.member.nodeId !== found.member.nodeId)) {
      return undefined;
    }
    shared = found;
  }
  if (shared === undefined || !union.acceptsMember(shared.member)) return undefined;
  return scopes.defs.get(shared.ownerId);
}

/** An unindexed base can intercept dispatch before the next known owner. */
function memberDeclarationOnArm(
  arm: SymbolDefinition,
  memberOnOwner: (ownerId: string) => UnionArmMember,
  scopes: ScopeResolutionIndexes,
  incompleteBases: ReadonlySet<string> | undefined,
): { ownerId: string; member: SymbolDefinition } | undefined {
  for (const ownerId of [arm.nodeId, ...scopes.methodDispatch.mroFor(arm.nodeId)]) {
    const picked = memberOnOwner(ownerId);
    if (picked === OVERLOAD_AMBIGUOUS || picked === STATIC_ONLY_FILTERED) return undefined;
    if (picked !== undefined) return { ownerId, member: picked };
    if (incompleteBases?.has(ownerId)) return undefined;
  }
  return undefined;
}

/** Lexical closures inherit the receiver up to its owner or the next class boundary. */
function hasClassStaticReceiver(start: ScopeId, { scopeTree }: ScopeResolutionIndexes): boolean {
  let scope = scopeTree.getScope(start);
  while (scope && scope.kind !== 'Class') {
    if (scope.ownsReceivers?.size) return scope.lookupPolicy?.ownsClassStaticReceiver === true;
    scope = scopeTree.getParent(scope.id);
  }
  return false;
}

type ClassStaticResolution =
  | { readonly kind: 'handled' }
  | { readonly kind: 'no-enclosing-class' }
  | { readonly kind: 'ambiguous'; readonly ownerId: string }
  | {
      readonly kind: 'resolved';
      readonly memberDef: SymbolDefinition | undefined;
      readonly providerSelected: boolean;
    };

function edgeReasonForMember(
  siteKind: ReferenceSite['kind'],
  memberFilePath: string,
  callerFilePath: string,
): 'write' | 'read' | 'import-resolved' | 'global' {
  if (siteKind === 'write' || siteKind === 'read') return siteKind;
  return memberFilePath !== callerFilePath ? 'import-resolved' : 'global';
}

interface ClassStaticMemberParams {
  readonly ownedScopeId: ScopeId;
  readonly memberName: string;
  readonly site: ReferenceSite;
  readonly filePath: string;
  readonly scopes: ScopeResolutionIndexes;
  readonly model: SemanticModel;
  readonly provider: ReceiverBoundProviderSubset;
  readonly excludeFromClass: (def: SymbolDefinition) => boolean;
  readonly suppressProviderResult: (
    result: ReceiverMemberResolution | undefined,
    site: ReferenceSite,
    filePath: string,
  ) => boolean;
}

function resolveClassStaticMember(params: ClassStaticMemberParams): ClassStaticResolution {
  const {
    ownedScopeId,
    memberName,
    site,
    filePath,
    scopes,
    model,
    provider,
    excludeFromClass,
    suppressProviderResult,
  } = params;
  const enclosingClass = findEnclosingClassDef(ownedScopeId, scopes, {
    stopAtUnnamedClass: true,
  });
  if (enclosingClass === undefined) return { kind: 'no-enclosing-class' };
  const languageResolution =
    site.kind === 'call'
      ? provider.resolveReceiverMember?.(
          enclosingClass,
          memberName,
          site,
          scopes,
          model,
          excludeFromClass,
        )
      : undefined;
  if (suppressProviderResult(languageResolution, site, filePath)) return { kind: 'handled' };
  const resolvedByProvider =
    languageResolution?.kind === 'resolved' &&
    !excludeFromClass(languageResolution.dispatchMember ?? languageResolution.definition)
      ? languageResolution.definition
      : undefined;
  if (resolvedByProvider !== undefined) {
    return { kind: 'resolved', memberDef: resolvedByProvider, providerSelected: true };
  }
  const chain = [enclosingClass.nodeId, ...scopes.methodDispatch.mroFor(enclosingClass.nodeId)];
  for (const ownerId of chain) {
    const picked = pickClassStaticMember(
      ownerId,
      memberName,
      site,
      model,
      provider,
      excludeFromClass,
    );
    if (picked === OVERLOAD_AMBIGUOUS) return { kind: 'ambiguous', ownerId };
    if (picked === STATIC_ONLY_FILTERED || picked === undefined) continue;
    return { kind: 'resolved', memberDef: picked, providerSelected: false };
  }
  return { kind: 'resolved', memberDef: undefined, providerSelected: false };
}

/**
 * Resolve a static-side member (method or field) owned by `ownerId`, rejecting
 * all instance members (`excludeMember(def) === true`) across calls, reads,
 * and writes regardless of `separateStaticAndInstanceMethods`.
 */
function pickClassStaticMember(
  ownerId: string,
  memberName: string,
  site: ParsedFile['referenceSites'][number],
  model: SemanticModel,
  provider: ReceiverBoundProviderSubset,
  excludeMember: (def: SymbolDefinition) => boolean,
): SymbolDefinition | typeof OVERLOAD_AMBIGUOUS | typeof STATIC_ONLY_FILTERED | undefined {
  if (site.kind !== 'call') {
    return pickDataMember(
      model.methods.lookupAllByOwner(ownerId, memberName),
      model.fields.lookupAllByOwner(ownerId, memberName),
      excludeMember,
    );
  }
  const pickedMethod = pickFirstNonStaticOnly(
    ownerId,
    memberName,
    site,
    model,
    provider,
    excludeMember,
    true,
  );
  if (pickedMethod !== STATIC_ONLY_FILTERED) return pickedMethod;
  // A static callable field (`static fn = () => {}`) can coexist with an instance method.
  const staticField = model.fields
    .lookupAllByOwner(ownerId, memberName)
    .find((field) => !excludeMember(field));
  return staticField ?? STATIC_ONLY_FILTERED;
}

function suppressDeletedCallTarget(
  record: ResolutionOutcomeRecorder | undefined,
  filePath: string,
  site: ParsedFile['referenceSites'][number],
  target: SymbolDefinition,
  recordSourceBinding?: SourceBindingRecorder,
): boolean {
  if (site.kind !== 'call' || target.isDeleted !== true) return false;
  recordSourceBinding?.(site, {
    status: 'blocked',
    targetDefIds: [target.nodeId],
    basis: 'selected-callable-deleted',
  });
  record?.({
    kind: 'suppressed',
    phase: 'receiver-bound-calls',
    filePath,
    name: site.name,
    range: site.atRange,
    reason: 'selected-callable-deleted',
    candidateIds: [target.nodeId],
  });
  return true;
}

function recordReceiverOverloadSuppression(
  record: ResolutionOutcomeRecorder | undefined,
  filePath: string,
  site: ParsedFile['referenceSites'][number],
  ownerId: string,
  memberName: string,
  model: SemanticModel,
  provider: ReceiverBoundProviderSubset,
  recordSourceBinding: SourceBindingRecorder | undefined,
  identityContext: CallOutcomeContext,
  // The filter the pick used, so the list matches the side the receiver reaches.
  excludeMember?: (def: SymbolDefinition) => boolean | undefined,
): void {
  if (record === undefined && recordSourceBinding === undefined) return;
  const overloads = model.methods
    .lookupAllByOwner(ownerId, memberName)
    .filter((def) => excludeMember?.(def) !== true);
  const { candidates: narrowed, unresolved } = narrowOverloads(
    overloads,
    site.arity,
    site.argumentTypes,
    {
      argumentTypeClasses: site.argumentTypeClasses,
      conversionRankFn: provider.conversionRankFn,
      conversionOnlyArgTypePrefixes: provider.conversionOnlyArgTypePrefixes,
      constraintCompatibility: provider.constraintCompatibility,
    },
  );
  const candidates = narrowed.length ? narrowed : overloads;
  const reason = suppressionReasonForOverload(narrowed, site.arity, {
    unresolved,
    conversionRankFn: provider.conversionRankFn,
    argumentTypes: site.argumentTypes,
  });
  let status: 'unresolved' | 'blocked' | 'ambiguous' = 'ambiguous';
  if (reason === 'overload-unknown') status = 'unresolved';
  else if (reason === 'overload-inapplicable') status = 'blocked';
  recordSourceBinding?.(site, {
    status,
    targetDefIds: candidates.map((candidate) => candidate.nodeId),
    basis: reason,
  });
  record?.({
    kind: 'suppressed',
    phase: 'receiver-bound-calls',
    filePath,
    name: site.name,
    range: site.atRange,
    reason,
    candidateIds: candidates.map((d) => d.nodeId),
    ...callSuppressionIdentities(
      candidates.map((d) => d.nodeId),
      site,
      identityContext,
      true,
      candidates,
    ),
  });
}
