/**
 * C# `ScopeResolver` registered in `SCOPE_RESOLVERS` and consumed by
 * the generic `runScopeResolution` orchestrator (RFC #909 Ring 3).
 *
 * Second migration after Python — see `pythonScopeResolver` for the
 * canonical shape.
 */

import { resolveCsharpIndexedInvocation } from './indexed-invocations.js';
import { qualifiedAwaitedResult } from './interpret.js';
import { reportExplicitInvocations } from './explicit-invocations.js';
import type { ParsedFile, ScopeId, TypeRef } from 'gitnexus-shared';
import { CLASS_KINDS, makeScopeId, SupportedLanguages } from 'gitnexus-shared';
import { csharpStorageMro, mirrorCsharpInheritedStorage } from './inherited-storage.js';
import { compareCodeUnits } from '../../../../lib/utils.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import {
  populateClassOwnedMembers,
  resolveSameNamespaceInheritanceBase,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import {
  constructorNamesFor,
  csharpTypeDeclarations,
  csharpQualifiedHeritageTypePattern,
  csharpTupleTypeOperands,
  csharpOverrideTypeNeedsScope,
  csharpFrameworkTypeNeedsScope,
  resolveCsharpQualifiedConstructor,
  populateCsharpNamespacePrefixes,
} from './qualified-type-names.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  canonicalizeWorkspaceBindings,
  canonicalModuleExports,
} from '../../scope-resolution/scope/canonicalize-bindings.js';
import {
  normalizeCsharpNullableSignature,
  specializeCsharpNullableFormal,
} from './nullable-heritage.js';
import {
  canonicalName,
  csharpSystemKeyword,
  CSHARP_PREDEFINED_TYPE_ALIASES,
} from './identifiers.js';
import { indexCsharpStaticValues } from './static-index-values.js';
import { indexCsharpIndexerBases } from './indexer-bases.js';
import { csharpProvider } from '../csharp.js';
import {
  csharpArityCompatibility,
  csharpMergeBindings,
  resolveCsharpImportTarget,
  type CsharpResolveContext,
} from './index.js';
import { prepareCsharpCallTypes, resolveUtf8FreeCall, resolveUtf8MemberCall } from './utf8-call.js';
import { csharpIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { loadCsharpResolutionConfig, type CsharpResolutionConfig } from './resolution-config.js';
import { unwrapCsharpElementType, validateCsharpIndexElement } from './accessor-unwrap.js';
import { csharpCallResultElementType, csharpProjectedReceiverOwner } from './call-result-types.js';
import { populateCsharpDelegateInputs } from './delegate-inputs.js';
import { emitRazorViewComponentEdges } from './razor-view-components.js';
import { populateCsharpArgumentTypes } from './member-arguments.js';
import {
  rejectConstructedTypeConstraint,
  resolveCsharpReceiverChain,
} from './constructed-member.js';
import { populateCsharpConversionShapes } from './conversion-shapes.js';
import { markNativeIntegerParameters } from './native-integers.js';
import {
  csharpConversionRank,
  rejectCsharpUnqualifiedArguments,
  resolveCsharpArrayMember,
  resolveCsharpExtensionMember,
  selectCsharpExtensionReceiver,
} from './extension-methods.js';
import { resolveCsharpConstruction, resolveCsharpNamedCall } from './invocation-members.js';

const declarationImports = new WeakMap<
  readonly ParsedFile[],
  ReadonlyMap<string, readonly string[]>
>();

function filesByDeclaration(
  parsedFiles: readonly ParsedFile[],
): ReadonlyMap<string, readonly string[]> {
  const cached = declarationImports.get(parsedFiles);
  if (cached) return cached;
  const filesByName = new Map<string, Set<string>>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!CLASS_KINDS.includes(def.type) && def.type !== 'Namespace') continue;
      const qualified =
        def.namespacePrefix && !def.qualifiedName?.startsWith(def.namespacePrefix + '.')
          ? def.namespacePrefix + '.' + def.qualifiedName
          : def.qualifiedName;
      if (!qualified) continue;
      const key = qualified.replaceAll('@', '');
      const paths = filesByName.get(key) ?? new Set<string>();
      paths.add(parsed.filePath);
      filesByName.set(key, paths);
    }
  }
  const declarations = new Map(
    [...filesByName].map(([name, paths]) => [name, [...paths].sort(compareCodeUnits)]),
  );
  declarationImports.set(parsedFiles, declarations);
  return declarations;
}

