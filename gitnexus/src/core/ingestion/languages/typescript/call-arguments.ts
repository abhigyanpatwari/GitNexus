import {
  makeScopeId,
  soleBindingDefinition,
  type BindingRef,
  type CallResultAssignmentSite,
  type CallableFlowSite,
  type GraphNode,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type SourcePosition,
  type SymbolDefinition,
  type TypeBindingTakeover,
  type TypeRef,
} from 'gitnexus-shared';
import { compareCodeUnits } from '../../../../lib/utils.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type {
  HeritageOperandResolver,
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  findAllCallableBindingsInScope,
  findClassBindingInScope,
  findEnclosingClassDef,
  inspectOwnedReceiver,
  findReceiverTypeBinding,
  typeParameterAt,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { assignedMember } from '../../scope-resolution/passes/callable-value-flow.js';
import { producerTypeRef } from '../../scope-resolution/passes/imported-return-types.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import {
  exactPositionKey,
  type GraphNodeLookup,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { resolveDefGraphId, simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import {
  mapNamedTypeOperands,
  methodContractSignatures,
  methodLookupKeys,
  nonInheritableMethods,
  type MethodContract,
  type SpecializedMethodContract,
} from '../../heritage-substitutions.js';
import { isCallableFieldDefinition } from './callable-fields.js';
import {
  recordPrototypeWrite,
  unchangedPrototypePrefix,
  hasPrototypeWrite,
} from './receiver-binding.js';
import {
  awaitedBinding,
  classMemberSide,
  classScope,
  thenableResults,
  recordAwaitedStep,
  type ReceiverFacts,
} from './awaited.js';
import {
  declaredNamespaceValue,
  publishedImportMember,
  publishedNamespaceMember,
} from '../../scope-resolution/scope/published-namespace-member.js';
import { decodeReceiverChain, hasRejectedIndexOperand } from '../../utils/receiver-chain-codec.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import {
  allowsImplicitAny,
  callNullModes,
  callStrictNullChecks,
  classValue,
  type CallNullMode,
  overloadNameTable,
} from './global-declarations.js';
import {
  checkConstructorScope,
  indexConstructorSources,
  constructorValue,
  declaredConstruction,
  declaredConstructorReceiver,
  receiverTypeIsOutOfScope,
  bindConstructorAliases,
  literalConstructorOwner,
  publishedClassValue,
} from './class-values.js';
import {
  acceptsArgumentEvidence,
  acceptsConstructionTypes,
  callRangeKey,
  isAnyOrNever,
  isLiteralParameter,
  isTypeKeyword,
  literalValue,
  primitiveAlternatives,
  type ArgumentCompatibility,
  type ArgumentEvidence,
  type CallEvidence,
} from './argument-evidence.js';
import { declarationScope } from './module-kind.js';
import { resolveCommonJsMember } from './cjs-export-receiver.js';
import { immutableAliasTarget, literalValueKey } from './callable-aliases.js';
import { canonicalTypeScriptName, staticGetterKey } from './identifiers.js';
import { assignmentAt } from './receiver-guards.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { syntaxOffsets, withoutTypeComments } from '../../utils/type-parameters.js';
import {
  boundIndexSignature,
  builtInContainer,
  disputedIndexReads,
  indexedOwners,
  propertyToken,
  signatureElement,
  uniqueDeclaration,
} from './index-signatures.js';
import { constrainedParameterAt } from './index-operand.js';
import { isReadonlySequence, isWrittenTuple, tupleElements } from './tuple-elements.js';
import {
  ARRAY_APPLICATION,
  hasOuterConditional,
  isNamedType,
  nonNullableArms,
  tsAppliedName,
} from './interpret.js';
import {
  splitTopLevelArguments,
  typeApplicationArguments,
} from '../../utils/template-arguments.js';
import {
  accessibleFrom,
  annotatedObjectScope,
  constructorEvidence,
  directReceiverOwner,
  documentedMethodRejection,
  importedConstructionResults,
  methodAccess,
  isProjectedCall,
  classArgumentMatch,
  contractDeclaration,
  declaredCallbackResult,
  primitiveResultAlias,
  projectedParameterAlias,
} from './type-projections.js';
import {
  INTERSECTION_LIMIT,
  functionFamily,
  projectionDeclarations,
  projectionWorkspace,
} from './projection-declarations.js';
import { isChangedModuleValue, wrappedCallTargets } from './module-exports.js';
import {
  destructuredArgument,
  generatorElement,
  mapLookupResult,
  saveMemberResult,
} from './range-bindings.js';
import { acceptsEnum, enumArgument, indexEnumArguments } from './enum-arguments.js';
import { typescriptArityCompatibility } from './arity.js';

type Argument = Extract<CallableFlowSite, { kind: 'argument' }>;
const argumentsByCall = new WeakMap<ReferenceSite, Argument[]>();
const evidenceByCall = new WeakMap<ReferenceSite, (ArgumentEvidence | null)[]>();

function isSpreadArgument(
  arg: ArgumentEvidence | null,
): arg is Extract<ArgumentEvidence, { spread: unknown }> {
  return typeof arg === 'object' && arg !== null && 'spread' in arg;
}

function hasSpreadArguments(site: ReferenceSite): boolean {
  return evidenceByCall.get(site)?.some(isSpreadArgument) ?? false;
}
const receiverCalls = new WeakMap<ReferenceSite, ReferenceSite>();
/** A single extends clause supplies arguments to inherited method results.
 * Multiple interface bases cannot be treated as a linear substitution. */
export const resultBases = new WeakMap<Scope, ReferenceSite | null>();
const memberResults = new WeakSet<CallResultAssignmentSite>();
export const memberCallReceivers = new WeakMap<
  ReferenceSite,
  { def: SymbolDefinition; declaredSpelling: string }
>();
// A null entry blocks dispatch through an uninstantiated constraint.
const inapplicableFluentCalls = new WeakMap<ReferenceSite, string | null>();
type OverloadUse = { argument: Argument; call: ReferenceSite; owners: ReadonlySet<string> };
type AssignmentUse = {
  consumers: OverloadUse[];
  producer?: { call: ReferenceSite; candidates: ReadonlySet<string> };
  chainedReceiver?: { outer: ReferenceSite; inner: ReferenceSite };
};
const usesByAssignment = new WeakMap<CallResultAssignmentSite, AssignmentUse>();
const freeOverloadNames = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  { names: ReadonlySet<string>; hasSignatures: boolean }
>();
// Receiver substitutions are available after MRO construction. The provider
// installs this lookup alongside selfResult to avoid a dependency cycle.
type ClassParameter = typeof import('./generic-results.js').appliedClassParameter;
type MethodArgument = typeof import('./generic-results.js').primitiveMethodArgument;
const methodOverloads = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Pick<
    OverloadFamilies,
    'methodOwners' | 'constructed' | 'contracts' | 'checkedMethods' | 'symbolMethods'
  > & {
    classParameter?: ClassParameter;
    methodArgument?: MethodArgument;
    argumentSources?: WeakMap<ReferenceSite, [number, ReferenceSite][]>;
    assignedSources?: WeakMap<Range, MemberSource | null>;
  }
>();

export function mayCallTsFunctionOverload(name: string, indexes: ScopeResolutionIndexes): boolean {
  const functions = freeOverloadNames.get(indexes.scopeTree);
  return !functions || (functions.hasSignatures && functions.names.has(name));
}
export const primitiveTypes: ReadonlySet<string> = new Set([
  'string',
  'number',
  'boolean',
  'bigint',
  'symbol',
  'null',
  'undefined',
]);

function isNullish(type: string): boolean {
  return type === 'null' || type === 'undefined';
}

type FunctionNames = { functionIds: Set<string>; functionNames: Set<string> };
type OverloadFamilies = FunctionNames & {
  // JSDoc overloads need argument evidence. Their result belongs to the
  // selected comment, not to a same-name function's implementation.
  documented?: FunctionNames;
  namespaceNames?: ReadonlySet<string>;
  methodOwners: Map<string, Set<string>>;
  checkedMethods: Set<string>;
  constructed: Map<string, Set<string>>;
  contracts: Set<SymbolDefinition>;
  symbolMethods?: SymbolDefinition[];
};

function registerFunction(family: FunctionNames, def: SymbolDefinition) {
  family.functionIds.add(def.nodeId);
  const name = simpleQualifiedName(def);
  if (name) family.functionNames.add(name);
}

function collectFunctionNames(
  bindings: ReadonlyMap<string, readonly BindingRef[]>,
  families: OverloadFamilies,
): void {
  const doc = families.documented;
  for (const [name, refs] of bindings) {
    if (families.functionNames.has(name)) continue;
    if (refs.some(({ def }) => families.functionIds.has(def.nodeId)))
      families.functionNames.add(name);
    else if (doc && refs.some(({ def }) => doc.functionIds.has(def.nodeId)))
      doc.functionNames.add(name);
  }
}

function typedCallableField(def: SymbolDefinition) {
  return !!def.parameterTypes?.length && isCallableFieldDefinition(def);
}

function collectMethodOwner(
  def: SymbolDefinition,
  firstOwner: Map<string, SymbolDefinition>,
  { methodOwners, contracts, constructed, checkedMethods }: OverloadFamilies,
  bodies?: Readonly<Record<string, true>>,
): void {
  if (def.type !== 'Method' || !def.qualifiedName || !def.ownerId) return;
  if ((def.untypedReturnKind === 'unknown' && def.returnType) || typedRestMethod(def)) {
    const key = simpleQualifiedName(def);
    if (key) addResultOwner(constructed, key, def.ownerId);
  } else if ((def.returnType || typedCallableField(def)) && checksMethodSignature(def)) {
    // Retain argument evidence without making an unrelated receiver,
    // such as an array iterator, a candidate for this method's result.
    checkedMethods.add(simpleQualifiedName(def) ?? '');
  }
  const previous = firstOwner.get(def.qualifiedName);
  if (!def.isOverloadSignature && previous?.ownerId !== def.ownerId) {
    const at = def.declarationRange;
    if (bodies && at && bodies[at.startLine + ':' + at.startCol]) contracts.add(def);
    return;
  }
  if (!previous) {
    firstOwner.set(def.qualifiedName, def);
    // A single interface signature can be implemented by an overload set.
    contracts.add(def);
    return;
  }
  contracts.add(def);
  const name = simpleQualifiedName(def) ?? '';
  addResultOwner(methodOwners, name, previous.ownerId);
  addResultOwner(methodOwners, name, def.ownerId);
  // Overload signatures can return different owners. Keep the actual call
  // and its arguments through the existing result-consumer pass.
  addResultOwner(constructed, name, previous.ownerId);
  addResultOwner(constructed, name, def.ownerId);
}

function collectOverloadedFunctionIds(scope: Scope, functionIds: Set<string>): void {
  for (const bindings of scope.bindings.values()) {
    if (!bindings.some(({ def }) => def.type === 'Function' && def.isOverloadSignature)) continue;
    for (const { def } of bindings) {
      if (def.type === 'Function') functionIds.add(def.nodeId);
    }
  }
}

function collectLocalOverloads(
  file: ParsedFile,
  families: OverloadFamilies,
  imported: ReturnType<typeof importedConstructionResults>,
): boolean {
  const firstOwner = new Map<string, SymbolDefinition>();
  const channel = declarationScope(file.captureSideChannel);
  const bodies = channel?.indexedInvocations?.unionMethods;
  let hasFreeSignatures = false;
  for (const def of file.localDefs) {
    if (def.type === 'Function') {
      if (def.isOverloadSignature) hasFreeSignatures = true;
      // Keep declarations with a known return type in the same lookup as
      // overloads. Only the selected declaration can supply a receiver.
      else if (def.returnType || imported?.has(def.nodeId)) registerFunction(families, def);
      else if (documentedSignatures(def, channel)) {
        families.documented ??= { functionIds: new Set(), functionNames: new Set() };
        registerFunction(families.documented, def);
      }
    } else if (def.literalMemberName?.startsWith('[Symbol.')) {
      families.symbolMethods ??= [];
      families.symbolMethods.push(def);
    }
    collectMethodOwner(def, firstOwner, families, bodies);
  }
  if (!hasFreeSignatures) return false;
  for (const scope of file.scopes) collectOverloadedFunctionIds(scope, families.functionIds);
  // Extraction can bind only declarations from this file. Cross-file names
  // arrive through the finalized binding maps below.
  for (const scope of file.scopes) collectFunctionNames(scope.bindings, families);
  return true;
}

function indexOverloadFamilies(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes) {
  const families: OverloadFamilies = {
    methodOwners: new Map(),
    checkedMethods: new Set(),
    constructed: new Map(),
    contracts: new Set(),
    functionIds: new Set(),
    functionNames: new Set(),
  };
  const imported = importedConstructionResults(indexes);
  let hasSignatures = false;
  for (const file of files) {
    if (collectLocalOverloads(file, families, imported)) hasSignatures = true;
  }
  // Plain return annotations need the same result bindings as overloads,
  // but a second callable lookup is useful only if a signature exists.
  freeOverloadNames.set(indexes.scopeTree, { names: families.functionNames, hasSignatures });
  methodOverloads.set(indexes.scopeTree, {
    methodOwners: families.methodOwners,
    checkedMethods: families.checkedMethods,
    constructed: families.constructed,
    contracts: families.contracts,
    symbolMethods: families.symbolMethods,
  });
  if (families.functionIds.size || families.documented) {
    for (const bindings of indexes.bindings.values()) collectFunctionNames(bindings, families);
    for (const bindings of indexes.bindingAugmentations.values())
      collectFunctionNames(bindings, families);
    const namespaceTables = new Set(
      Array.from(indexes.namespaceFqnBindings.values(), overloadNameTable),
    );
    for (const bindings of namespaceTables) collectFunctionNames(bindings, families);
    collectFunctionNames(indexes.workspaceFqnBindings, families);
  }
  return families;
}

function usesNamespace(site: ReferenceSite, names?: ReadonlySet<string>): boolean {
  const receiver = site.explicitReceiver?.name;
  if (!names || !receiver) return false;
  const dot = receiver.indexOf('.');
  return names.has(dot < 0 ? receiver : receiver.slice(0, dot));
}

function needsCallEvidence(
  site: ReferenceSite,
  families: OverloadFamilies,
  fluentNames: ReadonlySet<string>,
) {
  return (
    fluentNames.has(site.name) ||
    usesNamespace(site, families.namespaceNames) ||
    families.methodOwners.has(site.name) ||
    families.constructed.has(site.name) ||
    (site.callForm === 'member' && families.checkedMethods.has(site.name)) ||
    (site.callForm === 'free' &&
      (families.functionNames.has(site.name) ||
        families.documented?.functionNames.has(site.name))) ||
    (site.name === 'get' && site.arity === 1 && !site.argumentTypes?.[0])
  );
}

const rejectedConstructions = new WeakMap<ReferenceSite, string>();

export const resolveTsConstructorCall: ScopeResolver['resolveConstructorCall'] = (
  owner,
  methods,
  site,
  indexes,
) => {
  if (rejectedConstructions.get(site) === owner.nodeId)
    return { kind: 'inapplicable', candidateIds: [] };
  return checkConstructorScope(owner, methods, site, indexes);
};

function invalidConstructor(
  file: ParsedFile,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  rejectedConstructions.delete(site);
  const channel = declarationScope(file.captureSideChannel);
  if (!channel || site.explicitReceiver) return false;
  const literal =
    channel.literalValues && site.rawQualifiedName
      ? literalConstructorOwner(site.rawQualifiedName, site.inScope, indexes, site.atRange, file)
      : undefined;
  const owner = literal ?? chainedReceiverOwner(site, indexes);
  if (owner?.type !== 'Class') return false;
  const constructors = constructorEvidence(owner, site, indexes, file);
  if (!constructors && !channel.explicitCallTypes) return false;
  const key = callRangeKey(site.atRange);
  const evidence = channel.callArguments?.[key];
  if (evidence) evidenceByCall.set(site, evidence);
  if (
    acceptsConstructionTypes(owner.typeParameters, channel.explicitCallTypes?.[key]) &&
    constructionMatch(site, constructors, indexes) !== false
  )
    return false;
  rejectedConstructions.set(site, owner.nodeId);
  return true;
}

/** Only a rejected construction requires another look at the receiver sites.
 * Match a declaration by the end of its initializer, never by a local spelling. */
function linkInvalidConstructors(
  file: ParsedFile,
  rejected: Map<string, ReferenceSite>,
  indexes: ScopeResolutionIndexes,
) {
  const channel = declarationScope(file.captureSideChannel);
  const wrapped = channel?.wrappedReceiverCalls;
  const ends = new Map<string, ReferenceSite>();
  for (const site of rejected.values()) {
    const { endLine, endCol } = site.atRange;
    ends.set(site.inScope + '#' + endLine + ':' + endCol, site);
  }
  for (const site of file.referenceSites) {
    if (site.kind !== 'call' || !site.explicitReceiver) continue;
    let producer = receiverProducer(site, rejected, wrapped);
    if (!producer) {
      const binding = findReceiverTypeBinding(site.inScope, site.explicitReceiver.name, indexes, {
        purpose: 'value',
        position: site.atRange,
      });
      const write = assignmentAt(
        channel?.receiverGuards,
        site.nameRange,
        binding,
        file.filePath,
        indexes,
      );
      if (write?.construction) producer = rejected.get(callRangeKey(write.construction));
      else if (binding?.source === 'constructor-inferred' && binding.bindingRange) {
        const { endLine, endCol } = binding.bindingRange;
        producer = ends.get(binding.declaredAtScope + '#' + endLine + ':' + endCol);
      }
    }
    if (producer) receiverCalls.set(site, producer);
  }
}

function referenceCallMap(
  sites: readonly ReferenceSite[],
  families: OverloadFamilies,
  fluentNames: ReadonlySet<string>,
  argumentFacts?: CallEvidence,
) {
  const needsCallLookup = sites.some(
    (site) => site.kind === 'call' && needsCallEvidence(site, families, fluentNames),
  );
  const calls = needsCallLookup ? new Map<string, ReferenceSite>() : undefined;
  // Few calls have evidence. A map lookup reuses the hash that `calls` needs;
  // an object lookup has to intern each new range key first.
  const evidenceByRange =
    calls && argumentFacts ? new Map(Object.entries(argumentFacts)) : undefined;
  return { calls, evidenceByRange };
}

function recordResultBase(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (site.kind !== 'inherits' || site.heritageKind !== 'EXTENDS') return;
  const scope = indexes.scopeTree.getScope(site.inScope);
  if (!scope) return;
  const previous = resultBases.get(scope);
  if (previous === undefined) resultBases.set(scope, site);
  else if (previous !== site) resultBases.set(scope, null);
}

function resetCallReceiver(site: ReferenceSite) {
  receiverCalls.delete(site);
  memberCallReceivers.delete(site);
  thenableResults.delete(site);
}

function indexReferenceCalls(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  families: OverloadFamilies,
  fluentNames: ReadonlySet<string>,
  argumentFacts?: CallEvidence,
) {
  const sites = file.referenceSites;
  let rejected: Map<string, ReferenceSite> | undefined;
  const { calls, evidenceByRange } = referenceCallMap(sites, families, fluentNames, argumentFacts);
  for (const site of sites) {
    if (site.kind !== 'call') {
      recordResultBase(site, indexes);
      continue;
    }
    if (calls) {
      const key = callRangeKey(site.atRange);
      calls.set(key, site);
      const evidence = evidenceByRange?.get(key);
      if (evidence) evidenceByCall.set(site, evidence);
    }
    argumentsByCall.delete(site);
    inapplicableFluentCalls.delete(site);
    resetCallReceiver(site);
    if (site.callForm === 'constructor' && invalidConstructor(file, site, indexes)) {
      rejected ??= new Map();
      rejected.set(callRangeKey(site.atRange), site);
    }
  }
  if (rejected) linkInvalidConstructors(file, rejected, indexes);
  return calls;
}

type UsesByScope = Map<string, Map<ScopeId, OverloadUse[]>>;

function assignmentScopes(assignments: readonly CallResultAssignmentSite[]): UsesByScope {
  const usesByScope: UsesByScope = new Map();
  for (const { lhs, inScope } of assignments) {
    let scopes = usesByScope.get(lhs);
    if (!scopes) {
      scopes = new Map();
      usesByScope.set(lhs, scopes);
    }
    if (!scopes.has(inScope)) scopes.set(inScope, []);
  }
  return usesByScope;
}

type MemberSource = Extract<CallableFlowSite, { kind: 'seed' | 'copy' }>;
function recordMemberSource(fact: MemberSource, indexes: ScopeResolutionIndexes) {
  const target = fact.destination;
  if (
    target.expressionKind !== 'bound-member' ||
    !target.qualifiedName ||
    (fact.kind === 'seed' && target.qualifiedName === fact.targetQualifiedName)
  )
    return;
  const write = assignedMember(target.inScope, target.qualifiedName, indexes, target.atRange, true);
  if (!write) return;
  // A cached range can outlive its canonicalized flow sites. Compare sources only within this run.
  const families = methodOverloads.get(indexes.scopeTree);
  if (!families) return;
  const assignedSources = (families.assignedSources ??= new WeakMap());
  // Alternative RHS values share a write. Leave the set to callable flow.
  const prior = assignedSources.get(write);
  assignedSources.set(write, prior === undefined || prior === fact ? fact : null);
}

function recordArgumentUse(
  fact: CallableFlowSite,
  calls: ReadonlyMap<string, ReferenceSite>,
  families: OverloadFamilies,
  fluentNames: ReadonlySet<string>,
  usesByScope: UsesByScope,
  indexes: ScopeResolutionIndexes,
): void {
  if (fact.kind === 'seed' || fact.kind === 'copy') return recordMemberSource(fact, indexes);
  if (
    fact.kind !== 'argument' ||
    (fact.source.expressionKind !== 'binding' && fact.source.expressionKind !== 'bound-member')
  )
    return;
  const call = calls.get(callRangeKey(fact.callSite));
  if (!call || call.argumentTypes?.[fact.parameterIndex] !== '') return;
  if (!needsCallEvidence(call, families, fluentNames)) return;
  const owners = families.methodOwners.get(call.name);
  const args = argumentsByCall.get(call);
  if (args) args.push(fact);
  else argumentsByCall.set(call, [fact]);
  if (!owners || fact.source.expressionKind === 'bound-member') return;
  const scopes = usesByScope.get(fact.source.name);
  if (!scopes) return;
  const use = { argument: fact, call, owners };
  let scope = indexes.scopeTree.getScope(fact.source.inScope);
  while (scope) {
    scopes.get(scope.id)?.push(use);
    if (scope.bindings.has(fact.source.name) || scope.lexicalNames?.has(fact.source.name)) break;
    scope = indexes.scopeTree.getParent(scope.id);
  }
}

function receiverKey(outer: ReferenceSite) {
  const receiver = outer.explicitReceiver?.name;
  if (!receiver?.endsWith(')') && !receiver?.endsWith('`')) return;
  const { startLine, startCol } = outer.atRange;
  const lines = receiver.split('\n');
  return callRangeKey({
    startLine,
    startCol,
    endLine: startLine + lines.length - 1,
    endCol: (lines.length === 1 ? startCol : 0) + (lines.at(-1)?.length ?? 0),
  });
}

function chainedReceiver(outer: ReferenceSite, calls: ReadonlyMap<string, ReferenceSite>) {
  const key = receiverKey(outer);
  const inner = key && calls.get(key);
  if (inner && inner !== outer) return { outer, inner };
}

/** A JavaScript declaration can omit arguments even when it shares a name
 * and a return annotation with a TypeScript function. */
function isTypedSource(source: Pick<ParsedFile, 'filePath'>) {
  return /\.(?:[cm]?ts|tsx)$/i.test(source.filePath);
}

export function isTypedNamespaceFunction(def: SymbolDefinition) {
  return def.type === 'Function' && isTypedSource(def);
}

