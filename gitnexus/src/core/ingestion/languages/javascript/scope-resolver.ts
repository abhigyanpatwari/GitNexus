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

import type { ParsedFile, ReferenceSite } from 'gitnexus-shared';
import { soleBindingDefinition, SupportedLanguages } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  findReceiverTypeBinding,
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
import { jsArrayElementType, jsDocArrayElement } from './jsdoc-arrays.js';
import {
  classScope,
  isAwaitedAssignment,
  tsAwaitedResult,
  suppressAwaitedReceiver,
  thenableResults,
  tsAwaitedType,
} from '../typescript/awaited.js';
import {
  populateTsRangeBindings,
  tsDeclaredReceiverType,
  tsGuardedLiteralMember,
  tsIterationAssignment,
  resolveIterationResult,
} from '../typescript/range-bindings.js';
import { jsArityCompatibility } from './arity.js';
import { makeJsResolveImportTarget } from './import-target.js';
import { loadJsResolutionConfig as loadResolutionConfig } from '../typescript/resolution-config-files.js';
import { tsQualifiedTypeLookupSpelling } from '../typescript/interpret.js';
import {
  createGlobalReceiverLookup,
  hasAmbientNamespace,
  inheritAmbientNamespaces,
} from '../typescript/global-declarations.js';
import {
  checkConstructorScope,
  isQualifiedClassReceiverCandidate,
  resolveTsQualifiedConstructor,
  receiverTypeIsOutOfScope,
} from '../typescript/class-values.js';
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
  resolveSuperConstructor,
  registerClassConstructors,
} from '../typescript/call-arguments.js';
import {
  bindModuleFormatExports,
  ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
  typescriptModuleExports,
} from '../typescript/module-exports.js';
import {
  createCommonJsReceiverNamespaceResolver,
  isCommonJsExportAssignment,
  resolveCommonJsMember,
} from '../typescript/cjs-export-receiver.js';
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
  contractDeclaration,
  documentedMethodRejection,
  guardedReceiverBinding,
  indexTypeProjections,
  prototypeMethod,
} from '../typescript/type-projections.js';
import {
  narrowedCallResult,
  narrowedReceiverOwner,
  appliedClassParameter,
  selfResult,
} from '../typescript/generic-results.js';

import { suppressDestructuredReceiver } from '../typescript/destructured-receiver.js';
import {
  blockDynamicCalls,
  emitReturnedCalls,
  returnedCallBindingSites,
} from '../typescript/returned-callables.js';

/** Only `@jsdoc.constructed-result` rewrites a qualified promise to the
 * named constructor in a single return. Keep both spellings until we can
 * exclude a visible namespace, including ambient declarations. */
function selectJsConstructedResult(
  producer: ReturnType<typeof lookupNameClaim>,
  scopes: ScopeResolutionIndexes,
) {
  const result = producer.typeBinding;
  if (result?.source !== 'return-annotation' || !result.declaredSpelling) return;
  const written = tsAwaitedType(result.declaredSpelling);
  const owner = tsAwaitedType(result.rawName);
  if (!owner || !written?.endsWith('.' + owner)) return;
  const qualifier = written.slice(0, -owner.length - 1);
  if (
    soleBindingDefinition(producer.bindings)?.type !== 'Function' ||
    lookupNameClaim(result.declaredAtScope, qualifier, scopes).status !== 'absent' ||
    hasAmbientNamespace(
      scopes.scopeTree,
      scopes.scopeTree.getScope(result.declaredAtScope),
      qualifier,
    )
  )
    return null;
  const resolved = lookupNameClaim(result.declaredAtScope, owner, scopes, { purpose: 'value' });
  const target = soleBindingDefinition(resolved.bindings);
  return target?.type === 'Class' &&
    resolved.bindings.every(
      (binding) => binding.origin === 'import' && binding.via?.kind === 'named',
    )
    ? { def: target, declaredSpelling: owner }
    : null;
}

/** A direct await has no assigned variable for selectReceiverTypeOwner.
 * Prevent a missing qualifier from matching an unrelated class by name. */
const suppressJsQualifiedResult: NonNullable<ScopeResolver['suppressReceiverLookup']> = (
  binding,
  { scopes, site },
) => {
  if (binding.source !== 'return-annotation' || !site.receiverChain) return false;
  const spelling = binding.declaredSpelling ?? binding.rawName;
  if (!spelling.includes('.')) return false;
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.steps[0]?.kind !== 'await') return false;
  const written = tsAwaitedType(spelling);
  const qualifier =
    written && /^([\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*)\./u.exec(written)?.[1];
  if (!qualifier || lookupNameClaim(binding.declaredAtScope, qualifier, scopes).status !== 'absent')
    return false;
  if (!binding.declaredSpelling || chain.steps.length !== 1 || chain.truncated) return true;
  const producer = lookupNameClaim(site.inScope, chain.baseReceiverName, scopes, {
    position: site.atRange,
    purpose: 'value',
  });
  const constructed = selectJsConstructedResult(producer, scopes);
  if (!constructed) return true;
  thenableResults.set(site, constructed);
  return false;
};

