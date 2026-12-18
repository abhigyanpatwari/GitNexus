import type { ParsedFile } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import { refineGoImportedReferences } from './imported-references.js';
import { goConversionTypeBindings } from './type-conversions.js';
import { buildGoMro, goAliasReceiverOwner, resolveGoMember } from './selector.js';
import { populateGoOwners, populateGoWorkspaceOwners } from './method-owners.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { goProvider } from '../go.js';
import {
  goArityCompatibility,
  goMergeBindings,
  populateGoPackageSiblings,
  resolveGoImportTarget,
  mirrorGoNamespaceTypeBindings,
} from './index.js';
import { detectGoInterfaceImplementations } from './interface-impls.js';
import { populateGoRangeBindings } from './range-binding.js';
import { goRangeAssignmentMember } from './range-assignment.js';
import { goCallResultElementType, goVarResultNeedsSelection } from './var-spec.js';
import { goReceiverCallSite } from './receiver-call.js';
import { expandGoWildcardNames } from './expand-wildcards.js';
import { goModuleExports } from './function-local.js';
import { bindGoIndexedCalls } from './index-call-result.js';
import { suppressMissingGoStructMember } from './index-structure.js';
import { goContainerElement } from './index-container.js';
import { registerGoIndexSources } from './index-constant.js';
import { goPointerBaseType, goQualifiedTypeLookupSpelling } from './interpret.js';
import { goIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { goIsNamespaceMemberVisible } from './namespace-member-visibility.js';
import { resolveGoImportBinding } from './import-binding.js';
import { captureGoWorkspaceConfig, loadGoWorkspaceConfig } from './workspace-config.js';
import { emitMethodOwnerEdges } from '../../scope-resolution/graph-bridge/ownership.js';

export { matchGoSliceElement } from './index-container.js';

export const goScopeResolver: ScopeResolver = {
  language: SupportedLanguages.Go,
  languageProvider: goProvider,
  importEdgeReason: 'go-scope: import',

  // Every go.mod / go.work, not only the root's: modules nest, sit in
  // directories named unlike their paths, and a repo may have no root module.
  // Captured from the scan's path list during analyze; a rename refresh is
  // handed only source paths, so it rescans for the manifests instead.
  loadResolutionConfig: loadGoWorkspaceConfig,
  captureResolutionConfig: captureGoWorkspaceConfig,
  refreshResolutionConfig: (repoPath: string) => loadGoWorkspaceConfig(repoPath),

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig) =>
    resolveGoImportTarget(targetRaw, fromFile, allFilePaths, resolutionConfig),

  resolveImportBinding: resolveGoImportBinding,
  refineImportedReferences: refineGoImportedReferences,
  bindTypeReferences: (_files, scopes) => goConversionTypeBindings(scopes),

  moduleExports: goModuleExports,
  expandsWildcardTo: (targetModuleScope, parsedFiles) =>
    expandGoWildcardNames(targetModuleScope, parsedFiles),

  mergeBindings: (existing, incoming, scopeId) => goMergeBindings(existing, incoming, scopeId),

  callResultElementType: goCallResultElementType,
  callResultAssignmentApplies: goVarResultNeedsSelection,

  arityCompatibility: (callsite, def) => goArityCompatibility(def, callsite),

  // Only `*` — a pointer leaves the method set reachable by selector unchanged,
  // so `*Host` and `Host` name the same class for receiver typing. `[]` and
  // `map[…]` are deliberately NOT stripped here: they are containers whose
  // member set differs from the element's, and unwrapping them belongs to the
  // index step that consumed a subscript. (Field bindings never reach this
  // anyway — `normalizeGoTypeName` already strips them at capture. The one
  // binding that arrives decorated is the receiver self-binding, kept raw on
  // purpose for `method-owners.ts`.)
  stripTypePreservingDecoration: goPointerBaseType,

  // `normalizeGoTypeName` drops the package qualifier from every binding but a
  // return type, so `models.User` and `api.User` both arrive as `User`. This
  // recovers `models.User` from the written spelling for receiver typing.
  qualifiedTypeLookupSpelling: goQualifiedTypeLookupSpelling,
  selectReceiverTypeOwner: goAliasReceiverOwner,
  resolveDeclaredReceiverMember: goRangeAssignmentMember,

  // The subscript counterpart of the stripper above, and the reason the two are
  // separate hooks: `*` is safe to strip at any class lookup, `[]` / `map[K]`
  // only where the source actually indexed. Answers the `index` route only —
  // Go has no property-style collection view.
  //
  // Reads the AS-WRITTEN spelling (`[]*User`), not the capture-normalized name:
  // `normalizeGoTypeName` already collapsed that to `User`, which is exactly the
  // ambiguity that made an unanswered index step fold onto the container. The
  // element is returned STILL DECORATED (`*User`) — the index step looks it up
  // through `stripTypePreservingDecoration` above, so the pointer resolves.
  suppressReceiverLookup: suppressMissingGoStructMember,
  elementTypeOf: goContainerElement,
  indexValidationElementType: goContainerElement,

  buildMro: buildGoMro,
  resolveReceiverMember: resolveGoMember,
  receiverCallSite: goReceiverCallSite,
  receiverMemberLookupCoversAllCalls: true,
  // A method expression on a defined type takes an explicit receiver argument.
  isBareClassReceiverCandidate: ({ candidate }) => candidate.type !== 'Class',

  populateOwners: (parsed: ParsedFile) => populateGoOwners(parsed),
  populateWorkspaceOwners: (parsedFiles, ctx) => populateGoWorkspaceOwners(parsedFiles, ctx),
  emitPostResolutionEdges: emitMethodOwnerEdges,

  isSuperReceiver: () => false,

  // Go selectors use the declared method set. Once the owner and its
  // embedded members have been checked, a subtype cannot supply the call.
  resolveMissingReceiverMembersFromSubtypes: () => 'suppress',
  // Methods are declared outside their type; a receiver-less call sees package functions.
  freeCallsRequireInstanceOwnership: true,
  fieldFallbackOnMethodLookup: false,
  hoistTypeBindingsToModule: true,
  hoistedTypeBindingsRequireOwner: true,
  propagatesReturnTypesAcrossImports: true,
  allowGlobalFreeCallFallback: true,
  isGlobalNameFallbackPlausible: (ctx) => {
    const declaringPath = ctx.candidate.filePath;
    const declaring =
      declaringPath === ctx.callerParsed.filePath
        ? ctx.callerParsed
        : ctx.parsedFileOf(declaringPath);
    return goIsGlobalNameFallbackPlausible(ctx, declaring);
  },
  isNamespaceMemberVisible: goIsNamespaceMemberVisible,

  populateNamespaceSiblings: (files, indexes, ctx) => {
    registerGoIndexSources(indexes, ctx, files);
    populateGoPackageSiblings(files, indexes, ctx);
    bindGoIndexedCalls(files, indexes);
  },
  mirrorNamespaceTypeBindings: mirrorGoNamespaceTypeBindings,
  // Go has structural interfaces: implementations are inferred by signature,
  // then fed into generic MRO/interface-dispatch.
  detectInterfaceImplementations: detectGoInterfaceImplementations,
  populateRangeBindings: populateGoRangeBindings,
};