function publishedNamespaceFunction(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const receiver = site.explicitReceiver?.name;
  if (!receiver || site.callForm !== 'member' || !indexes.moduleExports) return;
  const chain = site.receiverChain ? decodeReceiverChain(site.receiverChain) : undefined;
  if (site.receiverChain && (!chain || chain.truncated)) return;
  const claim = lookupNameClaim(site.inScope, chain?.baseReceiverName ?? receiver, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  const edge = claim.imports[0];
  if (
    claim.status === 'blocked' ||
    edge?.kind !== 'namespace' ||
    edge.typeOnly ||
    claim.imports.length !== 1 ||
    claim.bindings.some((ref) => ref.origin === 'local')
  )
    return;
  let target: string | undefined = edge.namespaceTargetFile ?? edge.targetFile;
  for (const step of chain?.steps ?? []) {
    if (!target || step.kind !== 'field') return;
    const published = indexes.moduleExports.get(target, step.name);
    if (published?.typeOnly) return;
    target = published?.namespaceTargetFile;
  }
  if (!target) return;
  const published = indexes.moduleExports.get(target, site.name);
  if (!published?.typeOnly && published?.def.type === 'Function') return published.def;
}

function importedNamespaceFactory(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const def = publishedNamespaceFunction(site, indexes);
  return !!def && (def.returnType !== undefined || isTypedNamespaceFunction(def));
}

function isNamespaceFactory(site: ReferenceSite, indexes: ScopeResolutionIndexes): boolean {
  const receiver = site.explicitReceiver?.name;
  if (!receiver || site.callForm === 'constructor') return false;
  const publications = declaredNamespaceValue(
    receiver,
    site.name,
    site.inScope,
    indexes,
    site.atRange,
  );
  if (!publications) return importedNamespaceFactory(site, indexes);
  // A family only makes this site eligible. The selected call supplies the
  // precise declaration, so an ambiguous overload contributes no return fact.
  for (const { def } of publications.values()) {
    if (def.type === 'Function' && def.returnType) return true;
  }
  return false;
}

export const nestedLiteralTargets = new WeakMap<
  ReferenceSite,
  {
    owner: { def: SymbolDefinition; declaredSpelling: string };
    /** Overload signatures require the graph's static member flags. */
    member?: ReceiverMemberResolution;
  }
>();

/** A copied class and its source share static members. Block only the written
 * key, or all static members when a mutator or computed key is ambiguous. */
function literalClassWrites(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  staticResults: ReadonlySet<string>,
) {
  let writes: Map<string, Set<string> | null> | undefined;
  const getters = new Map<string, Map<string, { def: SymbolDefinition; binding: TypeRef }>>();
  function block(id: string, name: string | null) {
    writes ??= new Map();
    if (name === null) {
      writes.set(id, null);
      return;
    }
    getters.get(name)?.delete(id);
    const members = writes.get(id);
    if (members === null) return;
    if (members) members.add(name);
    else writes.set(id, new Set([name]));
  }
  // Static initialization can replace a getter through this or a local alias.
  // Those targets need not have callable-flow argument sites.
  let mutatedGetters: Set<string> | undefined;
  function blockEnclosingGetter(site: ReferenceSite) {
    if (!getters.size || site.argumentTypes?.[0] === 'object') return;
    const owner = findEnclosingClassDef(site.inScope, indexes, { stopAtUnnamedClass: true });
    if (!owner) return;
    mutatedGetters ??= new Set();
    mutatedGetters.add(owner.nodeId);
  }
  function mutationKey(file: ParsedFile, name: string, key: string) {
    if (name === 'assign' || name === 'defineProperties') return null;
    const prop = declarationScope(file.captureSideChannel)?.callArguments?.[key]?.[1];
    const value = typeof prop === 'string' ? literalValue(prop) : undefined;
    return typeof value === 'string' ? value : null;
  }
  function recordMemberWrite(file: ParsedFile, site: ReferenceSite, receiver: string) {
    if (site.receiverChain) return importedClassOwner(site, file, indexes);
    if (receiver !== 'this' && receiver !== 'super')
      return classValue(site.inScope, receiver, indexes, site.atRange);
    // A static method runs on its actual receiver, possibly a subclass.
    // Its deferred write only orders later reads in that method. Static
    // initializers already supply definite replacements from syntax.
    const scope = indexes.scopeTree.getScope(site.inScope);
    if (scope?.lookupPolicy?.deferParentActivation && scope.lookupPolicy.ownsClassStaticReceiver)
      rememberWrite(scope.id, site.name, site.atRange);
  }
  function recordWrites(file: ParsedFile, classes?: ReadonlySet<string>) {
    let mutators: Map<string, string | null> | undefined;
    for (const site of file.referenceSites) {
      const receiver = site.explicitReceiver?.name;
      if (site.kind === 'write' && receiver) {
        const def = recordMemberWrite(file, site, receiver);
        if (def && (!classes || classes.has(def.nodeId))) recordReplacement(def, site.name, site);
      } else if (
        site.kind === 'call' &&
        !site.receiverChain &&
        (receiver === 'Object' || receiver === 'Reflect') &&
        /^(?:defineProperty|defineProperties|assign|set|deleteProperty)$/.test(site.name)
      ) {
        blockEnclosingGetter(site);
        mutators ??= new Map();
        const key = callRangeKey(site.atRange);
        mutators.set(key, mutationKey(file, site.name, key));
      }
    }
    if (mutators) recordMutators(file, mutators);
  }
  function recordMutators(file: ParsedFile, mutators: ReadonlyMap<string, string | null>) {
    for (const fact of file.callableFlowSites ?? []) {
      if (fact.kind !== 'argument' || fact.parameterIndex !== 0) continue;
      const key = mutators.get(callRangeKey(fact.callSite));
      if (key === undefined) continue;
      const { source } = fact;
      let def: SymbolDefinition | undefined;
      if (source.expressionKind === 'binding') {
        def = classValue(source.inScope, source.name, indexes, source.atRange);
      } else if (source.expressionKind === 'bound-member' && source.qualifiedName) {
        def = literalConstructorOwner(
          source.qualifiedName,
          source.inScope,
          indexes,
          source.atRange,
          file,
        );
      }
      if (def) recordReplacement(def, key);
    }
  }
  let imported = staticResults.size ? new Set(staticResults) : undefined;
  function indexGetter(body: Scope, id: string, key: string) {
    const peers = body.bindings.get(key);
    if (peers?.length !== 1 || key.startsWith('#')) return;
    const method = peers[0].def;
    const range = method.declarationRange;
    if (!range || method.ownerId !== id || methodAccess(method, indexes)) return;
    const scope = makeScopeId({ filePath: method.filePath, range, kind: 'Function' });
    const binding = body.typeBindings.get(staticGetterKey(scope));
    if (!binding) return;
    const def = classValue(
      binding.declaredAtScope,
      binding.rawName,
      indexes,
      binding.lookupPosition,
    );
    if (!def) return;
    const owners = getters.get(key) ?? new Map();
    owners.set(id, { def, binding });
    getters.set(key, owners);
    imported ??= new Set();
    imported.add(id);
  }
  function readStaticGetter(
    name: string,
    key: string,
    scope: ScopeId,
    at?: TypeRef['lookupPosition'],
  ) {
    const owners = getters.get(key);
    if (!owners) return;
    const owner = classValue(scope, name, indexes, at);
    if (owner && !mutatedGetters?.has(owner.nodeId) && writes?.get(owner.nodeId) !== null)
      return owners.get(owner.nodeId);
  }
  function recordImports(file: ParsedFile, values: Record<string, string>) {
    if (!file.parsedImports.length) return;
    for (const key in values) {
      const def = publishedClassValue(file.moduleScope, values[key], indexes);
      if (!def || def.filePath === file.filePath) continue;
      imported ??= new Set();
      imported.add(def.nodeId);
    }
  }
  // Only a constructor receiver can observe a replaced static method.
  let initialized: Map<string, Map<string, Range | null>> | undefined;
  function rememberWrite(id: string, key: string, at?: Range) {
    initialized ??= new Map();
    const owners = initialized.get(key) ?? new Map<string, Range | null>();
    if (!at || !owners.has(id)) owners.set(id, at ?? null);
    initialized.set(key, owners);
  }
  function declaresStatic(id: string, name: string) {
    return classScope(indexes, id)
      ?.bindings.get(name)
      ?.some(({ def }) => classMemberSide(def, id, indexes) === 'static');
  }
  function recordReplacement(def: SymbolDefinition, key: string | null, site?: ReferenceSite) {
    const id = def.nodeId;
    if (writes?.get(id) === null) return;
    block(id, key);
    const lineage = [id, ...indexes.methodDispatch.mroFor(id)];
    if (key !== null) {
      if (!lineage.some((owner) => declaresStatic(owner, key))) return;
      const at = site && sameInitialization(site, id) ? site.atRange : undefined;
      rememberWrite(id, key, at);
      return;
    }
    // A computed write can replace any visible method but only on this class.
    for (const owner of lineage) {
      for (const [name, bindings] of classScope(indexes, owner)?.bindings ?? []) {
        if (bindings.some(({ def }) => classMemberSide(def, owner, indexes) === 'static'))
          rememberWrite(id, name);
      }
    }
  }
  function initializingClass(site: ReferenceSite) {
    const caller = indexes.scopeTree.getScope(site.inScope);
    if (caller?.lookupPolicy?.ownsClassStaticReceiver && !caller.lookupPolicy.deferParentActivation)
      return caller.parent;
  }
  function sameInitialization(site: ReferenceSite, id: string) {
    const body = classScope(indexes, id);
    return body && (body.parent === site.inScope || body.id === initializingClass(site));
  }
  function earlierInitializer(site: ReferenceSite, id: string, write: Range) {
    if (site.inScope !== id && !sameInitialization(site, id)) return false;
    const at = site.atRange;
    return (
      at.endLine < write.endLine || (at.endLine === write.endLine && at.endCol <= write.endCol)
    );
  }
  function staticOwner(site: ReferenceSite, receiver: string) {
    if (receiver === 'this' || receiver === 'super') {
      const owner = inspectOwnedReceiver(site.inScope, 'this', indexes);
      if (owner.kind === 'class-static')
        return indexes.scopeTree
          .getParent(owner.scope.id)
          ?.ownedDefs.find((d) => d.type === 'Class');
      return;
    }
    const def = classValue(site.inScope, receiver, indexes, site.atRange);
    const scope = !def && initializingClass(site);
    if (!scope) return def;
    // The inner class name is live while its outer binding is still initializing.
    const own = classValue(site.inScope, receiver, indexes);
    if (own && classScope(indexes, own.nodeId)?.id === scope) return own;
  }
  function replaced(site: ReferenceSite, def: SymbolDefinition, receiver: string) {
    nestedLiteralTargets.set(site, {
      owner: { def, declaredSpelling: receiver },
      member: { kind: 'inapplicable', candidateIds: [] },
    });
  }
  function blockReplacement(site: ReferenceSite) {
    const writes = initialized?.get(site.name);
    const receiver = site.explicitReceiver?.name;
    if (!writes || !receiver || site.receiverChain || site.callForm === 'constructor') return;
    const def = staticOwner(site, receiver);
    if (!def) return;
    const local = receiver === 'this' && writes.get(site.inScope);
    if (local && !earlierInitializer(site, site.inScope, local))
      return replaced(site, def, receiver);
    const ancestors = indexes.methodDispatch.mroFor(def.nodeId);
    for (const id of receiver === 'super' ? ancestors : [def.nodeId, ...ancestors]) {
      const write = writes.get(id);
      if (write !== undefined) {
        if (!write || !earlierInitializer(site, id, write)) replaced(site, def, receiver);
        else priorCalls?.add(site);
        return;
      }
      if (declaresStatic(id, site.name)) return;
    }
  }
  function indexBlockedMembers(facts: ReturnType<typeof declarationScope>) {
    for (const { scope, key, write, receiver } of facts?.staticMemberBlockers ?? []) {
      if (receiver) {
        const owner = classValue(scope, receiver, indexes, write);
        if (owner) recordReplacement(owner, key);
        continue;
      }
      const body = indexes.scopeTree.getScope(scope);
      const def = body?.ownedDefs.find((d) => d.type === 'Class');
      if (!body || !def) continue;
      block(def.nodeId, key);
      if (key && write) rememberWrite(def.nodeId, key, write);
      else if (key) indexGetter(body, def.nodeId, key);
    }
  }
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel);
    indexBlockedMembers(facts);
    if (facts?.literalValues) recordImports(file, facts.literalValues);
  }
  // Resolve namespace assignments in their importing file. Local literal
  // classes can also be written in files without any cross-file consumers.
  for (const file of files) {
    if (declarationScope(file.captureSideChannel)?.literalValues) recordWrites(file);
    else if (imported) recordWrites(file, imported);
  }
  const priorCalls = initialized && new WeakSet<ReferenceSite>();
  return {
    writes,
    read: getters.size ? readStaticGetter : undefined,
    replacement: initialized ? blockReplacement : undefined,
    priorCalls,
  };
}

// A documented class refers to its instance. A type query selects the constructor
// in the signature's value scope without evaluating it at declaration time.
export const resolveDocumentedClassMember: NonNullable<
  ScopeResolver['resolveDeclaredReceiverMember']
> = (receiver, name, site, indexes) => {
  if (receiver.source !== 'self') return;
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  const query = spelling.startsWith('typeof ');
  if (!query && !spelling.includes('.')) return;
  const target = query ? spelling.slice(7) : spelling;
  const owner = target.includes('.')
    ? findClassBindingInScope(receiver.declaredAtScope, target, indexes, undefined, {
        purpose: query ? 'value' : 'type',
        uniqueQualifiedNameFallback: false,
      })
    : classValue(receiver.declaredAtScope, target, indexes);
  const side = query ? 'static' : 'instance';
  const selected =
    owner?.type === 'Class' && site.kind === 'call'
      ? methodOnClassSide(owner, name, indexes, side)
      : undefined;
  if (selected?.kind !== 'resolved') return selected ?? { kind: 'unknown', candidateIds: [] };
  const def = selected.definition;
  const rejection = documentedMethodRejection(def, site, indexes, owner?.nodeId);
  if (rejection) return { kind: rejection, candidateIds: [def.nodeId] };
  return resolveTsOverloadSet([def], site, indexes);
};

/** Keep consumers tied to an exact static member or its rejection. A generic
 * result additionally needs the caller's type arguments. */
function literalStaticMember(
  owner: SymbolDefinition,
  site: ReferenceSite,
  path: string,
  indexes: ScopeResolutionIndexes,
  changes: ReturnType<typeof literalClassWrites>,
): boolean {
  const member = methodOnClassSide(owner, site.name, indexes, 'static', changes);
  if (member && (site.receiverChain || member.kind === 'inapplicable'))
    nestedLiteralTargets.set(site, { owner: { def: owner, declaredSpelling: path }, member });
  if (member?.kind === 'resolved' && classParameterResult(member.definition, indexes)) return false;
  return !!member || !site.receiverChain;
}

function replacedStaticMethod(
  id: string,
  name: string,
  indexes: ScopeResolutionIndexes,
  changed: ReadonlySet<string> | null | undefined,
) {
  if (changed !== null && !changed?.has(name)) return false;
  // Assignment replaces a method body, but a declared field still owns the read.
  const members = classScope(indexes, id)?.bindings.get(name);
  if (members?.length !== 1 || members[0].def.type !== 'Property') return true;
  const owner = indexes.defs.get(id);
  const at = owner?.declarationRange;
  if (!owner || !at) return true;
  const fields = projectionDeclarations(indexes)?.get(owner.filePath)?.indexSignatures?.[
    at.startLine + ':' + at.startCol
  ]?.staticIndex?.properties;
  return fields?.[propertyToken(name)] === undefined;
}

/** Undefined means absent. Null means a member exists but its side or
 * signature requires more evidence than the method body can provide. */
export function methodOnClassSide(
  owner: SymbolDefinition,
  name: string,
  indexes: ScopeResolutionIndexes,
  requested: 'static' | 'instance',
  changes?: ReturnType<typeof literalClassWrites>,
): ReceiverMemberResolution | null | undefined {
  let opposite = false;
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    if (replacedStaticMethod(id, name, indexes, changes?.writes?.get(id)))
      return { kind: 'inapplicable', candidateIds: [] };
    const members = classScope(indexes, id)?.bindings.get(name);
    let method: SymbolDefinition | undefined;
    for (const { def } of members ?? []) {
      const side = classMemberSide(def, id, indexes);
      if (side && side !== requested) {
        opposite = true;
        continue;
      }
      if (!side || method) return null;
      method = def;
    }
    if (method) return { kind: 'resolved', definition: method };
  }
  if (opposite) return { kind: 'inapplicable', candidateIds: [] };
}

/** A copied class uses its existing binding. For a direct lookup on an object,
 * select a unique static method, even when an instance method shares its name. */
function bindSavedGetter(
  file: ParsedFile,
  receiver: string,
  scope: Scope,
  binding: TypeRef,
  read: ReturnType<typeof literalClassWrites>['read'],
) {
  if (
    !read ||
    scope.filePath !== file.filePath ||
    !binding.bindingRange ||
    binding.source !== 'assignment-inferred' ||
    scope.typeBindings.get(receiver) !== binding
  )
    return;
  const path = declarationScope(file.captureSideChannel)?.valueAliases?.[
    sourceRangeKey(binding.bindingRange)
  ];
  if (path !== binding.rawName) return;
  const [name, key, more] = path.split('.');
  if (!key || more) return;
  const result = read(name, key, scope.id, binding.lookupPosition);
  if (result) {
    const bindings = scope.typeBindings as Map<string, TypeRef>;
    bindings.set(receiver, { ...result.binding, bindingRange: binding.bindingRange });
  }
}

function indexLiteralClassReceiver(
  file: ParsedFile,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  writes: ReturnType<typeof literalClassWrites>,
  getterOnly = false,
) {
  const receiver = site.explicitReceiver?.name;
  if (!receiver || receiver.endsWith(')') || site.callForm === 'constructor') return false;
  let owner: SymbolDefinition | undefined;
  let path = receiver;
  if (!site.receiverChain) {
    const claim = lookupNameClaim(site.inScope, receiver, indexes, {
      purpose: 'value',
      position: site.atRange,
    });
    if (claim.status === 'blocked' || !claim.scope || !claim.typeBinding) return false;
    bindSavedGetter(file, receiver, claim.scope, claim.typeBinding, writes.read);
    const alias = indexes.bindingAugmentations.get(claim.scope.id)?.get(receiver);
    owner = alias && soleBindingDefinition(alias);
  } else {
    const chain = decodeReceiverChain(site.receiverChain);
    const field = chain?.steps[0];
    if (!chain || chain.truncated || chain.steps.length !== 1 || field?.kind !== 'field')
      return false;
    const getter = writes.read?.(chain.baseReceiverName, field.name, site.inScope, site.atRange);
    if (getter) {
      memberCallReceivers.set(site, { def: getter.def, declaredSpelling: getter.binding.rawName });
      return false;
    }
    if (getterOnly) return false;
    path = chain.baseReceiverName + '.' + field.name;
    owner = literalConstructorOwner(path, site.inScope, indexes, site.atRange, file);
  }
  if (owner?.type !== 'Class') return false;
  // A class alias cannot invoke an instance method. Check all bases
  // before declining, since an inherited static may have the same name.
  return literalStaticMember(owner, site, path, indexes, writes);
}

function indexNestedLiteral(
  file: ParsedFile,
  site: ReferenceSite,
  nested: Readonly<Record<string, Range>> | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (!nested || !site.receiverChain) return;
  const range = nested[sourceRangeKey(site.atRange)];
  if (!range) return;
  const chain = decodeReceiverChain(site.receiverChain);
  const field = chain?.steps[0];
  if (!chain || chain.truncated || chain.steps.length !== 1 || field?.kind !== 'field') return;
  const target = literalMethodOwner(file, site, range, indexes, chain.baseReceiverName, field.name);
  if (target) nestedLiteralTargets.set(site, target);
}

/** Resolve a shorthand or named assignment where the literal was created.
 * A function with the same spelling at the call cannot make a scalar callable. */
function localCallableProperty(
  file: ParsedFile,
  scope: Scope,
  owner: SymbolDefinition,
  key: string,
  indexes: ScopeResolutionIndexes,
) {
  if (!owner.nameRange) return false;
  const names = declarationScope(file.captureSideChannel)?.literalValues;
  const value = names?.[literalValueKey(owner.nameRange, key)];
  if (!value) return false;
  const claim = lookupNameClaim(scope.id, value, indexes, {
    purpose: 'value',
    position: owner.nameRange,
  });
  return soleBindingDefinition(claim.bindings)?.type === 'Function';
}

function literalMethodOwner(
  file: ParsedFile,
  site: ReferenceSite,
  range: Range,
  indexes: ScopeResolutionIndexes,
  name: string,
  field?: string,
) {
  // A written type or JSDoc binding owns the member even when its
  // initializer supplies an anonymous implementation.
  const claim = lookupNameClaim(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  const root = namespaceSource(claim, file, indexes);
  if (!root) return;
  const binding = soleBindingDefinition(root.bindings);
  if (root.typeBinding || !binding?.freshObject) return;
  const id = makeScopeId({ filePath: file.filePath, kind: 'Object', range });
  const owner =
    field === undefined
      ? binding
      : soleBindingDefinition(indexes.scopeTree.getParent(id)?.bindings.get(field) ?? []);
  const bindings = indexes.scopeTree.getScope(id)?.bindings.get(site.name);
  const localScope =
    field === undefined &&
    site.callForm === 'member' &&
    (root.scope?.kind === 'Function' || root.scope?.kind === 'Block')
      ? root.scope
      : undefined;
  const local = localScope && literalFunctionBinding(bindings);
  const method = local ?? soleBindingDefinition(bindings ?? []);
  if (!owner || !method) return;
  const property =
    method.type === 'Property' &&
    localScope &&
    localCallableProperty(file, localScope, owner, site.name, indexes);
  if (!property && !local && method.type !== 'Method') return;
  if (field === undefined ? owner.type !== 'Const' || method.ownerId : owner.type !== 'Property')
    return;
  // A JavaScript method can accept omitted or extra positional arguments.
  const member: ReceiverMemberResolution =
    property || /\.[cm]?jsx?$/iu.test(file.filePath)
      ? { kind: 'resolved', definition: method }
      : resolveTsOverloadSet([method], site, indexes);
  return { owner: { def: owner, declaredSpelling: field ?? name }, member };
}

/** A class and its prototype can return different types from the same method name.
 * Probe only the sibling binding of a static method with a known result. */
function splitMethodResult(
  scope: Scope,
  indexes: ScopeResolutionIndexes,
  statics: Map<string, string[]>,
  staticResults: Set<string>,
) {
  const method = scope.ownedDefs.find((def) => def.type === 'Method');
  if (!method?.ownerId) return;
  // A write can replace a declared static method even when it has no body here.
  staticResults.add(method.ownerId);
  if (method.isOverloadSignature || !method.returnType) return;
  const name = simpleQualifiedName(method);
  if (!name) return;
  const body = indexes.scopeTree.getParent(scope.id);
  const pair = body?.kind === 'Class' && body.bindings.get(name);
  if (!pair) return;
  if (pair.length === 1 && pair[0].def.nodeId === method.nodeId) {
    const names = statics.get(method.ownerId);
    if (names) names.push(name);
    else statics.set(method.ownerId, [name]);
  }
  if (pair.length !== 2) return;
  const peer = pair.find(({ def }) => def.nodeId !== method.nodeId)?.def;
  if (peer && instanceResult(peer, method.ownerId, indexes)) return { name, owner: method.ownerId };
}

function instanceResult(peer: SymbolDefinition, owner: string, indexes: ScopeResolutionIndexes) {
  return !!peer.returnType && classMemberSide(peer, owner, indexes) === 'instance';
}

function addResultOwner(owners: Map<string, Set<string>>, name: string, receiver: string) {
  const known = owners.get(name);
  if (known) known.add(receiver);
  else owners.set(name, new Set([receiver]));
}

function mentionsSelf(type: string | undefined) {
  return type === 'this' || (type?.includes('this') && /(?:^|[<,[(])\s*this\b/u.test(type));
}

// In a typed method, a name inferred from `new T()` refers to the value
// binding. Only declared types can use the homonymous type parameter here.
// Documented JavaScript returns also carry a body classification.
export function declaredGenericResult(method: SymbolDefinition) {
  return method.untypedReturnKind && isTypedSource(method) ? undefined : method.returnType;
}

export function classParameterResult(
  method: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  selected?: string,
) {
  const result = selected ?? declaredGenericResult(method);
  if (!method.ownerId || !result) return false;
  const parameters = indexes.defs.get(method.ownerId)?.typeParameters;
  if (!parameters && !method.typeParameters) return false;
  if ((parameters?.length ?? 0) + (method.typeParameters?.length ?? 0) > INTERSECTION_LIMIT)
    return false;
  // Only collect candidate names here. The actual index must select the
  // exact formal before an argument can supply a result.
  const wrapped = !selected && (result.includes('[') || result.includes('<'));
  const mentions = ({ name }: { name: string }) =>
    name === result || (wrapped && result.includes(name));
  return !!(method.typeParameters?.some(mentions) || parameters?.some(mentions));
}

function collectSelfReturns(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  names: Set<string>,
  owners: Map<string, Set<string>>,
) {
  let unionResults = false;
  for (const method of file.localDefs) {
    unionResults ||= method.type === 'Function' && method.returnType?.includes('|') === true;
    if (method.type !== 'Method') continue;
    const parameter = classParameterResult(method, indexes);
    const self = mentionsSelf(method.returnType) || method.untypedReturnKind === 'self';
    if (!parameter && !self && !method.returnType?.startsWith('{')) continue;
    const name = simpleQualifiedName(method);
    if (!name) continue;
    // Track the producer even when a rejected call cannot supply a result.
    if (method.ownerId && (parameter || method.returnType?.startsWith('{')))
      addResultOwner(owners, name, method.ownerId);
    if (parameter || self) names.add(name);
  }
  return unionResults;
}

function addImportedResultOwners(
  owners: Map<string, Set<string>>,
  indexes: ScopeResolutionIndexes,
) {
  for (const def of importedConstructionResults(indexes)?.values() ?? []) {
    if (def.type !== 'Method' || !def.ownerId) continue;
    const name = simpleQualifiedName(def);
    if (name) addResultOwner(owners, name, def.ownerId);
  }
}

function indexPrototypeWrites(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  const escapes = declarationScope(file.captureSideChannel)?.prototypeEscapes;
  if (!escapes) return;
  const origin = (claim: ReturnType<typeof lookupNameClaim>) =>
    namespaceSource(claim, file, indexes);
  for (const site of file.referenceSites) {
    if (site.kind === 'write') {
      if (site.receiverChain || site.name === 'prototype')
        recordPrototypeWrite(site, indexes, origin);
    } else if (site.kind === 'read' && site.name === 'prototype') {
      const escape = escapes[sourceRangeKey(site.atRange)];
      if (escape) recordPrototypeWrite(site, indexes, origin, escape);
    }
  }
}

function prototypeReceiverChanged(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (!hasPrototypeWrite(indexes, site.name)) return false;
  const owner = directReceiverOwner(site, indexes);
  return owner && unchangedPrototypePrefix(owner, site, indexes) !== undefined;
}

function splitResultOwners(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes) {
  const owners =
    methodOverloads.get(indexes.scopeTree)?.constructed ?? new Map<string, Set<string>>();
  const statics = new Map<string, string[]>();
  const staticResults = new Set<string>();
  const self = new Set<string>();
  let unionResults = false;
  addImportedResultOwners(owners, indexes);
  for (const file of files) {
    indexPrototypeWrites(file, indexes);
    unionResults = collectSelfReturns(file, indexes, self, owners) || unionResults;
    for (const scope of file.scopes) {
      if (!scope.lookupPolicy?.ownsClassStaticReceiver || scope.kind !== 'Function') continue;
      const pair = splitMethodResult(scope, indexes, statics, staticResults);
      if (pair) addResultOwner(owners, pair.name, pair.owner);
    }
  }
  // A parameterized override cannot be selected from a bare chain step:
  // the codec omits its arguments. Preserve the actual call as producer.
  function recordOverrides(child: string, body: Scope | undefined, ancestor: Scope | undefined) {
    if (!body || !ancestor) return;
    // Only names present on both sides can override. Walk the smaller table.
    const localFirst = body.bindings.size <= ancestor.bindings.size;
    for (const [name, entries] of localFirst ? body.bindings : ancestor.bindings) {
      const refs = localFirst ? entries : body.bindings.get(name);
      if (refs?.length !== 1) continue;
      const { def } = refs[0];
      if (def.type !== 'Method' || !def.returnType || def.isOverloadSignature) continue;
      const inherited = localFirst ? ancestor.bindings.get(name) : entries;
      if (
        inherited?.some(
          ({ def: base }) =>
            base.type === 'Method' && (def.parameterCount !== 0 || base.parameterCount !== 0),
        )
      )
        addResultOwner(owners, name, child);
    }
  }

  // An unpaired static may be declared on either side of an extends edge.
  function inherit(
    staticOwner: string,
    instanceOwner: string,
    body: Scope | undefined,
    receiver: string,
  ) {
    // A derived class may replace an inherited static method.
    if (staticOwner !== receiver && staticResults.has(staticOwner)) staticResults.add(receiver);
    const names = statics.get(staticOwner);
    if (!names || !body) return;
    for (const name of names) {
      const peers = body.bindings.get(name);
      if (peers?.length === 1 && instanceResult(peers[0].def, instanceOwner, indexes))
        addResultOwner(owners, name, receiver);
    }
  }
  for (const [child, bases] of indexes.methodDispatch.mroByOwnerDefId) {
    if (!bases.length) continue;
    const body = classScope(indexes, child);
    for (const base of bases) {
      const ancestor = classScope(indexes, base);
      recordOverrides(child, body, ancestor);
      inherit(base, child, body, child);
      inherit(child, base, ancestor, child);
    }
  }
  return { owners, self, staticResults, unionResults };
}

function namespaceSource(
  root: ReturnType<typeof lookupNameClaim>,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
) {
  const range = root.typeBinding?.bindingRange;
  if (
    !range ||
    root.typeBinding?.source !== 'assignment-inferred' ||
    root.scope?.filePath !== file.filePath
  )
    return root;
  const aliases = declarationScope(file.captureSideChannel)?.valueAliases;
  if (!aliases) return root;
  const source = immutableAliasTarget(root.scope.id, range, indexes, file.filePath, aliases);
  if (source && !('qualified' in source)) return source;
}

/** Resolve copied bases where the initializer was written. Keep the original
 * qualified path and spans even when a nearer declaration shadows its source. */
function inheritedClassAlias(
  site: ReferenceSite,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
) {
  const path = site.rawQualifiedName;
  if (!path || site.lookupPurpose !== 'value') return;
  const dot = path.indexOf('.');
  if (dot <= 0) return;
  const options = { purpose: 'value', position: site.atRange } as const;
  const root = lookupNameClaim(site.inScope, path.slice(0, dot), indexes, options);
  if (root.status !== 'resolved' || root.scope?.filePath !== file.filePath) return;
  const source = namespaceSource(root, file, indexes);
  if (source !== root) {
    if (!source?.scope || source.imports.length !== 1) return;
    const edge = source.imports[0];
    if (edge.kind !== 'namespace' || edge.typeOnly || !edge.localName) return;
    return { ...site, name: edge.localName + path.slice(dot), lookupScope: source.scope.id };
  }
  const owner = literalConstructorOwner(path, site.inScope, indexes, site.atRange, file, root);
  const name = owner && simpleQualifiedName(owner);
  if (!name) return;
  const selected = lookupNameClaim(root.scope.id, name, indexes, options);
  if (soleBindingDefinition(selected.bindings)?.nodeId === owner.nodeId)
    return { ...site, name, lookupScope: root.scope.id };
}

function collectInheritedAliases(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  replacements: Map<ReferenceSite, ReferenceSite>,
) {
  if (!file.localDefs.some((def) => def.type === 'Class')) return;
  for (const site of file.referenceSites) {
    if (site.kind !== 'inherits') continue;
    const replacement = inheritedClassAlias(site, file, indexes);
    if (replacement) replacements.set(site, replacement);
  }
}

function installedMethods(
  file: ParsedFile,
  calls: NonNullable<ReceiverFacts['prototypeCalls']>,
  indexes: ScopeResolutionIndexes,
) {
  const defs = new Map<string, SymbolDefinition>();
  for (const def of file.localDefs)
    if (def.declarationRange) defs.set(sourceRangeKey(def.declarationRange), def);
  return (site: ReferenceSite) => {
    const call = calls[sourceRangeKey(site.atRange)];
    if (!call) return;
    const owner = defs.get(call.owner);
    const method = defs.get(call.method);
    if (owner?.type !== 'Function' || !owner.qualifiedName || method?.type !== 'Method') return;
    const receiver = site.explicitReceiver?.name;
    if (!receiver || method.qualifiedName !== owner.qualifiedName + '.' + site.name) return;
    // A documented receiver can intentionally expose another declaration.
    if (!receiver.endsWith(')')) {
      const saved = findReceiverTypeBinding(site.inScope, receiver, indexes, {
        purpose: 'value',
        position: site.atRange,
      });
      if (saved?.source !== 'constructor-inferred') return;
    }
    const claim = lookupNameClaim(site.inScope, owner.qualifiedName, indexes, {
      purpose: 'value',
      position: site.atRange,
    });
    if (soleBindingDefinition(claim.bindings)?.nodeId !== owner.nodeId) return;
    return {
      owner: { def: owner, declaredSpelling: owner.qualifiedName },
      member: { kind: 'resolved' as const, definition: method },
    };
  };
}

function changedLiteralMember(
  file: ParsedFile,
  site: ReferenceSite,
  name: string,
  write: NonNullable<NonNullable<ReceiverFacts['changedLiteralCalls']>[string]>,
  indexes: ScopeResolutionIndexes,
) {
  // Direct installations have already proved a shared lexical block.
  const scope = write.method
    ? makeScopeId({ filePath: file.filePath, kind: 'Function', range: write.method })
    : site.inScope;
  const target = lookupNameClaim(scope, write.name, indexes, {
    purpose: 'value',
    position: write.at,
  });
  const def = soleBindingDefinition(target.bindings);
  if (def?.type !== 'Function') return;
  const root = lookupNameClaim(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  const claim = namespaceSource(root, file, indexes);
  const owner = claim && soleBindingDefinition(claim.bindings);
  if (!owner?.freshObject || claim?.typeBinding) return;
  const member: ReceiverMemberResolution = isTypedSource(file)
    ? resolveTsOverloadSet([def], site, indexes)
    : { kind: 'resolved', definition: def };
  return { owner: { def: owner, declaredSpelling: name }, member };
}

/** Attach the receiver selected by a literal method or construction.
 * A copied class value remains distinct from a constructed instance. */
export function refineLiteralConstructions(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  const replacements = new Map<ReferenceSite, ReferenceSite>();
  // The binding starts with the declared variable, the call starts at new.
  const end = (r: Range) => r.endLine + ':' + r.endCol;
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel);
    if (facts?.valueAliases || facts?.literalValues)
      collectInheritedAliases(file, indexes, replacements);
    if (
      !facts?.literalValues &&
      !facts?.nestedLiterals &&
      !facts?.prototypeCalls &&
      !facts?.changedLiteralCalls
    )
      continue;
    const installed = facts.prototypeCalls && installedMethods(file, facts.prototypeCalls, indexes);
    const constructors = constructorCalls(file);
    if (!constructors.size && !facts.nestedLiterals && !facts.changedLiteralCalls) continue;
    const constructed = new Set<string>();
    for (const call of constructors.values()) constructed.add(end(call.atRange));

    function receiverOwner(site: ReferenceSite, receiver: string) {
      if (receiver.endsWith(')')) {
        const inner = receiverProducer(site, constructors, facts.wrappedReceiverCalls);
        if (!inner?.rawQualifiedName) return;
        return literalConstructorOwner(
          inner.rawQualifiedName,
          inner.inScope,
          indexes,
          inner.atRange,
          file,
        );
      }
      const type = findReceiverTypeBinding(site.inScope, receiver, indexes, {
        purpose: 'value',
        position: site.atRange,
      });
      if (
        type?.lookupPurpose !== 'value' ||
        !type.bindingRange ||
        !constructed.has(end(type.bindingRange))
      )
        return;
      let path: string | undefined;
      if (type.source === 'constructor-inferred') path = type.declaredSpelling;
      else if (type.source === 'assignment-inferred') path = type.rawName;
      if (path)
        return literalConstructorOwner(
          path,
          type.declaredAtScope,
          indexes,
          type.lookupPosition,
          file,
        );
    }

    function refineLiteralCall(site: ReferenceSite) {
      const receiver = site.explicitReceiver;
      if (site.kind !== 'call' || !receiver?.name) return;
      // A bare receiver has no chain to project. Keep its literal member
      // attached to the refined call without changing the method's ownerId.
      const at =
        !site.receiverChain &&
        (facts.nestedLiterals || facts.changedLiteralCalls) &&
        sourceRangeKey(site.atRange);
      const range = at && facts.nestedLiterals?.[at];
      const write = at && facts.changedLiteralCalls?.[at];
      if (write === null) return;
      let target;
      if (write) target = changedLiteralMember(file, site, receiver.name, write, indexes);
      else if (range) target = literalMethodOwner(file, site, range, indexes, receiver.name);
      else target = installed?.(site);
      const owner =
        target?.owner.def ?? (constructors.size ? receiverOwner(site, receiver.name) : undefined);
      if (!owner) return;
      const refined = { ...site, explicitReceiver: { ...receiver, typeId: owner.nodeId } };
      if (target) nestedLiteralTargets.set(refined, target);
      replacements.set(site, refined);
    }
    for (const site of file.referenceSites) refineLiteralCall(site);
  }
  return replacements;
}

function constructorCalls(file: ParsedFile) {
  const calls = new Map<string, ReferenceSite>();
  for (const site of file.referenceSites)
    if (site.callForm === 'constructor') calls.set(callRangeKey(site.atRange), site);
  return calls;
}

/** Constructor aliases can participate in heritage, before method dispatch exists. */
export function bindClassReceiverAliases(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel);
    if (
      facts?.valueAliases ||
      (facts?.projections &&
        file.parsedImports.some((e) => e.kind === 'side-effect' && 'typeOnly' in e && e.typeOnly))
    )
      bindConstructorAliases(file, facts.valueAliases ?? {}, indexes);
  }
}

