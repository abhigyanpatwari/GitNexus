import { buildRangeLookup } from 'gitnexus-shared/scope-resolution/position-index.js';
import { rangesEqual } from 'gitnexus-shared/scope-resolution/scope-tree.js';
import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  getLanguageFromFilename,
  makeScopeId,
  SupportedLanguages,
  rangesOverlap,
  selectClaimsAtScope,
  type ImportEdge,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { referenceEdgeKey, tryEmitEdge } from '../../scope-resolution/graph-bridge/edges.js';
import { MAX_PROPERTY_DISPATCH_FANOUT } from '../../scope-resolution/passes/property-dispatch.js';
import {
  resolveCallerGraphId,
  resolveDefGraphId,
} from '../../scope-resolution/graph-bridge/ids.js';
import { referenceEdgeReason } from '../../scope-resolution/graph-bridge/references-to-edges.js';
import {
  sourceBindingForDefinition,
  type SourceBindingResolution,
} from '../../scope-resolution/source-binding-resolution.js';
import {
  findAllCallableBindingCandidatesInScope,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';

import {
  outerParenthesizedExpression,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import {
  publishedImportMember,
  publishedNamespaceMember,
} from '../../scope-resolution/scope/published-namespace-member.js';
import { exportedCallableSource, immutableAliasTarget } from './callable-aliases.js';

import { immediateArgumentInvocation, immediateInvocation } from './unbound-callables.js';
import { inferArgType, tsJsCallArguments } from './argument-evidence.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { directFactoryReturn, factoryResultUse, outerReference } from './default-factory.js';

import { declarationScope } from './module-kind.js';
import { beforeEval } from './script-scope.js';
import { hasMethodModifier } from './callable-fields.js';
import {
  hasCommonJsWrapper,
  isChangedModuleValue,
  wrappedCallTargets,
  type PublishedCallable,
  type WrappedCalls,
} from './module-exports.js';
import { recordCommonJsMember } from './cjs-export-receiver.js';
import type { ReceiverFacts } from './awaited.js';
import {
  nestedLiteralTargets,
  rejectsFunctionCall,
  unresolvedKeyCalls,
  resolveTsOverloadSet,
} from './call-arguments.js';
import { invalidateCallableImport } from '../../scope-resolution/passes/callable-value-flow.js';
import { functionFamily, projectionDeclarations } from './projection-declarations.js';

interface CallbackArgument {
  /** A field overwritten by a later entry is private but cannot dispatch. */
  index?: number;
  name: string;
  source: string;
  owner?: string;
}

/** Store source spans only. The inner call and the returned closure can live in different files. */
export interface ReturnedCallables {
  callbackArguments?: Record<string, CallbackArgument[]>;
  /** Possible implementations at an immediate call after a conditional write. */
  conditionalMembers?: Record<string, CallbackArgument[]>;
  /** A null slot defers the decision about a possible Function receiver to binding. */
  callbackInvocations?: Record<string, number | null>;
  /** Immediately invoked object fields by the installed identifier's range. */
  memberCalls?: Record<string, Range>;
  /** Names a different module can import but cannot treat as stable call targets. */
  moduleWrites?: readonly string[] | 'dynamic';
  /** Bindings with one write, inside a named module function. */
  deferredModuleWrites?: readonly (readonly [string, string])[];
  /** Module-body calls by property range, including wrapped callees.
   * A null value withholds dispatch when the property had no proven callable. */
  commonJsCalls?: Record<string, { key: string; range: Range; local?: string } | null>;
  /** Literal calls by target range, retaining the caller for a forwarded argument. */
  immediateCalls?: Record<string, Range | { caller: Range; invocation: Range }>;
  /** A getter returns this single closure. Key by accessor, not spelling. */
  getters?: Record<string, Range>;
  /** Returned expression to its immutable factory. */
  factories?: Record<string, string>;
  /** Saved calls through stable object fields, indexed by the call's exact range. */
  memberFactories?: Record<string, ScopeId>;
  /** A function returns a single stable lexical binding. Resolve it where it was read. */
  returnedNames?: Record<string, { name: string; at: Range }>;
  /** Synchronous wrappers and stable local function arguments, by implementation range. */
  identityReturns?: {
    parameters: Record<string, number>;
    targets: Record<string, true>;
    /** A private literal method forwards a binding at this exact invocation. */
    members?: Record<string, number>;
  };
  /** A returned function can have a narrower written signature than its implementation. */
  signatures?: Record<string, NonNullable<SavedCallable['annotation']>>;
  /** Inner call to the full invocation or the name range of an immutable result. */
  calls?: Record<string, (Range & Pick<ReferenceSite, 'arity' | 'argumentTypes'>) | string>;
  /** A with body or a sloppy function whose direct eval can introduce local names. */
  dynamicScopes?: Record<string, Range & { evalAt?: Range }>;
  /** Local copies whose value can be reassigned by direct eval. */
  mutableAliases?: Record<string, true>;
}

export function captureFactoryReturn(facts: ReturnedCallables, value: SyntaxNode, at: Range) {
  const callback = immediateArgumentInvocation(value);
  const invocation = callback?.call ?? immediateInvocation(value);
  if (invocation) {
    const range = syntheticCapture('@reference.call.free', invocation, '').range;
    facts.immediateCalls ??= {};
    facts.immediateCalls[sourceRangeKey(at)] = callback
      ? { caller: syntheticCapture('@scope.function', callback.owner, '').range, invocation: range }
      : range;
    return;
  }
  const parent = outerParenthesizedExpression(value).parent;
  const factory = parent?.type === 'return_statement' ? parent.parent?.parent : parent;
  if (!factory) return;
  if (factory.type === 'method_definition') {
    if (hasMethodModifier(factory, 'get') && directFactoryReturn(factory)?.id === value.id) {
      facts.getters ??= {};
      const member = syntheticCapture('@declaration.method', factory, '').range;
      facts.getters[sourceRangeKey(member)] = at;
    }
    return;
  }
  if (factory.type !== 'function_declaration') {
    const binding = factory.parent;
    if (
      (factory.type !== 'arrow_function' && factory.type !== 'function_expression') ||
      binding?.type !== 'variable_declarator' ||
      binding.parent?.childForFieldName('kind')?.type !== 'const' ||
      binding.childForFieldName('name')?.type !== 'identifier'
    )
      return;
  }
  if (directFactoryReturn(factory)?.id !== value.id) return;
  const owner = syntheticCapture('@declaration.function', factory, '').range;
  facts.factories ??= {};
  facts.factories[sourceRangeKey(at)] = sourceRangeKey(owner);
}

export function captureResultCall(facts: ReturnedCallables, inner: SyntaxNode, at: Range) {
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
    const use = factoryResultUse(inner);
    if (!use) break;
    facts.calls ??= {};
    const key = sourceRangeKey(at);
    if (typeof use === 'string') {
      facts.calls[key] = use;
      break;
    }
    const outer = outerReference(inner).parent;
    if (!outer) break;
    const args = tsJsCallArguments(outer);
    facts.calls[key] = args.some((a) => a.type === 'spread_element')
      ? use
      : {
          ...use,
          arity: args.length,
          argumentTypes: args.length ? args.map(inferArgType) : undefined,
        };
    inner = outer;
    at = use;
  }
}

function requestedCalls(files: readonly ParsedFile[]) {
  let factories = false;
  let inputs = false;
  let uses = false;
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel)?.returnedCallables;
    factories ||= !!(facts?.factories || facts?.returnedNames);
    inputs ||= !!facts?.callbackArguments;
    uses ||= !!facts?.callbackInvocations;
    if (factories && inputs && uses) break;
  }
  return { factories, callbacks: inputs && uses };
}

