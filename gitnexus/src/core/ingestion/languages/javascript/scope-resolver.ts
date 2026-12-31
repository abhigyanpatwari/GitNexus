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

import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import { makeTsResolveImportTarget } from '../typescript/import-target.js';
import type { ParsedFile, ReferenceSite } from 'gitnexus-shared';
import { SupportedLanguages } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  decodeReceiverChain,
  type DecodedReceiverChain,
} from '../../utils/receiver-chain-codec.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
  lookupNameClaim,
  typeParameterAt,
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
import { indexJsDefaults, suppressChangedDefault } from './default-parameters.js';
import { SIMPLE_IDENT_RE } from '../typescript/identifiers.js';
import { docArgument, populateDocOwners } from './jsdoc-typedefs.js';
import { INLINE_PARAM_IMPORT, jsArrayElementType, jsDocArrayElement } from './jsdoc-arrays.js';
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
import { loadJsResolutionConfig as loadResolutionConfig } from '../typescript/resolution-config-files.js';
import {
  stripNullableUnion,
  tsAppliedName,
  tsQualifiedTypeLookupSpelling,
} from '../typescript/interpret.js';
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
  inapplicableFluentResult,
  rejectReplacedPrototype,
  rejectsReplacedMember,
  filterChangedLiteralCalls,
  invocationGuardFor,
  refineMemberFallbacks,
  refineLiteralConstructions,
  resolveDocumentedClassMember,
  assignedInvocation,
  resolveJsGetter,
  memberCallReceivers,
  receiverCallProducer,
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
import { selectJsUnionReceiverOwner, resolveJsUnionResult } from './union-receiver.js';
import {
  aliasPropertyOwner,
  annotatedObjectScope,
  appliedImportReceiver,
  bindImportTypeReferences,
  checkedProperty,
  fieldDeclaration,
  documentedMethodRejection,
  guardedReceiverBinding,
  clearedRecordField,
  indexedAliasReceiver,
  indexTypeProjections,
  projectedFieldType,
  projectedOwner,
  prototypeMethod,
  testedProperty,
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
  resolveBoundPropertyCalls,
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

// A free call is not a method step in the mixed chain. Require the exact
// function binding and an explicit return annotation before reading its field.
function documentedResult(name: string, site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (!SIMPLE_IDENT_RE.test(name)) return;
  const result = lookupNameClaim(site.inScope, name, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (
    result.typeBinding?.source === 'return-annotation' &&
    soleBindingDefinition(result.bindings)?.type === 'Function'
  )
    return result.typeBinding;
}

function documentedPath(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  chain: ReturnType<typeof decodeReceiverChain>,
) {
  if (!chain?.steps.some((step) => step.kind === 'field')) return;
  const { baseReceiverName, steps } = chain;
  if (baseReceiverName.endsWith('()')) {
    const base = documentedResult(baseReceiverName.slice(0, -2), site, indexes);
    if (base) return { base, steps };
    return;
  }
  const base = findReceiverTypeBinding(site.inScope, baseReceiverName, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (base && base.source !== 'return-annotation') return { base, steps };
}

/** A typedef can own fields but cannot participate in a class hierarchy.
 * Read each property annotation where it was written, before dispatch. */
function documentedPropertyOwner(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const chain = decodeReceiverChain(site.receiverChain);
  const prototype = prototypeOwner(site, indexes, prototypeMethod, chain);
  if (prototype || !chain || chain.truncated) return prototype;
  // JavaScript captures only proven element subscripts as index steps.
  if (chain.steps.length === 1 && chain.steps[0].kind === 'index')
    return indexedAliasReceiver(site, indexes, chain);
  return checkedProperty(documentedFieldTarget(site, indexes, chain), site, indexes);
}

function documentedFieldTarget(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  chain: DecodedReceiverChain,
) {
  const path = documentedPath(site, indexes, chain);
  if (path?.base.lookupPurpose !== 'type') return;
  const { base, steps } = path;
  let type = base;
  let spelling = base.declaredSpelling ?? base.rawName;
  let nested: ReturnType<typeof annotatedObjectScope>;
  let container: ReturnType<typeof soleBindingDefinition>;
  const declaration = (atUse?: ReferenceSite) =>
    fieldDeclaration(
      spelling,
      { scope: type.declaredAtScope, position: type.lookupPosition, indexes },
      atUse,
      type,
    );
  function projectedClass() {
    return (
      INLINE_PARAM_IMPORT.test(base.rawName) ||
      (testedProperty(site, indexes) && declaration()?.type === 'Class')
    );
  }
  if (steps.length === 1 && steps[0].kind === 'field' && projectedClass())
    return projectedFieldType(base, steps[0].name, indexes, site.inScope, site);
  function arrayElement() {
    const element = jsDocArrayElement(spelling);
    if (!element || spelling.endsWith('[]')) return element;
    // A lexical Array or ReadonlyArray owns its members, but supplies no
    // evidence that a subscript selects the first type argument.
    const container = tsAppliedName(spelling);
    if (
      container &&
      lookupNameClaim(type.declaredAtScope, container, indexes, {
        purpose: 'type',
        position: type.lookupPosition,
      }).status === 'absent'
    )
      return element;
  }
  function selectField(step: { name: string }) {
    const { name } = step;
    const owner = declaration();
    if (owner?.type !== 'TypeAlias') return;
    const scope = nested ?? classScope(indexes, owner.nodeId);
    const field = scope?.typeBindings.get(name);
    if (field?.source !== 'annotation') return;
    if (field.rawName.startsWith('{')) {
      nested = annotatedObjectScope(field, indexes);
      container = soleBindingDefinition(scope?.bindings.get(name) ?? []);
      return !!nested;
    }
    nested = undefined;
    const annotation = field.declaredSpelling ?? field.rawName;
    const last = steps.at(-1);
    const selected = last?.kind === 'index' ? steps.at(-2) : last;
    if (
      step === selected &&
      annotation.includes('|') &&
      clearedRecordField(annotation, site, indexes)
    )
      return;
    const written = stripNullableUnion(annotation);
    const argument = owner.typeParameters && docArgument(owner.typeParameters, spelling, written);
    if (argument === null) return;
    if (!argument || argument.defaulted) type = field;
    spelling = argument?.text ?? written;
    return true;
  }
  for (const step of steps) {
    if (step.kind === 'index') {
      const element = arrayElement();
      if (!element) return;
      spelling = element;
      continue;
    }
    if (step.kind !== 'field' || !selectField(step)) return;
  }
  if (nested) return container && { def: container, declaredSpelling: spelling };
  const def = !arrayElement() && declaration(site);
  if (def) return { def, declaredSpelling: spelling };
}

// A visible type parameter blocks registry fallback to a class with the same
// name. A class supplied by its bound still participates in normal dispatch.
const suppressTemplateFallback: NonNullable<ScopeResolver['suppressReceiverLookup']> = (
  type,
  { scopes },
) => {
  if (type.source !== 'parameter-annotation') return false;
  const owner = typeParameterAt(type.declaredAtScope, type.rawName, scopes);
  if (!owner) return false;
  return !findClassBindingInScope(type.declaredAtScope, type.rawName, scopes, undefined, {
    purpose: 'type',
    position: type.lookupPosition,
  });
};

const javascriptScopeResolver: ScopeResolver = {
  bindTypeReferences: bindImportTypeReferences,
  resolveDependentReferences: blockDynamicCalls,
  postResolutionBindingSites: returnedCallBindingSites,
  resolveBoundPropertyCalls,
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
  resolveDeclaredReceiverMember(...args) {
    const [type, name, site, indexes, model] = args;
    if (type.source === 'return-annotation' && type.rawName.includes('|')) {
      const producer = receiverCallProducer(site);
      const binding =
        producer?.callForm === 'free' && documentedResult(producer.name, producer, indexes);
      if (binding) return resolveJsUnionResult(binding, name, site, indexes, model);
    }
    return (
      resolveDocumentedClassMember(...args) ??
      resolveLiteralReceiverMember?.(...args) ??
      tsGuardedLiteralMember(...args)
    );
  },
  resolveConstructorCall: checkConstructorScope,
  isBareClassReceiverCandidate: isQualifiedClassReceiverCandidate,
  resolveQualifiedConstructor: resolveTsQualifiedConstructor,
  qualifiedTypeLookupSpelling: tsQualifiedTypeLookupSpelling,
  stripTypePreservingDecoration: tsAppliedName,
  receiverMemberLookupCoversAllCalls: true,
  resolveReceiverMember(owner, _name, site, indexes, model, excludeMember) {
    const nested = nestedLiteralTargets.get(site);
    if (nested) return nested.member;
    if (receiverTypeIsOutOfScope(owner, site, indexes, jsScriptVisible))
      return { kind: 'inapplicable', candidateIds: [] };
    // An opaque method argument can invalidate the result even when its
    // constraint names a project class with this member.
    return (
      resolveSuperConstructor(owner, _name, site, indexes, model, excludeMember) ??
      rejectReplacedPrototype(owner, _name, site, indexes, model, excludeMember) ??
      inapplicableFluentResult(owner, _name, site, indexes, model, excludeMember) ??
      assignedInvocation(site, indexes) ??
      resolveJsGetter(owner, _name, site, indexes, model, excludeMember)
    );
  },
  suppressReceiverLookup: (binding, context) =>
    suppressChangedDefault(binding, context) ||
    suppressDestructuredReceiver(binding, context) ||
    suppressAwaitedReceiver(binding, context) ||
    suppressJsQualifiedResult(binding, context) ||
    suppressTemplateFallback(binding, context) ||
    (!!context.site.receiverChain &&
      testedProperty(context.site, context.scopes) !== false &&
      !documentedPropertyOwner(context.site, context.scopes)),
  importEdgeReason: 'javascript-scope: import',
  importsBindAtLexicalScope: true,
  ownedMembersBindAtModuleScope: false,

  resolveImportTarget: makeTsResolveImportTarget(),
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
    const [receiver, site, scopes] = args;
    // A function's return annotation types its result, never the function object.
    const name = site.explicitReceiver?.name;
    if (receiver.source === 'return-annotation' && name && documentedResult(name, site, scopes))
      return null;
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
    if (receiver.source === 'parameter-annotation' && INLINE_PARAM_IMPORT.test(receiver.rawName))
      return appliedImportReceiver(receiver, scopes)?.owner ?? null;
    // Only an index step can select an element. A direct call on the array
    // cannot use the class name recovered by normalizing its annotation.
    if (receiver.declaredSpelling && jsDocArrayElement(receiver.declaredSpelling)) return null;
    if (site.kind === 'call')
      return receiver.source === 'parameter-annotation'
        ? projectedOwner(receiver, site, scopes)
        : undefined;
    // A template argument changes the property's type, not its declaration.
    const alias = tsAppliedName(receiver.declaredSpelling ?? receiver.rawName);
    return aliasPropertyOwner(
      alias ? { ...receiver, declaredSpelling: alias } : receiver,
      site,
      scopes,
    );
  },

  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, defaultLinearize),

  populateOwners(parsed: ParsedFile) {
    populateClassOwnedMembers(parsed);
    populateDocOwners(parsed);
  },

  refineImportedReferences: refineLiteralConstructions,
  refineCallableFlow: refineMemberFallbacks,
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
    indexJsDefaults(files, indexes);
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
  callableValueFilter: filterChangedLiteralCalls,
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
    if (site.callForm === 'member' && invocationGuardFor(site, indexes, file) === 'unavailable')
      return 'inapplicable';
    if (def.type === 'Method' && def.ownerId && rejectsReplacedMember(def, site, indexes))
      return 'inapplicable';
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

  // Propagate a documented return to importers only through its module
  // declaration. Nested functions keep their lexical owner and ordinary
  // methods carry the return on the selected declaration.
  propagatesReturnTypesAcrossImports: true,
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
