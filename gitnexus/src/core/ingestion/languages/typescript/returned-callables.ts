import {
  buildRangeLookup,
  getLanguageFromFilename,
  makeScopeId,
  SupportedLanguages,
  rangesEqual,
  rangesOverlap,
  soleBindingDefinition,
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
import { directFactoryReturn, factoryResultUse } from './default-factory.js';

import { declarationScope } from './module-kind.js';
import { beforeEval } from './script-scope.js';
import {
  hasCommonJsWrapper,
  isChangedModuleValue,
  wrappedCallTargets,
  type PublishedCallable,
  type WrappedCalls,
} from './module-exports.js';
import { recordCommonJsMember } from './cjs-export-receiver.js';
import type { ReceiverFacts } from './awaited.js';
import { rejectsFunctionCall } from './call-arguments.js';
import { projectionDeclarations } from './projection-declarations.js';

/** Store source spans only. The inner call and the returned closure can live in different files. */
export interface ReturnedCallables {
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
  /** Returned expression to its immutable factory. */
  factories?: Record<string, string>;
  /** Synchronous wrappers and stable local function arguments, by implementation range. */
  identityReturns?: {
    parameters: Record<string, number>;
    targets: Record<string, true>;
    /** A private literal method forwards a binding at this exact invocation. */
    members?: Record<string, number>;
  };
  /** Inner call to the full invocation or the name range of an immutable result. */
  calls?: Record<string, Range | string>;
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
  const use = factoryResultUse(inner);
  if (!use) return;
  facts.calls ??= {};
  facts.calls[sourceRangeKey(at)] = use;
}

/** Request the resolver's exact binding for possible invocations of returned functions. */
export function* returnedCallBindingSites(files: readonly ParsedFile[]): Iterable<ReferenceSite> {
  const factories = files.some(
    (file) => declarationScope(file.captureSideChannel)?.returnedCallables?.factories,
  );
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel)?.returnedCallables;
    const calls = facts?.calls;
    if (!calls || (!factories && !facts.identityReturns)) continue;
    for (const site of file.referenceSites) {
      if (
        site.kind === 'call' &&
        (site.callForm === 'free' || site.callForm === 'member') &&
        calls[sourceRangeKey(site.atRange)]
      )
        yield site;
    }
  }
}

interface SavedCallable {
  readonly def: SymbolDefinition;
  readonly annotation?: NonNullable<ReceiverFacts['annotatedCallables']>[string];
}

interface Consumer {
  readonly file: ParsedFile;
  readonly uses: NonNullable<ReturnedCallables['calls']>;
  readonly identityReturns?: ReturnedCallables['identityReturns'];
  saved?: Map<string, SavedCallable>;
}

function indexReturnedCallables(files: readonly ParsedFile[]) {
  const calls = new Map<string, Consumer>();
  const targets = new Map<string, SymbolDefinition>();
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel)?.returnedCallables;
    if (facts?.calls || facts?.identityReturns)
      calls.set(file.filePath, {
        file,
        uses: facts.calls ?? {},
        identityReturns: facts.identityReturns,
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
    if (!target || !(isChangedModuleValue(target.def) || wrappers?.exports.has(target.def)))
      continue;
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
    if (site.callForm !== 'free') return false;
    const claim = lookupNameClaim(site.inScope, site.name, indexes, {
      purpose: 'value',
      position: site.atRange,
    });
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
    if (!lookup && !pending && !changed) continue;
    const remaining = file.referenceSites.filter(
      (site) =>
        site.kind !== 'call' ||
        (!pending?.(site) &&
          !(lookup && dynamicLookup(lookup, file, site, indexes)) &&
          !changed?.(site)),
    );
    if (remaining.length !== file.referenceSites.length) replacements.set(file.filePath, remaining);
  }
  return replacements;
};