/** Request the exact binding of calls that return or receive a function. */
export function* returnedCallBindingSites(files: readonly ParsedFile[]): Iterable<ReferenceSite> {
  const { callbacks, factories } = requestedCalls(files);
  for (const file of files) {
    const evidence = declarationScope(file.captureSideChannel);
    const facts = evidence?.returnedCallables;
    const calls = factories || facts?.identityReturns ? facts?.calls : undefined;
    const args = callbacks || facts?.conditionalMembers ? facts : undefined;
    const stored = !!(
      evidence?.invokedArgumentTargets ||
      (evidence?.nestedLiterals && (evidence.literalValues || evidence.changedLiteralCalls))
    );
    if (
      !calls &&
      !args?.callbackArguments &&
      !args?.callbackInvocations &&
      !args?.conditionalMembers &&
      !stored
    )
      continue;
    for (const site of file.referenceSites)
      if (needsCallBinding(site, calls, args, stored)) yield site;
  }
}

function needsCallBinding(
  site: ReferenceSite,
  calls: ReturnedCallables['calls'],
  args: ReturnedCallables | undefined,
  stored: boolean,
) {
  if (site.kind !== 'call' || (site.callForm !== 'free' && site.callForm !== 'member'))
    return false;
  if (stored) {
    const target = nestedLiteralTargets.get(site);
    if (target?.savedFunction || target?.argumentFunctions) return true;
  }
  if (!calls && !args) return false;
  const key = sourceRangeKey(site.atRange);
  return (
    !!calls?.[key] ||
    !!args?.callbackArguments?.[key] ||
    !!args?.conditionalMembers?.[key] ||
    args?.callbackInvocations?.[key] !== undefined
  );
}

interface SavedCallable {
  readonly def: SymbolDefinition;
  readonly annotation?: NonNullable<ReceiverFacts['annotatedCallables']>[string];
}

interface Consumer {
  readonly file: ParsedFile;
  readonly uses: NonNullable<ReturnedCallables['calls']>;
  readonly identityReturns?: ReturnedCallables['identityReturns'];
  readonly returnedNames?: ReturnedCallables['returnedNames'];
  readonly signatures?: ReturnedCallables['signatures'];
  saved?: Map<string, SavedCallable>;
}

function indexReturnedCallables(files: readonly ParsedFile[]) {
  const calls = new Map<string, Consumer>();
  const targets = new Map<string, SymbolDefinition>();
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel)?.returnedCallables;
    if (facts?.calls || facts?.identityReturns || facts?.returnedNames || facts?.signatures)
      calls.set(file.filePath, {
        file,
        uses: facts.calls ?? {},
        identityReturns: facts.identityReturns,
        returnedNames: facts.returnedNames,
        signatures: facts.signatures,
      });
    if (!facts?.factories) continue;
    for (const def of file.localDefs) {
      if (def.type !== 'Function' || !def.declarationRange) continue;
      const owner = facts.factories[sourceRangeKey(def.declarationRange)];
      if (owner) targets.set(file.filePath + '\0' + owner, def);
    }
  }
  return { calls, targets };
}

interface DynamicScope {
  range: Range & { evalAt?: Range };
  parent?: DynamicScope;
}

function dynamicScopesAt(file: ParsedFile) {
  const scopes = declarationScope(file.captureSideChannel)?.returnedCallables?.dynamicScopes;
  if (!scopes) return;
  const entries: DynamicScope[] = Object.values(scopes).map((range) => ({ range }));
  const lookup = buildRangeLookup(entries);
  // The index orders enclosing syntax ranges before their children.
  let parent: DynamicScope | undefined;
  for (const entry of entries) {
    while (parent && !rangesOverlap(parent.range, entry.range)) parent = parent.parent;
    entry.parent = parent;
    parent = entry;
  }
  return lookup;
}

type DynamicLookup = NonNullable<ReturnType<typeof dynamicScopesAt>>;

// A nested closure written before eval can still run after it.
function beforeLocalEval(
  at: Range,
  scope: DynamicScope['range'],
  inScope: ReferenceSite['inScope'],
  indexes: ScopeResolutionIndexes,
) {
  if (!scope.evalAt || !beforeEval(at, scope.evalAt)) return false;
  let owner = indexes.scopeTree.getScope(inScope);
  while (owner && owner.kind !== 'Function' && owner.parent)
    owner = indexes.scopeTree.getScope(owner.parent);
  return !!owner && rangesEqual(owner.range, scope);
}

/** A closer lexical declaration still wins. A var inside a with body
 * belongs to its enclosing function, so its name's spelling isn't enough. */
function hiddenByDynamicScope(
  lookup: DynamicLookup,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  inScope: ReferenceSite['inScope'],
  at: Range,
  claim: ReturnType<typeof lookupNameClaim>,
  entry = lookup(at),
) {
  if (!entry) return false;
  const local =
    claim.bindings.length && claim.scope?.filePath === file.filePath
      ? lookup(claim.scope.range)
      : undefined;
  for (let current: DynamicScope | undefined = entry; current; current = current.parent) {
    const scope = current.range;
    if (current === local && (!scope.evalAt || !dynamicallyAssigned(file, claim))) break;
    if (!beforeLocalEval(at, scope, inScope, indexes)) return true;
    if (current === local) break;
  }
  return false;
}