function receiverProducer(
  site: ReferenceSite,
  calls: ReadonlyMap<string, ReferenceSite>,
  wrapped?: Readonly<Record<string, string>>,
) {
  const key = wrapped?.[sourceRangeKey(site.atRange)];
  return key ? calls.get(key) : chainedReceiver(site, calls)?.inner;
}

/** Only a call whose return value is consumed needs lookup of the producing
 * method. A read such as f = N.make has no call at the receiver range. */
function indexSelfConsumers(
  names: ReadonlySet<string>,
  facts: ReturnType<typeof declarationScope>,
) {
  const awaited = facts?.awaitedReceiverCalls;
  const indexed = facts?.indexedInvocations?.producers;
  if (!names.size || (!awaited && !indexed)) return;
  const elements = new Map<string, { site: ReferenceSite; via: 'await' | ReferenceSite }>();
  return {
    record(site: ReferenceSite) {
      const outer = callRangeKey(site.atRange);
      const pending = awaited?.[outer];
      const inner = pending ?? indexed?.[outer];
      if (inner) elements.set(inner, { site, via: pending ? 'await' : site });
    },
    get(site: ReferenceSite, key: string) {
      return names.has(site.name) ? elements.get(key) : undefined;
    },
  };
}

function importedClassOwner(
  site: ReferenceSite,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
) {
  if (!site.receiverChain) return;
  const chain = decodeReceiverChain(site.receiverChain);
  if (
    !chain ||
    chain.truncated ||
    !chain.steps.length ||
    chain.steps.some((step) => step.kind !== 'field')
  )
    return;
  const claim = lookupNameClaim(site.inScope, chain.baseReceiverName, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (claim.status === 'blocked') return;
  const root = namespaceSource(claim, file, indexes);
  if (root?.imports.length !== 1 || root.imports[0].kind !== 'namespace') return;
  const def =
    chain.steps.length === 1
      ? publishedImportMember(root, chain.steps[0].name, indexes, 'value')
      : publishedNamespaceMember(
          root.bindings,
          chain.steps.map((step) => step.name),
          indexes,
          'value',
          root.imports,
        )?.def;
  if (def?.type === 'Class') return def;
}

/** A class exported through a namespace is a value. Ordinary folded member
 * lookup would instead dispatch through its prototype. */
function indexImportedClassReceiver(
  site: ReferenceSite,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  writes: ReturnType<typeof literalClassWrites>,
) {
  const receiver = site.explicitReceiver?.name;
  if (site.callForm !== 'member' || !receiver?.includes('.') || receiver.endsWith(')')) return;
  const def = importedClassOwner(site, file, indexes);
  if (!def) return;
  const owner = { def, declaredSpelling: receiver };
  const selected = methodOnClassSide(def, site.name, indexes, 'static', writes);
  if (selected === undefined) return;
  if (selected === null) {
    // The class is known but the declaration has no unique body to inspect.
    if (isTypedSource(file)) nestedLiteralTargets.set(site, { owner });
    else nestedLiteralTargets.set(site, { owner, member: { kind: 'unknown', candidateIds: [] } });
    return;
  }
  const member =
    selected.kind === 'resolved' && isTypedSource(selected.definition)
      ? resolveTsOverloadSet([selected.definition], site, indexes)
      : selected;
  nestedLiteralTargets.set(site, { owner, member });
}

function generatorValueOwner(
  source: NonNullable<ReceiverFacts['generatorValues']>[string],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const result = generatorElement(
    source.scope,
    source.name,
    source.awaited,
    indexes,
    source.origin ?? source.at,
    source.read,
  );
  if (!result || (isTypedSource(result.fn) && rejectsArgumentCount(result.fn, site, indexes, 0)))
    return;
  const { element } = result;
  const claim = lookupNameClaim(element.declaredAtScope, element.rawName, indexes, {
    purpose: element.lookupPurpose ?? 'value',
    position: element.lookupPosition,
  });
  const def = soleBindingDefinition(claim.bindings);
  if (def?.type === 'Class') return { def, declaredSpelling: element.rawName };
}

function savedMethodResult(
  step: NonNullable<ReceiverFacts['generatorValues']>[string],
  indexes: ScopeResolutionIndexes,
) {
  if (step.origin || step.awaited) return false;
  const claim = lookupNameClaim(step.scope, step.name, indexes, {
    purpose: 'value',
    position: step.at,
  });
  const producer = soleBindingDefinition(claim.bindings);
  return producer?.type === 'Function' && producer.requiredParameterCount === 0;
}

function indexResultConsumers(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  writes: ReturnType<typeof literalClassWrites>,
  namespaces: boolean,
  record?: (site: ReferenceSite) => void,
) {
  const facts = declarationScope(file.captureSideChannel);
  const wrapped = facts?.wrappedReceiverCalls;
  const getters = writes.read && !facts?.literalValues && !facts?.valueAliases;
  const awaitedSteps = facts?.generatorValues && new Set<string>();
  let documentedSteps: Set<string> | undefined;
  function recordClassReceiver(site: ReferenceSite) {
    // Bare object literals have already been refined in this pass. Class
    // targets and chained calls can still refer to a previous import.
    if (site.receiverChain || nestedLiteralTargets.get(site)?.owner.def.type === 'Class')
      nestedLiteralTargets.delete(site);
    const step = facts?.generatorValues?.[sourceRangeKey(site.atRange)];
    if (step) {
      const owner = generatorValueOwner(step, site, indexes);
      if (owner) {
        memberCallReceivers.set(site, owner);
        awaitedSteps?.add(sourceRangeKey(step.at));
      } else if (!isTypedSource(file) && savedMethodResult(step, indexes)) {
        // A user-defined next() may return a named result. Let only the
        // selected method supply its type, after the lexical escape checks.
        documentedSteps ??= new Set();
        documentedSteps.add(sourceRangeKey(step.at));
      }
    }
    if (!site.receiverChain) return writes.replacement?.(site);
    if (namespaces) indexImportedClassReceiver(site, file, indexes, writes);
    if (getters) indexLiteralClassReceiver(file, site, indexes, writes, true);
  }
  let consumers: Map<string, (ReferenceSite | CallResultAssignmentSite)[]> | undefined;
  function add(key: string, use: ReferenceSite | CallResultAssignmentSite) {
    consumers ??= new Map();
    const prior = consumers.get(key);
    if (prior) prior.push(use);
    else consumers.set(key, [use]);
  }
  // JavaScript-only projects skip indexReferenceCalls and its receiver reset.
  const reset = !methodOverloads.has(indexes.scopeTree);
  for (const site of file.referenceSites) {
    if (site.kind !== 'call') continue;
    if (reset) resetCallReceiver(site);
    if (site.explicitReceiver || site.receiverChain) recordClassReceiver(site);
    const key = wrapped?.[sourceRangeKey(site.atRange)] ?? receiverKey(site);
    if (key) add(key, site);
    record?.(site);
  }
  file.callResultAssignmentSites?.forEach((assignment) => {
    if (documentedSteps?.has(sourceRangeKey(assignment.callSite))) memberResults.add(assignment);
    else memberResults.delete(assignment);
    if (!recordAwaitedStep(assignment, awaitedSteps))
      add(callRangeKey(assignment.callSite), assignment);
  });
  return consumers;
}

// Preserve the producing call when its arguments need validation. A
// method on a different receiver cannot replace an iteration binding.
// A constructor and its instances can own different methods with the same name.
// Resolve the class side only for a class value or a collision in the normal walk.
function methodForReceiver(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  instance?: SymbolDefinition,
) {
  const name = site.explicitReceiver?.name;
  const value = name && classValue(site.inScope, name, indexes, site.atRange);
  const owner = value || instance;
  if (!owner) return;
  const member = methodOnClassSide(owner, site.name, indexes, value ? 'static' : 'instance');
  if (member?.kind === 'resolved') return member.definition;
}

/** Reuse the producing call if indexed. A direct construction may have no
 * result consumers, so index its range at most once per candidate file. */
export function invocationMethods(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  let constructors: ReturnType<typeof constructorCalls> | undefined;
  return (site: ReferenceSite) => {
    let producer = receiverCallProducer(site);
    if (!producer && site.explicitReceiver?.name.endsWith(')')) {
      constructors ??= constructorCalls(file);
      producer = receiverProducer(
        site,
        constructors,
        declarationScope(file.captureSideChannel)?.wrappedReceiverCalls,
      );
    }
    return methodForReceiver(site, indexes, argumentReceiverOwner(site, indexes, producer));
  };
}

function checkedMethodOnSide(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  instance?: SymbolDefinition,
) {
  const method = methodForReceiver(site, indexes, instance);
  return !!method?.returnType && checksMethodSignature(method);
}

function nullableMethod(def: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  const members = projectionDeclarations(indexes)?.get(def.filePath)?.indexedInvocations
    ?.nullableMembers;
  const range = def.declarationRange;
  if (members && range) return members[range.startLine + ':' + range.startCol];
}

function invocationGuardFor(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file = indexes.scopeTree.getScope(site.inScope)?.filePath,
) {
  if (!file) return;
  return projectionDeclarations(indexes)?.get(file)?.indexedInvocations?.callGuards?.[
    sourceRangeKey(site.atRange)
  ];
}

function checkedMethodResult(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (site.receiverChain) return false;
  if (site.arity === 0 && invocationGuardFor(site, indexes) === 'unavailable') return true;
  const owner = argumentReceiverOwner(site, indexes);
  if (!owner) return checkedMethodOnSide(site, indexes);
  const bases = indexes.methodDispatch.mroFor(owner.nodeId);
  for (let i = 0; i <= bases.length; i++) {
    const scope = classScope(indexes, i ? bases[i - 1] : owner.nodeId);
    const methods = scope?.bindings.get(site.name);
    if (!methods?.length) continue;
    const method = soleBindingDefinition(methods);
    if (!method) return checkedMethodOnSide(site, indexes, owner);
    return (
      !!method.returnType &&
      (site.arity !== 0 || method.parameterCount !== 0 || !!nullableMethod(method, indexes)) &&
      checksMethodSignature(method)
    );
  }
  return false;
}

function selectedMemberProducer(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  owners: ReadonlySet<string> | undefined,
) {
  if (site.explicitReceiver?.name === 'super' || isNamespaceFactory(site, indexes)) return true;
  if (owners && (site.receiverChain || matchesOverloadOwner(site, owners, indexes))) return true;
  if (prototypeReceiverChanged(site, indexes)) return true;
  return isProjectedCall(site, indexes);
}

function bindMapLookup(
  site: ReferenceSite,
  uses: readonly (ReferenceSite | CallResultAssignmentSite)[],
  indexes: ScopeResolutionIndexes,
) {
  if (site.name !== 'get' || site.arity !== 1) return false;
  let key = site.argumentTypes?.[0];
  if (!key) {
    const call = boundCallArguments(site, site.argumentTypes ?? [], indexes);

    const expanded = expandSpreadArguments(call, site, indexes);
    if (expanded?.types.length !== 1 || isSpreadArgument(expanded.evidence?.[0] ?? null))
      return false;
    key = expanded.types[0];
  }
  const result = mapLookupResult(site, indexes, key);
  if (!result) return false;
  for (const use of uses) {
    if ('callSite' in use)
      saveMemberResult(use, site, result.source, result.declaredSpelling, indexes);
    else if (use.receiverChain) memberCallReceivers.set(use, result);
  }
  return true;
}

type SelfResult = typeof import('./generic-results.js').selfResult;

/** Use the selected class scope even when its local import was renamed. */
function selfAssignment(
  use: CallResultAssignmentSite,
  site: ReferenceSite,
  owner: SymbolDefinition | null,
  via: Parameters<SelfResult>[3],
  indexes: ScopeResolutionIndexes,
) {
  if (!owner)
    return saveMemberResult(
      use,
      site,
      { declaredAtScope: site.inScope, lookupPosition: site.atRange },
      'unknown',
      indexes,
    );
  const scope = classScope(indexes, owner.nodeId);
  const name = simpleQualifiedName(owner);
  if (!scope || !name) return;
  const source = { declaredAtScope: scope.id, lookupPosition: owner.declarationRange };
  if (!use.element || use.element === 'await')
    return saveMemberResult(use, site, source, name, indexes);
  if (typeof via !== 'object' || !('saved' in via)) return;
  // Only a new unannotated const receives an indexed result. A written
  // annotation or an existing binding always wins.
  const local = indexes.scopeTree.getScope(use.inScope);
  const bindings = local?.typeBindings as Map<string, TypeRef> | undefined;
  const def = soleBindingDefinition(local?.bindings.get(use.lhs) ?? []);
  if (def?.type === 'Variable' && bindings && !bindings.has(use.lhs))
    bindings.set(use.lhs, {
      ...source,
      rawName: name,
      ...(via.optional ? { declaredSpelling: name + '?' } : {}),
      bindingRange: def.declarationRange,
      lookupPurpose: 'type',
      source: 'receiver-propagated',
    });
}

function setSelfReceiver(
  use: ReferenceSite | CallResultAssignmentSite,
  site: ReferenceSite,
  owner: SymbolDefinition | null,
  via: Parameters<SelfResult>[3],
  indexes: ScopeResolutionIndexes,
) {
  if ('callSite' in use) {
    // Re-applying the selected declaration would replace the concrete
    // result with its unbound type parameter.
    if (selfAssignment(use, site, owner, via, indexes)) usesByAssignment.delete(use);
    return;
  }
  if (use === site) return;
  if (owner) {
    const result = { def: owner, declaredSpelling: owner.qualifiedName };
    memberCallReceivers.set(use, result);
    if (via === 'await') thenableResults.set(use, result);
  } else {
    inapplicableFluentCalls.set(use, null);
  }
  receiverCalls.delete(use);
}

/** A copied class is a static receiver. A rejected constructor cannot supply an instance. */
function bindSelfResult(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  uses: readonly (ReferenceSite | CallResultAssignmentSite)[],
  select: SelfResult,
  nested?: ReferenceSite,
  via?: Parameters<SelfResult>[3],
) {
  const use = uses[0];
  const element = use && 'callSite' in use ? use.element : undefined;
  if (element?.startsWith('index')) {
    if (!Array.isArray(via)) return false;
    via = { saved: via, optional: element === 'index-call' };
  }
  if (
    (nested && rejectedConstructions.has(nested)) ||
    receiverCalls.get(site)?.callForm === 'constructor'
  )
    return false;
  const selected = site.explicitReceiver?.typeId;
  const owner = select(
    site,
    indexes,
    memberCallReceivers.get(site)?.def ??
      (selected ? indexes.defs.get(selected) : nested && chainedReceiverOwner(nested, indexes)),
    via ?? (element === 'await' ? 'await' : undefined),
    nested,
  );
  if (owner === undefined) return false;
  for (const use of uses) setSelfReceiver(use, site, owner, via, indexes);
  return true;
}

function staticResultArgument(
  method: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  types: readonly string[],
  file: string,
) {
  const result = declaredGenericResult(method);
  if (
    !result ||
    !method.typeParameters?.length ||
    method.typeParameters.length > INTERSECTION_LIMIT
  )
    return;
  const slot = method.typeParameters.findIndex((parameter) => parameter.name === result);
  if (slot < 0) return;
  const type = types[slot];
  if (
    !type ||
    isTypeKeyword(type) ||
    rejectsAccess(method, site, indexes, file) ||
    !acceptsMethodResultTypes(method, types, site, indexes, () => undefined) ||
    selectProjectOverload([method], site, indexes, undefined, types) !== method
  )
    return null;
  const owner = findClassBindingInScope(site.inScope, type, indexes, undefined, {
    purpose: 'type',
    position: site.atRange,
    uniqueQualifiedNameFallback: false,
  });
  return owner?.type === 'Class' || owner?.type === 'Interface' ? owner : null;
}

function bindMemberResults(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  split: ReturnType<typeof splitResultOwners>,
  self: SelfResult,
  writes: ReturnType<typeof literalClassWrites>,
) {
  const facts = declarationScope(file.captureSideChannel);
  const nested = facts?.nestedLiterals;
  const elements = indexSelfConsumers(split.self, facts);
  const classAliases = facts?.literalValues ?? facts?.valueAliases;
  const namespaces = !!indexes.imports
    .statementsAt(file.moduleScope)
    ?.some((entry) => entry.kind === 'namespace' && !entry.typeOnly);
  const consumers = indexResultConsumers(file, indexes, writes, namespaces, elements?.record);
  if (!consumers && !nested && !classAliases && !elements) return;
  const namespaceResult = namespaces ? documentedOverloadResult : undefined;
  let constructors: Map<string, ReferenceSite> | undefined;
  function constructed(site: ReferenceSite) {
    if (!site.explicitReceiver?.name.endsWith(')')) return;
    constructors ??= constructorCalls(file);
    return receiverProducer(site, constructors, facts?.wrappedReceiverCalls);
  }
  function bindStaticResult(
    site: ReferenceSite,
    key: string,
    uses?: readonly (ReferenceSite | CallResultAssignmentSite)[],
  ) {
    const types = facts?.explicitCallTypes?.[key];
    const receiver = site.explicitReceiver?.name;
    if (!types || types === true || !receiver || site.callForm !== 'member') return false;
    const owner = site.receiverChain
      ? nestedLiteralTargets.get(site)?.owner.def
      : classValue(site.inScope, receiver, indexes, site.atRange);
    if (!owner || !split.staticResults.has(owner.nodeId)) return false;
    const member = methodOnClassSide(
      owner,
      site.name,
      indexes,
      'static',
      writes.priorCalls?.has(site) ? undefined : writes,
    );
    if (member?.kind === 'inapplicable') {
      nestedLiteralTargets.set(site, { owner: { def: owner, declaredSpelling: receiver }, member });
      if (uses) bindResultUses(uses, site, true);
      return true;
    }
    if (
      !uses ||
      member?.kind !== 'resolved' ||
      uses.some((use) => 'callSite' in use && use.element)
    )
      return false;
    const target = staticResultArgument(member.definition, site, indexes, types, file.filePath);
    if (target === undefined) return false;
    for (const use of uses) setSelfReceiver(use, site, target, undefined, indexes);
    return true;
  }
  function bindProjectedCall(site: ReferenceSite) {
    const key = callRangeKey(site.atRange);
    const uses = consumers?.get(key);
    if (writes.replacement && nestedLiteralTargets.get(site)?.member?.kind === 'inapplicable') {
      if (uses) bindResultUses(uses, site, true);
      return;
    }
    indexNestedLiteral(file, site, nested, indexes);
    const literalClass = classAliases && indexLiteralClassReceiver(file, site, indexes, writes);
    const element = elements?.get(site, key);
    if (element && !literalClass) {
      bindSelfResult(
        site,
        indexes,
        [element.site],
        self,
        constructed(site),
        facts?.indexedResults?.[key] ?? element.via,
      );
      return;
    }
    if (split.staticResults.size && split.self.has(site.name) && bindStaticResult(site, key, uses))
      return;
    if (!uses || bindMapLookup(site, uses, indexes)) return;
    const overloaded = namespaceResult?.(site, indexes);
    if (overloaded) return bindCallableUses(uses, site, overloaded, indexes);
    const inner = constructed(site);
    if (
      !literalClass &&
      split.self.has(site.name) &&
      bindSelfResult(site, indexes, uses, self, inner, facts?.indexedResults?.[key])
    )
      return;
    // A chain rooted at a construction can omit the encoded receiver. Keep
    // its actual invocations and the selected receiver at each subsequent step.
    const direct =
      !!inner ||
      !!site.explicitReceiver?.typeId ||
      memberCallReceivers.has(site) ||
      receiverCalls.has(site) ||
      nestedLiteralTargets.get(site)?.owner.def.type === 'Class';
    if (
      literalClass ||
      direct ||
      (isTypedSource(file) &&
        (site.spreadArguments ||
          facts?.indexedResults?.[key] ||
          checkedMethodResult(site, indexes))) ||
      selectedMemberProducer(site, indexes, split.owners.get(site.name))
    )
      bindResultUses(uses, site, direct);
  }
  const unionResults = split.unionResults && !isTypedSource(file);
  let saved: Set<TypeRef> | undefined;
  for (const site of file.referenceSites) {
    if (site.kind !== 'call') continue;
    const result = site.explicitReceiver
      ? bindProjectedCall(site)
      : bindFunctionResult(site, consumers, indexes, unionResults);
    if (result && file.callableFlowSites?.length) {
      saved ??= new Set();
      saved.add(result);
    }
  }
  if (saved) propagateSavedResults(file, indexes, facts, saved);
}

/** Calls and copies can inherit identical lookup positions. Only a lexical
 * copy may retain the result selected at the source's exact read. */
function propagateSavedResults(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  facts: ReceiverFacts | undefined,
  saved: Set<TypeRef>,
) {
  // Several writes can share the original let declaration. Identify each
  // by when it takes effect, without scanning every write for every copy.
  let starts: Map<readonly TypeBindingTakeover[], Map<string, number>> | undefined;
  function slotAt(spans: readonly TypeBindingTakeover[], at: Range) {
    starts ??= new Map();
    let slots = starts.get(spans);
    if (!slots) {
      slots = new Map();
      for (const [i, { from }] of spans.entries())
        slots.set(from.startLine + ':' + from.startCol, i);
      starts.set(spans, slots);
    }
    return slots.get(at.endLine + ':' + at.endCol);
  }
  function saveCopy(copy: Extract<CallableFlowSite, { kind: 'copy' }>, type: TypeRef) {
    const { destination, source } = copy;
    const scope = indexes.scopeTree.getScope(destination.inScope);
    if (!scope) return;
    const spans = scope.typeBindingTakeovers?.get(destination.name) as
      | TypeBindingTakeover[]
      | undefined;
    const i = spans && slotAt(spans, source.atRange);
    const bindings = scope.typeBindings as Map<string, TypeRef>;
    const binding = spans && i !== undefined ? spans[i].type : bindings.get(destination.name);
    const at = binding?.bindingRange;
    if (
      !at ||
      binding.source !== 'assignment-inferred' ||
      facts?.annotatedCallables?.[sourceRangeKey(at)]
    )
      return;
    const result = { ...type, bindingRange: at };
    if (spans && i !== undefined) spans[i] = { ...spans[i], type: result };
    else if (at.endLine === source.atRange.endLine && at.endCol === source.atRange.endCol)
      bindings.set(destination.name, result);
    else return;
    saved.add(result);
  }
  for (const copy of file.callableFlowSites ?? []) {
    if (copy.kind !== 'copy' || copy.source.qualifiedName || copy.destination.qualifiedName)
      continue;
    const { source } = copy;
    const origin = lookupNameClaim(source.inScope, source.name, indexes, {
      purpose: 'value',
      position: source.atRange,
    });
    if (origin.status === 'resolved' && origin.typeBinding && saved.has(origin.typeBinding))
      saveCopy(copy, origin.typeBinding);
  }
}

function bindConstructedReceiver(
  site: ReferenceSite,
  consumers: NonNullable<ReturnType<typeof indexResultConsumers>>,
  indexes: ScopeResolutionIndexes,
) {
  const uses = consumers.get(callRangeKey(site.atRange));
  if (!uses) return;
  const declared = declaredConstructorReceiver(site, indexes);
  const owner = declared === undefined ? constructorValue(site, indexes) : declared;
  if (owner === undefined) return;
  for (const use of uses) {
    if ('callSite' in use) continue;
    if (declared === null) inapplicableFluentCalls.set(use, null);
    else if (owner && !rejectedConstructions.has(site))
      memberCallReceivers.set(use, { def: owner, declaredSpelling: site.name });
    else receiverCalls.set(use, site);
  }
}

function documentedSignatures(def: SymbolDefinition, channel: ReturnType<typeof declarationScope>) {
  if (!channel?.projections || !def.declarationRange) return;
  const range = def.declarationRange;
  const fact = channel.projections[range.startLine + ':' + range.startCol];
  if (fact?.kind === 'overloads') return fact.signatures;
}

function documentedFunction(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const claim = lookupNameClaim(site.inScope, site.name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (claim.status === 'blocked') return;
  const def = soleBindingDefinition(claim.bindings);
  if (def?.type === 'Function' || !claim.typeBinding) return def;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const facts = file && projectionDeclarations(indexes)?.get(file);
  if (!file || !facts) return;
  const copy = copiedCallable(site, file, facts, indexes);
  if (!copy?.annotation) return copy?.def;
}

function publishedResultName(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const family = isTypedSource(def) && functionFamily(def, indexes);
  if (family) {
    const selected = resolveTsOverloadSet(family.signatures, site, indexes);
    if (selected.kind === 'resolved' && !selected.definition.typeParameters?.length)
      return selected.definition.returnType;
    return;
  }
  const ref = producerTypeRef(def.nodeId, indexes);
  if (
    ref?.source !== 'return-annotation' ||
    def.typeParameters?.some(({ name }) => name === ref.rawName) ||
    (def.parameterTypes?.length && selectProjectOverload([def], site, indexes) === null)
  )
    return;
  return ref.rawName;
}

function documentedOverloadResult(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const workspace = projectionWorkspace(indexes);
  if ((!workspace?.documentedOverloads && !site.explicitReceiver) || site.spreadArguments) return;
  const def = site.explicitReceiver
    ? publishedNamespaceFunction(site, indexes)
    : documentedFunction(site, indexes);
  if (def?.type !== 'Function') return;
  if (
    site.explicitReceiver &&
    (isChangedModuleValue(def) || wrappedCallTargets.get(indexes)?.exports.has(def))
  )
    return;
  const signatures = documentedSignatures(def, workspace?.files.get(def.filePath));
  if (!signatures) {
    // The publication identifies the producer, even through a nested barrel.
    const name = site.explicitReceiver && publishedResultName(def, site, indexes);
    if (name) return documentedResultOwner(def, name, indexes);
    return;
  }
  const list = signatures.map((sig) => ({
    ...def,
    ...sig,
    declaredParameterTypes: sig.parameterTypes,
    isOverloadSignature: true,
    parameterCount: sig.parameterTypes.length,
    requiredParameterCount: sig.parameterTypes.length,
  }));
  const selected = selectProjectOverload(list, site, indexes);
  if (!selected || selected === 'project-dependent' || !selected.returnType) return;
  return documentedResultOwner(def, selected.returnType, indexes);
}

function documentedResultOwner(
  def: SymbolDefinition,
  name: string,
  indexes: ScopeResolutionIndexes,
) {
  const range = def.declarationRange;
  if (!range) return;
  const scope = indexes.scopeTree.getParent(
    makeScopeId({ filePath: def.filePath, range, kind: 'Function' }),
  );
  if (!scope) return;
  const owner = findClassBindingInScope(scope.id, name, indexes, undefined, {
    purpose: 'type',
    uniqueQualifiedNameFallback: false,
  });
  if (!owner) return;
  return {
    def: owner,
    declaredSpelling: name,
    source: { declaredAtScope: scope.id, lookupPosition: range },
  };
}

type CallableResult = {
  def: SymbolDefinition;
  declaredSpelling: string;
  source: Pick<TypeRef, 'declaredAtScope' | 'lookupPosition' | 'lookupPurpose'>;
};

// Re-evaluate the producer on each resolution pass. Parsed calls can survive
// a cache replay against a different set of imported signatures.
const genericWrites = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<ReferenceSite, CallableResult>
>();
export function rememberGenericWrite(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  def: SymbolDefinition,
  source: TypeRef,
) {
  let writes = genericWrites.get(indexes.scopeTree);
  if (!writes) {
    writes = new Map();
    genericWrites.set(indexes.scopeTree, writes);
  }
  writes.set(site, {
    def,
    source,
    declaredSpelling: source.declaredSpelling ?? source.rawName,
  });
}

function bindFunctionResult(
  site: ReferenceSite,
  consumers: ReturnType<typeof indexResultConsumers>,
  indexes: ScopeResolutionIndexes,
  unionResults: boolean,
) {
  if (!consumers) return;
  if (site.callForm === 'constructor') {
    bindConstructedReceiver(site, consumers, indexes);
    return;
  }
  if (site.callForm !== 'free') return;
  const uses = consumers.get(callRangeKey(site.atRange));
  if (!uses) return;
  const result =
    genericWrites.get(indexes.scopeTree)?.get(site) ??
    declaredCallbackResult(site, indexes) ??
    documentedOverloadResult(site, indexes);
  if (!result) {
    if (freeOverloadNames.get(indexes.scopeTree)?.names.has(site.name))
      bindResultUses(uses, site, true);
    else if (unionResults) bindDocumentedUnionCalls(uses, site, indexes);
    return;
  }
  return bindCallableUses(uses, site, result, indexes);
}

function bindCallableUses(
  uses: readonly (ReferenceSite | CallResultAssignmentSite)[],
  site: ReferenceSite,
  result: CallableResult,
  indexes: ScopeResolutionIndexes,
) {
  let saved: TypeRef | undefined;
  for (const use of uses) {
    if ('callSite' in use) {
      if (use.element) continue;
      const binding = saveMemberResult(use, site, result.source, result.declaredSpelling, indexes);
      if (binding) {
        usesByAssignment.delete(use);
        saved = binding;
      }
    } else if (use !== site) memberCallReceivers.set(use, result);
  }
  return saved;
}

/** An immediate call on a documented union needs the selected producer's
 * declaration. Ordinary assignments already carry the return binding. */
function bindDocumentedUnionCalls(
  uses: readonly (ReferenceSite | CallResultAssignmentSite)[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  for (const use of uses) {
    if ('callSite' in use || use.receiverChain || use === site) continue;
    const claim = lookupNameClaim(site.inScope, site.name, indexes, {
      position: site.atRange,
      purpose: 'value',
    });
    const def = soleBindingDefinition(claim.bindings);
    if (def?.type !== 'Function' || !def.returnType?.includes('|')) return;
    receiverCalls.set(use, site);
  }
}

function bindResultUses(
  uses: readonly (ReferenceSite | CallResultAssignmentSite)[],
  site: ReferenceSite,
  direct: boolean,
) {
  for (const use of uses) {
    if ('callSite' in use) memberResults.add(use);
    else if (use !== site && (use.receiverChain || direct)) receiverCalls.set(use, site);
  }
}

export function indexClassReceivers(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  self: SelfResult,
  classParameter: ClassParameter,
  methodArgument?: MethodArgument,
): void {
  // A JavaScript consumer can call an overloaded TypeScript export. The
  // typed provider builds these indexes before range bindings. Avoid a
  // second pass there, and skip overload lookup in JavaScript-only projects.
  if (!freeOverloadNames.has(indexes.scopeTree)) {
    if (files.some(isTypedSource) || projectionWorkspace(indexes)?.documentedOverloads)
      indexTsCallArguments(files, indexes);
    else freeOverloadNames.set(indexes.scopeTree, { names: new Set(), hasSignatures: false });
  }
  const families = methodOverloads.get(indexes.scopeTree);
  if (families) families.classParameter = classParameter;
  if (families && methodArgument) families.methodArgument = methodArgument;
  const split = splitResultOwners(files, indexes);
  const writes = literalClassWrites(files, indexes, split.staticResults);
  for (const file of files) bindMemberResults(file, indexes, split, self, writes);
}

export function isMemberResultAssignment(
  assignment: CallResultAssignmentSite,
  indexes: ScopeResolutionIndexes,
): boolean {
  if (!memberResults.has(assignment)) return false;
  const scope = indexes.scopeTree.getScope(assignment.inScope);
  // A written JSDoc type owns the binding even if the initializer is more specific.
  return scope?.typeBindings.get(assignment.lhs)?.source !== 'annotation';
}

function recordAssignmentUse(
  assignment: CallResultAssignmentSite,
  calls: ReadonlyMap<string, ReferenceSite>,
  families: OverloadFamilies,
  usesByScope: UsesByScope,
): void {
  const outer = calls.get(callRangeKey(assignment.callSite));
  let candidates = outer && families.methodOwners.get(outer.name);
  if (outer?.callForm === 'free') {
    candidates = families.functionNames.has(outer.name) ? families.functionIds : undefined;
  }
  const uses = usesByScope.get(assignment.lhs)?.get(assignment.inScope);
  if (!uses?.length && !candidates?.size) {
    usesByAssignment.delete(assignment);
    return;
  }
  const entry: AssignmentUse = { consumers: uses ?? [] };
  if (outer && candidates?.size) entry.producer = { call: outer, candidates };
  if (outer) {
    const receiver = chainedReceiver(outer, calls);
    if (receiver) entry.chainedReceiver = receiver;
  }
  usesByAssignment.set(assignment, entry);
}

/** A selected signature can return a different element than the body, and
 * a rejected invocation supplies nothing to an index or await expression.
 * Preserve the actual producer for complete, verifiable chains. */
function indexOverloadedReceivers(
  producers: Readonly<Record<string, string>>,
  calls: ReadonlyMap<string, ReferenceSite>,
  families: OverloadFamilies,
  indexes: ScopeResolutionIndexes,
): void {
  for (const [outerKey, innerKey] of Object.entries(producers)) {
    const outer = calls.get(outerKey);
    const inner = calls.get(innerKey);
    if (!outer || !inner?.explicitReceiver) continue;
    if (!families.constructed.has(inner.name) && !checkedMethodResult(inner, indexes)) continue;
    const chain = decodeReceiverChain(outer.receiverChain);
    if (
      !chain ||
      chain.truncated ||
      hasRejectedIndexOperand(chain) ||
      chain.steps.some((step) => step.kind === 'index' && !step.operand)
    )
      continue;
    receiverCalls.set(outer, inner);
  }
}

function fluentCandidate(method: SymbolDefinition): SymbolDefinition | null {
  return method.untypedReturnKind && method.untypedReturnKind !== 'unknown' ? method : null;
}

function fluentMethodNames(files: readonly ParsedFile[]) {
  const names = new Set<string>();
  for (const file of files) {
    for (const method of file.localDefs) {
      if (!method.ownerId || !fluentCandidate(method)) continue;
      const name = simpleQualifiedName(method);
      if (name) names.add(name);
    }
  }
  return names;
}

function fluentMethodsByOwner(files: readonly ParsedFile[]) {
  // Only allocate entries for names that have a fluent result somewhere.
  const names = fluentMethodNames(files);
  const byOwner = new Map<string, Map<string, SymbolDefinition | null>>();
  if (!names.size) return { names, byOwner };
  for (const file of files) {
    for (const method of file.localDefs) {
      if (!method.ownerId || method.type !== 'Method') continue;
      const name = simpleQualifiedName(method);
      if (!name || !names.has(name)) continue;
      // A null entry stops lookup at a typed, unknown or ambiguous override.
      const methods = byOwner.get(method.ownerId) ?? new Map<string, SymbolDefinition | null>();
      methods.set(name, methods.has(name) ? null : fluentCandidate(method));
      byOwner.set(method.ownerId, methods);
    }
  }
  return { names, byOwner };
}

type FluentMethods = ReturnType<typeof fluentMethodsByOwner>;

function fluentDeclaration(
  call: ReferenceSite,
  nested: ReferenceSite | undefined,
  methods: FluentMethods,
  indexes: ScopeResolutionIndexes,
) {
  if (!methods.names.has(call.name)) return undefined;
  const owner = argumentReceiverOwner(call, indexes, nested);
  if (!owner) return undefined;
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    const method = methods.byOwner.get(id)?.get(call.name);
    if (method === undefined) continue;
    if (!method || (method.parameterCount === 0 && call.arity === 0)) return;
    const wrongCount = !hasSpreadArguments(call) && rejectsArgumentCount(method, call, indexes);
    const selected = wrongCount ? null : selectProjectOverload([method], call, indexes);
    return { owner, method, selected };
  }
}

/** Only a definite argument mismatch rejects an otherwise visible constructor. */
function constructionMatch(
  call: ReferenceSite,
  constructors: ReturnType<typeof constructorEvidence>,
  indexes: ScopeResolutionIndexes,
) {
  if (constructors === 'inaccessible') return false;
  if (!constructors || !call.argumentTypes?.every((type) => primitiveTypes.has(type))) return;
  if (constructors === 'default') return call.arity === 0;
  if (constructors.length > 1) {
    const publicSignatures = constructors
      .filter(({ def }) => def.isOverloadSignature)
      .map(({ def }) => def);
    if (!publicSignatures.length) return;
    const match = selectProjectOverload(publicSignatures, call, indexes);
    if (match === null) return false;
    if (match && match !== 'project-dependent') return true;
    return;
  }
  const method = constructors[0]?.def;
  if (method?.type !== 'Method' || method.isOverloadSignature) return;
  const selected = selectProjectOverload([method], call, indexes);
  if (selected === null) return false;
  if (selected === method && typescriptArityCompatibility(method, call) === 'compatible')
    return true;
}

function inlineConstructionMatches(
  file: ParsedFile,
  outer: ReferenceSite,
  inner: ReferenceSite,
  nested: ReferenceSite | undefined,
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) {
  if (nested?.callForm !== 'constructor') return;
  if (rejectedConstructions.has(nested)) return false;
  const constructors = constructorEvidence(owner, nested, indexes, { file, inner, outer });
  const match = constructionMatch(nested, constructors, indexes);
  if (match !== true) return match;
  if (outer.arity !== 0) return;
  const types = declarationScope(file.captureSideChannel)?.explicitCallTypes;
  if (types && [nested, inner, outer].some((call) => types[callRangeKey(call.atRange)])) return;
  return true;
}

/** A chain step omits arguments. Keep a parameterized fluent result tied
 * to the actual invocation, including when that invocation is rejected. */
function indexInapplicableFluentCalls(
  file: ParsedFile,
  calls: ReadonlyMap<string, ReferenceSite>,
  methods: FluentMethods,
  indexes: ScopeResolutionIndexes,
): void {
  for (const outer of calls.values()) {
    const inner = chainedReceiver(outer, calls)?.inner;
    if (!inner?.explicitReceiver) continue;
    const nested = chainedReceiver(inner, calls)?.inner;
    const declaration = fluentDeclaration(inner, nested, methods, indexes);
    if (!declaration) continue;
    const { owner, method, selected } = declaration;
    const construction = inlineConstructionMatches(file, outer, inner, nested, owner, indexes);
    if (nested && construction === false) {
      receiverCalls.set(inner, nested);
    } else if (selected === null) {
      inapplicableFluentCalls.set(inner, method.nodeId);
    } else if (
      selected === method &&
      method.untypedReturnKind === 'self' &&
      !method.returnType &&
      owner.type === 'Class' &&
      (outer.receiverChain || construction === true)
    ) {
      // An inherited method returns its receiver even when declared on a base.
      memberCallReceivers.set(outer, { def: owner, declaredSpelling: owner.qualifiedName });
    } else continue;
    receiverCalls.set(outer, inner);
  }
}

function linkMethodArguments(
  sources: import('./generic-results.js').GenericResults['argumentSources'],
  calls: ReadonlyMap<string, ReferenceSite>,
  indexes: ScopeResolutionIndexes,
) {
  if (!sources) return;
  const families = methodOverloads.get(indexes.scopeTree);
  if (!families) return;
  const inputs = (families.argumentSources ??= new WeakMap());
  for (const [outer, slot, inner] of sources) {
    const consumer = calls.get(outer);
    const producer = calls.get(inner);
    if (!producer || !consumer || consumer.argumentTypes?.[slot] !== '') continue;
    const previous = inputs.get(consumer);
    if (previous) previous.push([slot, producer]);
    else inputs.set(consumer, [[slot, producer]]);
  }
}

function indexFileCallArguments(
  file: ParsedFile,
  families: OverloadFamilies,
  fluent: FluentMethods,
  indexes: ScopeResolutionIndexes,
): void {
  const declarations = declarationScope(file.captureSideChannel);
  const argumentFacts = declarations?.callArguments;
  const producers = declarations?.indexedInvocations?.producers;
  const awaited = declarations?.awaitedReceiverCalls;
  const sources = declarations?.indexedInvocations?.constructionSources;
  if (sources) indexConstructorSources(sources, constructorCalls(file));
  const assignments = file.callResultAssignmentSites ?? [];
  if (
    !fluent.names.size &&
    !file.callableFlowSites?.length &&
    !assignments.length &&
    !argumentFacts &&
    !declarations?.projections &&
    !declarations?.explicitCallTypes &&
    !producers &&
    !awaited &&
    !file.localDefs.some(
      (def) =>
        (def.type === 'Class' || def.type === 'Interface') &&
        indexes.methodDispatch.mroFor(def.nodeId).length,
    )
  )
    return;
  // A barrel can publish a function under a spelling absent from the
  // consumer's bindings. Preserve argument facts for calls through its handle.
  let namespaceNames: Set<string> | undefined;
  for (const entry of indexes.imports.statementsAt(file.moduleScope) ?? []) {
    if (entry.kind !== 'namespace' || entry.typeOnly) continue;
    namespaceNames ??= new Set();
    namespaceNames.add(entry.localName);
  }
  if (namespaceNames) families = { ...families, namespaceNames };
  const calls = indexReferenceCalls(file, indexes, families, fluent.names, argumentFacts);
  if (!calls) return;
  linkMethodArguments(declarations?.genericResults?.argumentSources, calls, indexes);
  if (producers) indexOverloadedReceivers(producers, calls, families, indexes);
  if (awaited) indexOverloadedReceivers(awaited, calls, families, indexes);
  const usesByScope = assignmentScopes(assignments);
  for (const fact of file.callableFlowSites ?? [])
    recordArgumentUse(fact, calls, families, fluent.names, usesByScope, indexes);
  if (fluent.names.size) indexInapplicableFluentCalls(file, calls, fluent, indexes);
  for (const assignment of assignments)
    recordAssignmentUse(assignment, calls, families, usesByScope);
}

type MethodGroup = {
  representative?: GraphNode | null;
  declarations: GraphNode[];
  signatures: MethodContract[];
  single?: MethodContract;
};

// Comparison-only identities never appear in the graph. A leading double
// zero is neither an identifier nor a valid TypeScript numeric literal, so
// specialization cannot mistake an identity for a formal or a literal.
const contractTypes = new WeakMap<ScopeResolutionIndexes['scopeTree'], Map<string, string>>();

// Only resolved class and interface declarations prove an object receiver.
// Keep this distinction through substitution without retaining the scope tree.
const objectTokenPrefix = '001';

function contractToken(key: string, indexes: ScopeResolutionIndexes, object = false) {
  let tokens = contractTypes.get(indexes.scopeTree);
  if (!tokens) {
    tokens = new Map();
    contractTypes.set(indexes.scopeTree, tokens);
  }
  let token = tokens.get(key);
  if (!token) {
    token = (object ? objectTokenPrefix : '000') + tokens.size;
    tokens.set(key, token);
  }
  return token;
}

/** Ignore trivia at type delimiters without changing quoted literals or
 * combining adjacent keywords. Identities are only compared, never persisted. */
function contractSpelling(text: string) {
  if (!/\s|\//u.test(text)) return text;
  const type = withoutTypeComments(text);
  let result = '',
    start = 0;
  for (const i of syntaxOffsets(type)) {
    if (i < start || !/\s/u.test(type[i])) continue;
    let end = i + 1;
    while (end < type.length && /\s/u.test(type[end])) end++;
    result += type.slice(start, i);
    if (
      !'[{(:,|&<'.includes(type[i - 1]) &&
      !']}):,|&>'.includes(type[end]) &&
      !type.startsWith('[]', end)
    )
      result += ' ';
    start = end;
  }
  return result + type.slice(start);
}

type SignatureContext = Parameters<typeof contractDeclaration>[1] & {
  specializeDefault?: HeritageOperandResolver;
};

// A type parameter or unresolved import can shadow a built-in sequence even
// when it has no declaration token. Never prove a match from two missing names.
function unshadowedContainer(name: string, { scope, position, indexes }: ParameterContext) {
  return builtInContainer(
    name,
    {
      rawName: name,
      declaredAtScope: scope,
      lookupPosition: position,
      source: 'annotation',
    },
    indexes,
  );
}

function knownContractOperand(name: string, context: SignatureContext) {
  if (name === 'Array' || name === 'ReadonlyArray') return unshadowedContainer(name, context);
  if (name === 'globalThis.Array' || name === 'globalThis.ReadonlyArray')
    return unshadowedContainer('globalThis', context);
  return (
    name === 'readonly' ||
    name === 'object' ||
    comparablePrimitive(name) ||
    !!typeParameterAt(context.scope, name, context.indexes)
  );
}

function normalizeContractType(
  type: string,
  context: SignatureContext,
  method?: SymbolDefinition,
  requireIdentity = false,
) {
  if (!type || primitiveTypes.has(type) || type === 'void') return type;
  let unbound = false;
  const normalize = (name: string) => {
    if (primitiveTypes.has(name)) return name;
    const local = method?.typeParameters?.findIndex((p) => p.name === name) ?? -1;
    if (local >= 0) {
      const bound = method?.typeParameters?.[local].bound;
      const token = contractToken('param:' + local, context.indexes);
      if (!bound) return token;
      const constraint = normalizeContractType(bound, context);
      return constraint ? token + '<' + constraint + '>' : '';
    }
    const declaration = contractDeclaration(name, context);
    if (declaration)
      return contractToken(
        declaration.nodeId,
        context.indexes,
        declaration.type === 'Class' || declaration.type === 'Interface',
      );
    if (requireIdentity && !knownContractOperand(name, context)) unbound = true;
    return name;
  };
  const named = mapNamedTypeOperands(type, normalize);
  if (unbound) return '';
  if (named !== undefined) {
    const result = contractSpelling(named);
    if (result.includes('|')) {
      const parts = result.split('|');
      if (parts.every((t) => /^00\d+$/u.test(t) || primitiveTypes.has(t))) {
        parts.sort(compareCodeUnits);
        return parts.join('|');
      }
    }
    return result;
  }
  const file = method?.filePath ?? context.indexes.scopeTree.getScope(context.scope)?.filePath;
  const offsets =
    file &&
    projectionDeclarations(context.indexes)?.get(file)?.indexedInvocations?.contractOperands?.[
      type
    ];
  if (!offsets) return '';
  let result = '',
    last = 0;
  for (let i = 0; i < offsets.length; i += 2) {
    const name = type.slice(offsets[i], offsets[i + 1]);
    const actual = context.specializeDefault?.(name, offsets[i]);
    if (actual === null) return '';
    result += type.slice(last, offsets[i]) + (actual ?? normalize(name));
    last = offsets[i + 1];
  }
  return unbound ? '' : contractSpelling(result + type.slice(last));
}

/** Actuals are named by the child declaration, which may use different imports. */
export const normalizeTsHeritageArgument: NonNullable<
  ScopeResolver['normalizeNullableHeritageSignature']
> = (type, context) =>
  context && methodOverloads.get(context.indexes.scopeTree)?.methodOwners.size
    ? normalizeContractType(type, { ...context, position: undefined }) || null
    : type;

function contractReceiver(method: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  const at = method.declarationRange;
  const type =
    at &&
    projectionDeclarations(indexes)?.get(method.filePath)?.indexedInvocations?.contractReceivers?.[
      at.startLine + ':' + at.startCol
    ];
  if (!type || type === 'any' || type === 'unknown' || type === 'never') return;
  // A void implementation does not require a particular receiver.
  if (type === 'void' && method.ownerId && indexes.defs.get(method.ownerId)?.type === 'Class')
    return;
  return type;
}

function contractSignature(
  method: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): MethodContract {
  const position = method.declarationRange;
  const types = method.declaredParameterTypes ?? method.parameterTypes;
  const scope =
    position && makeScopeId({ filePath: method.filePath, range: position, kind: 'Function' });
  const normalize = (type: string, requireIdentity = false) =>
    scope
      ? normalizeContractType(type, { scope, position, indexes }, method, requireIdentity)
      : type;
  const variadic =
    method.parameterCount === undefined &&
    method.parameterTypes?.at(-1) === 'params' &&
    !!method.declaredParameterTypes;
  const receiver = contractReceiver(method, indexes);
  return {
    parameterTypes: types?.map((type, i) => normalize(type, variadic && i === types.length - 1)),
    receiverType: receiver && normalize(receiver, true),
    variadic,
    parameterCount: method.parameterCount,
    requiredParameterCount: method.requiredParameterCount,
    returnType: method.returnType && normalize(method.returnType),
  };
}

// A callback returning an array has the same suffix as an array of
// callbacks. Only a complete parameter list can precede its arrow.
function contractCallback(type: string) {
  if (!type.startsWith('(')) return;
  const arrow = type.indexOf('=>');
  if (arrow < 0) return;
  const parameters = type.slice(0, arrow).trimEnd();
  if (!groupedRest(parameters)) return;
  return { parameters, result: type.slice(arrow + 2).trimStart() };
}

// The caller supplies the contract's callback. It may ignore arguments
// passed by the implementation, but cannot require one that is missing.
function acceptsCallbackResult(candidate: string, contract: string) {
  const supplied = contractCallback(contract);
  const expected = supplied && contractCallback(candidate);
  if (!supplied || !expected) return;
  if (supplied.parameters !== '()' && supplied.parameters !== expected.parameters) return false;
  return (
    expected.result === 'void' || compatibleContractParameter(expected.result, supplied.result)
  );
}

// A pipe inside an array element, object or callback annotation cannot
// contribute alternatives to its enclosing parameter.
function contractMembers(type: string) {
  const text = groupedRest(type) ? type.slice(1, -1).trim() : type;
  if (contractCallback(text) || groupedRest(text, '{', '}')) return [text];
  const members =
    text.includes('[') || text.includes('<')
      ? splitTopLevelArguments(text, '|')
      : primitiveAlternatives(text);
  return members.length &&
    members.every(
      (part) =>
        part === 'object' ||
        /^00\d+$/u.test(part) ||
        comparablePrimitive(part) ||
        isWrittenTuple(part) ||
        !!restArrayElement(part),
    )
    ? members
    : undefined;
}

// ReadonlyArray<T>[] is mutable at this level. Its element will be
// checked separately when comparing the next pair of array types.
function readonlyContractArray(type: string) {
  return (
    /^readonly\b/u.test(type) ||
    (type.endsWith('>') && /^(?:globalThis\.)?ReadonlyArray\b/u.test(type))
  );
}

type ContractSequence = NonNullable<ReturnType<typeof contractRest>>;

function optionalRestSlot(rest: ContractSequence, index: number) {
  return index >= rest.required && index < rest.prefix;
}

// A repeated position cannot supply a required prefix or suffix.
// Compare each sequence against a single alternative, aligning its end.
function coversContractSequence(
  source: ContractSequence,
  target: ContractSequence,
  slots: ReturnType<typeof contractMembers>[],
  depth: number,
) {
  if (source.required < target.required) return false;
  if (source.element && (source.prefix < target.prefix || source.suffix < target.suffix))
    return false;
  const repeated = target.element ? contractMembers(target.element) : undefined;
  const extra = slots.length - target.fixed.length;
  if ((target.element || source.element || extra > 0) && !repeated) return false;
  return slots.every((slot, i) => {
    const optional = optionalRestSlot(source, i);
    if (i >= target.prefix && i < target.prefix + extra)
      return (
        (!optional || coversContractParameter(repeated, ['undefined'])) &&
        coversContractParameter(repeated, slot, depth)
      );
    const index = i < target.prefix ? i : i - extra;
    // Presence and value are separate under exactOptionalPropertyTypes.
    if (optional && index < target.required) return false;
    return coversContractParameter(contractMembers(target.fixed[index]), slot, depth);
  });
}

function coversArrayMember(target: string[], source: string, depth: number) {
  if (depth >= MAX_CHAIN_DEPTH) return false;
  const sequence = contractRest(source);
  if (!sequence) return false;
  if (target.includes('object')) return true;
  const immutable = readonlyContractArray(source);
  const slots = sequence.fixed.map(contractMembers);
  if (sequence.element) slots.splice(sequence.prefix, 0, contractMembers(sequence.element));
  return target.some((part) => {
    if (immutable && !readonlyContractArray(part)) return false;
    const expected = contractRest(part);
    return !!expected && coversContractSequence(sequence, expected, slots, depth + 1);
  });
}

function coversContractParameter(
  target: string[] | undefined,
  source: string[] | undefined,
  depth = 0,
): boolean {
  if (!target || !source) return false;
  if (target.includes('unknown') || target.includes('any')) return true;
  return source.every(
    (part) =>
      part === 'never' ||
      (part === 'any' && target.some((t) => t !== 'never')) ||
      (part === 'undefined' && target.includes('void')) ||
      (target.includes('object') &&
        (part.startsWith(objectTokenPrefix) || part.startsWith('{') || !!contractCallback(part))) ||
      acceptsPrimitiveMember(target, part) ||
      coversArrayMember(target, part, depth),
  );
}

// A method's parameters, including explicit this and repeated rest
// elements, are bivariant. Test the whole union in each direction.
function compatibleContractParameter(a: string, b: string, optionalA = false, optionalB = false) {
  if (a === b) return true;
  const left = contractMembers(a);
  const right = contractMembers(b);
  if (optionalA) left?.push('undefined');
  if (optionalB) right?.push('undefined');
  return coversContractParameter(left, right) || coversContractParameter(right, left);
}

function compatibleContractReceivers(a?: string, b?: string) {
  return !a || !b || compatibleContractParameter(a, b);
}

function contractRest(type: string) {
  if (contractCallback(type)) return;
  const array = restArrayElement(type);
  if (array) return { fixed: [], minimum: 0, required: 0, prefix: 0, suffix: 0, element: array };
  const slots = tupleItems(type);
  if (slots) return contractTuple(slots);
}

function contractTuple(slots: readonly string[]) {
  let minimum = 0;
  let required = 0;
  let element: string | undefined;
  let repeat: number | undefined;
  const fixed: string[] = [];
  for (const slot of slots) {
    if (slot.startsWith('...')) {
      if (element) return;
      element = restArrayElement(slot.slice(3));
      if (!element) return;
      repeat = fixed.length;
      continue;
    }
    const optional = slot.endsWith('?');
    fixed.push(optional ? slot.slice(0, -1) : slot);
    if (optional) continue;
    required = fixed.length;
    if (!slot.includes('void') || !voidCandidates(slot).includes('void')) minimum = fixed.length;
  }
  const prefix = repeat ?? fixed.length;
  return { fixed, minimum, element, required, prefix, suffix: fixed.length - prefix };
}

// Rebuilding positional parameters removes tuple readonly. A trailing
// void becomes optional, so its written tuple cannot prove the sequence.
function positionalRest(type: string, rest?: ContractSequence) {
  if (!rest || !isWrittenTuple(type)) return type;
  if (!rest.element && rest.minimum !== rest.required) return;
  return type.replace(/^readonly\s*/u, '');
}

// A non-array rest compares one sequence starting at the last common
// parameter. With an empty tuple this includes the preceding argument.
function compatibleWholeRest(
  candidate: SpecializedMethodContract,
  contract: SpecializedMethodContract,
  left?: ContractSequence,
  right?: ContractSequence,
) {
  const i = candidate.types.length - 1;
  const a = candidate.types[i];
  const b = contract.types[i];
  if (left && !left.element && !left.fixed.length) return false;
  if (right && !right.element && !right.fixed.length)
    return (
      i > 0 &&
      candidate.minimum === i &&
      contract.minimum === i &&
      coversContractParameter(
        contractMembers(candidate.types[i - 1]),
        contractMembers(contract.types[i - 1]),
      ) &&
      coversContractParameter(contractMembers(a), contractMembers(b))
    );
  const supplied = positionalRest(a, left);
  const required = positionalRest(b, right);
  return !!supplied && !!required && compatibleContractParameter(supplied, required);
}

// A tuple rest contributes fixed positions. An open array compares
// at each of those positions, even when the two written arities match.
function compatibleContractRest(
  candidate: SpecializedMethodContract,
  contract: SpecializedMethodContract,
) {
  const i = candidate.types.length - 1;
  const left = contractRest(candidate.types[i]);
  const right = contractRest(contract.types[i]);
  if (!left || !right || left.suffix || right.suffix)
    return compatibleWholeRest(candidate, contract, left, right);
  if (!right.element && left.minimum > right.fixed.length) return false;
  const length = Math.max(left.fixed.length, right.fixed.length);
  for (let i = 0; i <= length; i++) {
    const value = left.fixed[i] ?? left.element;
    const expected = right.fixed[i] ?? right.element;
    if (!value || !expected) return true;
    if (
      !compatibleContractParameter(
        value,
        expected,
        optionalRestSlot(left, i),
        optionalRestSlot(right, i),
      )
    )
      return false;
  }
  return true;
}

// Compare rest elements to the corresponding ordinary parameters. A
// fixed tuple contributes only its declared slots. An array repeats.
function compatibleMixedParameters(
  candidate: SpecializedMethodContract,
  contract: SpecializedMethodContract,
) {
  const variadic = candidate.variadic ? candidate : contract;
  const fixed = candidate.variadic ? contract : candidate;
  const prefix = variadic.types.length - 1;
  const rest = contractRest(variadic.types[prefix]);
  if (!rest || rest.suffix) return false;
  if (candidate.variadic) {
    const minimum = rest.minimum ? prefix + rest.minimum : candidate.minimum;
    if (minimum > contract.minimum) return false;
  } else if (!rest.element && candidate.minimum > prefix + rest.fixed.length) return false;
  return fixed.types.every((type, i) => {
    const parameter = i < prefix ? variadic.types[i] : (rest.fixed[i - prefix] ?? rest.element);
    if (parameter === undefined) return true;
    return compatibleContractParameter(
      type,
      parameter,
      i >= fixed.minimum,
      i < prefix ? i >= variadic.minimum : optionalRestSlot(rest, i - prefix),
    );
  });
}

function coversOverload(candidate: SpecializedMethodContract, contract: SpecializedMethodContract) {
  const { types: parameters, result, variadic } = candidate;
  const required = contract.types;
  if (!compatibleContractReceivers(candidate.receiver, contract.receiver)) return false;
  // Unlike a method parameter, the implementation result must flow into
  // the declared result. A void contract discards the result entirely.
  if (
    contract.result !== 'void' &&
    contract.result !== 'any' &&
    (!result ||
      !contract.result ||
      (result !== contract.result &&
        !coversContractParameter(contractMembers(contract.result), contractMembers(result))))
  )
    return false;
  if (variadic !== contract.variadic) return compatibleMixedParameters(candidate, contract);
  if (parameters.length !== required.length) return false;
  // Accepting an explicit undefined does not make an argument omittable.
  if (candidate.minimum > contract.minimum) return false;
  return parameters.every((parameter, i) => {
    const expected = required[i];
    if (i < candidate.minimum && i < contract.minimum) {
      const callback = acceptsCallbackResult(parameter, expected);
      if (callback !== undefined) return callback;
    }
    if (!variadic || i < parameters.length - 1 || parameter === expected)
      return compatibleContractParameter(parameter, expected);
    return compatibleContractRest(candidate, contract);
  });
}

function addMethodContract(
  groups: Map<string, MethodGroup>,
  owner: string,
  node: GraphNode,
  method: SymbolDefinition,
  isInterface: boolean,
  indexes: ScopeResolutionIndexes,
) {
  const key = owner + '\0' + method.qualifiedName;
  let group = groups.get(key);
  if (!group) {
    group = { declarations: [], signatures: [] };
    groups.set(key, group);
  }
  if (!method.isOverloadSignature) {
    group.representative = group.representative === undefined ? node : null;
    if (!group.signatures.length) group.single = contractSignature(method, indexes);
    return;
  }
  if (isInterface && group.declarations.length === 1) group.representative = group.declarations[0];
  group.declarations.push(node);
  // A bodyless interface signature has no implementation from which to infer
  // a return. Only a project that permits implicit any supplies that default.
  const signature = contractSignature(method, indexes);
  group.signatures.push(
    isInterface && method.returnType === undefined && allowsImplicitAny(method.filePath, indexes)
      ? { ...signature, returnType: 'any' }
      : signature,
  );
}

function contractOwner(
  method: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  names: OverloadFamilies['methodOwners'],
) {
  if (!method.ownerId || !names.has(simpleQualifiedName(method) ?? '')) return;
  const owner = indexes.defs.get(method.ownerId);
  if (owner?.type === 'Interface' || owner?.type === 'Class') return owner;
}

/** Constructors are direct calls, never virtual methods. Keep ordinary
 * static and computed members named constructor in the inheritance graph. */
export const registerClassConstructors = ((graph, files, lookup) => {
  let excluded = nonInheritableMethods.get(graph);
  for (const file of files) {
    const group = declarationScope(file.captureSideChannel)?.projections?.constructors;
    if (group?.kind !== 'constructor-members') continue;
    for (const key in group.members) {
      if (group.members[key].role !== 'constructor') continue;
      const [line, col] = key.split(':');
      const id = lookup.get(
        exactPositionKey(file.filePath, 'Method', Number(line) - 1, Number(col)),
      );
      if (!id) continue;
      excluded ??= new Set();
      excluded.add(id);
    }
  }
  if (excluded) nonInheritableMethods.set(graph, excluded);
}) satisfies NonNullable<ScopeResolver['emitPostResolutionEdges']>;

// Use the exact publication site. A string method with the same spelling
// can share the line, owner and parameter count with the symbol method.
function registerSymbolMethods(
  graph: KnowledgeGraph,
  lookup: GraphNodeLookup,
  methods: SymbolDefinition[],
) {
  for (const method of methods) {
    const at = method.graphPosition ?? method.declarationRange;
    const key = method.literalMemberName;
    if (!at || !key || method.type !== 'Method') continue;
    const id = lookup.get(
      exactPositionKey(method.filePath, 'Method', at.startLine - 1, at.startCol),
    );
    const node = id && graph.getNode(id);
    if (node && node.properties.filePath === method.filePath && node.properties.name !== key)
      methodLookupKeys.set(node, key);
  }
}

/** One class body can satisfy several signatures. An interface overload
 * set is one property, represented by its first declaration. */
export const registerTsMethodContracts = ((graph, _files, lookup, indexes) => {
  const overloads = methodOverloads.get(indexes.scopeTree);
  if (overloads?.symbolMethods) registerSymbolMethods(graph, lookup, overloads.symbolMethods);
  if (!overloads?.methodOwners.size) return;
  const groups = new Map<string, MethodGroup>();
  for (const method of overloads.contracts) {
    const owner = contractOwner(method, indexes, overloads.methodOwners);
    if (!owner) continue;
    const methodId = resolveDefGraphId(method.filePath, method, lookup);
    const node = methodId ? graph.getNode(methodId) : undefined;
    if (node?.label !== 'Method') continue;
    const isInterface = owner.type === 'Interface';
    const key = isInterface
      ? resolveDefGraphId(owner.filePath, owner, lookup)
      : owner.nodeId + ':' + node.properties.isStatic;
    if (key) addMethodContract(groups, key, node, method, isInterface, indexes);
  }
  groups.forEach(publishMethodContracts);
}) satisfies NonNullable<ScopeResolver['emitPostResolutionEdges']>;

function publishMethodContracts({ representative, declarations, signatures, single }: MethodGroup) {
  if (!representative) {
    if (declarations.length === 1 && representative === undefined)
      methodContractSignatures.set(declarations[0], { single: signatures[0] });
    return;
  }
  if (!signatures.length) {
    if (representative.properties.visibility === 'public')
      methodContractSignatures.set(representative, { coversOverload, single });
    return;
  }
  for (const node of declarations) {
    if (node !== representative) methodContractSignatures.set(node, { signatures: [] });
  }
  methodContractSignatures.set(representative, { signatures, coversOverload });
}

/** Join worker facts after imports and their local aliases have been bound. */
export function indexTsCallArguments(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  for (const file of files) indexEnumArguments(file, indexes);
  const families = indexOverloadFamilies(files, indexes);
  const fluent = fluentMethodsByOwner(files);
  for (const file of files) indexFileCallArguments(file, families, fluent, indexes);
}

/** Resolve a factory’s return annotation in the scope that declared it. */
function chainedReceiverOwner(inner: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (inner.callForm === 'constructor' && !inner.explicitReceiver) {
    const value = constructorValue(inner, indexes);
    if (value !== undefined) return value ?? undefined;
    const name = inner.rawQualifiedName ?? inner.name;
    return findClassBindingInScope(inner.inScope, name, indexes, undefined, {
      purpose: 'value',
      position: inner.atRange,
      uniqueQualifiedNameFallback: false,
    });
  }
  if (inner.callForm !== 'free') return undefined;
  const definitions = findAllCallableBindingsInScope(inner.inScope, inner.name, indexes, {
    purpose: 'value',
    position: inner.atRange,
    callee: true,
  });
  if (definitions.length !== 1) return undefined;
  const [factory] = definitions;
  if (factory.type !== 'Function' || !factory.returnType || !factory.declarationRange)
    return undefined;
  const scope = makeScopeId({
    filePath: factory.filePath,
    range: factory.declarationRange,
    kind: 'Function',
  });
  return findClassBindingInScope(scope, factory.returnType, indexes, undefined, {
    purpose: 'type',
    position: factory.declarationRange,
    uniqueQualifiedNameFallback: false,
  });
}

function argumentReceiverOwner(
  call: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  inner?: ReferenceSite,
) {
  if (!inner) return directReceiverOwner(call, indexes);
  const receiver = call.explicitReceiver;
  if (!receiver?.name) return;
  if (inner.callForm === 'constructor' && receiver.typeId) return indexes.defs.get(receiver.typeId);
  return chainedReceiverOwner(inner, indexes);
}

function matchesOverloadOwner(
  call: ReferenceSite,
  owners: ReadonlySet<string>,
  indexes: ScopeResolutionIndexes,
  inner?: ReferenceSite,
): boolean {
  let owner = argumentReceiverOwner(call, indexes, inner);
  // A static call names the class value itself, without an instance type binding.
  if (!owner && !inner && !call.receiverChain && call.explicitReceiver?.name) {
    const claim = lookupNameClaim(call.inScope, call.explicitReceiver.name, indexes, {
      purpose: 'value',
      position: call.atRange,
    });
    const value = soleBindingDefinition(claim.bindings);
    if (value?.type === 'Class') owner = value;
  }
  return (
    !!owner &&
    [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)].some((id) => owners.has(id))
  );
}

export const tsCallResultAssignmentApplies: ScopeResolver['callResultAssignmentApplies'] = (
  assignment,
  indexes,
) => {
  if (isMemberResultAssignment(assignment, indexes)) return true;
  const entry = usesByAssignment.get(assignment);
  if (!entry) return false;
  const producer = entry.producer;
  const overloadedReturn =
    producer &&
    (producer.call.callForm === 'free'
      ? findAllCallableBindingsInScope(producer.call.inScope, producer.call.name, indexes, {
          purpose: 'value',
          position: producer.call.atRange,
          callee: true,
        }).some((def) => producer.candidates.has(def.nodeId))
      : matchesOverloadOwner(
          producer.call,
          producer.candidates,
          indexes,
          entry.chainedReceiver?.inner,
        ));
  const applies =
    overloadedReturn ||
    entry.consumers.some(({ argument: { source }, call, owners }) => {
      let scope = indexes.scopeTree.getScope(source.inScope);
      while (scope) {
        if (scope.id === assignment.inScope) return matchesOverloadOwner(call, owners, indexes);
        if (
          scope.bindings.has(source.name) ||
          scope.typeBindings.has(source.name) ||
          scope.lexicalNames?.has(source.name)
        )
          return false;
        scope = indexes.scopeTree.getParent(scope.id);
      }
      return false;
    });
  if (applies && entry.chainedReceiver && entry.chainedReceiver.inner.callForm !== 'constructor') {
    const { outer, inner } = entry.chainedReceiver;
    receiverCalls.set(outer, inner);
  }
  return applies;
};

export function receiverCallProducer(site: ReferenceSite) {
  return receiverCalls.get(site);
}

export const tsReceiverCallSite: ScopeResolver['receiverCallSite'] = (site, indexes) => {
  const receiver = receiverCallProducer(site);
  if (!receiver) return;
  const source = { name: receiver.name, range: receiver.atRange };
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file) return source;
  const facts = projectionDeclarations(indexes)?.get(file);
  const key = sourceRangeKey(receiver.atRange);
  if (
    facts?.indexedInvocations?.callGuards?.[key] === 'broken' &&
    callStrictNullChecks(site, indexes) !== false
  ) {
    const method = methodForReceiver(receiver, indexes, argumentReceiverOwner(receiver, indexes));
    if (!method || nullableMethod(method, indexes))
      return { ...source, projectIndexedResult: () => undefined };
  }
  if (facts?.awaitedReceiverCalls?.[sourceRangeKey(site.atRange)] !== key) return source;
  // A thenable can deliver a private class declared outside the promise's
  // scope. Keep that exact target once the producing method is applicable.
  const producer = thenableResults.get(site)?.producer;
  if (producer && !rejectsFunctionCall(producer, receiver, indexes, file)) return;
  return {
    ...source,
    projectIndexedResult(result) {
      const type = awaitedBinding(result, indexes);
      if (!type || type.declaredAtScope !== result.declaredAtScope) return;
      return { spelling: type.declaredSpelling ?? type.rawName, addressable: false };
    },
  };
};

function byPosition(a: SourcePosition, b: SourcePosition): number {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

function fixedTupleSlots(slots?: readonly string[]) {
  return slots?.some((slot) => slot.startsWith('...') || slot.endsWith('?')) ? undefined : slots;
}

/** A tuple's length is independent of whether its elements can be ranked. */
function tupleItems(spelling?: string) {
  return spelling ? tupleElements(spelling.trim(), true) : undefined;
}

function fixedTupleItems(spelling?: string) {
  return fixedTupleSlots(tupleItems(spelling));
}

function fixedPrimitiveTuple(spelling?: string) {
  const items = fixedTupleItems(spelling);
  return items?.every((item) => primitiveTypes.has(item)) ? items : undefined;
}

type EnumArgument = NonNullable<ReturnType<typeof enumArgument>>;
type CallArguments = {
  types: string[];
  evidence?: readonly (ArgumentEvidence | null)[];
  enumArguments?: Map<number, EnumArgument>;
  openSpread?: number;
};

type OverloadCheck = {
  resultTypes?: readonly string[];
  call: CallArguments;
  site: ReferenceSite;
  mode: CallNullMode;
  indexes: ScopeResolutionIndexes;
  fieldUndefinedType: () => string | undefined;
};

type ParameterAnnotations = {
  fixed: readonly string[];
  restElement?: string;
  suffix?: readonly string[];
};

// Rest parameters repeat one element type. A union of arrays cannot be
// treated as one array of their union. Contract types already carry the
// declaration identity of a local Array or ReadonlyArray.
function restArrayElement(spelling: string, context?: ParameterContext) {
  const type = withoutTypeComments(spelling).trim();
  const head = ARRAY_APPLICATION.exec(type)?.[0];
  if (head && type.endsWith('>')) {
    if (
      context &&
      !unshadowedContainer(head.startsWith('globalThis.') ? 'globalThis' : head, context)
    )
      return;
    const args = typeApplicationArguments(type);
    return args?.length === 1 ? args[0] : undefined;
  }
  if (!type.endsWith('[]')) return;
  if (type.includes('|') && splitTopLevelArguments(type, '|').length > 1) return;
  if (type.includes('&') && splitTopLevelArguments(type, '&').length > 1) return;
  return type
    .slice(0, -2)
    .replace(/^readonly(?=\s|\()/u, '')
    .trim();
}

// A required tuple suffix aligns from the end. Keep it separate from the
// repeated element so an open array cannot provide a required position.
function tupleSpreadAnnotations(
  fixed: string[],
  restElement: string,
  suffix: readonly string[] | undefined,
  argumentCount: number,
  context: ParameterContext,
): ParameterAnnotations | false | undefined {
  // Structural method compatibility only counts the fixed prefix before
  // a variable rest. Direct calls also have to provide its required suffix.
  if (!suffix?.length || context.structural)
    return argumentCount < fixed.length ? undefined : { fixed, restElement };
  if (suffix.some((slot) => slot.startsWith('...'))) return;
  if (argumentCount < fixed.length + suffix.length) return false;
  return {
    fixed,
    restElement,
    suffix: suffix.map((slot) => primitiveParameterAlias(slot, context) ?? slot),
  };
}

type ParameterContext = Parameters<typeof primitiveResultAlias>[1] & {
  openSpread?: number;
  structural?: boolean;
};

function primitiveParameterAlias(type: string, context: ParameterContext) {
  if (comparablePrimitive(type)) return;
  if (isNamedType(type)) return projectedParameterAlias(type, context) ?? undefined;
  if (!type.includes('|') && !type.startsWith('(')) return;
  const arms = primitiveAlternatives(type);
  if (arms.length > INTERSECTION_LIMIT) return;
  for (const [i, arm] of arms.entries()) {
    if (comparablePrimitive(arm)) continue;
    if (!isNamedType(arm)) return;
    const alias = projectedParameterAlias(arm, context);
    if (!alias) return;
    arms[i] = alias;
  }
  return arms.join(' | ');
}

function voidCandidates(type: string) {
  // Parenthesized primitive unions retain the same minimum arity. A void
  // nested in a function's result or a conditional type is not an outer arm.
  if (type.includes('(')) {
    const parts = primitiveAlternatives(type);
    if (parts.every((part) => isNamedType(part) || isLiteralParameter(part))) return parts;
  }
  return nonNullableArms(type);
}

function admitsVoid(type: string, context: ParameterContext) {
  let present = false;
  const parts = voidCandidates(type);
  for (const part of parts) {
    const alias = primitiveParameterAlias(part, context);
    // A circular or missing alias target can absorb a sibling void arm.
    if (
      !alias &&
      parts.length > 1 &&
      uniqueDeclaration(part, context)?.type === 'TypeAlias' &&
      !contractDeclaration(part, context, true)
    )
      return false;
    const members = alias ? nonNullableArms(alias) : [part];
    // Both top types absorb void, so neither reduces the minimum arity.
    if (members.includes('any') || members.includes('unknown')) return false;
    present ||= members.includes('void');
  }
  return present;
}

function tupleRestAnnotations(
  fixed: string[],
  slots: readonly string[],
  argumentCount: number,
  context: ParameterContext,
  depth: number,
): ParameterCheck {
  for (const [index, slot] of slots.entries()) {
    if (slot.startsWith('...')) {
      return restTypeArguments(
        fixed,
        slot.slice(3),
        argumentCount,
        context,
        depth + 1,
        slots.slice(index + 1),
      );
    }
    const optional = slot.endsWith('?');
    // Only the slots before an open spread are guaranteed. A required
    // suffix is aligned independently by tupleSpreadAnnotations.
    if (
      fixed.length >= (context.openSpread ?? argumentCount) &&
      !optional &&
      !admitsVoid(slot, context)
    )
      return false;
    if (fixed.length >= argumentCount) continue;
    const type = optional ? slot.slice(0, -1) : slot;
    const annotation = primitiveParameterAlias(type, context) ?? type;
    fixed.push(optional ? annotation + ' | undefined' : annotation);
  }
  if (argumentCount < fixed.length) return undefined;
  return argumentCount === fixed.length || (context.openSpread ?? Infinity) < fixed.length
    ? { fixed }
    : false;
}

// Resolve tuple slots where the alias was declared. Only carry a named
// operand back to the method if it denotes the same declaration there.
function namedRestSequence(spelling: string, context: ParameterContext) {
  const name = tsAppliedName(spelling) ?? spelling;
  if (typeParameterAt(context.scope, name, context.indexes)) return;
  const alias = boundIndexSignature(name, context);
  if (alias?.def.type !== 'TypeAlias' || !alias.def.declarationRange) return;
  const declared = {
    scope: alias.scope,
    position: alias.def.declarationRange,
    indexes: context.indexes,
  };
  const project = (type: string) => {
    if (primitiveAlternatives(type).every(comparablePrimitive)) return type;
    return (
      primitiveParameterAlias(type, declared) ?? signatureElement(alias, spelling, context, type)
    );
  };
  if (alias.array && alias.value) {
    if (alias.array !== true && !unshadowedContainer(alias.array, declared)) return;
    return project(alias.value);
  }
  if (alias.tuple) return projectedRestTuple(alias.tuple, project);
}

function projectedRestTuple(
  tuple: readonly string[],
  project: (type: string) => string | undefined,
) {
  const slots: string[] = [];
  for (const slot of tuple) {
    const optional = slot.endsWith('?');
    const spread = slot.startsWith('...');
    const type = project(slot.slice(spread ? 3 : 0, optional ? -1 : undefined));
    if (!type) return;
    slots.push((spread ? '...' : '') + type + (optional ? '?' : ''));
  }
  return slots;
}

// An array repeats a single argument type. A tuple contributes distinct
// positions even when it arrives through a spread or a local Array alias.
function restSequence(type: string, context: ParameterContext) {
  const element = restArrayElement(type, context);
  if (element) return primitiveParameterAlias(element, context) ?? element;
  return tupleItems(type) ?? (isNamedType(type) ? namedRestSequence(type, context) : undefined);
}

type ParameterCheck =
  | ParameterAnnotations
  | false
  | undefined
  | { all: boolean; alternatives: ParameterCheck[] };

function groupedRest(rest: string, open = '(', close = ')') {
  if (!rest.startsWith(open) || !rest.endsWith(close)) return false;
  let depth = 0;
  for (const i of syntaxOffsets(rest)) {
    if (rest[i] === open) depth++;
    if (rest[i] === close && --depth === 0) return i === rest.length - 1;
  }
  return false;
}

function restTypeArguments(
  fixed: string[],
  rest: string,
  argumentCount: number,
  context: ParameterContext,
  depth = 0,
  suffix?: readonly string[],
): ParameterCheck {
  if (depth > MAX_CHAIN_DEPTH) return;
  if (hasOuterConditional(rest)) return;
  if (groupedRest(rest))
    return restTypeArguments(
      fixed,
      rest.slice(1, -1).trim(),
      argumentCount,
      context,
      depth + 1,
      suffix,
    );
  for (const op of ['|', '&']) {
    if (!rest.includes(op)) continue;
    const parts = splitTopLevelArguments(rest, op);
    if (parts.length > 1)
      return {
        all: op === '&',
        alternatives: parts.map((part) =>
          restTypeArguments(fixed.slice(), part, argumentCount, context, depth + 1, suffix),
        ),
      };
  }
  const shape = restSequence(rest, context);
  if (!shape) return;
  if (typeof shape === 'string')
    return tupleSpreadAnnotations(fixed, shape, suffix, argumentCount, context);
  const slots = suffix?.length ? [...shape, ...suffix] : shape;
  return tupleRestAnnotations(fixed, slots, argumentCount, context, depth);
}

function restParameterAnnotations(
  params: readonly string[],
  formals: readonly string[],
  argumentCount: number,
  context: ParameterContext,
  requiredPrefix?: number,
): ParameterCheck {
  if (params.length !== formals.length - 1) return undefined;
  const rest = params.at(-1);
  if (!rest) return undefined;
  const fixed = params.slice(0, -1);
  // rejectsArgumentCount already checked this prefix, including omitted void
  // parameters. Only supplied positions participate in value matching.
  if (requiredPrefix !== undefined && argumentCount < fixed.length) fixed.length = argumentCount;
  return restTypeArguments(fixed, rest, argumentCount, context);
}

/** The receiver-oriented parameterTypes view strips array and generic wrappers.
 * Prefer the written annotation for argument compatibility. */
function parameterAnnotations(
  signature: SymbolDefinition,
  scope: Scope,
  argumentCount: number,
  indexes: ScopeResolutionIndexes,
  openSpread?: number,
): ParameterCheck {
  const params =
    signature.declaredParameterTypes ??
    [...scope.typeBindings.values()]
      // An alias retains the parameter's type anchor but has its own declaration range.
      .filter(
        ({ source, bindingRange, lookupPosition }) =>
          source === 'parameter-annotation' &&
          bindingRange &&
          (!lookupPosition || byPosition(bindingRange, lookupPosition) === 0),
      )
      .sort((a, b) => byPosition(a.bindingRange!, b.bindingRange!))
      .map((binding) => binding.declaredSpelling ?? binding.rawName);
  const formals = signature.parameterTypes;
  if (signature.parameterCount === undefined && formals?.at(-1) === 'params')
    return restParameterAnnotations(
      params,
      formals,
      argumentCount,
      {
        scope: scope.id,
        position: scope.range,
        indexes,
        openSpread,
      },
      signature.requiredParameterCount,
    );
  if (params.length === signature.parameterCount) return { fixed: params };
  if (
    formals?.length === signature.parameterCount &&
    formals.every((p) => isLiteralParameter(p) || p.startsWith('{') || p.includes('=>'))
  )
    return { fixed: formals };
  return undefined;
}

function comparablePrimitive(part: string): boolean {
  if (
    primitiveTypes.has(part) ||
    part === 'unknown' ||
    part === 'any' ||
    part === 'never' ||
    part === 'void'
  )
    return true;
  if (!part.endsWith('[]')) return isLiteralParameter(part);
  const element = part.slice(0, -2);
  return primitiveTypes.has(element) || element === 'unknown' || element === 'any';
}

function acceptsPrimitiveMember(alternatives: readonly string[], member: string | EnumArgument) {
  if (typeof member === 'string' && alternatives.includes(member)) return true;
  if (member === 'boolean') return alternatives.includes('true') && alternatives.includes('false');
  const literal = typeof member === 'string' ? literalValue(member) : member.value;
  return (
    literal !== undefined &&
    (alternatives.includes(typeof literal) ||
      alternatives.some((part) => literalValue(part) === literal))
  );
}

function primitiveUnionAccepts(
  annotation: string,
  type: string | EnumArgument,
  evidence: ArgumentEvidence | null | undefined,
  looseNull: boolean,
  optional: boolean,
) {
  if (evidence == null && type === annotation && primitiveTypes.has(annotation)) return true;
  // A pipe within a string literal is part of the value.
  const alternatives = primitiveAlternatives(annotation);
  if (optional || alternatives.includes('void')) alternatives.push('undefined');
  if (!alternatives.every(comparablePrimitive)) return undefined;
  if (alternatives.every((part) => part === 'never')) return false;
  if (looseNull || alternatives.includes('unknown') || alternatives.includes('any')) return true;
  if (typeof type !== 'string') return acceptsPrimitiveMember(alternatives, type);
  if (type === 'any') return 'assignable' as const;
  if (typeof evidence === 'string') return acceptsPrimitiveMember(alternatives, evidence);
  if (!type.includes('|')) return acceptsPrimitiveMember(alternatives, type);
  return primitiveAlternatives(type).every((item) => acceptsPrimitiveMember(alternatives, item));
}

function closedRestSlot(slot: string) {
  if (slot.endsWith('?')) return primitiveTypes.has(slot.slice(0, -1));
  if (!slot.startsWith('...') || !slot.endsWith('[]')) return comparablePrimitive(slot);
  const element = slot.slice(3, -2);
  return comparablePrimitive(element) && !isLiteralParameter(element);
}

// A tuple union supplies no fixed prefix for structural arity. Identical
// unlabelled tuples can collapse. Labels have their own declaration identity.
function distinctRestTuples(rest: string) {
  const parts = splitTopLevelArguments(rest, '|');
  if (parts.length < 2 || parts.length > INTERSECTION_LIMIT) return;
  const first = tupleItems(parts[0]);
  if (!first) return;
  for (const part of parts) {
    const slots = tupleItems(part);
    if (!slots?.every(closedRestSlot)) return;
    for (const i of syntaxOffsets(part)) if (part[i] === ':') return true;
    if (slots.length !== first.length || isReadonlySequence(part) !== isReadonlySequence(parts[0]))
      return true;
    if (
      slots.some(
        (slot, i) =>
          slot !== first[i] &&
          (literalValue(slot) === undefined || literalValue(slot) !== literalValue(first[i])),
      )
    )
      return true;
  }
  return false;
}

function acceptsEmptyRest(method: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  const scope = signatureScope(method, indexes);
  const rest = method.declaredParameterTypes?.at(-1);
  if (!scope || !rest) return;
  const params = restTypeArguments([], rest, 0, {
    scope: scope.id,
    position: scope.range,
    indexes,
    structural: true,
  });
  if (params === false) return false;
  const result = checkParameterTypes(params, method, scope);
  if (result === true) return true;
  if (result === false && params && 'alternatives' in params && !params.all)
    return distinctRestTuples(rest);
}

// A failed comparison selects a different overload, so both sequences need
// closed element types. Whole tuple comparisons can treat any as a wildcard.
function closedConstructorMember(type: string) {
  if (type === 'object' || fixedPrimitiveTuple(type)) return true;
  return type !== 'any' && type !== 'any[]' && !isNullish(type) && comparablePrimitive(type);
}

function primitiveConstructorSlots(slots: readonly string[]) {
  if (slots.length > INTERSECTION_LIMIT) return false;
  let optional = false;
  for (const slot of slots) {
    const spread = slot.startsWith('...') && slot.endsWith('[]');
    if (spread && optional) return false;
    optional ||= slot.endsWith('?');
    const type = spread ? slot.slice(3, -2) : slot.replace(/\?$/u, '');
    const members = contractMembers(type);
    if (!members || members.length > INTERSECTION_LIMIT || !members.every(closedConstructorMember))
      return false;
  }
  return true;
}

// Rest arguments compare element by element, but a tuple union compares
// the entire sequence. Its array counterpart must retain readonly.
function constructorArray(type: string, element: string, context: ParameterContext) {
  if (!primitiveTypes.has(element) || isNullish(element)) return;
  const alias =
    !restArrayElement(type, context) && boundIndexSignature(tsAppliedName(type) ?? type, context);
  const immutable = alias
    ? alias.readonlyArray || alias.array === 'ReadonlyArray'
    : readonlyContractArray(type);
  return (immutable ? 'readonly ' : '') + element + '[]';
}

function constructorRestType(type: string, context: ParameterContext) {
  const sequence = restSequence(type, context);
  if (typeof sequence === 'string') return constructorArray(type, sequence, context);
  if (sequence)
    return primitiveConstructorSlots(sequence) ? '[' + sequence.join(',') + ']' : undefined;
  const distinct = distinctRestTuples(type);
  if (distinct === undefined) return;
  const parts = splitTopLevelArguments(type, '|');
  for (const part of parts) {
    const slots = tupleItems(part);
    if (!slots || !primitiveConstructorSlots(slots)) return;
  }
  return distinct ? type : parts[0];
}

function constructorSequence(method: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  const types = method.declaredParameterTypes ?? method.parameterTypes;
  const scope = signatureScope(method, indexes);
  if (!types || !scope || types.length > INTERSECTION_LIMIT) return;
  const context = { scope: scope.id, position: scope.range, indexes };
  if (method.parameterCount === undefined) {
    if (types.length !== 1 || method.parameterTypes?.at(-1) !== 'params') return;
    return constructorRestType(types[0], context);
  }
  const minimum = method.requiredParameterCount;
  if (minimum === undefined || method.parameterCount !== types.length) return;
  const slots = types.map((type, i) => {
    const element = restArrayElement(type, context);
    const slot = element && primitiveTypes.has(element) ? element + '[]' : type;
    return i < minimum ? slot : slot + '?';
  });
  if (primitiveConstructorSlots(slots)) return '[' + slots.join(',') + ']';
}

function restContract(type: string): SpecializedMethodContract {
  return { types: [type], variadic: true, minimum: 0, result: 'void' };
}

function compatibleConstructors(
  actual: SymbolDefinition,
  required: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) {
  const supplied = constructorSequence(actual, indexes);
  if (supplied === '[]') return true;
  const expected = constructorSequence(required, indexes);
  if (expected === '[]' && actual.requiredParameterCount === 0)
    return actual.parameterCount !== undefined || acceptsEmptyRest(actual, indexes);
  if (!supplied || !expected) return;
  return compatibleContractRest(restContract(supplied), restContract(expected));
}

const classSignatureChecks = { empty: acceptsEmptyRest, constructors: compatibleConstructors };

/** Compare the declared class value, not a type with the same name. A
 * different constructor can be structurally compatible. */
function acceptsClassArgument(name: string, scope: ScopeId, index: number, check: OverloadCheck) {
  const { site, indexes, call } = check;
  const required = classValue(scope, name, indexes);
  if (!required) return;
  if (primitiveTypes.has(call.types[index])) return false;
  if (hasSpreadArguments(site)) return;
  const argument = argumentsByCall.get(site)?.find((arg) => arg.parameterIndex === index);
  const source = argument?.source;
  if (source?.expressionKind !== 'binding') return;
  const actual = classValue(source.inScope, source.name, indexes, source.atRange);
  if (!actual) return;
  if (actual.nodeId === required.nodeId) return true;
  return classArgumentMatch(required, actual, indexes, 'constructor', classSignatureChecks);
}

function matchesDeclaredClass(
  actual: SymbolDefinition,
  required: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): boolean {
  return (
    actual.nodeId === required.nodeId ||
    indexes.methodDispatch.mroFor(actual.nodeId).includes(required.nodeId)
  );
}

function instanceDeclaration(
  scope: ScopeId,
  name: string,
  indexes: ScopeResolutionIndexes,
  position?: SourcePosition,
) {
  if (!isNamedType(name)) return;
  const def = findClassBindingInScope(scope, name, indexes, undefined, {
    purpose: 'type',
    position,
    uniqueQualifiedNameFallback: false,
  });
  if (def?.type === 'Class' && !def.typeParameters?.length) return def;
}

// A type parameter can distribute over several directly named bounds.
// Verify every arm in its declaration scope, without expanding nested aliases.
function parameterInstances(binding: TypeRef, indexes: ScopeResolutionIndexes) {
  const { declaredAtScope: scope, lookupPosition: position, rawName } = binding;
  const direct = instanceDeclaration(scope, rawName, indexes, position);
  if (direct) return direct;
  const local = typeParameterAt(scope, rawName, indexes);
  if (!local?.parameter.bound) return;
  const arms = primitiveAlternatives(local.parameter.bound);
  if (!arms.length) return;
  return arms.map((arm) => instanceDeclaration(local.scope.id, arm, indexes, local.scope.range));
}

function boundInstanceArgument(evidence: BindingArgument, { site, indexes }: OverloadCheck) {
  const binding = spreadBinding(evidence.binding, site, indexes);
  if (!binding) return;
  const { declaredAtScope: scope, lookupPosition: position, source } = binding;
  const name = binding.declaredSpelling ?? binding.rawName;
  if (source === 'constructor-inferred') return classValue(scope, name, indexes, position);
  if (source === 'annotation') return instanceDeclaration(scope, name, indexes, position);
  if (source !== 'parameter-annotation') return;
  if (evidence.union) {
    const remaining = visibleAlternatives(evidence.union, evidence, site, indexes);
    if (remaining?.length !== 1 || remaining[0] !== binding.rawName) return;
    return parameterInstances(binding, indexes);
  }
  if (allParametersRequired(scope, indexes))
    return instanceDeclaration(scope, name, indexes, position);
}

function allParametersRequired(scope: ScopeId, indexes: ScopeResolutionIndexes) {
  // A copy can lose the optional marker on the original parameter.
  const origin = indexes.scopeTree.getScope(scope);
  const owner = origin?.ownedDefs.find(
    (def) =>
      def.parameterCount &&
      def.declarationRange &&
      sourceRangeKey(def.declarationRange) === sourceRangeKey(origin.range),
  );
  return owner && owner.requiredParameterCount === owner.parameterCount;
}

function instanceOperand(index: number, check: OverloadCheck) {
  const { site, indexes } = check;
  const lookup = site.argumentDetails?.[index]?.lookup;
  if (lookup?.kind === 'call') {
    const type = site.argumentTypes?.[index];
    if (!type || canonicalTypeScriptName(type) !== lookup.name) return;
    const declared = declaredConstruction(site.inScope, lookup.name, site.atRange, indexes);
    return declared === undefined
      ? classValue(site.inScope, lookup.name, indexes, site.atRange)
      : declared;
  }
  const evidence = evidenceByCall.get(site)?.[index];
  if (evidence && typeof evidence === 'object' && 'binding' in evidence)
    return boundInstanceArgument(evidence, check);
}

// An unresolved type parameter still shadows a same-named class.
function appliedParameterClass(
  scope: ScopeId,
  name: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const parameter = typeParameterAt(scope, name, indexes);
  if (!parameter) return;
  if (parameter.scope.kind !== 'Class') return null;
  return (
    methodOverloads
      .get(indexes.scopeTree)
      ?.classParameter?.(site, parameter.scope.id, name, indexes) ?? null
  );
}

// A matching declaration proves applicability. Unrelated declarations can
// still agree structurally when their instance members are fully known.
function boundArrayOperand(index: number, { site, indexes }: OverloadCheck) {
  const arg = evidenceByCall.get(site)?.[index];
  if (
    !arg ||
    typeof arg !== 'object' ||
    !('binding' in arg) ||
    arg.union ||
    arg.narrowed ||
    arg.optional
  )
    return false;
  const binding = spreadBinding(arg.binding, site, indexes);
  if (binding?.source !== 'annotation' && binding?.source !== 'parameter-annotation') return false;
  const type = binding.declaredSpelling ?? binding.rawName;
  return type.endsWith('[]') && !!restArrayElement(type);
}

function acceptsInstanceArgument(
  name: string,
  scope: ScopeId,
  index: number,
  check: OverloadCheck,
  signature?: SymbolDefinition,
) {
  const { site, indexes } = check;
  if (hasSpreadArguments(site)) return;
  if (primitiveTypes.has(name)) return boundArrayOperand(index, check) ? false : undefined;
  const parameter = appliedParameterClass(scope, name, site, indexes);
  const required = parameter === undefined ? instanceDeclaration(scope, name, indexes) : parameter;
  if (required?.type !== 'Class' || required.typeParameters?.length) return;
  const actual = instanceOperand(index, check);
  if (Array.isArray(actual))
    return (
      actual.every((item) => item && matchesDeclaredClass(item, required, indexes)) || undefined
    );
  if (actual && matchesDeclaredClass(actual, required, indexes)) return true;
  const overloadOwner = signature?.isOverloadSignature && signature.ownerId;
  if (
    actual &&
    (parameter || (overloadOwner && indexes.defs.get(overloadOwner)?.typeParameters?.length))
  )
    return classArgumentMatch(required, actual, indexes, 'instance', classSignatureChecks);
}

function optionalParameter(signature: SymbolDefinition, index: number) {
  if (index < (signature.requiredParameterCount ?? Infinity)) return false;
  if (signature.parameterCount !== undefined) return true;
  // Only fixed parameters before the rest can be optional by position.
  // A tuple's own slots carry their optionality in the annotation.
  return (
    signature.parameterTypes?.at(-1) === 'params' &&
    index < (signature.declaredParameterTypes?.length ?? 0) - 1
  );
}

/** Additional non-primitive parameter forms admitting null in loose mode. */
function acceptsLooseNull(annotation: string) {
  return (
    isLiteralParameter(annotation) ||
    annotation === 'object' ||
    annotation === 'void' ||
    /^\{[^{}]*\}$/u.test(annotation) ||
    /^\([^()]*\)\s*=>/u.test(annotation)
  );
}

function requiresSequence(
  annotation: string,
  signature: SymbolDefinition,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
) {
  if (annotation.startsWith('[')) return fixedPrimitiveTuple(annotation);
  if (annotation.endsWith('>'))
    return restSequence(annotation, { scope, position: signature.declarationRange, indexes });
}

// Keep a named open spread marked for arity while comparing its declared literal.
function parameterEvidence(call: CallArguments, index: number) {
  const argument = call.evidence?.[index];
  const type = call.types[index];
  return isSpreadArgument(argument ?? null) && isLiteralParameter(type) ? type : argument;
}

function acceptsParameter(
  signature: SymbolDefinition,
  scope: ScopeId,
  annotation: string,
  index: number,
  check: OverloadCheck,
): ArgumentCompatibility {
  const { call, mode, indexes, fieldUndefinedType } = check;
  const type = call.types[index];
  const evidence = parameterEvidence(call, index);
  if (
    annotation === 'TemplateStringsArray' &&
    evidence &&
    typeof evidence === 'object' &&
    'templateObject' in evidence
  ) {
    // A declaration or import can shadow the library interface in this signature.
    const claim = lookupNameClaim(scope, annotation, indexes, { purpose: 'type' });
    return claim.status === 'absent' || undefined;
  }
  // Every value is a subtype of unknown. An unreachable operand is
  // applicable to every signature, subject to the remaining parameters.
  if (type === 'never' || annotation === 'unknown' || annotation === 'any') return true;
  const optional = optionalParameter(signature, index);
  if (type === 'undefined' && optional) return true;
  const looseNull = mode === 'loose' && isNullish(type);
  if (annotation.startsWith('typeof '))
    return looseNull || acceptsClassArgument(annotation.slice(7).trim(), scope, index, check);
  if (primitiveTypes.has(type) && requiresSequence(annotation, signature, scope, indexes))
    return looseNull;
  if (looseNull && acceptsLooseNull(annotation)) return true;
  const enumValue = call.enumArguments?.get(index);
  // A reference may supply a class value to a typeof parameter. Its
  // presence alone cannot exclude a primitive overload before binding.
  if (
    (!type && evidence == null && !enumValue) ||
    check.site.argumentDetails?.[index]?.lookup?.kind === 'call'
  )
    return acceptsInstanceArgument(annotation, scope, index, check, signature);
  const checked = enumValue
    ? acceptsEnum(annotation, enumValue, signature, scope, indexes)
    : acceptsArgumentEvidence(annotation, type, evidence, mode, fieldUndefinedType);
  return (
    checked ?? primitiveUnionAccepts(annotation, enumValue ?? type, evidence, looseNull, optional)
  );
}

// Distinct applications of a structural type can still be identical. A
// required field typed as T proves that disjoint scalars cannot match.
function appliedReceiverMatch(
  owner: SymbolDefinition,
  annotation: string,
  spelling: string | undefined,
  indexes: ScopeResolutionIndexes,
) {
  const at = owner.declarationRange;
  if (!at || !spelling || owner.typeParameters?.length !== 1) return;
  const expected = typeApplicationArguments(annotation);
  const supplied = typeApplicationArguments(spelling);
  if (expected?.length !== 1 || supplied?.length !== 1) return;
  const [required] = expected;
  const [actual] = supplied;
  if (!primitiveTypes.has(required) || !primitiveTypes.has(actual)) return;
  if (actual === required) return true;
  if (isNullish(required) || isNullish(actual)) return;
  const shape = projectionDeclarations(indexes)?.get(owner.filePath)?.projections?.[
    at.startLine + ':' + at.startCol
  ];
  if (
    shape?.kind === 'shape' &&
    shape.parameterFields?.some((key) => !shape.nonRequired?.includes(key))
  )
    return false;
}

function satisfiesExplicitReceiver(
  signature: SymbolDefinition,
  scope: Scope,
  { site, indexes }: OverloadCheck,
) {
  const receiver = scope.typeBindings.get('this');
  if (!receiver) return true;
  if (site.callForm !== 'member') return;
  const indexed = site.receiverChain ? indexedOwners.get(site.atRange) : undefined;
  const actual = site.receiverChain ? indexed?.def : argumentReceiverOwner(site, indexes);
  if (!actual) return;
  const required = findClassBindingInScope(
    receiver.declaredAtScope,
    receiver.rawName,
    indexes,
    undefined,
    {
      purpose: 'type',
      position: receiver.lookupPosition,
      uniqueQualifiedNameFallback: false,
    },
  );
  if (!required || !matchesDeclaredClass(actual, required, indexes)) return;
  const annotation = contractReceiver(signature, indexes);
  if (!annotation?.includes('<')) return true;
  if (actual.nodeId !== required.nodeId) return;
  const name = site.explicitReceiver?.name;
  const binding =
    name && !indexed
      ? findReceiverTypeBinding(site.inScope, name, indexes, {
          purpose: 'value',
          position: site.atRange,
        })
      : undefined;
  const spelling = indexed?.declaredSpelling ?? binding?.declaredSpelling ?? binding?.rawName;
  return appliedReceiverMatch(required, annotation, spelling, indexes);
}

/** Walk the resolved base chain backwards. A bare class parameter can
 * forward a scalar argument through an implicit constructor. */
function superParameter(
  name: string,
  owner: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const child = findEnclosingClassDef(site.inScope, indexes, { stopAtUnnamedClass: true });
  if (!child) return;
  const bases = indexes.methodDispatch.mroFor(child.nodeId);
  const depth = bases.indexOf(owner);
  if (depth >= INTERSECTION_LIMIT) return;
  for (let i = depth; i >= 0; i--) {
    const formals = indexes.defs.get(bases[i])?.typeParameters;
    const slot = formals?.findIndex((param) => param.name === name) ?? -1;
    const scope = classScope(indexes, i ? bases[i - 1] : child.nodeId);
    const base = scope && resultBases.get(scope);
    if (!base || slot < 0) return;
    const arg = base.typeArguments?.[slot];
    const bound = arg ?? formals?.[slot]?.defaultType;
    if (bound && (primitiveTypes.has(bound) || isLiteralParameter(bound))) return bound;
    if (!arg) return;
    name = arg;
  }
}

function appliedArgumentBinding(
  binding: TypeRef,
  type: string,
  indexes: ScopeResolutionIndexes,
  guarded: boolean,
) {
  if (binding.source === 'parameter-annotation') return binding;
  const at = binding.bindingRange;
  const declared = binding.source === 'annotation';
  if (declared && (!at || !binding.declaredSpelling?.includes('|'))) return binding;
  if (!at || (!declared && binding.source !== 'assignment-inferred')) return;
  const scope = binding.declaredAtScope;
  const file = indexes.scopeTree.getScope(scope)?.filePath;
  const alias =
    file && projectionDeclarations(indexes)?.get(file)?.valueAliases?.[sourceRangeKey(at)];
  if (!declared) return destructuredArgument(binding, type, indexes, alias, guarded);
  // Only immutable copies can narrow a nullable variable at its initializer.
  if (alias && binding.rawName === type) {
    const source = findReceiverTypeBinding(scope, alias, indexes, {
      purpose: 'value',
      position: at,
    });
    if (
      source?.source === 'parameter-annotation' &&
      !source.declaredSpelling &&
      allParametersRequired(source.declaredAtScope, indexes) &&
      relatedParameter(source.rawName, type, source.declaredAtScope, indexes, scope)
    )
      return { ...binding, declaredSpelling: undefined };
  }
  return binding;
}

// A value of type string is not necessarily assignable to T extends string.
// Match the declaration of an open parameter, not just its spelling.
function parameterArgument(
  signature: SymbolDefinition,
  type: string,
  scope: ScopeId,
  index: number,
  { site, indexes }: OverloadCheck,
) {
  const arg = evidenceByCall.get(site)?.[index];
  if (!arg || typeof arg !== 'object' || !('binding' in arg)) return;
  const value = spreadBinding(arg.binding, site, indexes);
  const binding =
    value && appliedArgumentBinding(value, type, indexes, arg.exclude === 'undefined');
  if (binding?.rawName !== type) return;
  // Receiver inference can project T[] or Set<T> to the element name T.
  // The argument itself still has the full declared type.
  const spelling = binding.declaredSpelling;
  let parts: readonly string[];
  if (spelling === type + '?') parts = [type, 'undefined'];
  else parts = spelling ? primitiveAlternatives(spelling) : (arg.union ?? [type]);
  const visible = visibleAlternatives(parts, arg, site, indexes);
  if (
    !visible?.length ||
    !visible.every(
      (part) => part === type || (part === 'undefined' && optionalParameter(signature, index)),
    )
  )
    return;
  return typeParameterAt(binding.declaredAtScope, type, indexes)?.scope.id === scope;
}

/** Only a directly named parameter (including an optional tuple slot)
 * supports this substitution. A bound constrains an inferred argument,
 * but cannot replace a supplied type such as any. */
function acceptsAnnotatedArgument(
  signature: SymbolDefinition,
  scope: ScopeId,
  annotation: string,
  index: number,
  check: OverloadCheck,
  supplied: ReturnType<typeof overloadEvidence>,
) {
  const optional = annotation.endsWith(' | undefined');
  const name = optional ? annotation.slice(0, -' | undefined'.length) : annotation;
  const omitted = optional && check.call.types[index] === 'undefined';
  if (
    check.site.name === 'constructor' &&
    check.site.explicitReceiver?.name === 'super' &&
    signature.ownerId &&
    classParameterResult(signature, check.indexes, name)
  ) {
    if (omitted) return true;
    const actual = superParameter(name, signature.ownerId, check.site, check.indexes);
    if (actual) return acceptsParameter(signature, scope, actual, index, check);
  }
  const slot = signature.typeParameters?.findIndex((param) => param.name === name);
  if (slot === undefined || slot < 0) {
    // Bind a primitive parameter alias in the signature, never in the caller.
    const position = signature.declarationRange;
    const alias =
      position &&
      primitiveTypes.has(check.call.types[index]) &&
      primitiveParameterAlias(annotation, { scope, position, indexes: check.indexes });
    return acceptsParameter(signature, scope, alias || annotation, index, check);
  }
  if (omitted) return true;
  if (supplied === true) return;
  if (supplied && slot < supplied.length)
    return acceptsSuppliedArgument(
      signature,
      scope,
      index,
      check,
      supplied[slot],
      check.resultTypes?.[slot],
    );
  return acceptsInferredArgument(signature, scope, annotation, index, check, slot, !supplied);
}

function acceptsSuppliedArgument(
  signature: SymbolDefinition,
  scope: ScopeId,
  index: number,
  check: OverloadCheck,
  type: string,
  raw?: string,
) {
  if (raw) {
    const { site, indexes } = check;
    const parameter = typeParameterAt(site.inScope, raw, indexes);
    if (parameter) return parameterArgument(signature, raw, parameter.scope.id, index, check);
    if (isLiteralParameter(raw)) return acceptsParameter(signature, scope, raw, index, check);
    if (!type) {
      const scalar = resultScalar(raw, site.inScope, site.atRange, indexes);
      return scalar
        ? acceptsParameter(signature, scope, scalar, index, check)
        : acceptsInstanceArgument(raw, site.inScope, index, check);
    }
  }
  return type ? acceptsParameter(signature, scope, type, index, check) : undefined;
}

function acceptsInferredArgument(
  signature: SymbolDefinition,
  scope: ScopeId,
  annotation: string,
  index: number,
  check: OverloadCheck,
  slot: number,
  inferFromOperand: boolean,
) {
  const bound = signature.typeParameters?.[slot].bound;
  if (
    bound &&
    primitiveTypes.has(bound) &&
    acceptsParameter(signature, scope, bound, index, check) === false
  )
    return false;
  // Only one operand contributes to inference here. With a bound, the
  // constructor must supply a known instance of its declaration.
  if (
    inferFromOperand &&
    check.site.arity === 1 &&
    check.site.argumentDetails?.[index]?.lookup?.kind === 'call'
  )
    return bound
      ? acceptsInstanceArgument(bound, scope, index, check)
      : !!instanceOperand(index, check) || undefined;
  return acceptsParameter(signature, scope, annotation, index, check);
}

function signatureScope(def: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  if (!def.declarationRange) return;
  return indexes.scopeTree.getScope(
    makeScopeId({ filePath: def.filePath, range: def.declarationRange, kind: 'Function' }),
  );
}

function acceptsPrimitiveArguments(
  signature: SymbolDefinition,
  check: OverloadCheck,
): ArgumentCompatibility {
  if (!signature.declarationRange) return undefined;
  const count = check.call.types.length;
  // An open spread needs a remaining slot but guarantees no argument.
  // Check the prefix for arity and keep the full list for value matching.
  const { openSpread } = check.call;
  const arity =
    openSpread !== undefined && openSpread < (signature.parameterCount ?? Infinity)
      ? openSpread
      : count;
  if (rejectsArgumentCount(signature, check.site, check.indexes, arity)) return false;
  const scope = signatureScope(signature, check.indexes);
  if (!scope) return undefined;
  if (signature.isOverloadSignature) {
    const receiver = satisfiesExplicitReceiver(signature, scope, check);
    if (receiver !== true) return receiver;
  }
  const params = parameterAnnotations(signature, scope, count, check.indexes, openSpread);
  return checkParameterTypes(params, signature, scope, check);
}

function checkParameterTypes(
  params: ParameterCheck,
  signature: SymbolDefinition,
  scope: Scope,
  check?: OverloadCheck,
): ArgumentCompatibility {
  if (typeof params !== 'object') return params;
  if ('alternatives' in params) {
    let result: ArgumentCompatibility = params.all;
    for (const option of params.alternatives) {
      const accepted = checkParameterTypes(option, signature, scope, check);
      if (accepted === !params.all) return accepted;
      if (accepted === undefined || result === params.all) result = accepted;
    }
    return result;
  }
  return check ? checkSuppliedParameters(params, signature, scope, check) : true;
}

function checkSuppliedParameters(
  params: ParameterAnnotations,
  signature: SymbolDefinition,
  scope: Scope,
  check: OverloadCheck,
): ArgumentCompatibility {
  const count = params.restElement
    ? check.call.types.length
    : Math.min(check.call.types.length, params.fixed.length);
  const supplied = signature.typeParameters?.length
    ? overloadEvidence(check.site, check.indexes)
    : undefined;
  let result: ArgumentCompatibility = true;
  const suffixStart = count - (params.suffix?.length ?? 0);
  for (let index = 0; index < count; index++) {
    if (index >= suffixStart && isSpreadArgument(check.call.evidence?.[index] ?? null))
      return false;
    const annotation =
      params.fixed[index] ??
      (index < suffixStart ? params.restElement : params.suffix?.[index - suffixStart]);
    if (annotation === undefined) return undefined;
    const checked = acceptsAnnotatedArgument(
      signature,
      scope.id,
      annotation,
      index,
      check,
      supplied,
    );
    if (checked === false) return false;
    // Unknown dominates assignable, and an exact match cannot improve either.
    if (checked === undefined || result === true) result = checked;
  }
  return result;
}

/** Later interface declarations contribute their overload group first. */
function interfaceDeclarationOrder(
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): Map<string, number> | undefined {
  if (owner.type !== 'Interface' || !owner.declarationRange || !owner.qualifiedName) return;
  const scope = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  const name = owner.qualifiedName.slice(owner.qualifiedName.lastIndexOf('.') + 1);
  const bindings = indexes.scopeTree.getParent(scope)?.bindings.get(name);
  if (!bindings || bindings.length < 2) return;
  const siblings = bindings
    .map(({ def }) => def)
    .filter(
      (def) => def.type === 'Interface' && def.filePath === owner.filePath && def.declarationRange,
    );
  if (siblings.length < 2 || !siblings.some((def) => def.nodeId === owner.nodeId)) return;
  siblings.sort((a, b) => byPosition(b.declarationRange!, a.declarationRange!));
  return new Map(siblings.map((def, order) => [def.nodeId, order]));
}

function methodsForArguments(
  owner: SymbolDefinition,
  name: string,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  excludeMember?: (member: SymbolDefinition) => boolean,
): readonly SymbolDefinition[] {
  const methodsOnReceiver = (id: string) => {
    const methods = model.methods.lookupAllByOwner(id, name);
    return excludeMember && methods.length
      ? methods.filter((method) => !excludeMember(method))
      : methods;
  };
  const hasShadowingField = (id: string) =>
    model.fields.lookupAllByOwner(id, name).some((field) => !excludeMember?.(field));
  let methods = methodsOnReceiver(owner.nodeId);
  if (methods.length || hasShadowingField(owner.nodeId)) return methods;
  for (const ancestor of indexes.methodDispatch.mroFor(owner.nodeId)) {
    methods = methodsOnReceiver(ancestor);
    if (methods.length || hasShadowingField(ancestor)) break;
  }
  return methods;
}

/** An instance field is an own property. Static methods belong to the
 * constructor. Only the remaining method definitions use this prototype. */
export const rejectReplacedPrototype: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
  excludeMember,
) => {
  const nearer = unchangedPrototypePrefix(owner, site, indexes);
  if (!nearer) return;
  const methods = methodsForArguments(owner, name, indexes, model, excludeMember);
  for (const method of methods) {
    const id = method.ownerId;
    if (
      id &&
      !nearer.includes(id) &&
      !isCallableFieldDefinition(method) &&
      classMemberSide(method, id, indexes) === 'instance'
    ) {
      return { kind: 'inapplicable', candidateIds: [method.nodeId] };
    }
  }
};

export function inapplicableFluentResult(
  owner: SymbolDefinition,
  name: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  excludeMember?: (method: SymbolDefinition) => boolean,
): ReceiverMemberResolution | undefined {
  const rejected = inapplicableFluentCalls.get(site);
  if (rejected === null) return { kind: 'unknown', candidateIds: [] };
  if (!rejected) return undefined;
  const methods = methodsForArguments(owner, name, indexes, model, excludeMember);
  if (methods.length === 1 && methods[0]?.nodeId === rejected)
    return { kind: 'inapplicable', candidateIds: [rejected] };
}

/** A blocked or unidentified declaration prevents lookup on a deeper base. */
function matchesSuperMember(
  method: SymbolDefinition,
  files: ReturnType<typeof projectionDeclarations>,
  direct: boolean,
  nearest: boolean,
): boolean | undefined {
  if (isCallableFieldDefinition(method)) return !direct;
  const range = method.declarationRange;
  const group = files?.get(method.filePath)?.projections?.constructors;
  const fact =
    range &&
    group?.kind === 'constructor-members' &&
    group.members[range.startLine + ':' + range.startCol];
  if (!fact) return;
  if (direct !== (fact.role === 'constructor')) return false;
  if (fact.role === 'instance' && !nearest) return false;
  return fact.blocked ? undefined : true;
}

function superMembers(
  methods: readonly SymbolDefinition[],
  files: ReturnType<typeof projectionDeclarations>,
  direct: boolean,
  nearest: boolean,
  excludeMember?: (method: SymbolDefinition) => boolean,
) {
  const selected: SymbolDefinition[] = [];
  for (const method of methods) {
    if (excludeMember?.(method)) continue;
    const match = matchesSuperMember(method, files, direct, nearest);
    if (match === undefined) return;
    if (match) selected.push(method);
  }
  return selected;
}

/** A derived class without an explicit constructor forwards super() to its
 * base. For super.constructor(), the implicit prototype constructor shadows
 * any deeper instance property. Static methods still inherit normally. */
export const resolveSuperConstructor: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
  excludeMember,
) => {
  if (name !== 'constructor' || site.explicitReceiver?.name !== 'super') return;
  const unknown = { kind: 'unknown' as const, candidateIds: [] };
  if (!site.nameRange) return unknown;
  // Only a direct call names the member at the start of the expression.
  const direct = byPosition(site.nameRange, site.atRange) === 0;
  const files = projectionDeclarations(indexes);
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    const methods = model.methods.lookupAllByOwner(id, name);
    if (!methods.length) continue;
    const selected = superMembers(methods, files, direct, id === owner.nodeId, excludeMember);
    if (!selected) return unknown;
    if (!selected.length) continue;
    const signatures = selected.filter((method) => method.isOverloadSignature);
    if (signatures.length) return resolveTsOverloadSet(signatures, site, indexes);
    if (selected.length !== 1) return unknown;
    const method = selected[0];
    return isTypedSource(method)
      ? resolveTsOverloadSet(selected, site, indexes)
      : { kind: 'resolved', definition: method };
  }
  return unknown;
};

