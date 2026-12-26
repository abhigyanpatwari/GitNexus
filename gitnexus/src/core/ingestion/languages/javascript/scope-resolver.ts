/**
 * JavaScript `ScopeResolver` registered in `SCOPE_RESOLVERS` and
 * consumed by the generic `runScopeResolution` orchestrator
 * (RFC #909 Ring 3, issue #928).
 *
 * Follows the same minimal wiring-only pattern as TypeScript (the third
 * migration). Per-hook logic lives in sibling modules:
 *
 *   - `query.ts`          — JS scope query + parser/query singletons
 *   - `captures.ts`       — `emitJsScopeCaptures` (JS grammar, CJS, JSDoc)
 *   - `interpret.ts`      — `interpretJsImport` (delegates to TS interpreter)
 *   - `simple-hooks.ts`   — `jsBindingScopeFor`, `jsImportOwningScope`,
 *                           `jsReceiverBinding` (all delegate to TS hooks)
 *   - `merge-bindings.ts` — `jsMergeBindings` (delegates to TS function)
 *   - `arity.ts`          — `jsArityCompatibility` (delegates to TS function)
 *   - `import-target.ts`  — `makeJsResolveImportTarget` (TS resolver, JS extensions)
 *
 * See `./index.ts` for the full per-module rationale.
 *
 * ## Key differences from TypeScript resolver
 *
 *   - `fieldFallbackOnMethodLookup: true` — JavaScript is dynamically typed;
 *     the field-fallback heuristic is ENABLED (unlike TypeScript, which
 *     disables it because the type-binding layer is precise).
 *   - `allowGlobalFreeCallFallback: true` — classic scripts can share
 *     top-level bindings within one program. Modules need explicit imports.
 *   - `hoistTypeBindingsToModule: true` — JSDoc `@returns {T}` bindings are
 *     synthesized on the function scope and hoisted, matching TypeScript's
 *     method return-type hoisting strategy for cross-file chain resolution.
 *
 * JavaScript loads declared tsconfig/jsconfig aliases and workspace-package
 * data through the same configuration readers as TypeScript.
 */

import type { ParsedFile } from 'gitnexus-shared';
import { soleBindingDefinition, SupportedLanguages } from 'gitnexus-shared';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  lookupNameClaim,
  populateClassOwnedMembers,
} from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  resolveTsFunctionOverload,
  resolveTsNamespaceCall,
} from '../typescript/function-overloads.js';
import { canonicalizeEcmaWorkspaceBindings } from '../typescript/canonicalize-bindings.js';
import { bindFunctionExpressionNames } from '../typescript/unbound-callables.js';
import { javascriptProvider, typescriptProvider } from '../typescript.js';
import { javascriptParseContext } from './parse-context.js';
import { jsMergeBindings } from './merge-bindings.js';
import { jsArrayElementType } from './jsdoc-arrays.js';
import {
  isAwaitedAssignment,
  tsAwaitedResult,
  suppressAwaitedReceiver,
  thenableResults,
  tsAwaitedType,
} from '../typescript/awaited.js';
import {
  populateTsRangeBindings,
  tsIterationAssignment,
  resolveIterationResult,
} from '../typescript/range-bindings.js';
import { jsArityCompatibility } from './arity.js';
import { makeJsResolveImportTarget } from './import-target.js';
import { loadTsconfigIndex } from '../typescript/tsconfig.js';
import { tsQualifiedTypeLookupSpelling } from '../typescript/interpret.js';
import {
  checkConstructorScope,
  isQualifiedClassReceiverCandidate,
  resolveTsQualifiedConstructor,
  createGlobalReceiverLookup,
  hasAmbientNamespace,
  receiverTypeIsOutOfScope,
} from '../typescript/global-declarations.js';
import {
  prototypeOwner,
  rejectInstanceFieldInvocation,
  resolveLiteralReceiverMember,
} from '../typescript/receiver-binding.js';
import {
  bindClassReceiverAliases,
  indexClassReceivers,
  refineLiteralConstructions,
  resolveDocumentedClassMember,
  memberCallReceivers,
  nestedLiteralTargets,
  isMemberResultAssignment,
  tsReceiverCallSite,
} from '../typescript/call-arguments.js';
import {
  bindModuleFormatExports,
  ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
  typescriptModuleExports,
} from '../typescript/module-exports.js';
import {
  createCommonJsReceiverNamespaceResolver,
  isCommonJsExportAssignment,
} from '../typescript/cjs-export-receiver.js';
import {
  loadNodeWorkspacePackages,
  type WorkspacePackageOptions,
} from '../typescript/workspace-packages.js';
import {
  isJsSelfBoundCallableFallbackPlausible,
  jsScriptVisible,
  visibleScriptBase,
  indexJsScriptVisibility,
  rememberJsProjects,
} from './callable-visibility.js';
import { collectJsFamilyScopeContextPaths } from '../js-family-scope-context.js';
import { scriptProjectWorklist } from '../typescript/module-resolution.js';
import { selectJsUnionReceiverOwner } from './union-receiver.js';
import {
  documentedMethodRejection,
  guardedReceiverBinding,
  indexTypeProjections,
  prototypeMethod,
} from '../typescript/type-projections.js';
import {
  narrowedCallResult,
  narrowedReceiverOwner,
  selfResult,
} from '../typescript/generic-results.js';