function dynamicLookup(
  lookup: DynamicLookup,
  file: ParsedFile,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const at = site.nameRange ?? site.atRange;
  const entry = lookup(at);
  if (!entry) return false;
  // A dynamic environment can supply the root of a property chain.
  const chain = site.receiverChain ? decodeReceiverChain(site.receiverChain) : undefined;
  const name =
    site.callForm === 'free' ? site.name : (chain?.baseReceiverName ?? site.explicitReceiver?.name);
  if (!name || name === 'this' || name === 'super') return false;
  const claim = lookupNameClaim(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  return (
    hiddenByDynamicScope(lookup, file, indexes, site.inScope, at, claim, entry) ||
    dynamicAlias(lookup, file, claim, indexes)
  );
}

function dynamicallyAssigned(file: ParsedFile, claim: ReturnType<typeof lookupNameClaim>) {
  const at = claim.typeBinding?.bindingRange;
  if (!at) return false;
  return (
    declarationScope(file.captureSideChannel)?.returnedCallables?.mutableAliases?.[
      sourceRangeKey(at)
    ] === true
  );
}

/** Read each copied value at the initializer that captured it. */
function dynamicAlias(
  lookup: DynamicLookup,
  file: ParsedFile,
  claim: ReturnType<typeof lookupNameClaim>,
  indexes: ScopeResolutionIndexes,
) {
  const at = claim.typeBinding?.bindingRange;
  const aliases = at && declarationScope(file.captureSideChannel)?.valueAliases;
  if (!at || !aliases?.[sourceRangeKey(at)] || claim.scope?.filePath !== file.filePath)
    return false;
  let hidden = false;
  immutableAliasTarget(
    claim.scope.id,
    at,
    indexes,
    file.filePath,
    aliases,
    (inScope, atRange, source) => {
      hidden = hiddenByDynamicScope(lookup, file, indexes, inScope, atRange, source);
      return !hidden;
    },
  );
  return hidden;
}

/** A repeated direct assignment can produce a single graph node. Withhold it
 * when its declaration cannot be distinguished from another initializer. */
function commonJsInitializers(file: ParsedFile) {
  const values = new Map<string, SymbolDefinition | null>();
  for (const def of file.localDefs) {
    if (def.type !== 'Function' && def.type !== 'Method') continue;
    const name = def.qualifiedName;
    values.set(name, values.has(name) ? null : def);
  }
  return values;
}

/** Resolve a CommonJS property where the module body reads it. The final
 * exported declaration can belong to a later assignment or a new object. */
function uninitializedCommonJsCalls(file: ParsedFile, scopes: ScopeResolutionIndexes) {
  const calls = declarationScope(file.captureSideChannel)?.returnedCallables?.commonJsCalls;
  if (!calls || !hasCommonJsWrapper(file)) return;
  let values: ReturnType<typeof commonJsInitializers> | undefined;
  return (site: ReferenceSite) => {
    if (!site.nameRange) return false;
    const stored = calls[sourceRangeKey(site.nameRange)];
    if (stored === undefined) return false;
    if (!stored) return true;
    let def: SymbolDefinition | undefined;
    if (stored.local) {
      const read = { inScope: file.moduleScope, name: stored.local, atRange: stored.range };
      const local = savedDeclaration(read, file, scopes, true)?.def;
      if (local?.type === 'Function') def = local;
    } else {
      values ??= commonJsInitializers(file);
      const direct = values.get(site.name);
      if (direct?.declarationRange && rangesEqual(direct.declarationRange, stored.range))
        def = direct;
    }
    if (!def) return true;
    recordCommonJsMember(scopes, site, def);
    return false;
  };
}

function wrapperFactory(file: ParsedFile, site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const name = site.callForm === 'free' ? site.name : site.explicitReceiver?.name;
  if (!name || site.receiverChain) return;
  const claim = lookupNameClaim(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  const facts = declarationScope(file.captureSideChannel);
  const writes = facts?.returnedCallables?.moduleWrites;
  if (writes === 'dynamic' || writes?.includes(name)) return null;
  const edge = claim.imports[0];
  if (edge?.targetFile && (edge.typeOnly || claim.imports.length !== 1)) return null;
  if (site.callForm !== 'free') {
    const key = sourceRangeKey(site.atRange);
    if (!edge && claim.bindings.length)
      return facts?.returnedCallables?.identityReturns?.members?.[key] === 0 ? undefined : null;
    return publishedImportMember(claim, site.name, indexes, 'value') ?? undefined;
  }
  if (edge?.targetFile)
    return indexes.moduleExports?.get(edge.targetFile, edge.targetExportedName)?.def;
  const local = savedDeclaration(site, file, indexes, true)?.def;
  return !local && !edge && claim.bindings.length ? null : local;
}

function wrappedClosure(
  factory: SymbolDefinition,
  indexed: ReturnType<typeof indexReturnedCallables>,
) {
  if (/\.d\.[cm]?ts$/.test(factory.filePath)) return;
  if (factory.type !== 'Function' || !factory.declarationRange || isChangedModuleValue(factory))
    return null;
  const key = sourceRangeKey(factory.declarationRange);
  const target = indexed.targets.get(factory.filePath + '\0' + key);
  if (target) return target;
  // Only a first-argument forwarder confirms the conventional component edge.
  return indexed.calls.get(factory.filePath)?.identityReturns?.parameters[key] === 0
    ? undefined
    : null;
}

/** An inner factory can disprove the component target. Only the outer one
 * establishes the actual closure the module exports. */
function wrapperResult(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  keys: readonly string[],
  targets: () => ReturnType<typeof indexReturnedCallables>,
) {
  const inner = keys.length > 1 ? new Set(keys) : undefined;
  let fallback: null | undefined;
  for (const site of file.referenceSites) {
    if (site.kind !== 'call') continue;
    const key = sourceRangeKey(site.atRange);
    if (key !== keys[0] && !inner?.has(key)) continue;
    const factory = wrapperFactory(file, site, indexes);
    if (factory === null) return null;
    if (!factory) continue;
    const closure = wrappedClosure(factory, targets());
    if (closure === undefined) continue;
    if (key === keys[0]) return closure;
    fallback = null;
  }
  return fallback;
}

/** A named export of the result can own a distinct declaration from a default expression. */
function recordSavedWrapper(
  wrappers: WrappedCalls,
  file: ParsedFile,
  saved: Range | string | undefined,
  result: PublishedCallable | null,
) {
  if (typeof saved !== 'string') return;
  for (const def of file.localDefs)
    if (def.isExported && def.nameRange && sourceRangeKey(def.nameRange) === saved)
      wrappers.exports.set(def, result);
}

function exportedFunctionCopy(
  def: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): PublishedCallable | null | undefined {
  if (!def.isExported || (def.type !== 'Variable' && def.type !== 'Const')) return;
  const files = projectionDeclarations(indexes);
  let annotation: PublishedCallable['annotation'];
  const alias = exportedCallableSource(def, files, indexes, (file, at) => {
    annotation ??= files?.get(file)?.annotatedCallables?.[sourceRangeKey(at)];
    return true;
  });
  if (alias === null) return null;
  if (!alias || alias.isOverloadSignature) return;
  if (isChangedModuleValue(alias)) return null;
  return { definition: alias, annotation, reason: 'import-resolved' };
}

function bindWrappedDefaults(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes) {
  let targets: ReturnType<typeof indexReturnedCallables> | undefined;
  function factories() {
    targets ??= indexReturnedCallables(files);
    return targets;
  }
  let wrappers: WrappedCalls | undefined;
  function calls() {
    wrappers ??= { exports: new Map(), direct: new Map(), copies: new Map() };
    return wrappers;
  }
  function recordCopies(file: ParsedFile, facts: NonNullable<ReturnType<typeof declarationScope>>) {
    if (!facts.valueAliases && !facts.returnedCallables?.moduleWrites) return;
    for (const def of file.localDefs) {
      const copy = exportedFunctionCopy(def, indexes);
      if (copy !== undefined) calls().exports.set(def, copy);
    }
  }
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel);
    if (facts) recordCopies(file, facts);
    const keys = facts?.defaultWrappers;
    if (!keys) continue;
    const published = indexes.moduleExports?.get(file.filePath, 'default')?.def;
    if (published?.filePath !== file.filePath) continue;
    const result = wrapperResult(file, indexes, keys, factories);
    if (result === undefined) continue;
    const target: PublishedCallable | null = result && {
      definition: result,
      reason: 'returned-callable',
    };
    calls().exports.set(published, target);
    recordSavedWrapper(calls(), file, facts.returnedCallables?.calls?.[keys[0]], target);
  }
  if (wrappers) wrappedCallTargets.set(indexes, wrappers);
  return wrappers;
}

