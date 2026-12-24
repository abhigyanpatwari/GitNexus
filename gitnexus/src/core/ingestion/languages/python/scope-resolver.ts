/**
 * Python `ScopeResolver` registered in `SCOPE_RESOLVERS` and consumed
 * by the generic `runScopeResolution` orchestrator.
 *
 * The provider is a thin wiring object — Python's specific bits
 * (super recognizer, LEGB merge precedence, Python's relative-import
 * resolver, C3 method resolution) plug into `runScopeResolution`.
 *
 * Migration reference: when bringing up the next language
 * (TypeScript / Java / Kotlin / Ruby), copy this file's structure —
 * implement the 6 required `ScopeResolver` fields, optionally toggle
 * the 2 booleans, and register in `scope-resolution/pipeline/registry.ts`.
 */

import { emitPythonLifetimes, pythonLifetimeBindingSites } from './resource-lifetime-resolution.js';
import type { ParsedFile, ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import { stripTrailingCallSuffix } from '../../utils/template-arguments.js';
import { extractElementTypeFromString } from '../../type-extractors/shared.js';
import {
  pythonInvocationRejection,
  registerInvocationFacts,
  resolvePythonPropertyInvocation,
  resolvePythonSubscript,
} from './invocation.js';
import { isValueDefinitionLabel } from '../../utils/ast-helpers.js';
import { buildMro, c3LinearizeStrategy } from '../../scope-resolution/passes/mro.js';
import { populateClassOwnedMembers } from '../../scope-resolution/scope/walkers.js';
import type {
  ArityVerdict,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  registerPythonKeyDefinitions,
  INDEXED_CONTAINERS,
  pythonIndexedElement,
  pythonStandardContainer,
  pythonIndexedTypeName,
  pythonNamedIndexValidation,
} from './index-declarations.js';
import { pythonProvider } from '../python.js';
import { pythonResultType } from './interpret.js';
import { isEntryOfCallResult, pythonManagerEntryType } from './context-managers.js';
import { expandPythonWildcardNames, pythonModuleExports } from './expand-wildcards.js';
import { pythonUnionClasses } from './union-receiver.js';
import {
  isPythonImportedModule,
  pythonNamespaceReceiverPaths,
  pythonNamespaceBindingIdentity,
  pythonArityCompatibility,
  pythonMergeBindings,
  resolvePythonImportTarget,
  type PythonResolveContext,
} from './index.js';
import {
  registerPythonImplicitMethodResults,
  pythonCallBindsToMember,
  resolvePythonChainedMember,
  pythonSubtypeCallPositionalCount,
  pythonSubtypePositionalCapacity,
} from './subtype-dispatch.js';
import { applyPythonCaptureSideChannel } from './module-accessors.js';
import { createPythonReceiverNamespaceResolver } from './module-accessor-resolution.js';

/**
 * Python subtype dispatch is deliberately limited to instance receiver facts.
 * Private names are class-mangled and cannot be matched by their source
 * spelling across an eventual subtype. Argument-shape proof is candidate-level
 * because it needs both the call-site and target-method capture facts.
 */
export function pythonMissingReceiverSubtypeDecision(
  typeRef: TypeRef,
  context: {
    readonly receiverBindingIsStatic: boolean | undefined;
    readonly memberName: string;
    readonly callArity: number | undefined;
  },
): boolean | 'suppress' {
  if (typeRef.source !== 'self' || context.receiverBindingIsStatic !== false) return false;
  const isPrivateName = context.memberName.startsWith('__') && !context.memberName.endsWith('__');
  if (isPrivateName) return 'suppress';
  return true;
}

/** Additive compatibility proof for Python's missing-member subtype candidates. */
export function pythonMissingReceiverSubtypeCandidateCompatibility(
  callerFilePath: string,
  callsite: Pick<ReferenceSite, 'atRange'>,
  candidate: SymbolDefinition,
): ArityVerdict {
  const positionalCount = pythonSubtypeCallPositionalCount(callerFilePath, callsite.atRange);
  if (positionalCount === undefined) return 'unknown';

  const capacity = pythonSubtypePositionalCapacity(candidate);
  const minimum = candidate.requiredParameterCount;
  const maximum = candidate.parameterCount;
  if (capacity === undefined || minimum === undefined || maximum === undefined) return 'unknown';
  if (positionalCount < minimum || positionalCount > maximum) return 'incompatible';
  return positionalCount <= capacity ? 'compatible' : 'incompatible';
}

const pythonScopeResolver: ScopeResolver = {
  postResolutionBindingSites: pythonLifetimeBindingSites,
  emitPostResolutionEdges: emitPythonLifetimes,
  // A free call naming a class constructs it: `Service(db).do_work()` (#2708).
  constructionSyntax: { bare: true },
  language: SupportedLanguages.Python,
  // Imported names on a package's __init__.py are addressable as module members.
  namespaceExportsIncludeImportedNames: true,
  importsBindAtLexicalScope: true,
  moduleExports: pythonModuleExports,
  filterWildcardNames: (scope, names, files) => expandPythonWildcardNames(scope, files, names),
  namespaceBindingIdentity: pythonNamespaceBindingIdentity,
  namespaceSkipsEnclosingClasses: true,
  createReceiverNamespaceResolver: createPythonReceiverNamespaceResolver,
  ownedMembersBindAtModuleScope: false,
  suppressReceiverLookup: (typeRef) => typeRef.source === 'decorator-unknown',
  // Only awaited sites need the exact callee's return. Leave ordinary
  // constructors and module accessors on their existing resolution paths.
  callResultAssignmentApplies: ({ element }) =>
    element === 'await' || element === 'await-iteration',
  callResultElementType(_callee, returned, route, indexes) {
    const spelling = pythonResultType(returned.declaredSpelling ?? returned.rawName);
    const name = pythonIndexedTypeName(spelling);
    if (route === 'await') {
      return name
        ? { ...returned, rawName: name, declaredSpelling: spelling }
        : { ...returned, rawName: spelling };
    }
    // Iterating a mapping yields its keys. Indexing still selects its values.
    if (route !== 'await-iteration' || !name) return;
    const container = pythonStandardContainer(
      name,
      {
        indexes,
        scope: returned.declaredAtScope,
        position: returned.lookupPosition,
      },
      'iteration',
    );
    if (!container) return;
    // A fixed tuple can yield different types at different positions.
    if (
      /(?:^|\.)[Tt]uple$/.test(container) &&
      spelling.includes(',') &&
      !/,\s*\.\.\.\s*\]$/.test(spelling)
    )
      return;
    const rawName = extractElementTypeFromString(spelling, 'first');
    if (!rawName) return;
    const { declaredSpelling: _container, ...element } = returned;
    return { ...element, rawName };
  },
  languageProvider: pythonProvider,
  populateNamespaceSiblings(files, scopes) {
    registerPythonImplicitMethodResults(files, scopes);
    registerInvocationFacts(files, scopes);
    registerPythonKeyDefinitions(files, scopes.scopeTree);
  },
  importEdgeReason: 'python-scope: import',

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, _resolutionConfig, context) => {
    // Pass the orchestrator's stable run-level `ReadonlySet` straight through
    // (no per-import copy). The Python resolver chain only reads the set, and
    // `getPythonFileIndex` memoizes its index on the set's identity via a
    // WeakMap — so the index is built once per run and reused across every
    // import. Copying here (the previous `new Set(allFilePaths)`) handed a
    // fresh identity to every import, defeating that cache (PR #1918 review P1).
    const ws: PythonResolveContext = {
      fromFile,
      allFilePaths,
      parsedFiles: context?.parsedFiles,
    };
    // `WorkspaceIndex` is an opaque `unknown` placeholder in the
    // shared contract, so `ws` passes structurally without a cast.
    return resolvePythonImportTarget(
      context?.parsedImport ?? { kind: 'namespace', localName: '_', importedName: '_', targetRaw },
      ws,
    );
  },

  isNamespaceImport: (parsedImport, targetFile, fromFile) =>
    isPythonImportedModule(parsedImport, targetFile, fromFile),

  // `import a.b.c` binds only `a`, yet makes `a`, `a.b` and `a.b.c` all
  // callable — each naming a different file. Without this the absolute-import
  // style is invisible to the call graph, and the root key points at the leaf
  // module instead of the package (#2826).
  namespaceReceiverPaths: pythonNamespaceReceiverPaths,

  // Python LEGB precedence: local > import/namespace/reexport > wildcard.
  // The per-scope id is unused by pythonMergeBindings (tier ordering
  // is computed purely from BindingRef.origin), so we don't need to
  // synthesize a Scope.
  mergeBindings: (existing, incoming) => [...pythonMergeBindings([...existing, ...incoming])],

  // Adapter: pythonArityCompatibility predates RegistryProviders and
  // uses (def, callsite). ScopeResolver contract is (callsite, def).
  // Wrapper kept to honor both contracts without altering the legacy
  // shape that LanguageProvider.arityCompatibility consumes.
  arityCompatibility: (callsite, def) => pythonArityCompatibility(def, callsite),

  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, c3LinearizeStrategy),

  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  applyCaptureSideChannel: applyPythonCaptureSideChannel,

  // Only the first selector in super().build().run() dispatches on the parent.
  isSuperReceiver: (text) =>
    text.startsWith('super') && text.endsWith(')') && stripTrailingCallSuffix(text) === 'super',

  resolveReceiverMember(owner, name, site, scopes, model, excludeMember) {
    if (site.callForm === 'index') return resolvePythonSubscript(owner, name, scopes, model);
    return (
      resolvePythonPropertyInvocation(owner, name, site, scopes, model) ??
      resolvePythonChainedMember(owner, name, site, scopes, model, excludeMember)
    );
  },
  receiverMemberLookupCoversAllCalls: true,

  // A variable or field identifies storage. Its callable value needs a
  // separate target before that declaration can appear in the call graph.
  invocationRejection: (target, site, filePath, scopes) =>
    isValueDefinitionLabel(target.type) || target.type === 'Property'
      ? 'unknown'
      : pythonInvocationRejection(target, site, filePath, scopes),

  // A mixin may call a method supplied only by its eventual concrete class.
  // Resolve the callable that DEFINED the binding, rather than the innermost
  // caller, so a class receiver inherited by a closure cannot masquerade as
  // instance dispatch. The helper also suppresses Python shapes whose exact
  // target cannot be represented by the existing call-site facts.
  resolveMissingReceiverMembersFromSubtypes: pythonMissingReceiverSubtypeDecision,
  missingReceiverSubtypeCandidateCompatibility: (callsite, candidate, context) =>
    pythonMissingReceiverSubtypeCandidateCompatibility(context.callerFilePath, callsite, candidate),

  // Python permits both @staticmethod and @classmethod access through an
  // instance. The graph's generic `isStatic` bit therefore does not mean
  // "unreachable by instance dispatch" for this provider.
  isStaticOnly: () => false,

  bindsImplicitCallResult: isEntryOfCallResult,

  // The accessor route types only what entering a generator-based context
  // manager returns — Python spells collection views as method calls
  // (`.values()`), which the compound resolver's call branch already handles.
  //
  // The subscript route receives the annotation AS WRITTEN (`List[User]`, `Dict[str, User]`),
  // not the name `interpret.ts`'s `stripGeneric` reduced it to, so `undefined`
  // here means "this spelling is not a container" — which is what stops
  // `cfg['k'].run()` on a `__getitem__`-bearing class from folding onto the
  // class itself. Answering the route at all is what keeps `repos[0].save()`
  // resolving.
  elementTypeOf: (container, via) =>
    via.kind === 'accessor'
      ? pythonManagerEntryType(container, via.name)
      : pythonIndexedElement(container, via),
  indexValidationElementType: pythonNamedIndexValidation,
  indexedTypeName: pythonIndexedTypeName,
  qualifiedTypeLookupSpelling(ref, scopes) {
    // Keep the full workspace path, including the local module alias. Only
    // an unambiguous external import can establish a standard container.
    if (!scopes || !ref.rawName.includes('.') || !ref.declaredSpelling?.includes('[')) return;
    return pythonStandardContainer(ref.rawName, {
      indexes: scopes,
      scope: ref.declaredAtScope,
      position: ref.lookupPosition,
    });
  },
  subscriptMemberName: '__getitem__',
  // A class in another module cannot shadow a built-in by name alone.
  // Explicit imports have already been considered by lexical lookup.
  isGlobalNameFallbackPlausible({ site, candidate, callerParsed }) {
    if (candidate.type !== 'Class' || site.rawQualifiedName || !INDEXED_CONTAINERS.has(site.name))
      return true;
    return candidate.filePath === callerParsed.filePath;
  },

  // `server: AsyncServer | SyncServer` names two classes. The receiver pass
  // binds a member call on it only when both arms reach the same declaration.
  unionMembersOf: (spelling, context) => {
    const arms = pythonUnionClasses(spelling, context);
    if (!arms) return undefined;
    return {
      arms,
      acceptsMember: (candidate) =>
        pythonCallBindsToMember(context.callerFile, context.site, candidate) === 'compatible',
    };
  },

  // An attribute's methods are reachable only when the expression traverses it.
  fieldFallbackOnMethodLookup: false,
  uniqueNamePropertyFallback: true,
  propagatesReturnTypesAcrossImports: true,
};

export { pythonScopeResolver };