// A conflicting interface signature survives instanceof. Keep the tested
// class for dispatch, so unrelated implementors are not runtime candidates.
const guardedInterfaces = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  WeakMap<ReferenceSite | TypeRef, SymbolDefinition>
>();

export function rememberInterfaceGuard(
  tree: ScopeResolutionIndexes['scopeTree'],
  subject: ReferenceSite | TypeRef,
  source: SymbolDefinition | TypeRef,
) {
  let guards = guardedInterfaces.get(tree);
  const annotation = 'nodeId' in source ? source : guards?.get(source);
  if (!annotation) return;
  if (!guards) {
    guards = new WeakMap();
    guardedInterfaces.set(tree, guards);
  }
  guards.set(subject, annotation);
}

function guardedInterfaceMember(
  annotation: SymbolDefinition,
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  excludeMember?: (method: SymbolDefinition) => boolean,
) {
  const left = methodsForArguments(annotation, site.name, indexes, model, excludeMember);
  if (!left.length) return;
  const right = methodsForArguments(owner, site.name, indexes, model, excludeMember);
  if (left.length > 1 || right.length > 1) return { kind: 'unknown' as const, candidateIds: [] };
  if (left[0].nodeId === right[0]?.nodeId) return;
  const signatures = [...left, ...right];
  const order = new Map<string, number>();
  for (const method of signatures) if (method.ownerId) order.set(method.ownerId, order.size);
  return resolveTsOverloadSet(signatures, site, indexes, order);
}