function changedNamespaceCopy(
  source: { qualified: string; scope: ScopeId; at: Range },
  indexes: ScopeResolutionIndexes,
) {
  const [name, ...members] = source.qualified.split('.');
  const claim = lookupNameClaim(source.scope, name, indexes, {
    purpose: 'value',
    position: source.at,
  });
  return members.length === 1
    ? publishedImportMember(claim, members[0], indexes, 'value')
    : publishedNamespaceMember(claim.bindings, members, indexes, 'value', claim.imports)?.def;
}

/** Follow a saved import in its own lexical scope, including its original public spelling. */
function changedImportCalls(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  wrappers: ReturnType<typeof bindWrappedDefaults>,
  declared: ReturnType<typeof uncalledWriters>,
) {
  const exports = indexes.moduleExports;
  if (!exports || !file.parsedImports.length) return;
  let changed: Map<ImportEdge, SymbolDefinition> | undefined;
  let namespace = false;
  for (const edge of indexes.imports.edgesAt(file.moduleScope) ?? []) {
    if (edge.typeOnly) continue;
    namespace ||= edge.kind === 'namespace';
    if (!edge.targetFile || !edge.targetDefId) continue;
    const target = exports.get(edge.targetFile, edge.targetExportedName);
    if (!target) continue;
    if (isChangedModuleValue(target.def)) invalidateCallableImport(indexes, edge);
    else if (!wrappers?.exports.has(target.def)) continue;
    changed ??= new Map();
    changed.set(edge, target.def);
  }
  const facts = declarationScope(file.captureSideChannel);
  const aliases = facts?.valueAliases;
  if (!changed && !(aliases && namespace)) return;
  const changedName = (edge: ImportEdge) => changed?.has(edge);
  const changedValue = (imports: readonly ImportEdge[]) => {
    const edge = imports.find(changedName);
    return edge && changed?.get(edge);
  };
  function handle(
    site: ReferenceSite,
    target: SymbolDefinition | null | undefined,
    copied = false,
    annotation?: PublishedCallable['annotation'],
  ) {
    if (!target) return false;
    if (isChangedModuleValue(target)) {
      // A possible write never proves a copied value or a returned receiver.
      if (
        copied ||
        !target.nameRange ||
        !target.declarationRange ||
        !rangesOverlap(target.nameRange, target.declarationRange)
      )
        return true;
      const pending = declared?.get(target.filePath);
      const writer = pending?.bindings.get(target.qualifiedName);
      return !writer || !pending.unused.has(writer);
    }
    const closure = wrappers?.exports.get(target);
    if (!closure) return closure === null;
    if (!copied && target.type !== 'Const' && target.type !== 'Variable') {
      wrappers?.direct.set(site, closure);
      return false;
    }
    if (
      getLanguageFromFilename(file.filePath) === SupportedLanguages.TypeScript &&
      rejectsFunctionCall(
        closure.definition,
        site,
        indexes,
        file.filePath,
        annotation ?? closure.annotation,
      )
    )
      return true;
    wrappers?.copies.set(site, closure);
    return true;
  }
  return (site: ReferenceSite) => {
    const registration =
      site.kind === 'value-ref' &&
      site.propertyKey !== undefined &&
      (!!site.propertyOwner?.name || indexes.scopeTree.getScope(site.inScope)?.kind === 'Object');
    if (!registration && site.callForm !== 'free') return false;
    const claim = lookupNameClaim(site.inScope, site.name, indexes, {
      purpose: 'value',
      position: site.atRange,
    });
    if (registration) {
      const target = changedValue(claim.imports);
      return target !== undefined && isChangedModuleValue(target);
    }
    if (claim.imports.length) return handle(site, changedValue(claim.imports));
    const at = claim.typeBinding?.bindingRange;
    if (!aliases || !at || claim.scope?.filePath !== file.filePath) return false;
    const types = facts?.annotatedCallables;
    let annotation: PublishedCallable['annotation'];
    const source = immutableAliasTarget(
      claim.scope.id,
      at,
      indexes,
      file.filePath,
      aliases,
      types &&
        ((_, pos) => {
          annotation ??= types[sourceRangeKey(pos)];
          return true;
        }),
    );
    if (!source) return false;
    if ('qualified' in source) annotation ??= types?.[sourceRangeKey(source.at)];
    const target =
      'qualified' in source ? changedNamespaceCopy(source, indexes) : changedValue(source.imports);
    return handle(site, target, true, annotation);
  };
}

// A named declaration can be called directly when its only writer is an
// unused function. A reference, import or namespace escape defeats that proof.
function uncalledWriters(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes) {
  let producers: Map<string, { bindings: Map<string, string>; unused: Set<string> }> | undefined;
  for (const file of files) {
    const writes = declarationScope(file.captureSideChannel)?.returnedCallables
      ?.deferredModuleWrites;
    if (!writes) continue;
    const unused = new Set(writes.map(([, writer]) => writer));
    for (const site of file.referenceSites) unused.delete(site.name);
    if (!unused.size) continue;
    producers ??= new Map();
    producers.set(file.filePath, { bindings: new Map(writes), unused });
  }
  if (!producers) return;
  for (const scope of indexes.imports.scopes()) {
    for (const edge of indexes.imports.edgesAt(scope) ?? []) {
      if (!edge.typeOnly) markImportedWriter(producers, edge, indexes);
    }
  }
  return producers;
}

function markImportedWriter(
  producers: ReadonlyMap<string, { unused: Set<string> }>,
  edge: ImportEdge,
  indexes: ScopeResolutionIndexes,
) {
  if (edge.kind === 'namespace') {
    if (edge.targetFile) producers.get(edge.targetFile)?.unused.clear();
    return;
  }
  const def = edge.targetDefId && indexes.defs.get(edge.targetDefId);
  if (def) producers.get(def.filePath)?.unused.delete(def.qualifiedName);
  if (edge.targetFile) producers.get(edge.targetFile)?.unused.delete(edge.targetExportedName);
}

/** Preserve cached sites and withhold uncertain calls from both resolution paths. */
export const blockDynamicCalls: NonNullable<ScopeResolver['resolveDependentReferences']> = (
  files,
  indexes,
) => {
  const replacements = new Map<string, readonly ReferenceSite[]>();
  const wrappers = bindWrappedDefaults(files, indexes);
  const declared = uncalledWriters(files, indexes);
  for (const file of files) {
    const lookup = dynamicScopesAt(file);
    const pending = uninitializedCommonJsCalls(file, indexes);
    // The filtered files are consumers. Their imports can come from another provider.
    const changed = changedImportCalls(file, indexes, wrappers, declared);
    if (!lookup && !pending && !changed && !declarationScope(file.captureSideChannel)?.importedKeys)
      continue;
    const remaining = filterChangedReferences(file.referenceSites, (site) => {
      if (site.kind === 'value-ref') return changed?.(site);
      if (site.kind === 'call')
        return (
          unresolvedKeyCalls.has(site) ||
          pending?.(site) ||
          (lookup && dynamicLookup(lookup, file, site, indexes)) ||
          changed?.(site)
        );
    });
    if (remaining) replacements.set(file.filePath, remaining);
  }
  return replacements;
};

/** Preserve the source read of a live binding. After a write its declaration
 * no longer proves which implementation the literal captured. */