function* partialPrimaries(files: readonly ParsedFile[]) {
  for (const file of files) {
    for (const scope of file.scopes) {
      if (scope.kind !== 'Class') continue;
      const primary = scope.ownedDefs.find(
        (def) =>
          def.type === 'Constructor' && def.valueNamespaceRestrictions?.includes('partial-primary'),
      );
      if (primary) yield { file, scopeId: scope.id, primary };
    }
  }
}

function completePrimaryVisibility(
  graph: KnowledgeGraph,
  files: readonly ParsedFile[],
  lookup: GraphNodeLookup,
  config?: CsharpResolutionConfig,
): void {
  for (const { file, scopeId, primary } of partialPrimaries(files)) {
    const id = resolveDefGraphId(file.filePath, primary, lookup);
    const node = id ? graph.getNode(id) : undefined;
    if (node?.label !== 'Constructor') continue;
    const visibility = constructorNamesFor(files, config).primaryVisibility(file, scopeId);
    if (visibility) node.properties.visibility = visibility;
    else delete node.properties.visibility;
  }
}

type AwaitedOwner = { scope: ScopeId; spelling: string; uniqueMethod: boolean };
const awaitedResultOwners = new WeakMap<
  ScopeResolutionIndexes,
  ReadonlyMap<string, AwaitedOwner>
>();

// Inferred locals copy the return binding, and disk scopes deserialize it.
// Both preserve the producer's lookup position even when the local range changes.
function returnDeclarationKey(ref: TypeRef): string | undefined {
  const pos = ref.lookupPosition;
  return pos && `${ref.declaredAtScope}:${pos.startLine}:${pos.startCol}`;
}

// The module has only one return slot per name. A local copied from that slot
// does not prove which overload or declaring class supplied the return.
function uniqueMethodNames(file: ParsedFile): Map<string, boolean> {
  const names = new Map<string, boolean>();
  for (const def of file.localDefs) {
    if (def.type !== 'Method' || !def.qualifiedName) continue;
    const name = canonicalName(def.qualifiedName.slice(def.qualifiedName.lastIndexOf('.') + 1));
    names.set(name, !names.has(name));
  }
  return names;
}

// A missing or ambiguous owner must block the ordinary short-name fallback.
function awaitedResultOwner(groups: ReturnType<typeof csharpTypeDeclarations>) {
  if (groups?.length !== 1 || groups[0].length !== 1) return null;
  const owner = groups[0][0];
  const spelling = owner.qualifiedName?.split('.').at(-1);
  if (!owner.declarationRange || !spelling) return null;
  const scope = makeScopeId({
    filePath: owner.filePath,
    kind: 'Class',
    range: owner.declarationRange,
  });
  return { scope, spelling };
}

/** Method returns are hoisted to the module. Resolve their written qualifiers
 * at the declaration, where aliases and enclosing namespaces are visible. */
function populateAwaitedResultTypes(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  config: unknown,
): void {
  const owners = new Map<string, AwaitedOwner>();
  for (const file of files) {
    const module = file.scopes.find((scope) => scope.id === file.moduleScope);
    if (!module) continue;
    let unique: Map<string, boolean> | undefined;
    for (const [name, ref] of module.typeBindings) {
      const result = qualifiedAwaitedResult(ref);
      if (result === undefined) continue;
      const method =
        ref.bindingRange &&
        makeScopeId({ filePath: file.filePath, kind: 'Function', range: ref.bindingRange });
      const groups = method && csharpTypeDeclarations(result, file, method, files, config);
      const owner = awaitedResultOwner(groups);
      const key = returnDeclarationKey(ref);
      if (!key || !owner) continue;
      unique ??= uniqueMethodNames(file);
      owners.set(key, { ...owner, uniqueMethod: unique.get(name) === true });
    }
  }
  if (owners.size) awaitedResultOwners.set(indexes, owners);
}