import { suppressDestructuredReceiver } from '../typescript/destructured-receiver.js';
import {
  blockDynamicCalls,
  emitReturnedCalls,
  resolveCommonJsMember,
  returnedCallBindingSites,
} from '../typescript/returned-callables.js';

async function loadResolutionConfig(repoPath: string, options?: WorkspacePackageOptions) {
  return {
    tsconfigs: await loadTsconfigIndex(repoPath),
    nodeWorkspacePackages: await loadNodeWorkspacePackages(repoPath, options),
  };
}

/** A direct construction of a named import is independent evidence only when the
 * documented namespace is unbound. A qualified declaration in a sibling
 * language may be visible even when this file has no import for it. */
const selectJsConstructedResult: NonNullable<ScopeResolver['selectReceiverTypeOwner']> = (
  receiver,
  _site,
  scopes,
  model,
) => {
  if (!receiver.awaited) return;
  const producer = lookupNameClaim(receiver.declaredAtScope, receiver.rawName, scopes, {
    position: receiver.lookupPosition,
    purpose: 'value',
  });
  const result = producer.typeBinding;
  if (result?.source !== 'return-annotation' || !result.declaredSpelling) return;
  const written = tsAwaitedType(result.declaredSpelling);
  const owner = tsAwaitedType(result.rawName);
  if (!owner || !written?.endsWith('.' + owner)) return;
  const qualifier = written.slice(0, -owner.length - 1);
  if (
    soleBindingDefinition(producer.bindings)?.type !== 'Function' ||
    lookupNameClaim(result.declaredAtScope, qualifier, scopes).status !== 'absent' ||
    hasAmbientNamespace(model, scopes.scopeTree.getScope(result.declaredAtScope), qualifier)
  )
    return null;
  const resolved = lookupNameClaim(result.declaredAtScope, owner, scopes, { purpose: 'value' });
  const target = soleBindingDefinition(resolved.bindings);
  return target?.type === 'Class' &&
    resolved.bindings.every(
      (binding) => binding.origin === 'import' && binding.via?.kind === 'named',
    )
    ? target
    : null;
};