function filterChangedReferences(
  sites: readonly ReferenceSite[],
  blocked: (site: ReferenceSite) => boolean | undefined,
) {
  let remaining: ReferenceSite[] | undefined;
  for (let i = 0; i < sites.length; i++) {
    const site = sites[i];
    if (!blocked(site)) {
      remaining?.push(site);
      continue;
    }
    remaining ??= sites.slice(0, i);
    if (site.kind !== 'value-ref') continue;
    remaining.push({ ...site, propertyOwner: { name: '' } });
    // Reading the live binding proves a declaration use. A definite assignment
    // of its unknown value still displaces the owner's earlier implementation.
    const owner = site.propertyOwner;
    if (owner?.straightLine && owner.name)
      remaining.push({
        kind: 'value-ref',
        name: '',
        atRange: site.atRange,
        inScope: site.inScope,
        propertyKey: site.propertyKey,
        propertyOwner: { ...owner, unknownValue: true },
      });
  }
  return remaining;
}

// A plain block runs in the current activation. A nested function can run
// after its enclosing declarations have been initialized.
function sameActivation(start: ScopeId, owner: ScopeId, indexes: ScopeResolutionIndexes) {
  let current = start;
  while (current !== owner) {
    const scope = indexes.scopeTree.getScope(current);
    if (scope?.kind !== 'Block' || !scope.parent || scope.lookupPolicy?.deferParentActivation)
      return false;
    current = scope.parent;
  }
  return true;
}