export const resolveTsMemberArguments: ScopeResolver['resolveReceiverMember'] = (
  owner,
  name,
  site,
  indexes,
  model,
  excludeMember,
) => {
  const producer = site.explicitReceiver?.typeId && receiverCalls.get(site);
  if (
    (producer && rejectedConstructions.has(producer)) ||
    receiverTypeIsOutOfScope(owner, site, indexes)
  )
    return { kind: 'inapplicable', candidateIds: [] };
  const constructor = resolveSuperConstructor(owner, name, site, indexes, model, excludeMember);
  if (constructor) return constructor;
  const nested = site.receiverChain && nestedLiteralTargets.get(site);
  if (nested && !nested.member) {
    // The compound receiver pass excludes static members. A namespace
    // class value needs those signatures, including ambient declarations.
    if (!excludeMember || nested.owner.def.nodeId !== owner.nodeId)
      return { kind: 'unknown', candidateIds: [] };
    const signatures = methodsForArguments(
      owner,
      name,
      indexes,
      model,
      (method) => !excludeMember(method),
    ).filter((method) => method.isOverloadSignature);
    if (signatures.length) return resolveTsOverloadSet(signatures, site, indexes);
    return { kind: 'unknown', candidateIds: [] };
  }
  const invalid =
    rejectReplacedPrototype(owner, name, site, indexes, model, excludeMember) ??
    inapplicableFluentResult(owner, name, site, indexes, model, excludeMember);
  if (invalid) return invalid;
  const declarations = interfaceDeclarationOrder(owner, indexes);
  if (declarations) {
    const methods = [...declarations.keys()].flatMap((id) =>
      model.methods.lookupAllByOwner(id, name),
    );
    if (methods.length) return resolveTsOverloadSet(methods, site, indexes, declarations);
  }
  return resolveMemberSignatures(owner, name, site, indexes, model, excludeMember);
};