const csharpScopeResolver: ScopeResolver = {
  moduleExports: (parsed) => canonicalModuleExports(parsed, canonicalName),
  populateWorkspaceReferences: (parsedFiles, context) => {
    canonicalizeWorkspaceBindings(parsedFiles, canonicalName);
    populateCsharpDelegateInputs(parsedFiles, context.resolutionConfig);
    markNativeIntegerParameters(parsedFiles, context.resolutionConfig, context.fileContents);
    populateCsharpArgumentTypes(parsedFiles, context.resolutionConfig);
    populateCsharpConversionShapes(parsedFiles, context.resolutionConfig);
  },
  // Construction is keyword-prefixed: `new Service(db).doWork()` (#2708).
  constructionSyntax: { keyword: 'new' },
  language: SupportedLanguages.CSharp,
  languageProvider: csharpProvider,
  importEdgeReason: 'csharp-scope: using',

  loadResolutionConfig: (repoPath) => loadCsharpResolutionConfig(repoPath),

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig, context) => {
    // A using names a declaration, independently of its containing filename.
    // Prefer the already-extracted namespace identity; file suffixes are only
    // the fallback for imports with no source declaration in this workspace.
    const target = targetRaw.replace(/^global::/, '').replace(/@/g, '');
    const exactFiles = context && filesByDeclaration(context.parsedFiles).get(target);
    if (exactFiles?.length) return exactFiles;
    const config = resolutionConfig as CsharpResolutionConfig | undefined;
    const ws: CsharpResolveContext = {
      fromFile,
      allFilePaths,
      csharpConfigs: config?.csharpConfigs,
      namespaces: config?.namespaces,
    };
    // `WorkspaceIndex` is an opaque `unknown` placeholder in the
    // shared contract, so `ws` passes structurally without a cast.
    return resolveCsharpImportTarget(
      { kind: 'namespace', localName: '_', importedName: '_', targetRaw },
      ws,
    );
  },

  // C# shadowing: local > using > using static. The per-scope id is
  // unused by the C# implementation (shadowing is computed purely
  // from the binding tier), so we don't need to synthesize a Scope.
  mergeBindings: (existing, incoming) => [...csharpMergeBindings([...existing, ...incoming])],

  // Adapter: csharpArityCompatibility uses (def, callsite); the
  // contract is (callsite, def).
  arityCompatibility: (callsite, def) => csharpArityCompatibility(def, callsite),

  qualifiedHeritageTypePattern: csharpQualifiedHeritageTypePattern,
  heritageTypeOperands: csharpTupleTypeOperands,
  resolveQualifiedConstructor: resolveCsharpQualifiedConstructor,
  resolveConstructorCall: resolveCsharpConstruction,
  needsScopedOverrideType: csharpOverrideTypeNeedsScope,
  needsHeritageTypeNormalization: (type) =>
    type.includes('[') || type.includes('(') || csharpFrameworkTypeNeedsScope(type),
  specializeNullableHeritageFormal: specializeCsharpNullableFormal,
  normalizeNullableHeritageSignature: normalizeCsharpNullableSignature,

  buildMro: csharpStorageMro,
  mirrorNamespaceTypeBindings: mirrorCsharpInheritedStorage,

  populateOwners: (parsed: ParsedFile) => {
    populateClassOwnedMembers(parsed);
    // Sidecar-only namespace tagging (does NOT touch qualifiedName) so the
    // qualified constructor resolver can break same-tail collisions like
    // `new B.Foo()` by matching the explicit qualifier (#2046).
    populateCsharpNamespacePrefixes(parsed);
  },

  // C# uses `base` for super-class dispatch, not `super`. Match as a
  // plain identifier (no `()` call like Python's `super(...)`) — `base`
  // is a keyword-like receiver, not a callable.
  isSuperReceiver: (text) => text.trim() === 'base',

  // Same-namespace cross-file visibility — C# makes every type
  // declared in `namespace X` visible to other files declaring the
  // same namespace, without any `using` directive. See
  // `namespace-siblings.ts` for the implementation.
  populateNamespaceSiblings: (files, indexes, inputs) => {
    prepareCsharpCallTypes(files, indexes, inputs);
    populateAwaitedResultTypes(files, indexes, inputs.resolutionConfig);
    indexCsharpIndexerBases(files, indexes.scopeTree);
    indexCsharpStaticValues(files, indexes.scopeTree);
  },

  // Extension methods: `order.WithTax(rate)` dispatches to a static
  // `WithTax(this Order order, decimal rate)` in an imported static class when
  // `Order` declares no applicable member of that name. See
  // `extension-methods.ts` for the lookup rules.
  resolveReceiverMember: (owner, name, site, scopes, model, exclude) => {
    const literal = resolveUtf8MemberCall(owner, name, site, scopes, model, exclude);
    if (literal && literal.kind !== 'inapplicable') return literal;
    const constraint = rejectConstructedTypeConstraint(owner, site, scopes);
    if (constraint) return constraint;
    const indexed = () => resolveCsharpIndexedInvocation(owner, name, site, scopes, model);
    // Extension lookup can return its input rejection unchanged. Supply the
    // indexed member's evidence there too, while still allowing an extension.
    const rejection = literal && (indexed() ?? literal);
    return (
      resolveCsharpExtensionMember(owner, name, site, scopes, model, rejection) ??
      rejection ??
      indexed()
    );
  },
  resolveUnqualifiedCall: (site, scopes, model) =>
    resolveUtf8FreeCall(site, scopes) ??
    rejectCsharpUnqualifiedArguments(site, scopes, model) ??
    resolveCsharpNamedCall(site, scopes, model),
  resolveDeclaredReceiverMember: resolveCsharpArrayMember,
  resolveReceiverChainOwner: resolveCsharpReceiverChain,
  selectReceiverTypeOwner: (...args) => {
    // A null projection rules out a concrete owner. Only an unhandled
    // receiver can fall through to aliases and extension lookup.
    const owner = csharpProjectedReceiverOwner(...args);
    return owner === undefined ? selectCsharpExtensionReceiver(...args) : owner;
  },
  // Also run it for compound receivers (`cart.Current.WithTax(..)`,
  // `cart.Latest().IsLarge()`); the hook declines for `base.` itself.
  receiverMemberLookupCoversAllCalls: true,

  // Keep uncertain arguments opaque when comparing ordinary overloads.
  conversionRankFn: csharpConversionRank,
  isBareConstructorCandidatePlausible: csharpIsGlobalNameFallbackPlausible,

  // The inheritance pre-pass runs before those siblings exist, so a base
  // declared in another file of the SAME named namespace binds here. Exact
  // namespace only (the `namespacePrefix` sidecar from `populateOwners`):
  // enclosing-namespace and global visibility stay with the shared chain.
  resolveImplicitInheritanceBase: (baseName, derivingClass, scopes, site) =>
    resolveSameNamespaceInheritanceBase(
      baseName,
      derivingClass,
      scopes,
      (def) => def.namespacePrefix,
      // This provider captures type parameters for every class-like declaration.
      (def) =>
        site !== undefined &&
        (def.typeParameters?.length ?? 0) === (site.typeArguments?.length ?? 0),
    ),
  isBareClassReceiverCandidate: ({ candidate, spelling, inScope, scopes }) => {
    if (candidate.typeParameters === undefined || candidate.typeParameters.length === 0)
      return true;
    if (spelling.includes('.') || spelling.includes('<') || spelling.includes('::')) return true;
    if (candidate.qualifiedName?.split('.').at(-1) !== spelling) return true;
    const claim = lookupNameClaim(inScope, spelling, scopes, { purpose: 'value' });
    if (claim.imports.some((edge) => edge.kind === 'alias')) return true;
    const visited = new Set<ScopeId>();
    let current: ScopeId | null = inScope;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const scope = scopes.scopeTree.getScope(current);
      if (scope === undefined) break;
      if (scope.kind === 'Class' && scope.ownedDefs.some((def) => def.nodeId === candidate.nodeId))
        return true;
      current = scope.parent;
    }
    return false;
  },

  // A method with the same name elsewhere cannot supply a missing receiver.
  reportUnboundReceiverCalls: true,

  // C# is statically typed — type information is reliable. Field-
  // fallback heuristic stays off (the type-binding layer already
  // produces precise owner types); return-type propagation on is fine
  // since signatures are authoritative.
  fieldFallbackOnMethodLookup: false,
  propagatesReturnTypesAcrossImports: true,

  // `data.Values` / `data.Keys` on Dictionary-like receivers unwrap
  // to the value / key element type. Other languages use method-call
  // syntax for the same access and leave this hook undefined.
  elementTypeOf: unwrapCsharpElementType,
  callResultElementType: csharpCallResultElementType,
  indexValidationElementType: validateCsharpIndexElement,

  // C# matches legacy DAG by collapsing member-call CALLS edges to
  // `(caller, target)` — multiple `g.Greet(...)` sites from Main
  // yield ONE edge, not one per site.
  collapseMemberCallsByCallerTarget: true,
  freeCallsRequireInstanceOwnership: true,

  // C# hoists method return-type bindings to the enclosing Module
  // scope so `propagateImportedReturnTypes` can mirror them across
  // files. The compound-receiver walker needs to walk up from the
  // class scope to find them; see the contract field for rationale.
  hoistTypeBindingsToModule: true,
  // A module slot is shared by same-named methods. The declared result
  // must belong to the receiver at this particular step of a call chain.
  hoistedTypeBindingsRequireOwner: true,
  qualifiedTypeLookupSpelling: (ref, indexes) => {
    if (qualifiedAwaitedResult(ref) === undefined) return undefined;
    const key = returnDeclarationKey(ref);
    if (!key || !indexes) return null;
    const owner = awaitedResultOwners.get(indexes)?.get(key);
    if (!owner) return null;
    const atDeclaration =
      ref.bindingRange?.startLine === ref.lookupPosition?.startLine &&
      ref.bindingRange?.startCol === ref.lookupPosition?.startCol;
    return atDeclaration || owner.uniqueMethod ? owner : null;
  },

  // `IValidator<string>` and `IValidator<String>` are one instantiation, so the
  // dispatch fan-out must not read them as two (#2912). See the alias table.
  normalizeTypeArgument: normalizeCsharpTypeArgument,

  // Razor views stay out of the C# parser. Bind literal ViewComponent names
  // only onto in-repo classes (Spring-style: skip the SDK type, hop to the
  // workspace implementor).
  emitPostResolutionEdges: (graph, parsedFiles, nodeLookup, indexes, ctx) => {
    reportExplicitInvocations(parsedFiles, indexes, nodeLookup, ctx.recordResolutionOutcome);
    const config = ctx.resolutionConfig as CsharpResolutionConfig | undefined;
    completePrimaryVisibility(graph, parsedFiles, nodeLookup, config);
    emitRazorViewComponentEdges(
      graph,
      parsedFiles,
      nodeLookup,
      config?.razorViewComponents,
      ctx.fileContents,
    );
  },
};