function savedDeclaration(
  site: Pick<ReferenceSite, 'inScope' | 'name' | 'atRange'>,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  callable = false,
  invoked?: ReferenceSite,
) {
  // A function-valued variable can have both a variable and a callable capture.
  function select(source: ReturnType<typeof lookupNameClaim>) {
    // A synthetic CommonJS export is not a lexical declaration of its key.
    if (callable && !source.claims.length && !source.imports.length) return;
    const single = soleBindingDefinition(source.bindings);
    if (single) return single;
    if (callable)
      return soleBindingDefinition(
        source.bindings.filter(({ def }) => def.type === 'Function' && !def.isOverloadSignature),
      );

    // Wrapper arguments can publish functions under the result's name.
    // All of them must point to the same written variable before looking
    // up the saved result by its declaration range.
    // JS may capture an exported const both with and without its export wrapper.
    const local = source.bindings.find(({ def }) => def.type !== 'Function')?.def;
    if (!local?.nameRange || (local.type !== 'Variable' && local.type !== 'Const')) return;
    for (const { def } of source.bindings) {
      if (
        (def.type !== 'Function' && def.type !== local.type) ||
        def.filePath !== local.filePath ||
        !def.nameRange ||
        !rangesEqual(local.nameRange, def.nameRange)
      )
        return;
    }
    return local;
  }
  const claim = lookupNameClaim(site.inScope, site.name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (claim.status !== 'resolved' || claim.scope?.filePath !== file.filePath) return;
  // A module initializer can call a hoisted factory before the variable
  // returned by its body is initialized. Check availability at that call.
  if (
    invoked &&
    sameActivation(invoked.inScope, claim.scope.id, indexes) &&
    selectClaimsAtScope(claim.scope, site.name, { purpose: 'value', position: invoked.atRange })
      .status === 'blocked'
  )
    return;
  const declared = select(claim);
  if (!declared) return;
  const at = claim.typeBinding?.bindingRange;
  const facts = declarationScope(file.captureSideChannel);
  const aliases = facts?.valueAliases;
  const types = facts?.annotatedCallables;
  let annotation = at ? types?.[sourceRangeKey(at)] : undefined;
  if (!at || !aliases?.[sourceRangeKey(at)]) return { def: declared, annotation, aliased: false };

  // The nearest written type can change arity without changing the function.
  const original = immutableAliasTarget(
    claim.scope.id,
    at,
    indexes,
    file.filePath,
    aliases,
    types &&
      ((_, position) => {
        annotation ??= types[sourceRangeKey(position)];
        return true;
      }),
  );
  if (!original || 'qualified' in original || original.status !== 'resolved') return;
  const source = original.typeBinding?.bindingRange;
  if (source) annotation ??= types?.[sourceRangeKey(source)];
  const def = select(original);
  if (def) return { def, annotation, aliased: true };
}

/** Validate the public call at its use. Only the implementation owns the graph edge. */
function selectedInvocation(
  target: SavedCallable,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  file: string,
  annotation = target.annotation,
) {
  if (getLanguageFromFilename(file) !== SupportedLanguages.TypeScript) return target.def;
  if (annotation === 'indirect') return;
  const family = !annotation && functionFamily(target.def, indexes);
  if (family) {
    const selected = resolveTsOverloadSet(family.signatures, site, indexes);
    return selected.kind === 'resolved' ? selected.definition : undefined;
  }
  if (!rejectsFunctionCall(target.def, site, indexes, file, annotation)) return target.def;
}

function savedInvocation(site: ReferenceSite, consumer: Consumer, indexes: ScopeResolutionIndexes) {
  const { file, saved } = consumer;
  const local = savedDeclaration(site, file, indexes);
  if (local?.def.filePath !== file.filePath || !local.def.nameRange) return;
  const result = saved?.get(sourceRangeKey(local.def.nameRange));
  if (result && selectedInvocation(result, site, indexes, file.filePath, local.annotation))
    return local.annotation ? { def: result.def, annotation: local.annotation } : result;
}

/** A closure can capture the constant, while a nearer binding can hide it. */
function* savedInvocations(consumers: Iterable<Consumer>, indexes: ScopeResolutionIndexes) {
  for (const consumer of consumers) {
    if (!consumer.saved) continue;
    for (const site of consumer.file.referenceSites) {
      if (site.kind !== 'call' || site.callForm !== 'free') continue;
      const target = savedInvocation(site, consumer, indexes);
      if (target) yield { site, target, consumer };
    }
  }
}

function forwardedArgumentTarget(
  site: ReferenceSite,
  consumer: Consumer,
  slot: number,
  indexes: ScopeResolutionIndexes,
) {
  if (site.spreadArguments) return;
  const id = sourceRangeKey(site.atRange);
  const { file, uses, identityReturns } = consumer;
  if (!uses[id] || indexes.scopeTree.getScope(site.inScope)?.filePath !== file.filePath) return;
  const scope = declarationScope(file.captureSideChannel);
  if (scope?.explicitCallTypes?.[id]) return;
  const arg = scope?.callArguments?.[id]?.[slot];
  if (!arg || typeof arg === 'string' || !('binding' in arg)) return;
  const argument = savedDeclaration(
    { inScope: site.inScope, name: arg.binding, atRange: site.atRange },
    file,
    indexes,
    true,
  );
  const target = argument?.def;
  if (
    target?.type === 'Function' &&
    target.filePath === file.filePath &&
    target.declarationRange &&
    identityReturns?.targets[sourceRangeKey(target.declarationRange)]
  )
    return argument;
}

function memberFactory(
  site: ReferenceSite,
  file: ParsedFile | undefined,
  indexes: ScopeResolutionIndexes,
  resolved: SymbolDefinition | undefined,
) {
  if (!file || resolved?.type === 'Function') return resolved;
  const factories = declarationScope(file.captureSideChannel)?.returnedCallables?.memberFactories;
  const id = factories?.[sourceRangeKey(site.atRange)];
  if (!id) return;
  const scope = indexes.scopeTree.getScope(id);
  const def = scope?.ownedDefs.find(
    (fn) =>
      fn.type === 'Function' &&
      fn.declarationRange &&
      rangesEqual(fn.declarationRange, scope.range),
  );
  if (
    !def ||
    (getLanguageFromFilename(file.filePath) === SupportedLanguages.TypeScript &&
      rejectsFunctionCall(def, site, indexes, file.filePath))
  )
    return;
  return def;
}

function factoryProduct(
  factory: SymbolDefinition,
  invoked: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  targets: ReadonlyMap<string, SymbolDefinition>,
  calls: ReadonlyMap<string, Consumer>,
  signature?: SavedCallable['annotation'],
): SavedCallable | undefined {
  if (factory.type !== 'Function' || !factory.declarationRange) return;
  const key = sourceRangeKey(factory.declarationRange);
  const closure = targets.get(factory.filePath + '\0' + key);
  const consumer = calls.get(factory.filePath);
  const annotation =
    (typeof signature === 'object' ? signature.returned : undefined) ?? consumer?.signatures?.[key];
  if (closure) return { def: closure, annotation };
  const value = consumer?.returnedNames?.[key];
  if (!value) return;
  const file = consumer.file;
  const inScope = makeScopeId({
    filePath: factory.filePath,
    range: factory.declarationRange,
    kind: 'Function',
  });
  const local = savedDeclaration(
    { inScope, name: value.name, atRange: value.at },
    file,
    indexes,
    true,
    invoked,
  );
  if (
    local?.def.type === 'Function' &&
    local.def.filePath === file.filePath &&
    !local.def.isOverloadSignature
  )
    return annotation ? { def: local.def, annotation } : local;
}

function returnedTarget(
  site: ReferenceSite,
  binding: SourceBindingResolution,
  indexes: ScopeResolutionIndexes,
  targets: ReadonlyMap<string, SymbolDefinition>,
  calls: ReadonlyMap<string, Consumer>,
) {
  if (binding.status !== 'resolved' || binding.targetDefIds.length !== 1) return;
  let factory = indexes.defs.get(binding.targetDefIds[0]);
  if (site.callForm === 'member') {
    if (binding.basis !== 'receiver') return;
    const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
    const local = file ? calls.get(file) : undefined;
    const member = local?.identityReturns?.members?.[sourceRangeKey(site.atRange)];
    if (local && member !== undefined) return forwardedArgumentTarget(site, local, member, indexes);
    factory = memberFactory(site, local?.file, indexes, factory);
  }
  if (factory?.type !== 'Function' || !factory.declarationRange) return;
  const target = factoryProduct(factory, site, indexes, targets, calls);
  if (target) return target;
  const consumer = calls.get(factory.filePath);
  const slot = consumer?.identityReturns?.parameters[sourceRangeKey(factory.declarationRange)];
  if (!consumer || slot === undefined) return;
  if (!selectedConsumer(consumer.file, site, indexes, binding, factory)) return;
  return forwardedArgumentTarget(site, consumer, slot, indexes);
}

/** An export property declares the callable at that exact key, without introducing
 * a bare lexical name. Other writes, even to the same spelling, are not declarations. */
function* commonJsDeclarationWrites(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  if (!hasCommonJsWrapper(file)) return;
  const scope = indexes.scopeTree.getScope(file.moduleScope);
  if (!scope) return;
  for (const site of file.referenceSites) {
    if (site.kind !== 'write' || !site.nameRange || site.inScope !== file.moduleScope) continue;
    const receiver = site.explicitReceiver?.name;
    if (receiver !== 'exports' && receiver !== 'module.exports') continue;
    const target = soleBindingDefinition(
      scope.bindings.get(site.name)?.filter(({ def }) => def.type === 'Function') ?? [],
    );
    if (!target?.nameRange || !rangesEqual(target.nameRange, site.nameRange)) continue;
    const root = receiver === 'exports' ? receiver : 'module';
    const claim = lookupNameClaim(site.inScope, root, indexes, {
      position: site.atRange,
      purpose: 'value',
    });
    if (claim.status === 'absent') yield { site, target };
  }
}

/** The parent evaluates the direct call. An invoked argument belongs to the forwarding function instead. */
function* immediateCalls(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  const calls = declarationScope(file.captureSideChannel)?.returnedCallables?.immediateCalls;
  if (!calls) return;
  for (const target of file.localDefs) {
    if (target.type !== 'Function' || !target.declarationRange) continue;
    const range = target.declarationRange;
    const call = calls[sourceRangeKey(range)];
    if (!call) continue;
    const forwarded = 'caller' in call;
    const atRange = forwarded ? call.invocation : call;
    const id = makeScopeId({
      kind: 'Function',
      filePath: file.filePath,
      range: forwarded ? call.caller : range,
    });
    const scope = indexes.scopeTree.getScope(id);
    const inScope = forwarded ? scope?.id : scope?.parent;
    if (inScope) yield { target, site: { inScope, atRange, kind: 'call' } };
  }
}

// A read-only import can refer to a binding its defining module still writes.
// Build the index only on the first cross-file immediate invocation.
function reassignedModuleBindings(files: readonly ParsedFile[]) {
  const written = new Map<string, ReadonlySet<string> | 'dynamic'>();
  for (const file of files) {
    const names = declarationScope(file.captureSideChannel)?.returnedCallables?.moduleWrites;
    if (names) written.set(file.filePath, names === 'dynamic' ? names : new Set(names));
  }
  return written;
}

function changedExports(files: readonly ParsedFile[]) {
  let written: ReturnType<typeof reassignedModuleBindings> | undefined;
  return (file: ParsedFile, target: SymbolDefinition) => {
    if (target.filePath === file.filePath) return false;
    written ??= reassignedModuleBindings(files);
    const names = written.get(target.filePath);
    return names === 'dynamic' || names?.has(target.qualifiedName) === true;
  };
}

// The property spelling is never a rename site for the function. Only a
// unique, stable declaration at the value's own lexical position can supply it.
function immediateMemberTarget(
  value: ReferenceSite,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  dynamic: ReturnType<typeof dynamicScopesAt>,
) {
  const candidates = findAllCallableBindingCandidatesInScope(value.inScope, value.name, indexes, {
    position: value.atRange,
    purpose: 'value',
  });
  if (candidates.length !== 1 || candidates[0].def.type !== 'Function') return;
  if (dynamic && dynamicLookup(dynamic, file, { ...value, callForm: 'free' }, indexes)) return;
  return candidates[0].def;
}

function* readImmediateMembers(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  const calls = declarationScope(file.captureSideChannel)?.returnedCallables?.memberCalls;
  if (!calls) return;
  // Index just these installed values. Reuse the original invocation so
  // validation sees its spreads, type arguments and argument bindings.
  const values = new Map<string, ReferenceSite>();
  for (const value of file.referenceSites) {
    if (value.kind !== 'value-ref') continue;
    const range = calls[sourceRangeKey(value.atRange)];
    if (range) values.set(sourceRangeKey(range), value);
  }
  const dynamic = dynamicScopesAt(file);
  const typed = /\.[cm]?tsx?$/iu.test(file.filePath);
  for (const site of file.referenceSites) {
    if (site.kind !== 'call') continue;
    const value = values.get(sourceRangeKey(site.atRange));
    if (!value) continue;
    const target = immediateMemberTarget(value, file, indexes, dynamic);
    if (!target || (typed && rejectsFunctionCall(target, site, indexes, file.filePath))) continue;
    yield { site, target };
  }
}

interface CallbackField {
  name: string;
  uses: CallbackInvocation[];
}

interface CallbackSupply {
  file: ParsedFile;
  site: ReferenceSite;
  args: CallbackArgument[];
  /** The caller itself can consume a conditionally replaced member. */
  member?: CallbackInvocation;
  receiver?: true;
}

interface CallbackInvocation {
  site: ReferenceSite;
  filePath: string;
  index?: number;
  targets: Map<string, SymbolDefinition>;
}

/** A method called 'call' or 'apply' need not belong to a function. */
function applicationReceiver(site: ReferenceSite, indexes: ScopeResolutionIndexes) {
  const name = site.explicitReceiver?.name;
  if (!name) return;
  const candidates = findAllCallableBindingCandidatesInScope(site.inScope, name, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  const def = candidates.length === 1 ? candidates[0].def : undefined;
  if (def?.type === 'Function' && def.declarationRange)
    return makeScopeId({ filePath: def.filePath, kind: 'Function', range: def.declarationRange });
}

function callbackInvocations(
  files: readonly ParsedFile[],
  bindings: ReadonlyMap<ReferenceSite, SourceBindingResolution>,
  indexes: ScopeResolutionIndexes,
  changed: (file: ParsedFile, def: SymbolDefinition) => boolean,
) {
  const uses = new Map<ScopeId, CallbackInvocation>();
  const links: Array<{ file: ParsedFile; site: ReferenceSite; index: number }> = [];
  const supplied: CallbackSupply[] = [];
  const indirect: ScopeId[] = [];
  function collectMemberCall(
    file: ParsedFile,
    site: ReferenceSite,
    facts: ReturnedCallables,
    binding: SourceBindingResolution,
    key: string,
  ) {
    const args = facts.conditionalMembers?.[key];
    if (!args || facts.dynamicScopes || facts.moduleWrites === 'dynamic') return;
    // An immediate const copy blocks fallback by name. The provider
    // recorded its initializer and both possible writes at this exact call.
    if (
      (site.callForm === 'member' && binding.status === 'unresolved') ||
      (site.callForm === 'free' &&
        binding.status === 'blocked' &&
        binding.basis === 'lexical-name-claim')
    )
      supplied.push({
        file,
        site,
        args,
        member: { site, filePath: file.filePath, targets: new Map() },
      });
  }
  function collect(file: ParsedFile, site: ReferenceSite, facts: ReturnedCallables) {
    const binding = bindings.get(site);
    if (!binding) return;
    const key = sourceRangeKey(site.atRange);
    collectMemberCall(file, site, facts, binding, key);
    const args = facts.callbackArguments?.[key];
    const index = facts.callbackInvocations?.[key];
    if (index === null) {
      if (binding.status !== 'unresolved') return;
      const receiver = applicationReceiver(site, indexes);
      if (!receiver) return;
      if ((site.arity ?? 0) > 1) indirect.push(receiver);
      if (args) supplied.push({ file, site, args, receiver: true });
      return;
    }
    if (args) supplied.push({ file, site, args });
    if (index === undefined) return;
    if (site.callForm === 'free') links.push({ file, site, index });
    else if (site.explicitReceiver && binding.status === 'unresolved')
      uses.set(site.inScope, { site, filePath: file.filePath, index, targets: new Map() });
  }
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel)?.returnedCallables;
    if (!facts?.callbackInvocations && !facts?.callbackArguments && !facts?.conditionalMembers)
      continue;
    for (const site of file.referenceSites) if (site.kind === 'call') collect(file, site, facts);
  }
  if (!supplied.length) return;
  // Additional positional inputs can arrive through an unselected method.
  for (const scope of indirect) uses.delete(scope);
  function selected(file: ParsedFile, site: ReferenceSite, direct = false) {
    const binding = bindings.get(site);
    if (binding?.status !== 'resolved' || binding.targetDefIds.length !== 1) return;
    const def = indexes.defs.get(binding.targetDefIds[0]);
    if (def?.type !== 'Function' || !def.declarationRange) return;
    const scope = makeScopeId({
      filePath: def.filePath,
      kind: 'Function',
      range: def.declarationRange,
    });
    const use = uses.get(scope);
    if (!use || (direct && use.site.inScope !== scope) || changed(file, def)) return;
    if (
      selectedConsumer(file, site, indexes, binding, def) &&
      selectedInvocation({ def }, site, indexes, file.filePath)
    )
      return use;
  }
  // One plain forwarding call, independent of project visitation order.
  for (const { file, site, index } of links) {
    const use = selected(file, site, true);
    if (use?.index === 0) uses.set(site.inScope, { ...use, index });
  }
  return { selected, supplied };
}