function resolveMemberSignatures(
  owner: SymbolDefinition,
  name: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  excludeMember?: (method: SymbolDefinition) => boolean,
): ReceiverMemberResolution | undefined {
  const annotation = guardedInterfaces.get(indexes.scopeTree)?.get(site);
  const selected = annotation
    ? guardedInterfaceMember(annotation, owner, site, indexes, model, excludeMember)
    : assignedInvocation(site, indexes);
  if (selected) return selected;
  // Calls without argument facts can still omit a trailing void parameter,
  // including one inherited from a base method outside the overload index.
  if (!site.argumentTypes) return undefined;
  const methods = methodsForArguments(owner, name, indexes, model, excludeMember);
  const families = methodOverloads.get(indexes.scopeTree);
  // The scope-only pipeline can have a complete class declaration before
  // the method table has been populated. Require the actual class value
  // and a unique static body, then check the same call arguments.
  if (
    !methods.length &&
    !site.receiverChain &&
    site.explicitReceiver?.name &&
    (families?.methodOwners.has(name) ||
      families?.constructed.has(name) ||
      families?.checkedMethods.has(name)) &&
    classValue(site.inScope, site.explicitReceiver.name, indexes, site.atRange)?.nodeId ===
      owner.nodeId
  ) {
    const selected = methodOnClassSide(owner, name, indexes, 'static');
    if (selected?.kind === 'resolved' && checksMethodSignature(selected.definition))
      return resolveTsOverloadSet([selected.definition], site, indexes);
  }
  // A lone interface or ambient declaration has no implementation
  // to check later. Generic methods are checked at instantiation.
  if (
    methods.length === 1 &&
    (methods[0].isOverloadSignature
      ? checksMethodSignature(methods[0])
      : site.spreadArguments ||
        typedRestMethod(methods[0]) ||
        (checksMethodSignature(methods[0]) &&
          omittedVoidParameters(methods[0], site.arity, indexes)))
  )
    return resolveTsOverloadSet([...methods], site, indexes);
  if (methods.length < 2) return undefined;
  const signatures = methods.filter((def) => def.isOverloadSignature);
  // Static and instance overload families can share an owner and a spelling.
  if (!signatures.length || methods.length - signatures.length > 1) return undefined;
  return resolveMethodOverloads(signatures, site, indexes);
}

