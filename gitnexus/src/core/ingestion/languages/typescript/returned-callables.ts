import {
  buildRangeLookup,
  rangesEqual,
  rangesOverlap,
  soleBindingDefinition,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { tryEmitEdge } from '../../scope-resolution/graph-bridge/edges.js';
import type { SourceBindingResolution } from '../../scope-resolution/source-binding-resolution.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';

import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { immutableAliasTarget } from './callable-aliases.js';

import { directFactoryReturn, factoryResultUse } from './default-factory.js';

import { declarationScope } from './module-kind.js';
import { beforeEval } from './script-scope.js';

/** Store source spans only. The inner call and the returned closure can live in different files. */
export interface ReturnedCallables {
  /** Returned expression to its immutable factory. */
  factories?: Record<string, string>;
  /** Inner call to the full invocation or the name range of an immutable result. */
  calls?: Record<string, Range | string>;
  /** A with body or a sloppy function whose direct eval can introduce local names. */
  dynamicScopes?: Record<string, Range & { evalAt?: Range }>;
  /** Local copies whose value can be reassigned by direct eval. */
  mutableAliases?: Record<string, true>;
}

export function captureFactoryReturn(facts: ReturnedCallables, value: SyntaxNode, at: Range) {
  const parent = value.parent;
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
  if (
    !files.some((file) => declarationScope(file.captureSideChannel)?.returnedCallables?.factories)
  )
    return;
  for (const file of files) {
    const calls = declarationScope(file.captureSideChannel)?.returnedCallables?.calls;
    if (!calls) continue;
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

interface Consumer {
  readonly file: ParsedFile;
  readonly uses: NonNullable<ReturnedCallables['calls']>;
  saved?: Map<string, SymbolDefinition>;
}

function indexReturnedCallables(files: readonly ParsedFile[]) {
  const calls = new Map<string, Consumer>();
  const targets = new Map<string, SymbolDefinition>();
  for (const file of files) {
    const facts = declarationScope(file.captureSideChannel)?.returnedCallables;
    if (facts?.calls) calls.set(file.filePath, { file, uses: facts.calls });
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

/** Preserve cached sites and withhold uncertain calls from both resolution paths. */
export const blockDynamicCalls: NonNullable<ScopeResolver['resolveDependentReferences']> = (
  files,
  indexes,
) => {
  const replacements = new Map<string, readonly ReferenceSite[]>();
  for (const file of files) {
    const lookup = dynamicScopesAt(file);
    if (!lookup) continue;
    const remaining = file.referenceSites.filter(
      (site) => site.kind !== 'call' || !dynamicLookup(lookup, file, site, indexes),
    );
    if (remaining.length !== file.referenceSites.length) replacements.set(file.filePath, remaining);
  }
  return replacements;
};

function savedDeclaration(site: ReferenceSite, file: ParsedFile, indexes: ScopeResolutionIndexes) {
  const claim = lookupNameClaim(site.inScope, site.name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (claim.status !== 'resolved' || claim.scope?.filePath !== file.filePath) return;
  const declared = soleBindingDefinition(claim.bindings);
  if (!declared) return;
  const at = claim.typeBinding?.bindingRange;
  const aliases = at && declarationScope(file.captureSideChannel)?.valueAliases;
  if (!at || !aliases?.[sourceRangeKey(at)]) return declared;
  const original = immutableAliasTarget(claim.scope.id, at, indexes, file.filePath, aliases);
  if (original && !('qualified' in original) && original.status === 'resolved')
    return soleBindingDefinition(original.bindings);
}

/** A closure can capture the constant, while a nearer binding can hide it. */
function* savedInvocations(consumers: Iterable<Consumer>, indexes: ScopeResolutionIndexes) {
  for (const { file, saved } of consumers) {
    if (!saved) continue;
    for (const site of file.referenceSites) {
      if (site.kind !== 'call' || site.callForm !== 'free') continue;
      const local = savedDeclaration(site, file, indexes);
      if (!local || local.filePath !== file.filePath || !local.nameRange) continue;
      const target = saved.get(sourceRangeKey(local.nameRange));
      if (target) yield { site, target };
    }
  }
}

function returnedTarget(
  site: ReferenceSite,
  binding: SourceBindingResolution,
  indexes: ScopeResolutionIndexes,
  targets: ReadonlyMap<string, SymbolDefinition>,
) {
  if (binding.status !== 'resolved' || binding.targetDefIds.length !== 1) return;
  if (site.callForm === 'member' && binding.basis !== 'receiver') return;
  const factory = indexes.defs.get(binding.targetDefIds[0]);
  if (factory?.type !== 'Function' || !factory.declarationRange) return;
  return targets.get(factory.filePath + '\0' + sourceRangeKey(factory.declarationRange));
}

/** Require a single resolved factory before attributing any call to its result. */
export const emitReturnedCalls: NonNullable<ScopeResolver['emitPostResolutionEdges']> = (
  graph,
  files,
  lookup,
  indexes,
  { sourceBindings },
) => {
  if (!sourceBindings?.size) return;
  const { calls, targets } = indexReturnedCallables(files);
  const seen = new Set<string>();
  for (const [site, binding] of sourceBindings) {
    const target = returnedTarget(site, binding, indexes, targets);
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
        target,
        'returned-callable',
        seen,
      );
    }
  }

  for (const { site, target } of savedInvocations(calls.values(), indexes)) {
    tryEmitEdge(graph, indexes, lookup, site, target, 'returned-callable', seen);
  }
};