/** Match the exact formal and key of the function selected by ordinary call resolution. */
// Each source can be consumed at several calls, including through
// different aliases. Only collect the field selected at this invocation.
function collectCallbackFields(
  needed: Map<string, CallbackField>,
  args: readonly CallbackArgument[],
  use?: CallbackInvocation,
) {
  for (const arg of args) {
    if (use && arg.name !== use.site.name) continue;
    const field = needed.get(arg.source) ?? { name: arg.owner ?? '', uses: [] };
    const match = use?.index === arg.index ? use : undefined;
    if (match) field.uses.push(match);
    needed.set(arg.source, field);
  }
}

function callbackSources({
  selected,
  supplied,
}: NonNullable<ReturnType<typeof callbackInvocations>>) {
  const byFile = new Map<
    string,
    {
      file: ParsedFile;
      needed: Map<string, CallbackField>;
      dynamic: ReturnType<typeof dynamicScopesAt>;
    }
  >();
  for (const { file, site, args, receiver, member } of supplied) {
    const use = member ?? selected(file, site);
    if (!use && !receiver) continue;
    const entry = byFile.get(file.filePath) ?? {
      file,
      needed: new Map(),
      dynamic: dynamicScopesAt(file),
    };
    collectCallbackFields(entry.needed, args, use);
    if (entry.needed.size) byFile.set(file.filePath, entry);
  }
  return byFile;
}

function selectedConsumer(
  file: ParsedFile,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  binding: SourceBindingResolution,
  def: SymbolDefinition,
) {
  return (
    binding.basis === 'free-call' ||
    (binding.basis === 'registry' &&
      savedDeclaration(site, file, indexes, true)?.def.nodeId === def.nodeId)
  );
}

/** A copied value has no direct registration on the property. Only join its
 * implementation once receiver dispatch verifies that exact declaration. */
function storedFunctionCalls(
  bindings: ReadonlyMap<ReferenceSite, SourceBindingResolution>,
  indexes: ScopeResolutionIndexes,
) {
  const calls = new Map<ReferenceSite, Map<string, SymbolDefinition>>();
  for (const [site, binding] of bindings) {
    const stored = nestedLiteralTargets.get(site);
    if (
      (!stored?.savedFunction && !stored?.argumentFunctions) ||
      stored.member?.kind !== 'resolved' ||
      binding.status !== 'resolved' ||
      binding.targetDefIds.length !== 1 ||
      binding.targetDefIds[0] !== stored.member.definition.nodeId
    )
      continue;
    const targets = new Map<string, SymbolDefinition>();
    const defs = stored.argumentFunctions ?? [stored.savedFunction];
    for (const def of defs)
      if (def && selectedInvocation({ def }, site, indexes, stored.owner.def.filePath))
        targets.set(def.nodeId, def);
    if (targets.size) calls.set(site, targets);
  }
  return calls;
}