function resolveMethodOverloads(
  signatures: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  // The caller's explicit type arguments can exclude non-generic methods
  // even when their value parameters would otherwise match.
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (
    file &&
    projectionDeclarations(indexes)?.get(file)?.explicitCallTypes?.[callRangeKey(site.atRange)]
  )
    return resolveTsOverloadSet(signatures, site, indexes);
  const empty = site.arity === 0;
  const generic = signatures.length === 1 && signatures[0].typeParameters?.length;
  const selected = generic ? undefined : selectProjectOverload(signatures, site, indexes);
  if (selected === 'project-dependent')
    return { kind: 'unknown', candidateIds: signatures.map((sig) => sig.nodeId) };
  if (selected) return { kind: 'resolved', definition: selected };
  if (selected === null)
    return { kind: 'inapplicable', candidateIds: signatures.map((sig) => sig.nodeId) };
  return empty ||
    signatures.length === 1 ||
    hasSpreadArguments(site) ||
    unresolvedConstructorOverload(signatures, site, indexes)
    ? { kind: 'unknown', candidateIds: signatures.map((sig) => sig.nodeId) }
    : undefined;
}

// A literal union satisfies a scalar constraint when every arm does.
// Mixed scalars exclude each individual scalar overload. Opaque bounds
// cannot establish that an unconstrained fallback is the only choice.
function overloadTypeBound(bound?: string): string {
  if (!bound) return '';
  if (primitiveTypes.has(bound) || bound === 'unknown' || bound === 'any' || bound === 'object')
    return bound;
  let scalar: string | undefined;
  let mixed = false;
  for (const part of primitiveAlternatives(bound)) {
    const type = primitiveArgumentSpelling(part);
    if (!type) return '';
    scalar ??= type;
    if (type !== scalar) mixed = true;
  }
  return mixed ? bound : (scalar ?? '');
}

/** Follow constraints where they were declared. A closer lexical
 * declaration shadows an outer type parameter, including its bound. */
function scalarTypeArgument(name: string, site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  if (name.includes('|')) return site.arity === 0 ? overloadTypeBound(name) : '';
  const local = constrainedParameterAt(name, site.inScope, indexes);
  const bound = local?.parameter?.bound;
  if (local?.parameter) {
    const scalar = overloadTypeBound(bound);
    if (scalar || !bound || !isNamedType(bound)) return scalar === 'any' ? '' : scalar;
  }
  const context = {
    scope: local?.scope.id ?? site.inScope,
    position: local?.scope.range ?? site.atRange,
    indexes,
  };
  const owner =
    local && 'local' in local ? local.local : contractDeclaration(bound ?? name, context, true);
  if (!owner) return '';
  const alias = primitiveResultAlias(owner, context, site.arity === 0);
  if (local?.parameter && alias === 'any') return '';
  return overloadTypeBound(alias);
}

function resultScalar(
  name: string,
  scope: ScopeId | undefined,
  position: SourcePosition | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (!name || primitiveTypes.has(name) || isLiteralParameter(name) || name.includes('|'))
    return name;
  if (isAnyOrNever(name) || name === 'unknown') return name;
  if (!scope || typeParameterAt(scope, name, indexes)) return;
  const context = { scope, position, indexes };
  const owner = contractDeclaration(name, context, true);
  return owner && primitiveResultAlias(owner, context, true);
}

type AppliedTypeArgument = (
  declaration: ScopeId,
  parameter: string,
) => { origin: TypeRef; argument: string } | null | undefined;

// Resolve the bound where it was written. For V extends K the bound is
// the caller's actual K, which may be narrower than K's own constraint.
function resultBound(
  method: SymbolDefinition,
  bound: string,
  types: readonly string[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  applied: AppliedTypeArgument,
) {
  if (primitiveTypes.has(bound)) return bound;
  const slot = method.typeParameters?.findIndex((p) => p.name === bound) ?? -1;
  if (slot >= 0) return resultScalar(types[slot], site.inScope, site.atRange, indexes);
  const scope = signatureScope(method, indexes)?.id;
  const parameter = scope && typeParameterAt(scope, bound, indexes);
  if (parameter?.scope.kind !== 'Class')
    return resultScalar(bound, scope, method.declarationRange, indexes);
  const selected = applied(parameter.scope.id, bound);
  if (!selected) return null;
  const { origin, argument } = selected;
  if (typeParameterAt(origin.declaredAtScope, argument, indexes)) return selected;
  return resultScalar(argument, origin.declaredAtScope, origin.lookupPosition, indexes) ?? null;
}

// For two open arguments, equality of their scalar bounds does not imply
// assignability. Follow the actual parameter's own constraints to the required one.
function relatedParameter(
  actual: string,
  required: string,
  scope: ScopeId,
  indexes: ScopeResolutionIndexes,
  requiredScope = scope,
) {
  if (!required) return false;
  const target = typeParameterAt(requiredScope, required, indexes);
  if (!target) return false;
  for (let i = 0; i < INTERSECTION_LIMIT; i++) {
    const current = typeParameterAt(scope, actual, indexes);
    if (!current) return false;
    if (current.scope.id === target.scope.id && actual === required) return true;
    if (!current.parameter.bound) return false;
    scope = current.scope.id;
    actual = current.parameter.bound;
  }
  return false;
}

/** A rest signature has no fixed maximum. Require the declaration's
 * argument check before publishing its generic result at either use. */
export function acceptsGenericMethodCall(
  method: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (method.parameterCount !== undefined) {
    return (
      typescriptArityCompatibility(method, site) === 'compatible' &&
      selectProjectOverload([method], site, indexes) !== null
    );
  }
  if (!hasTypedRestSignature(method)) return false;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file) return false;
  const types =
    projectionDeclarations(indexes)?.get(file)?.explicitCallTypes?.[callRangeKey(site.atRange)];
  if (types === true) return false;
  return selectProjectOverload([method], site, indexes, undefined, types) === method;
}

/** Check constraints separately from substitution, which needs the
 * original nominal arguments to recover the exact result declaration. */
export function acceptsMethodResultTypes(
  method: SymbolDefinition,
  types: true | readonly string[] | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  applied: AppliedTypeArgument,
) {
  if (!types || types === true || !method.typeParameters?.some((p) => p.bound))
    return acceptsConstructionTypes(method.typeParameters, types);
  const parameters = method.typeParameters;
  if (parameters.length > INTERSECTION_LIMIT) return false;
  const bounds = parameters.map(
    ({ bound }) => bound && resultBound(method, bound, types, site, indexes, applied),
  );
  if (bounds.every((bound) => bound === undefined))
    return acceptsConstructionTypes(parameters, types);
  const checked = overloadEvidence(site, indexes);
  if (!checked || checked === true || checked.length !== types.length) return false;
  const strict = checked.some(isNullish) ? callStrictNullChecks(site, indexes) : true;
  if (!acceptsConstructionTypes(parameters, checked, strict !== false)) return false;
  // Preserve literal identities for dependent and union constraints.
  const valid = types.every((type, i) => {
    const { bound } = parameters[i];
    if (!bound) return true;
    const required = bounds[i];
    if (!required) {
      const slot = parameters.findIndex((p) => p.name === bound);
      return slot < 0
        ? acceptsClassConstraint(method, bound, i, site, indexes, types) === true
        : relatedParameter(type, types[slot], site.inScope, indexes);
    }
    const actual =
      typeof required === 'string' && primitiveTypes.has(required) && checked[i]
        ? checked[i]
        : resultScalar(type, site.inScope, site.atRange, indexes);
    // never satisfies every constraint. Even any cannot satisfy never.
    if (isAnyOrNever(actual)) return actual === 'never' || required !== 'never';
    if (typeof required === 'object')
      return relatedParameter(
        type,
        required.argument,
        site.inScope,
        indexes,
        required.origin.declaredAtScope,
      );
    if (required === 'any' || required === 'unknown') return true;
    return (
      !!actual &&
      !!primitiveUnionAccepts(
        required,
        actual,
        undefined,
        strict === false && isNullish(actual),
        false,
      )
    );
  });
  return (
    valid &&
    (!site.arity || selectProjectOverload([method], site, indexes, undefined, types) === method)
  );
}

/** Use the consumer's scope for type aliases and bounds, never the publisher's. */
function overloadEvidence(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const facts = file && projectionDeclarations(indexes)?.get(file);
  if (!facts) return;
  const key = callRangeKey(site.atRange);
  // Namespace consumers can call a typed function without a local overload pass.
  const evidence = facts.callArguments?.[key];
  if (evidence) evidenceByCall.set(site, evidence);
  const supplied = facts.explicitCallTypes?.[key];
  if (!supplied || supplied === true) return supplied;
  return supplied.map((name) => {
    if (!name || primitiveTypes.has(name)) return name;
    if (isLiteralParameter(name)) return primitiveArgumentSpelling(name);
    if (isAnyOrNever(name)) return site.arity === 0 ? name : '';
    return scalarTypeArgument(name, site, indexes);
  });
}

// A class constraint belongs to the signature, but the explicit type
// argument is written in the consumer and may be an imported alias.
function acceptsClassConstraint(
  signature: SymbolDefinition,
  bound: string,
  slot: number,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  resultTypes?: readonly string[],
) {
  // Only the result pass checks nominal values separately in caller scope.
  if ((!resultTypes && site.arity !== 0) || isTypeKeyword(bound)) return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const types =
    resultTypes ??
    (file &&
      projectionDeclarations(indexes)?.get(file)?.explicitCallTypes?.[callRangeKey(site.atRange)]);
  if (!types || types === true || !types[slot]) return;
  const declared = signatureScope(signature, indexes);
  if (!declared) return;
  const parameter = appliedParameterClass(declared.id, bound, site, indexes);
  const required =
    parameter === undefined
      ? contractDeclaration(bound, {
          scope: declared.id,
          position: signature.declarationRange,
          indexes,
        })
      : parameter;
  if (required?.type !== 'Class' || required.typeParameters?.length) return;
  if (isTypeKeyword(types[slot])) return isAnyOrNever(types[slot]) || undefined;
  const supplied = typeParameterAt(site.inScope, types[slot], indexes)
    ? instanceDeclaration(site.inScope, types[slot], indexes, site.atRange)
    : contractDeclaration(types[slot], { scope: site.inScope, position: site.atRange, indexes });
  if (supplied?.type !== 'Class' || supplied.typeParameters?.length) return;
  if (matchesDeclaredClass(supplied, required, indexes)) return true;
  return classArgumentMatch(required, supplied, indexes, 'instance');
}