const CSHARP_SYSTEM_QUALIFIER = /^(?:global::)?System\./;

/**
 * C# predefined type aliases — the 15 keywords the language defines as exact
 * synonyms for `System` types (`string` ≡ `System.String`), plus `nint`/`nuint`.
 * A codebase mixing the spellings is common enough that StyleCop ships a rule
 * about it (SA1121), so the two forms genuinely meet across files.
 *
 * Keyword → BCL simple name; anything else is returned unchanged, including the
 * BCL names themselves (already canonical) and any qualified spelling, which is
 * compared as written.
 *
 * A workspace may legally declare its OWN type named `String`, which shadows the
 * BCL simple name; this table then reads `IValidator<String>` as the `string`
 * instantiation and KEEPS that implementor in the fan-out. Deliberate, and the
 * safe direction: the alternative is pruning on the belief that two spellings
 * differ, which is the missing-edge failure `generic-instantiation.ts` is built
 * to avoid. Resolving instead of normalizing cannot settle it either — the
 * identity comparison needs a `definitionId` from BOTH sides, and a built-in
 * name has none, so "built-in versus workspace-declared" would be a new prune
 * with no positive evidence behind it. The result is one surplus edge in a
 * shape that is rare on its own terms, i.e. exactly the pre-#2912 fan-out for
 * that pair and no worse.
 */
function normalizeCsharpTypeArgument(name: string): string {
  const named = name.trim();
  // A keyword answers immediately: `string` → `String`.
  const aliased = CSHARP_PREDEFINED_TYPE_ALIASES.get(named);
  if (aliased !== undefined) return aliased;
  // Otherwise the `System.` qualifier is dropped so the fully-qualified
  // spelling of a predefined type meets that keyword: `System.String` →
  // `String` ≡ `string` → `String`. The optional `global::` alias qualifier goes
  // with it — `import-decomposer` already unwraps that spelling elsewhere, and
  // leaving it on would make `global::System.String` unequal to `string` and
  // prune a live implementor.
  //
  // ONLY when what remains is a predefined type. `System.Custom` is an ordinary
  // type that happens to live in `System`, and answering `Custom` for it would
  // equate it with an unrelated `Custom` elsewhere in the workspace. Returned as
  // written instead, which sends it to the identity comparison — the step that
  // can actually tell two declarations apart.
  const bare = named.replace(CSHARP_SYSTEM_QUALIFIER, '');
  return bare !== named && csharpSystemKeyword('System.' + bare) !== undefined ? bare : named;
}

export { csharpScopeResolver };