const javascriptScopeResolver: ScopeResolver = {
  resolveDependentReferences: blockDynamicCalls,
  postResolutionBindingSites: returnedCallBindingSites,
  emitPostResolutionEdges: emitReturnedCalls,
  postExtractSourceTextPolicy: 'uncached-files',
  populateWorkspaceReferences(files, context) {
    canonicalizeEcmaWorkspaceBindings(files);
    const config = context.resolutionConfig as
      | Awaited<ReturnType<typeof loadResolutionConfig>>
      | undefined;
    bindModuleFormatExports(files, null, config?.nodeWorkspacePackages ?? null);
    rememberJsProjects(files, config);
  },
  // A JSDoc array spelling types `repos[0].save()`; see jsArrayElementType.
  elementTypeOf: jsArrayElementType,
  // Construction is keyword-prefixed: `new Service(db).doWork()` (#2708).
  constructionSyntax: { keyword: 'new' },
  language: SupportedLanguages.JavaScript,
  languageProvider: javascriptProvider,
  resolveDeclaredReceiverMember: (...args) =>
    resolveDocumentedClassMember(...args) ?? resolveLiteralReceiverMember?.(...args),
  resolveConstructorCall: checkConstructorScope,
  isBareClassReceiverCandidate: isQualifiedClassReceiverCandidate,
  resolveQualifiedConstructor: resolveTsQualifiedConstructor,
  qualifiedTypeLookupSpelling: (type, scopes) =>
    type.source === 'constructor-inferred'
      ? tsQualifiedTypeLookupSpelling(type, scopes)
      : undefined,
  receiverMemberLookupCoversAllCalls: true,
  resolveReceiverMember(owner, _name, site, indexes) {
    const nested = nestedLiteralTargets.get(site);
    if (nested) return nested.member;
    if (receiverTypeIsOutOfScope(owner, site, indexes, jsScriptVisible))
      return { kind: 'inapplicable', candidateIds: [] };
  },
  suppressReceiverLookup: (binding, context) =>
    suppressDestructuredReceiver(binding, context) || suppressAwaitedReceiver(binding, context),
  importEdgeReason: 'javascript-scope: import',
  importsBindAtLexicalScope: true,
  ownedMembersBindAtModuleScope: false,

  resolveImportTarget: makeJsResolveImportTarget(),
  moduleExports: typescriptModuleExports,

  /**
   * Expand the scope-resolution file universe with TypeScript files
   * imported from JavaScript files (and transitively from those), so
   * JS → TS imports resolve to IMPORTS/CALLS edges instead of staying
   * unresolved (#4252). Same closure as the TypeScript provider's
   * hook, in the other direction. Mirrors Vue's `.vue` → TS/JS closure.
   */
  collectScopeContextPaths: (options) =>
    collectJsFamilyScopeContextPaths({
      project: scriptProjectWorklist(options, false),
      resolveImportTarget: javascriptScopeResolver.resolveImportTarget,
      provider: javascriptProvider,
      siblingProvider: typescriptProvider,
      siblingLanguage: SupportedLanguages.TypeScript,
      ...options,
    }),

  // JavaScript resolution reads the same declared inputs TypeScript does —
  // `jsconfig.json` is a tsconfig by another name, and `package.json` is shared
  // outright. Without them a bare specifier used to fall through to suffix
  // matching (#2953); now it simply does not resolve.
  loadResolutionConfig,
  captureResolutionConfig: (repoPath, scanFiles) => loadResolutionConfig(repoPath, { scanFiles }),
  fileParseContext: javascriptParseContext,
  refreshResolutionConfig: (repoPath, filePaths) =>
    loadResolutionConfig(repoPath, { fresh: true, filePaths }),

  // JavaScript LEGB — same tier ordering as TypeScript; no declaration-
  // merging across type/value/namespace spaces.
  mergeBindings: (existing, incoming) => [...jsMergeBindings([...existing, ...incoming])],

  // Adapter: jsArityCompatibility uses (def, callsite); contract is (callsite, def).
  arityCompatibility: (callsite, def) => jsArityCompatibility(def, callsite),

  selectReceiverTypeOwner(...args) {
    const constructed = selectJsConstructedResult(...args);
    if (constructed !== undefined) return constructed;
    const selected = thenableResults.get(args[1])?.def ?? selectJsUnionReceiverOwner(...args);
    if (selected !== undefined) return selected;
    const guard = guardedReceiverBinding(args[0], args[1], args[2]);
    return guard && narrowedReceiverOwner(args[0], args[1], args[2], guard);
  },

  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, defaultLinearize),

  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  refineImportedReferences: refineLiteralConstructions,
  resolveImplicitInheritanceBase: visibleScriptBase,
  populateImportNamespaces(files, indexes) {
    bindFunctionExpressionNames(files, indexes);
    indexJsScriptVisibility(files, indexes);
    indexTypeProjections(files, indexes);
    bindClassReceiverAliases(files, indexes);
  },
  // An inherited factory can be distinguished from a namesake only after MRO construction.
  populateNamespaceSiblings: (files, indexes) => indexClassReceivers(files, indexes, selfResult),
  populateRangeBindings: populateTsRangeBindings,
  resolveReceiverChainOwner: (site, scopes) =>
    nestedLiteralTargets.get(site)?.owner ??
    thenableResults.get(site) ??
    memberCallReceivers.get(site) ??
    narrowedCallResult(site, scopes) ??
    prototypeOwner(site, scopes, prototypeMethod),
  resolveNamespaceCall: resolveTsNamespaceCall,
  resolveUnqualifiedCall: resolveTsFunctionOverload,
  receiverCallSite: tsReceiverCallSite,
  callResultAssignmentApplies: (site, indexes) =>
    isAwaitedAssignment(site, indexes) ||
    tsIterationAssignment(site, indexes) ||
    isMemberResultAssignment(site, indexes),
  callResultElementType: (...args) => tsAwaitedResult(...args) ?? resolveIterationResult(...args),
  // JSDoc casts on grouped calls use the same assertion shape as TypeScript.
  stripReceiverCastExpressions: true,
  castsAreTypeAssertions: true,
  isSuperReceiver: (text) => text.trim() === 'super',
  invocationRejection(def, site, file, indexes) {
    if (def.type === 'Method' && def.ownerId && site.explicitReceiver?.name === 'this') {
      const rejection = documentedMethodRejection(def, site, indexes);
      if (rejection) return rejection;
    }
    return rejectInstanceFieldInvocation?.(def, site, file, indexes);
  },

  createReceiverNamespaceResolver: createCommonJsReceiverNamespaceResolver,
  resolveExternalReceiverMember: resolveCommonJsMember,
  isModuleExportAssignment: isCommonJsExportAssignment,

  // JavaScript is dynamically typed — enable the field-fallback heuristic
  // so member-call receivers without type annotations can still resolve
  // through declared class fields (e.g. JSDoc-typed fields).
  fieldFallbackOnMethodLookup: true,

  // Return-type propagation (across ESM imports) mirrors TypeScript's
  // default behavior. JSDoc @returns bindings are hoisted to Module scope
  // and propagated to importers via the standard mechanism.
  propagatesReturnTypesAcrossImports: true,

  // JSDoc @returns bindings are synthesized on the function/method node
  // and hoisted to Module scope by `jsBindingScopeFor` (identical to the
  // TypeScript `tsBindingScopeFor` `@type-binding.return` branch).
  hoistTypeBindingsToModule: true,
  hoistedTypeBindingsRequireOwner: true,

  // Only shared script bindings and visible lexical declarations qualify.
  allowGlobalFreeCallFallback: true,
  isGlobalNameFallbackPlausible: isJsSelfBoundCallableFallbackPlausible,
  createGlobalReceiverLookup,

  // Same ECMAScript `export *` exclusivity as TypeScript: a name declared by
  // two wildcard sources is refused, not guessed.
  exclusiveWildcardReexports: true,
  // Same ECMAScript rule as TypeScript: named imports bind module-level declarations only.
  namedImportsBindTopLevelOnly: true,
  wildcardReexportExcludedNames: ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
};

export { javascriptScopeResolver };