/** A typedef can own fields but cannot participate in a class hierarchy.
 * Read each property annotation where it was written, before dispatch. */
function documentedPropertyOwner(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const chain = decodeReceiverChain(site.receiverChain);
  const prototype = prototypeOwner(site, indexes, prototypeMethod, chain);
  if (prototype || !chain || chain.truncated || !chain.steps.some((step) => step.kind === 'field'))
    return prototype;
  const base = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (base?.lookupPurpose !== 'type') return;
  let type = base;
  let spelling = base.declaredSpelling ?? base.rawName;
  const declaration = () =>
    contractDeclaration(spelling, {
      scope: type.declaredAtScope,
      position: type.lookupPosition,
      indexes,
    });
  const documentedField = (name: string) => {
    const owner = declaration();
    if (owner?.type === 'TypeAlias')
      return classScope(indexes, owner.nodeId)?.typeBindings.get(name);
  };
  for (const step of chain.steps) {
    if (step.kind === 'index') {
      const element = jsDocArrayElement(spelling);
      if (!element) return;
      spelling = element;
      continue;
    }
    if (step.kind !== 'field') return;
    const field = documentedField(step.name);
    if (field?.source !== 'annotation') return;
    type = field;
    spelling = field.declaredSpelling ?? field.rawName;
  }
  const def = !jsDocArrayElement(spelling) && declaration();
  if (def) return { def, declaredSpelling: spelling };
}

const javascriptScopeResolver: ScopeResolver = {
  resolveDependentReferences: blockDynamicCalls,
  postResolutionBindingSites: returnedCallBindingSites,
  emitPostResolutionEdges(graph, files, lookup, indexes, context) {
    registerClassConstructors(graph, files, lookup);
    emitReturnedCalls(graph, files, lookup, indexes, context);
  },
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
    resolveDocumentedClassMember(...args) ??
    resolveLiteralReceiverMember?.(...args) ??
    tsGuardedLiteralMember(...args),
  resolveConstructorCall: checkConstructorScope,
  isBareClassReceiverCandidate: isQualifiedClassReceiverCandidate,
  resolveQualifiedConstructor: resolveTsQualifiedConstructor,
  qualifiedTypeLookupSpelling: (type, scopes) =>
    type.source === 'constructor-inferred'
      ? tsQualifiedTypeLookupSpelling(type, scopes)
      : undefined,
  receiverMemberLookupCoversAllCalls: true,
  resolveReceiverMember(owner, _name, site, indexes, model, excludeMember) {
    const nested = nestedLiteralTargets.get(site);
    if (nested) return nested.member;
    if (receiverTypeIsOutOfScope(owner, site, indexes, jsScriptVisible))
      return { kind: 'inapplicable', candidateIds: [] };
    return resolveSuperConstructor(owner, _name, site, indexes, model, excludeMember);
  },
  suppressReceiverLookup: (binding, context) =>
    suppressDestructuredReceiver(binding, context) ||
    suppressAwaitedReceiver(binding, context) ||
    suppressJsQualifiedResult(binding, context),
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
    const [receiver, , scopes] = args;
    if (receiver.awaited) {
      const producer = lookupNameClaim(receiver.declaredAtScope, receiver.rawName, scopes, {
        position: receiver.lookupPosition,
        purpose: 'value',
      });
      const constructed = selectJsConstructedResult(producer, scopes);
      if (constructed !== undefined) return constructed?.def ?? null;
    }
    const selected = thenableResults.get(args[1])?.def ?? selectJsUnionReceiverOwner(...args);
    if (selected !== undefined) return selected;
    const guard = guardedReceiverBinding(args[0], args[1], args[2]);
    if (guard) return narrowedReceiverOwner(args[0], args[1], args[2], guard);
    // Only an index step can select an element. A direct call on the array
    // cannot use the class name recovered by normalizing its annotation.
    if (receiver.declaredSpelling && jsDocArrayElement(receiver.declaredSpelling)) return null;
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
  populateNamespaceSiblings: (files, indexes) =>
    indexClassReceivers(files, indexes, selfResult, appliedClassParameter),
  populateRangeBindings(files, indexes, context) {
    inheritAmbientNamespaces(indexes, context?.model);
    populateTsRangeBindings(files, indexes);
  },
  resolveReceiverChainOwner: (site, scopes) =>
    nestedLiteralTargets.get(site)?.owner ??
    thenableResults.get(site) ??
    memberCallReceivers.get(site) ??
    narrowedCallResult(site, scopes) ??
    documentedPropertyOwner(site, scopes),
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
  declaredReceiverType: tsDeclaredReceiverType,
  createGlobalReceiverLookup,

  // Same ECMAScript `export *` exclusivity as TypeScript: a name declared by
  // two wildcard sources is refused, not guessed.
  exclusiveWildcardReexports: true,
  // Same ECMAScript rule as TypeScript: named imports bind module-level declarations only.
  namedImportsBindTopLevelOnly: true,
  wildcardReexportExcludedNames: ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES,
};

export { javascriptScopeResolver };