/** Use the same fan-out cap and all-or-none dispatch as other property calls. */
export const resolveBoundPropertyCalls: NonNullable<ScopeResolver['resolveBoundPropertyCalls']> = (
  files,
  indexes,
  bindings,
) => {
  if (!bindings?.size) return;
  const changed = changedExports(files);
  const calls = storedFunctionCalls(bindings, indexes);
  const selected = callbackInvocations(files, bindings, indexes, changed);
  const privateRegistrations = new Map<ReferenceSite, { name: string }>();
  const sources = selected && callbackSources(selected);
  if (!sources?.size && !calls.size) return;
  function add(file: ParsedFile, target: SymbolDefinition, field?: CallbackField) {
    if (!field || changed(file, target)) return;
    for (const use of field.uses) {
      if (use.targets.size > MAX_PROPERTY_DISPATCH_FANOUT) continue;
      if (selectedInvocation({ def: target }, use.site, indexes, use.filePath)) {
        use.targets.set(target.nodeId, target);
        calls.set(use.site, use.targets);
      }
    }
  }
  for (const { file, needed } of sources?.values() ?? []) {
    for (const def of file.localDefs) {
      if ((def.type !== 'Function' && def.type !== 'Method') || !def.declarationRange) continue;
      add(file, def, needed.get(sourceRangeKey(def.declarationRange)));
    }
  }
  function register(
    filePath: string,
    site: ReferenceSite,
    candidates: readonly { def: SymbolDefinition }[],
  ) {
    const entry = sources?.get(filePath);
    if (!entry) return;
    const field = entry.needed.get(sourceRangeKey(site.atRange));
    if (!field) return;
    privateRegistrations.set(site, field);
    const target = candidates.length === 1 ? candidates[0].def : undefined;
    if (target?.type !== 'Function' || target.isOverloadSignature) return;
    const { file, dynamic } = entry;
    if (dynamic && dynamicLookup(dynamic, file, { ...site, callForm: 'free' }, indexes)) return;
    add(file, target, field);
  }
  return { calls, privateRegistrations, register };
};

/** Require a single resolved factory before attributing any call to its result. */
export const emitReturnedCalls: NonNullable<ScopeResolver['emitPostResolutionEdges']> = (
  graph,
  files,
  lookup,
  indexes,
  { sourceBindings, recordSourceBinding },
) => {
  const seen = new Set<string>();
  const hasChangedExport = changedExports(files);
  function emitLocalInvocations(file: ParsedFile) {
    for (const { site, target } of readImmediateMembers(file, indexes)) {
      if (hasChangedExport(file, target)) continue;
      tryEmitEdge(graph, indexes, lookup, site, target, 'property-dispatch', seen);
    }
    for (const { site, target } of immediateCalls(file, indexes))
      tryEmitEdge(graph, indexes, lookup, site, target, 'local-call', seen);
    for (const { site, target } of commonJsDeclarationWrites(file, indexes)) {
      recordSourceBinding?.(site, sourceBindingForDefinition(target, 'receiver'));
      tryEmitEdge(graph, indexes, lookup, site, target, referenceEdgeReason(site, false), seen);
    }
  }
  for (const file of files) emitLocalInvocations(file);
  wrappedCallTargets.get(indexes)?.copies.forEach((target, site) => {
    tryEmitEdge(graph, indexes, lookup, site, target.definition, target.reason, seen);
  });
  if (!sourceBindings?.size) return;
  const { calls, targets } = indexReturnedCallables(files);

  // A const alias has its own lexical claim. Only use the original
  // wrapper if callable flow independently bound this exact call span.
  function aliasedWrapperResult(site: ReferenceSite) {
    if (site.callForm !== 'free') return;
    const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
    if (!file) return;
    const consumer = calls.get(file);
    if (!consumer) return;
    const copy = savedDeclaration(site, consumer.file, indexes, true);
    if (!copy?.aliased || copy.annotation) return;
    const wrapper = copy.def;
    if (wrapper.type !== 'Function' || wrapper.filePath !== file || !wrapper.declarationRange)
      return;
    const slot = consumer.identityReturns?.parameters[sourceRangeKey(wrapper.declarationRange)];
    const product =
      slot === undefined ? factoryProduct(wrapper, site, indexes, targets, calls) : undefined;
    if (
      (slot === undefined && !product) ||
      (getLanguageFromFilename(file) === SupportedLanguages.TypeScript &&
        rejectsFunctionCall(wrapper, site, indexes, file))
    )
      return;
    const caller = resolveCallerGraphId(
      site.callerScope ?? site.inScope,
      indexes,
      lookup,
      site.atRange,
    );
    const id = resolveDefGraphId(file, wrapper, lookup);
    if (!caller || !id) return;
    const key = referenceEdgeKey('CALLS', caller, id, site);
    if (graph.getRelationship('rel:' + key)?.reason !== 'callable-value-flow') return;
    return slot === undefined ? product : forwardedArgumentTarget(site, consumer, slot, indexes);
  }

  function emitResult(site: ReferenceSite, consumer: Consumer, next: SavedCallable | undefined) {
    let use = consumer.uses[sourceRangeKey(site.atRange)];
    for (let depth = 0; next && use && depth < MAX_CHAIN_DEPTH; depth++) {
      if (typeof use === 'string') {
        consumer.saved ??= new Map();
        consumer.saved.set(use, next);
        return;
      }
      const { arity, argumentTypes, ...atRange } = use;
      const call: ReferenceSite = {
        kind: 'call',
        callForm: 'free',
        inScope: site.inScope,
        callerScope: site.callerScope,
        name: next.def.qualifiedName ?? site.name,
        atRange,
        arity,
        argumentTypes,
      };
      const selected = selectedInvocation(next, call, indexes, consumer.file.filePath);
      if (!selected) return;
      if (selected !== next.def)
        recordSourceBinding?.(call, sourceBindingForDefinition(selected, 'free-call'));
      tryEmitEdge(graph, indexes, lookup, call, next.def, 'returned-callable', seen);
      use = consumer.uses[sourceRangeKey(use)];
      if (use) next = factoryProduct(next.def, call, indexes, targets, calls, next.annotation);
    }
  }

  for (const [site, binding] of sourceBindings) {
    const target =
      binding.status === 'blocked' && binding.basis === 'lexical-name-claim'
        ? aliasedWrapperResult(site)
        : returnedTarget(site, binding, indexes, targets, calls);
    if (!target) continue;
    const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
    const consumer = file && calls.get(file);
    if (!consumer) continue;
    emitResult(site, consumer, target);
  }

  for (const { site, target, consumer } of savedInvocations(calls.values(), indexes)) {
    tryEmitEdge(graph, indexes, lookup, site, target.def, 'returned-callable', seen);
    if (consumer.uses[sourceRangeKey(site.atRange)])
      emitResult(
        site,
        consumer,
        factoryProduct(target.def, site, indexes, targets, calls, target.annotation),
      );
  }
};