function savedDeclaration(
  site: Pick<ReferenceSite, 'inScope' | 'name' | 'atRange'>,
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  callable = false,
) {
  // A function-valued variable can have both a variable and a callable capture.
  function select(source: ReturnType<typeof lookupNameClaim>) {
    // A synthetic CommonJS export is not a lexical declaration of its key.
    if (callable && !source.claims.length && !source.imports.length) return;
    const single = soleBindingDefinition(source.bindings);
    if (single) return single;
    if (callable)
      return soleBindingDefinition(source.bindings.filter(({ def }) => def.type === 'Function'));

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

function savedInvocation(site: ReferenceSite, consumer: Consumer, indexes: ScopeResolutionIndexes) {
  const { file, saved, identityReturns } = consumer;
  const local = savedDeclaration(site, file, indexes);
  if (local?.def.filePath !== file.filePath || !local.def.nameRange) return;
  const result = saved?.get(sourceRangeKey(local.def.nameRange));
  const target = result?.def;
  const signature = local.annotation ?? result?.annotation;
  if (
    target?.declarationRange &&
    identityReturns?.targets[sourceRangeKey(target.declarationRange)] &&
    getLanguageFromFilename(file.filePath) === SupportedLanguages.TypeScript &&
    (signature === 'indirect' ||
      rejectsFunctionCall(target, site, indexes, file.filePath, signature))
  )
    return;
  return target;
}

/** A closure can capture the constant, while a nearer binding can hide it. */
function* savedInvocations(consumers: Iterable<Consumer>, indexes: ScopeResolutionIndexes) {
  for (const consumer of consumers) {
    if (!consumer.saved) continue;
    for (const site of consumer.file.referenceSites) {
      if (site.kind !== 'call' || site.callForm !== 'free') continue;
      const target = savedInvocation(site, consumer, indexes);
      if (target) yield { site, target };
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
  if (
    typeof uses[id] !== 'string' ||
    indexes.scopeTree.getScope(site.inScope)?.filePath !== file.filePath
  )
    return;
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

function returnedTarget(
  site: ReferenceSite,
  binding: SourceBindingResolution,
  indexes: ScopeResolutionIndexes,
  targets: ReadonlyMap<string, SymbolDefinition>,
  calls: ReadonlyMap<string, Consumer>,
) {
  if (binding.status !== 'resolved' || binding.targetDefIds.length !== 1) return;
  if (site.callForm === 'member') {
    if (binding.basis !== 'receiver') return;
    const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
    const local = file ? calls.get(file) : undefined;
    const member = local?.identityReturns?.members?.[sourceRangeKey(site.atRange)];
    if (local && member !== undefined) return forwardedArgumentTarget(site, local, member, indexes);
  }
  const factory = indexes.defs.get(binding.targetDefIds[0]);
  if (factory?.type !== 'Function' || !factory.declarationRange) return;
  const key = sourceRangeKey(factory.declarationRange);
  const target = targets.get(factory.filePath + '\0' + key);
  if (target) return { def: target };
  const consumer = calls.get(factory.filePath);
  const slot = consumer?.identityReturns?.parameters[key];
  if (!consumer || slot === undefined) return;
  if (
    binding.basis !== 'free-call' &&
    (binding.basis !== 'registry' ||
      savedDeclaration(site, consumer.file, indexes, true)?.def.nodeId !== factory.nodeId)
  )
    return;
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

/** Require a single resolved factory before attributing any call to its result. */
export const emitReturnedCalls: NonNullable<ScopeResolver['emitPostResolutionEdges']> = (
  graph,
  files,
  lookup,
  indexes,
  { sourceBindings, recordSourceBinding },
) => {
  const seen = new Set<string>();
  let written: ReturnType<typeof reassignedModuleBindings> | undefined;
  function hasChangedExport(file: ParsedFile, target: SymbolDefinition) {
    if (target.filePath === file.filePath) return false;
    written ??= reassignedModuleBindings(files);
    const names = written.get(target.filePath);
    return names === 'dynamic' || names?.has(target.qualifiedName);
  }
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
    if (!consumer?.identityReturns) return;
    const copy = savedDeclaration(site, consumer.file, indexes, true);
    if (!copy?.aliased || copy.annotation) return;
    const wrapper = copy.def;
    if (wrapper.type !== 'Function' || wrapper.filePath !== file || !wrapper.declarationRange)
      return;
    const slot = consumer.identityReturns.parameters[sourceRangeKey(wrapper.declarationRange)];
    if (
      slot === undefined ||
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
    return forwardedArgumentTarget(site, consumer, slot, indexes);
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
    const use = consumer.uses[sourceRangeKey(site.atRange)];
    if (typeof use === 'string') {
      consumer.saved ??= new Map();
      consumer.saved.set(use, target);
    } else if (use) {
      tryEmitEdge(
        graph,
        indexes,
        lookup,
        { ...site, atRange: use },
        target.def,
        'returned-callable',
        seen,
      );
    }
  }

  for (const { site, target } of savedInvocations(calls.values(), indexes)) {
    tryEmitEdge(graph, indexes, lookup, site, target, 'returned-callable', seen);
  }
};