function acceptsOverloadBounds(
  signature: SymbolDefinition,
  types: true | readonly string[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const parameters = signature.typeParameters;
  if (!parameters) return true;
  for (let i = 0; i < parameters.length; i++) {
    const bound = parameters[i].bound;
    if (!bound || (types !== true && i >= types.length)) continue;
    if (types === true) return;
    if (primitiveTypes.has(bound)) {
      if (!types[i]) return;
      continue;
    }
    const match = acceptsClassConstraint(signature, bound, i, site, indexes);
    if (match !== true) return match;
  }
  return true;
}

function applicableSignatures(
  signatures: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const types = overloadEvidence(site, indexes);
  if (!types) return signatures;
  const strict =
    types !== true && types.some(isNullish) ? callStrictNullChecks(site, indexes) : true;
  const accepts = (sig: SymbolDefinition, strictNullChecks: boolean) =>
    acceptsConstructionTypes(sig.typeParameters, types, strictNullChecks);
  // A shared source must not select a different overload in another project.
  if (strict === 'mixed' && signatures.some((sig) => !accepts(sig, true) && accepts(sig, false)))
    return;
  const viable: SymbolDefinition[] = [];
  for (const sig of signatures) {
    if (!accepts(sig, strict !== false)) continue;
    const supported = acceptsOverloadBounds(sig, types, site, indexes);
    // A disproved signature can be discarded. An opaque one can still win.
    if (supported === undefined) return;
    if (supported) viable.push(sig);
  }
  return viable;
}

/** A const copy may have been captured before the selected initializer
 * replaced the provisional result. Follow the copy at its declaration,
 * never through a same-name binding at the later use. */
function copiedMethodResult(
  binding: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const at = binding.bindingRange;
  const name = site.explicitReceiver?.name;
  if (!at || binding.source !== 'assignment-inferred' || binding.lookupPurpose !== 'value' || !name)
    return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file) return;
  const aliases = projectionDeclarations(indexes)?.get(file)?.valueAliases;
  if (!aliases?.[sourceRangeKey(at)]) return;
  const claim = lookupNameClaim(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (!claim.scope || claim.typeBinding?.bindingRange !== at) return;
  const origin = immutableAliasTarget(claim.scope.id, at, indexes, file, aliases);
  if (origin && !('qualified' in origin) && origin.typeBinding?.source === 'assignment-inferred')
    return origin.typeBinding;
}

/** Anonymous contracts have no class owner. Their literal scope contains
 * the actual signature declarations, including overloads in source order. */
export const resolveTsInlineMethod: NonNullable<ScopeResolver['resolveDeclaredReceiverMember']> = (
  binding,
  memberName,
  site,
  indexes,
) => {
  if (site.kind !== 'call' || site.name !== memberName) return;
  const source = copiedMethodResult(binding, site, indexes) ?? binding;
  const literal = annotatedObjectScope(source, indexes, memberName);
  if (literal === null) return { kind: 'unknown', candidateIds: [] };
  const members = literal?.bindings.get(memberName);
  if (!members?.length) return;
  if (source.source === 'self') {
    const method = soleBindingDefinition(
      members.filter(({ def }) => def.type === 'Method' || def.type === 'Function'),
    );
    return method && resolveTsOverloadSet([method], site, indexes);
  }
  if (!members.every(({ def }) => def.type === 'Method' && def.isOverloadSignature)) return;
  return resolveTsOverloadSet(
    members.map(({ def }) => def),
    site,
    indexes,
  );
};

// A constructor's spelling cannot displace a possibly applicable generic overload.
function unresolvedConstructorOverload(
  signatures: readonly SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  return (
    signatures.length > 1 &&
    site.argumentDetails?.some(
      (arg, i) => arg?.lookup?.kind === 'call' && site.argumentTypes?.[i],
    ) &&
    signatures.some(
      (sig) =>
        sig.typeParameters?.length ||
        sig.parameterTypes?.some((name) => classParameterResult(sig, indexes, name)),
    )
  );
}

export function resolveTsOverloadSet(
  signatures: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  declarations?: ReadonlyMap<string, number>,
): ReceiverMemberResolution {
  const viable = applicableSignatures(signatures, site, indexes);
  if (!viable?.length)
    return {
      kind: viable ? 'inapplicable' : 'unknown',
      candidateIds: signatures.map((sig) => sig.nodeId),
    };
  signatures = viable;
  const selected = selectProjectOverload(signatures, site, indexes, declarations);
  if (
    selected === 'project-dependent' ||
    (selected === undefined && unresolvedConstructorOverload(signatures, site, indexes))
  )
    return { kind: 'unknown', candidateIds: signatures.map((sig) => sig.nodeId) };
  if (selected) return { kind: 'resolved', definition: selected };
  const spread = hasSpreadArguments(site);
  let candidates: readonly SymbolDefinition[] = [];
  if (selected !== null) {
    if (spread) {
      const fixedCount = evidenceByCall.get(site)!.filter((arg) => !isSpreadArgument(arg)).length;
      candidates = signatures.filter(
        (sig) => sig.parameterCount === undefined || fixedCount <= sig.parameterCount,
      );
    } else candidates = narrowOverloadCandidates(signatures, site.arity, site.argumentTypes);
  }
  if (!spread && candidates.length === 1) return { kind: 'resolved', definition: candidates[0] };
  return {
    kind: candidates.length ? 'unknown' : 'inapplicable',
    candidateIds: (candidates.length ? candidates : signatures).map((sig) => sig.nodeId),
  };
}

/** Null means every signature was disproved; undefined means no unique selection is known. */
export function selectTsPrimitiveOverload(
  signatures: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  declarations?: ReadonlyMap<string, number>,
): SymbolDefinition | null | undefined {
  const selected = selectProjectOverload(signatures, site, indexes, declarations);
  return selected === 'project-dependent' ? undefined : selected;
}

function applyArgumentEvidence(
  types: string[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const evidence = evidenceByCall.get(site);
  if (!evidence) return;
  let updated: (ArgumentEvidence | null)[] | undefined;
  for (const [index, arg] of evidence.entries()) {
    if (!arg) continue;
    if (typeof arg === 'string') {
      if (!types[index]) types[index] = primitiveArgumentSpelling(arg);
    } else if ('binding' in arg) {
      // A spelling alone is not an overload discriminator. An unresolved
      // operand must not exclude a more specific candidate.
      updated ??= evidence.slice();
      const value = constantArgument(arg, site, indexes);
      updated[index] = applyBindingType(types, index, value, arg);
    }
  }
  return updated ?? evidence;
}

function applyBindingType(
  types: string[],
  index: number,
  value: string | undefined,
  arg: ArgumentEvidence,
) {
  if (!value) return null;
  const literal = literalValue(value);
  types[index] = literal === undefined ? value : typeof literal;
  if (literal !== undefined) return value;
  return primitiveTypes.has(value) ? null : arg;
}

function primitiveArgumentSpelling(value: string) {
  if (primitiveTypes.has(value)) return value;
  const literal = literalValue(value);
  return literal === undefined ? '' : typeof literal;
}

type BindingArgument = Extract<ArgumentEvidence, { binding: string }>;

function bindingSpelling(
  arg: BindingArgument,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (arg.widened) return arg.widened;
  const binding = spreadBinding(arg.binding, site, indexes);
  if (!binding)
    return (
      arg.union ?? (arg.binding === 'undefined' ? undefinedArgumentType(site, indexes) : undefined)
    );
  const spelling = binding.declaredSpelling ?? binding.rawName;
  if (
    spelling.endsWith('?') &&
    spelling === binding.rawName + '?' &&
    primitiveArgumentSpelling(binding.rawName)
  ) {
    const parts = [binding.rawName, 'undefined'];
    if (
      disputedIndexReads.has(binding) &&
      visibleAlternatives(parts, arg, site, indexes)?.includes('undefined')
    )
      return;
    return parts;
  }
  const scope = binding.declaredAtScope;
  const position = binding.bindingRange ?? site.atRange;
  function resolveName(name: string) {
    if (primitiveArgumentSpelling(name) || name === 'unknown' || isAnyOrNever(name)) return name;
    if (!isNamedType(name)) return;
    const local = typeParameterAt(scope, name, indexes);
    if (local) return local.parameter.bound ?? 'unknown';
    const alias = primitiveResultAlias(name, { scope, position, indexes }, true);
    if (!alias?.includes('|') || arg.union) return alias;
  }
  if (arg.union?.length === 1) return resolveName(arg.union[0]);
  if (arg.union) return arg.union.map((part) => resolveName(part) ?? '');
  return resolveName(spelling);
}

function unionArgument(parts: readonly string[], assigned: string) {
  const type = primitiveArgumentSpelling(assigned);
  if (!parts.every(primitiveArgumentSpelling)) return;
  if (!type) {
    if (
      assigned.includes('|') &&
      primitiveAlternatives(assigned).every((item) => parts.includes(item))
    )
      return assigned;
    return;
  }
  if (parts.includes(type)) return type === 'boolean' ? assigned : type;
  const literal = literalValue(assigned);
  if (literal !== undefined && parts.some((part) => literalValue(part) === literal))
    return assigned;
}

function includesArgumentType(value: string | readonly string[] | undefined, type: string) {
  return typeof value === 'string' ? value === type : value?.includes(type);
}

function constantArgument(
  arg: BindingArgument,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  // With loose null checks even a nonempty literal may be null. A false
  // branch retains every alternative, including both boolean literals.
  if (arg.truth === false && callStrictNullChecks(site, indexes) !== true)
    arg = { ...arg, truth: undefined };
  const value = bindingSpelling(arg, site, indexes);
  if (includesArgumentType(value, 'any'))
    return arg.narrowed && primitiveTypes.has(arg.narrowed) ? arg.narrowed : 'any';
  if (value === undefined || includesArgumentType(value, 'unknown')) {
    const original = value ? 'unknown' : undefined;
    return arg.looseEquality ? original : (arg.narrowed ?? original);
  }
  if (
    typeof value === 'string' &&
    !value.includes('|') &&
    !arg.optional &&
    !arg.narrowed &&
    !arg.branch
  )
    return singleArgument(value, arg);
  const parts = typeof value === 'string' ? primitiveAlternatives(value) : value;
  const visible = visibleAlternatives(parts, arg, site, indexes);
  const choices = narrowByTruth(visible, arg.truth);
  if (choices) return assignedChoice(parts, choices, arg, site, indexes);
}

function assignedChoice(
  parts: readonly string[],
  choices: readonly string[],
  arg: BindingArgument,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  if (arg.truth !== undefined && !arg.branch && callStrictNullChecks(site, indexes) === true) {
    // An impossible guard gives a typed argument the bottom type.
    // A broad string or number is not necessarily truthy after widening.
    if (!choices.length) return 'never';
    const assigned = arg.assigned && unionArgument(parts, arg.assigned);
    if (assigned && rejectsTruth(assigned, arg.truth)) return 'never';
  }
  if (!choices.length) return;
  const retained = primitiveChoice(choices, arg);
  if (!arg.branch) return retained;
  return mergedArgument(retained, unionArgument(parts, arg.branch));
}

function rejectsTruth(value: string, truth: boolean) {
  if (isNullish(value)) return truth;
  const literal = literalValue(value);
  return literal !== undefined && Boolean(literal) !== truth;
}

function mergedArgument(prior: string | undefined, assigned: string | undefined) {
  if (!prior || !assigned) return;
  if (prior === assigned) return prior;
  const literal = literalValue(prior);
  if (literal !== undefined && literal === literalValue(assigned)) return prior;
  const parts = new Set(primitiveAlternatives(prior));
  for (const item of primitiveAlternatives(assigned)) parts.add(item);
  const choice = [...parts];
  if (choice.every(primitiveArgumentSpelling)) return choice.join('|');
}

function singleArgument(value: string, arg: BindingArgument) {
  if (value === 'boolean') {
    if (arg.truth !== undefined) return String(arg.truth);
    if (arg.assigned === 'true' || arg.assigned === 'false') return arg.assigned;
    if (arg.exclude === 'true' || arg.exclude === 'false') return String(arg.exclude === 'false');
  }
  if (value === 'never' || primitiveArgumentSpelling(value)) return value;
}

function excludeAlternative(part: string, excluded: string) {
  if (part === excluded || (excluded === 'nullish' && isNullish(part))) return true;
  const value = literalValue(part);
  return value !== undefined && (typeof value === excluded || value === literalValue(excluded));
}

function visibleAlternatives(
  parts: readonly string[],
  arg: BindingArgument,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const all = arg.optional ? [...parts, 'undefined'] : parts;
  const remaining = arg.exclude
    ? all.filter((type) => !excludeAlternative(type, arg.exclude))
    : all;
  if (!remaining.some(isNullish)) return remaining;
  if (arg.truth || arg.narrowed)
    return remaining.filter((type) => !isNullish(type) || arg.narrowed === type);
  const strict = callStrictNullChecks(site, indexes);
  if (strict === 'mixed') return;
  if (!strict) return remaining.filter((type) => !isNullish(type));
  if (!arg.equalsNullish) return remaining;
  return remaining.filter(
    (type) => type === arg.equalsNullish || (arg.equalsNullish === 'nullish' && isNullish(type)),
  );
}

function narrowByTruth(parts: readonly string[] | undefined, truth: boolean | undefined) {
  if (!parts || truth === undefined) return parts;
  return parts.filter((part) => {
    const literal = literalValue(part);
    return literal === undefined || Boolean(literal) === truth;
  });
}

function primitiveChoice(parts: readonly string[], arg: BindingArgument) {
  if (arg.narrowed && literalValue(arg.narrowed) !== undefined) return arg.narrowed;
  if (parts.length === 1) return singleArgument(parts[0], arg);
  if (parts.includes('unknown')) return arg.narrowed ?? 'unknown';
  if (arg.assigned) return unionArgument(parts, arg.assigned);
  const types = new Set<string>();
  for (const part of parts) {
    const type = primitiveArgumentSpelling(part);
    if (!type) return;
    if (!arg.narrowed || type === arg.narrowed) types.add(singleArgument(part, arg) ?? part);
  }
  if (types.size) return [...types].join('|');
}

function singleBindingEvidence(facts: readonly Argument[] | undefined, site: ReferenceSite) {
  if (facts?.length !== 1 || facts[0].source.expressionKind !== 'binding') return;
  const { parameterIndex } = facts[0];
  const arg = evidenceByCall.get(site)?.[parameterIndex];
  if (arg && typeof arg === 'object' && 'binding' in arg) return parameterIndex;
}

function bindMethodArguments(
  types: string[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const families = methodOverloads.get(indexes.scopeTree);
  const inputs = families?.argumentSources?.get(site);
  if (!inputs || !families?.methodArgument) return;
  for (const [slot, producer] of inputs) {
    const type = families.methodArgument(producer, indexes);
    if (type) types[slot] = type;
  }
}

function boundCallArguments(
  site: ReferenceSite,
  argumentTypes: readonly string[],
  indexes: ScopeResolutionIndexes,
): CallArguments {
  const types = [...argumentTypes];
  if (types.length) bindMethodArguments(types, site, indexes);
  const facts = argumentsByCall.get(site);
  // An explicit binding value supersedes the simple primitive fallback below.
  // Check it first for a single binding, whose slot is empty by construction.
  const slot = singleBindingEvidence(facts, site);
  let evidence: CallArguments['evidence'];
  if (slot !== undefined) {
    evidence = applyArgumentEvidence(types, site, indexes);
    if (types[slot]) return { types, evidence };
  }
  let enumArguments: Map<number, EnumArgument> | undefined;
  for (const { source, parameterIndex } of facts ?? []) {
    if (source.expressionKind === 'bound-member') {
      const value =
        source.qualifiedName &&
        enumArgument(source.qualifiedName, source.inScope, indexes, source.atRange);
      if (value) {
        enumArguments ??= new Map();
        enumArguments.set(parameterIndex, value);
      }
      continue;
    }
    const binding = findReceiverTypeBinding(source.inScope, source.name, indexes, {
      purpose: 'value',
      position: source.atRange,
    });
    const type = binding?.declaredSpelling ?? binding?.rawName;
    if (type && primitiveTypes.has(type)) types[parameterIndex] = type;
  }
  return {
    types,
    evidence: evidence ?? applyArgumentEvidence(types, site, indexes),
    enumArguments,
  };
}

function spreadBinding(name: string, site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  return findReceiverTypeBinding(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
}

function spreadSequence(name: string, site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const binding = spreadBinding(name, site, indexes);
  if (!binding) return;
  const context = {
    scope: binding.declaredAtScope,
    position: binding.bindingRange ?? site.atRange,
    indexes,
  };
  return { context, items: restSequence(binding.declaredSpelling ?? binding.rawName, context) };
}

function spreadTuple(name: string, site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const items = spreadSequence(name, site, indexes)?.items;
  if (typeof items !== 'string') return fixedTupleSlots(items);
}

/** Arity needs only the tuple lengths, even when argument types are unavailable. */
export function expandedSpreadArity(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  evidence?: readonly (ArgumentEvidence | null)[],
): number | undefined {
  if (!evidence?.some(isSpreadArgument)) return;
  let arity = 0;
  for (const arg of evidence) {
    if (!isSpreadArgument(arg)) {
      arity++;
      continue;
    }
    const length = arg.spread ? spreadTuple(arg.spread, site, indexes)?.length : arg.tupleLength;
    if (length === undefined) return;
    arity += length;
  }
  return arity;
}

function appendTuple(
  arg: Extract<ArgumentEvidence, { spread: unknown }>,
  types: string[],
  evidence: (ArgumentEvidence | null)[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): boolean {
  const source = arg.spread ? spreadSequence(arg.spread, site, indexes) : undefined;
  const items = arg.spread ? source?.items : (arg.elementType ?? arg.types);
  if (!items) return false;
  // Mark only the open element. A tuple's fixed positions before and
  // after it still provide evidence for required parameters.
  const appendOpen = (element: string) => {
    if (!primitiveAlternatives(element).every(comparablePrimitive)) return false;
    types.push(element);
    evidence.push(arg);
    return true;
  };
  function appendBinding(name: string, item: string) {
    // An optional tuple member contributes a positional argument. Let
    // the existing binding checks apply the project's nullability mode.
    const optional = item.endsWith('?');
    const binding = {
      binding: name,
      widened: optional ? item.slice(0, -1) : item,
      optional,
    };
    const value = constantArgument(binding, site, indexes);
    if (!value) return false;
    evidence.push(applyBindingType(types, types.length, value, binding));
    return true;
  }
  if (typeof items === 'string') return appendOpen(items);
  for (const [i, item] of items.entries()) {
    if (source && item.startsWith('...')) {
      const element = restSequence(item.slice(3), source.context);
      if (typeof element !== 'string' || !appendOpen(element)) return false;
    } else if (primitiveTypes.has(item)) {
      types.push(item);
      evidence.push(arg.literals?.[i] ?? null);
    } else if (!arg.spread || !appendBinding(arg.spread, item)) {
      return false;
    }
  }
  return true;
}

function expandSpreadArguments(
  call: CallArguments,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): CallArguments | undefined {
  if (!call.evidence?.some(isSpreadArgument)) return call;
  const types: string[] = [];
  const evidence: (ArgumentEvidence | null)[] = [];
  const enumArguments = call.enumArguments && new Map<number, EnumArgument>();
  for (const [index, arg] of call.evidence.entries()) {
    if (!isSpreadArgument(arg)) {
      const value = call.enumArguments?.get(index);
      if (value) enumArguments?.set(types.length, value);
      types.push(call.types[index]);
      evidence.push(arg);
      continue;
    }
    if (!appendTuple(arg, types, evidence, site, indexes)) return undefined;
  }
  const first = evidence.findIndex(isSpreadArgument);
  return { types, evidence, enumArguments, openSpread: first < 0 ? undefined : first };
}

// The identifier in `{ value: undefined }` can be a typed local binding.
function undefinedArgumentType(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const claim = lookupNameClaim(site.inScope, 'undefined', indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  return claim.status === 'absent' && !claim.typeBinding
    ? 'undefined'
    : (claim.typeBinding?.declaredSpelling ?? claim.typeBinding?.rawName);
}

function fieldUndefinedLookup(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  let shadowType: string | undefined;
  let checked = false;
  return () => {
    if (!checked) {
      shadowType = undefinedArgumentType(site, indexes);
      checked = true;
    }
    return shadowType;
  };
}

function selectSignature(signatures: SymbolDefinition[], check: OverloadCheck) {
  let firstAssignable: SymbolDefinition | undefined;
  for (const signature of signatures) {
    const applicable = acceptsPrimitiveArguments(signature, check);
    if (applicable === undefined) return undefined;
    if (applicable === true) return signature;
    if (applicable === 'assignable') firstAssignable ??= signature;
  }
  return firstAssignable ?? null;
}

function hasNullishArgument(call: CallArguments) {
  return call.types.some((type, i) => {
    if (isNullish(type)) return true;
    const arg = call.evidence?.[i];
    return (
      typeof arg === 'object' &&
      arg !== null &&
      'fields' in arg &&
      arg.fields.some(([, fieldType]) => isNullish(fieldType))
    );
  });
}

function guardedInvocation(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
) {
  const guard = invocationGuardFor(site, indexes, file);
  if (guard === true || guard === 'broken') return true;
  if (guard === 'unavailable') return false;
  const missing = nullableMethod(def, indexes);
  return !missing || guard === missing;
}

// The assigned value supplies the target. The field still supplies the
// public call signature, including for calls emitted by callable flow.
function rejectsAssignedInvocation(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
) {
  if (invocationGuardFor(site, indexes, file) === 'unavailable') return true;
  const field = methodForReceiver(site, indexes, argumentReceiverOwner(site, indexes));
  return (
    !!field &&
    rejectsSignatureArguments(field, site, indexes, file, hasExplicitCallTypes(site, indexes, file))
  );
}

function assignedInvocation(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const write = replacedField(site, indexes);
  if (!write) return;
  const target = replacementTarget(site, write, indexes);
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!target || !file) return;
  if (rejectsAssignedInvocation(site, indexes, file))
    return { kind: 'inapplicable', candidateIds: [] };
  return { kind: 'resolved', definition: target };
}

function replacementTarget(site: ReferenceSite, write: Range, indexes: ScopeResolutionIndexes) {
  const source = methodOverloads.get(indexes.scopeTree)?.assignedSources?.get(write);
  if (!source) return;
  const { destination } = source;
  const targetName = source.kind === 'seed' ? source.targetName : source.source.name;
  const targetQualifiedName =
    source.kind === 'seed' ? source.targetQualifiedName : source.source.qualifiedName;
  const targetRange = source.kind === 'seed' ? source.targetRange : source.source.atRange;
  if (!targetQualifiedName) {
    const local = findAllCallableBindingsInScope(destination.inScope, targetName, indexes, {
      purpose: 'value',
      callee: true,
      position: targetRange,
    });
    if (local.length === 1 && local[0].type === 'Function') return local[0];
    return;
  }
  const [receiver, key, more] = targetQualifiedName.split('.');
  if (!receiver || more || key !== targetName) return;
  const ref = {
    ...site,
    inScope: destination.inScope,
    atRange: targetRange,
    name: targetName,
    explicitReceiver: { name: receiver },
  };
  if (replacedField(ref, indexes)) return;
  return methodForReceiver(ref, indexes, argumentReceiverOwner(ref, indexes));
}

function replacedField(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const receiver = site.explicitReceiver?.name;
  if (!receiver || site.receiverChain) return;
  const scope = indexes.scopeTree.getScope(site.inScope);
  if (scope?.kind !== 'Block' && !scope?.lookupPolicy?.callableWrites) return;
  return assignedMember(site.inScope, receiver + '.' + site.name, indexes, site.atRange);
}

/** A declared method is no longer the executable value after a field write. */
export function rejectsReplacedMember(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const write = replacedField(site, indexes);
  return !!write && replacementTarget(site, write, indexes)?.nodeId !== def.nodeId;
}

function rejectsAccess(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
) {
  if (!def.ownerId || !/\.[cm]?tsx?$/i.test(file)) return false;
  if (rejectsReplacedMember(def, site, indexes)) return true;
  if (!guardedInvocation(def, site, indexes, file) && callStrictNullChecks(site, indexes) !== false)
    return true;
  const access = methodAccess(def, indexes);
  if (!access) return false;
  const receiver =
    access === 'protected' && site.explicitReceiver?.name !== 'super'
      ? argumentReceiverOwner(site, indexes)?.nodeId
      : undefined;
  return !accessibleFrom(def.ownerId, access, site, indexes, receiver);
}

// A trailing parameter that admits void may be omitted. A required
// undefined parameter still occupies a slot, as does a leading default.
function omittedVoidParameters(
  def: SymbolDefinition,
  count: number,
  indexes: ScopeResolutionIndexes,
) {
  const min = def.requiredParameterCount;
  const types = def.declaredParameterTypes ?? def.parameterTypes;
  if (min === undefined || count < 0 || count >= min || !types || !def.declarationRange)
    return false;
  const scope = makeScopeId({
    filePath: def.filePath,
    range: def.declarationRange,
    kind: 'Function',
  });
  const context = { scope, position: def.declarationRange, indexes };
  for (let i = count; i < min; i++) {
    const type = types[i];
    if (!type || !admitsVoid(type, context)) return false;
  }
  return true;
}

function rejectsArgumentCount(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  count = site.arity,
) {
  const call = count === site.arity ? site : { ...site, arity: count };
  // The registry deliberately leaves an alias before a rest unresolved.
  // Prove every omitted position at the declaration before trimming the prefix.
  const short =
    count >= 0 && def.requiredParameterCount !== undefined && count < def.requiredParameterCount;
  return (
    (short || typescriptArityCompatibility(def, call) === 'incompatible') &&
    !omittedVoidParameters(def, count, indexes)
  );
}

// Imported functions can bypass lexical overload selection. A missing result
// annotation has no bearing on a typed declaration's minimum argument count.
function rejectsUntypedFunctionArity(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
  explicit: boolean,
) {
  if (
    def.type !== 'Function' ||
    def.isOverloadSignature ||
    !/\.[cm]?tsx?$/iu.test(def.filePath) ||
    !/\.[cm]?tsx?$/iu.test(file)
  )
    return false;
  if (explicit && applicableSignatures([def], site, indexes)?.length === 0) return true;
  if (!site.spreadArguments && typescriptArityCompatibility(def, site) !== 'incompatible')
    return !!site.arity && selectProjectOverload([def], site, indexes) === null;
  const evidence =
    projectionDeclarations(indexes)?.get(file)?.callArguments?.[callRangeKey(site.atRange)];
  // Preserve a directly named tag that ignores its implicit template object.
  // Written formals and ordinary array arguments retain their arity checks.
  const first = evidence?.[0];
  if (def.parameterCount === 0 && first && typeof first === 'object' && 'templateObject' in first)
    return false;
  const arity = site.spreadArguments ? expandedSpreadArity(site, indexes, evidence) : site.arity;
  if (arity === undefined) return false;
  if (rejectsArgumentCount(def, site, indexes, arity)) return true;
  return arity > 0 && selectProjectOverload([def], site, indexes) === null;
}

function hasCallableResult(def: SymbolDefinition, indexes: ScopeResolutionIndexes) {
  if (def.isOverloadSignature) return false;
  // Inferring the result of a JS function does not make its arguments required.
  if (def.type === 'Function' && def.untypedReturnKind === 'unknown' && !isTypedSource(def))
    return false;
  return (
    !!def.returnType ||
    (def.untypedReturnKind === 'unknown' && importedConstructionResults(indexes)?.has(def.nodeId))
  );
}

function checksMethodSignature(def: SymbolDefinition) {
  // A getter's declared property type describes the value being invoked.
  // Its own parameter count is always zero.
  if (def.declaredType) return false;
  // A method's own type parameters are checked when its result is
  // instantiated. A generic enclosing class still has ordinary methods.
  return (
    def.type === 'Method' &&
    (!def.typeParameters?.length ||
      def.untypedReturnKind === 'unknown' ||
      mentionsSelf(def.returnType)) &&
    isTypedSource(def)
  );
}

function hasExplicitCallTypes(site: ReferenceSite, indexes: ScopeResolutionIndexes, file: string) {
  return !!projectionDeclarations(indexes)?.get(file)?.explicitCallTypes?.[
    callRangeKey(site.atRange)
  ];
}

function typedRestMethod(def: SymbolDefinition) {
  return !def.isOverloadSignature && hasTypedRestSignature(def);
}

export function hasTypedRestSignature(def: SymbolDefinition) {
  return (
    def.type === 'Method' &&
    def.parameterCount === undefined &&
    def.parameterTypes?.at(-1) === 'params' &&
    !!def.declaredParameterTypes &&
    isTypedSource(def)
  );
}

function hasTypedTupleRest(def: SymbolDefinition, file: string) {
  return (
    def.type === 'Function' &&
    !def.isOverloadSignature &&
    def.parameterCount === undefined &&
    def.parameterTypes?.at(-1) === 'params' &&
    isWrittenTuple(def.declaredParameterTypes?.at(-1)) &&
    /\.[cm]?tsx?$/iu.test(def.filePath) &&
    /\.[cm]?tsx?$/iu.test(file)
  );
}

/** The graph stores an object's function under a qualified ID without a
 * declaration range. Recover only the exact Property/Function pair from
 * an unescaped literal, keeping the original graph ID for publication. */
function matchingLiteralFunction(
  target: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
) {
  if (
    target.type !== 'Function' ||
    target.declarationRange ||
    !target.ownerId ||
    target.filePath !== file ||
    site.callForm !== 'member' ||
    site.receiverChain
  )
    return;
  const range =
    projectionDeclarations(indexes)?.get(file)?.nestedLiterals?.[sourceRangeKey(site.atRange)];
  if (!range) return;
  const id = makeScopeId({ filePath: file, kind: 'Object', range });
  return literalFunctionBinding(indexes.scopeTree.getScope(id)?.bindings.get(site.name));
}

function literalFunctionBinding(bindings: readonly BindingRef[] | undefined) {
  if (bindings?.length !== 2) return;
  const fn = bindings.find(({ def }) => def.type === 'Function')?.def;
  const key = bindings.find(({ def }) => def.type === 'Property')?.def.nameRange;
  if (key && fn?.nameRange && sourceRangeKey(key) === sourceRangeKey(fn.nameRange)) return fn;
}

type CallableAnnotation = NonNullable<ReceiverFacts['annotatedCallables']>[string];

// Validate the public signature without changing the declaration that owns the call.
function invocationSignature(
  def: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  explicit: boolean,
  override?: CallableAnnotation,
) {
  if (def.type !== 'Function') return def;
  // Synthetic object members may have only a graph ID and an arity.
  if (!def.declarationRange) return !explicit || def.typeParameters ? def : undefined;
  const written =
    override ??
    projectionDeclarations(indexes)?.get(def.filePath)?.annotatedCallables?.[
      sourceRangeKey(def.declarationRange)
    ];
  if (written === 'indirect') return;
  if (written === 'untyped' || written === 'noncallable') return written;
  if (!written && (!explicit || def.typeParameters)) return def;
  const range = written?.range ?? def.declarationRange;
  const scope = makeScopeId({ filePath: def.filePath, range, kind: 'Function' });
  const typeParameters = indexes.scopeTree.getScope(scope)?.typeParameters?.slice();
  if (!written) return typeParameters?.length ? { ...def, typeParameters } : def;
  const { arity } = written;
  return {
    ...def,
    declarationRange: range,
    typeParameters,
    parameterCount: arity.parameterCount,
    requiredParameterCount: arity.requiredParameterCount,
    parameterTypes: arity.parameterTypes?.slice(),
    declaredParameterTypes: arity.declaredParameterTypes?.slice(),
  };
}

/** Resolve an unmodified copy in its own declaration scope. A nearer
 * annotation replaces the source signature, never its graph identity. */
function copiedCallable(
  site: ReferenceSite,
  file: string,
  facts: ReceiverFacts,
  indexes: ScopeResolutionIndexes,
) {
  if (!facts.valueAliases) return;
  const claim = lookupNameClaim(site.inScope, site.name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  const at = claim.typeBinding?.bindingRange;
  if (!at || claim.scope?.filePath !== file || claim.status === 'blocked') return;
  let annotation: CallableAnnotation | undefined;
  const origin = immutableAliasTarget(
    claim.scope.id,
    at,
    indexes,
    file,
    facts.valueAliases,
    (_, position) => {
      annotation ??= facts.annotatedCallables?.[sourceRangeKey(position)];
      return true;
    },
  );
  if (!origin || 'qualified' in origin) return;
  const def = soleBindingDefinition(
    origin.bindings.filter((binding) => binding.def.type === 'Function'),
  );
  return def && { def, annotation };
}

// A dispatch registration represents the initializer. A later write cannot
// reuse it even when the concrete replacement remains unknown.
export const filterChangedLiteralCalls: ScopeResolver['callableValueFilter'] = (
  site,
  file,
  indexes,
) => {
  if (site.callForm !== 'member') return;
  if (prototypeReceiverChanged(site, indexes)) return () => false;
  const changes = projectionDeclarations(indexes)?.get(file)?.changedLiteralCalls;
  if (changes && changes[sourceRangeKey(site.atRange)] !== undefined) return () => false;
};

// The graph target of an assigned function can be its Variable definition.
// Check the selected function's signature, then join only its exact name span.
export const filterTsCallableValues: ScopeResolver['callableValueFilter'] = (
  site,
  file,
  indexes,
) => {
  const changed = filterChangedLiteralCalls(site, file, indexes);
  if (changed) return changed;
  if (site.callForm === 'member' && replacedField(site, indexes)) {
    if (rejectsAssignedInvocation(site, indexes, file)) return () => false;
    const explicit = hasExplicitCallTypes(site, indexes, file);
    return (target) => !rejectsAssignedTarget(target, site, indexes, file, explicit);
  }
  if (site.callForm !== 'free') return;
  const facts = projectionDeclarations(indexes)?.get(file);
  if (!facts || (!facts.annotatedCallables && !hasExplicitCallTypes(site, indexes, file))) return;
  const visible = findAllCallableBindingsInScope(site.inScope, site.name, indexes, {
    purpose: 'value',
    callee: true,
    position: site.atRange,
  });
  if (visible.length > 1) return;
  const copy = visible.length ? undefined : copiedCallable(site, file, facts, indexes);
  const def = copy?.def ?? visible[0];
  if (
    def?.type !== 'Function' ||
    !def.nameRange ||
    !rejectsFunctionCall(def, site, indexes, file, copy?.annotation)
  )
    return;
  const name = sourceRangeKey(def.nameRange);
  return (target) =>
    target.filePath !== def.filePath ||
    !target.nameRange ||
    sourceRangeKey(target.nameRange) !== name;
};

/** The result of a rejected call cannot type a later receiver. */
export function rejectsFunctionCall(
  target: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
  annotation?: CallableAnnotation,
) {
  const explicit = hasExplicitCallTypes(site, indexes, file);
  if (target.type === 'Method' && rejectsAccess(target, site, indexes, file)) return true;
  // A proven CommonJS assignment identifies the function. The wrapper's
  // property is typed as any, accepting any arity but no type arguments.
  if (
    target.type === 'Function' &&
    site.callForm === 'member' &&
    resolveCommonJsMember(site, indexes) === target
  )
    return explicit;
  const source = explicit ? matchingLiteralFunction(target, site, indexes, file) : undefined;
  if (target.type === 'Function' && site.callForm === 'member') {
    const published = wrappedCallTargets.get(indexes)?.direct.get(site);
    if (published?.definition.nodeId === target.nodeId) annotation ??= published.annotation;
  }
  const def = invocationSignature(source ?? target, indexes, explicit, annotation);
  if (!def) return false;
  if (def === 'untyped') return explicit;
  if (def === 'noncallable') return true;
  if (site.callForm === 'member' && replacedField(site, indexes))
    return rejectsAssignedTarget(def, site, indexes, file, explicit);
  return rejectsSignatureArguments(def, site, indexes, file, explicit);
}

function rejectsAssignedTarget(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
  explicit: boolean,
) {
  // A callback may ignore trailing arguments accepted by the declared signature.
  const count = def.parameterCount;
  const call =
    count !== undefined &&
    count < site.arity &&
    !def.variadicParameter &&
    !explicit &&
    !hasSpreadArguments(site)
      ? { ...site, arity: count, argumentTypes: site.argumentTypes?.slice(0, count) }
      : site;
  return rejectsSignatureArguments(def, call, indexes, file, explicit);
}

function rejectsSignatureArguments(
  def: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
  explicit: boolean,
) {
  const tupleRest = hasTypedTupleRest(def, file) || typedRestMethod(def);
  if (!tupleRest && !hasCallableResult(def, indexes) && !typedCallableField(def))
    return rejectsUntypedFunctionArity(def, site, indexes, file, explicit);
  if (!tupleRest && def.type !== 'Function' && !checksMethodSignature(def)) return false;
  if (explicit && applicableSignatures([def], site, indexes)?.length === 0) return true;
  if (!hasSpreadArguments(site) && rejectsArgumentCount(def, site, indexes)) return true;
  if (!site.arity && !tupleRest) return false;
  const selected = selectProjectOverload([def], site, indexes);
  if (mentionsSelf(def.returnType)) return selected !== def;
  // Unranked arguments still have a known count unless a spread changes it.
  if (selected !== undefined || !tupleRest || site.arity === undefined || hasSpreadArguments(site))
    return selected === null;
  const scope = signatureScope(def, indexes);
  return (
    !!scope &&
    checkParameterTypes(parameterAnnotations(def, scope, site.arity, indexes), def, scope) === false
  );
}

function selectProjectOverload(
  signatures: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  declarations?: ReadonlyMap<string, number>,
  resultTypes?: readonly string[],
): SymbolDefinition | null | undefined | 'project-dependent' {
  if (!site.argumentTypes) return undefined;
  const call = expandSpreadArguments(
    boundCallArguments(site, site.argumentTypes, indexes),
    site,
    indexes,
  );
  if (
    !call?.types.every(
      (type, i) =>
        primitiveTypes.has(type) ||
        call.evidence?.[i] != null ||
        call.enumArguments?.has(i) ||
        site.argumentDetails?.[i]?.lookup?.kind === 'call' ||
        (type === '' &&
          (argumentsByCall.has(site) || (resultTypes && evidenceByCall.get(site)?.[i]))),
    )
  )
    return undefined;
  if (!signatures.every((sig) => sig.filePath === signatures[0].filePath && sig.declarationRange))
    return undefined;
  signatures.sort(
    (a, b) =>
      Number((b.declaredParameterTypes ?? b.parameterTypes)?.some(isLiteralParameter) ?? false) -
        Number((a.declaredParameterTypes ?? a.parameterTypes)?.some(isLiteralParameter) ?? false) ||
      (declarations?.get(a.ownerId ?? '') ?? 0) - (declarations?.get(b.ownerId ?? '') ?? 0) ||
      byPosition(a.declarationRange!, b.declarationRange!),
  );
  const modes = callNullModes(site, indexes);
  const fieldUndefinedType = fieldUndefinedLookup(site, indexes);
  const select = (mode: CallNullMode) =>
    selectSignature(signatures, { call, site, mode, indexes, fieldUndefinedType, resultTypes });
  const first = select(modes[0]);
  if (modes.length === 1 || !hasNullishArgument(call)) return first;
  return modes.every((mode) => mode === modes[0] || select(mode) === first)
    ? first
    : 'project-dependent';
}
