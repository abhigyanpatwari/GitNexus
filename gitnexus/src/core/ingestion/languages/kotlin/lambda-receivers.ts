/**
 * The implicit receiver of a standard scope function: inside `with(dog) { … }`,
 * `dog.run { … }` and `dog.apply { … }`, `this` is the dog.
 *
 * The captures record what the receiver is read from. Its type, and whether the name
 * means the standard function at all, are known only once the files are linked.
 */

import {
  makeScopeId,
  type MixedChainStep,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import {
  findReceiverTypeBinding,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { nodeToCapture, sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  extractMixedChain,
  unwrapTransparentReceiver,
  type ElementIndexEvidence,
} from '../../utils/call-analysis.js';
import { isKotlinCheckedReceiver } from './argument-types.js';
import { kotlinArityCompatibility } from './arity.js';
import { isKotlinSafeCall, kotlinLambdaReceivers } from './capture-side-channel.js';
import { normalizeKotlinType } from './interpret.js';
import { kotlinTypeOwner, visibleKotlinExtensions } from './member-lookup.js';
import { isKotlinStaticOnly } from './owners.js';
import { EXTENSION_RECEIVERS } from './standard-types.js';

/** What a scope function's receiver is read from. At most one source is exact. */
export interface KotlinLambdaReceiver {
  readonly lambda: Range;
  /** Range key of the call to the scope function. */
  readonly call: string;
  /** A variable or `this`, and the members read from it: `dog`, `this.owner.dog()`. */
  readonly base?: string;
  readonly steps?: readonly MixedChainStep[];
  /** A function or class called by its plain name, `Dog()`. */
  readonly callee?: string;
  /** The type this file alone gives the expression. */
  readonly type?: string;
  /** `dog!!`, or an argument already checked for null. A member call records its own. */
  readonly nonNull?: true;
}

/** Stands for a `this` whose type is not known. No type can be written this way. */
export const KOTLIN_UNKNOWN_THIS = '#unknown';

const MEMBER_SCOPE_FUNCTIONS = new Set(['run', 'apply']);
const PLAIN_NAME = /^[\p{L}_][\p{L}\p{Nd}_]*$/u;

const parts = (node: SyntaxNode): SyntaxNode[] =>
  node.namedChildren.filter((child) => !child.isExtra);

/** A call that looks like a standard scope function, and what its `this` is read from. */
export interface KotlinScopeFunctionCall {
  readonly lambda: SyntaxNode;
  readonly call: SyntaxNode;
  readonly receiver: SyntaxNode;
}

/** The arguments of a call, if the last one is a lambda. */
function lambdaArguments(
  call: SyntaxNode,
): { lambda: SyntaxNode; before: SyntaxNode[] } | undefined {
  const suffix = parts(call).at(-1);
  if (suffix?.type !== 'call_suffix') return undefined;
  const groups = parts(suffix);
  const list = groups.find((child) => child.type === 'value_arguments');
  const before = list ? parts(list) : [];
  const last = groups.at(-1)?.type === 'annotated_lambda' ? groups.at(-1) : before.pop();
  const lambda = last && parts(last).find((child) => child.type === 'lambda_literal');
  // These lambdas take no parameter.
  if (!lambda || lambda.namedChildren.some((child) => child.type === 'lambda_parameters'))
    return undefined;
  return { lambda, before };
}

/**
 * The scope function calls of a file by the node of their lambda. Read from the call down,
 * because asking a deeply nested lambda for its parents is slow.
 */
export function kotlinScopeFunctionCalls(root: SyntaxNode): Map<number, KotlinScopeFunctionCall> {
  const calls = new Map<number, KotlinScopeFunctionCall>();
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = parts(call)[0];
    let receiver: SyntaxNode | undefined;
    let count = 0;
    if (callee?.type === 'simple_identifier') {
      if (callee.text !== 'with') continue;
      count = 1;
    } else if (callee?.type === 'navigation_expression') {
      const [from, suffix] = parts(callee);
      const name = suffix?.type === 'navigation_suffix' ? parts(suffix).at(-1) : undefined;
      if (!name || !MEMBER_SCOPE_FUNCTIONS.has(name.text)) continue;
      // `kotlin.run { … }` is the function without a receiver.
      if (from.type === 'simple_identifier' && from.text === 'kotlin') continue;
      receiver = from;
    } else continue;
    const found = lambdaArguments(call);
    if (found?.before.length !== count) continue;
    if (count) {
      const argument = parts(found.before[0]);
      if (argument.length !== 1) continue;
      receiver = argument[0];
    }
    if (receiver) calls.set(found.lambda.id, { lambda: found.lambda, call, receiver });
  }
  return calls;
}

export function captureKotlinLambdaReceiver(
  { lambda, call, receiver }: KotlinScopeFunctionCall,
  typeOf: (expression: SyntaxNode) => string | undefined,
  /** Two functions of this file have the name but not the result type. */
  isAmbiguous: (callee: string) => boolean,
  indexOperand: ElementIndexEvidence,
): KotlinLambdaReceiver {
  const argument = receiver.nextNamedSibling?.type !== 'navigation_suffix';
  const nonNull =
    /!!\s*\)*$/.test(receiver.text) || (argument && isKotlinCheckedReceiver(receiver));
  const value = unwrapTransparentReceiver(receiver);
  const type = typeOf(value);
  const facts = {
    lambda: nodeToCapture('', lambda).range,
    call: sourceRangeKey(nodeToCapture('', call).range),
    ...(type && { type }),
    ...(nonNull && { nonNull }),
  };
  if (value.type === 'simple_identifier' || value.text === 'this')
    return { ...facts, base: value.text };
  const callee = value.type === 'call_expression' ? parts(value)[0] : undefined;
  if (callee?.type === 'simple_identifier')
    return isAmbiguous(callee.text) ? facts : { ...facts, callee: callee.text };
  const chain = extractMixedChain(value, undefined, indexOperand);
  const base = chain?.baseReceiverName;
  if (base && PLAIN_NAME.test(base) && chain.chain.every((step) => step.name))
    return { ...facts, base, steps: chain.chain };
  return facts;
}

function classScope(def: SymbolDefinition, scopes: ScopeResolutionIndexes): Scope | undefined {
  if (!def.declarationRange) return undefined;
  return scopes.scopeTree.getScope(
    makeScopeId({ filePath: def.filePath, range: def.declarationRange, kind: 'Class' }),
  );
}

/** The written type of a property, or of a method that has no overloads. */
function memberType(
  owner: SymbolDefinition,
  step: MixedChainStep,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | undefined {
  const name = step.name;
  if (!name) return undefined;
  for (const id of [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]) {
    const def = scopes.defs.get(id);
    const scope = def && classScope(def, scopes);
    if (!scope) continue;
    if (step.kind === 'field') {
      const type = scope.typeBindings.get(name);
      if (type && type.source !== 'return-annotation') return type;
      if (model.fields.lookupAllByOwner(id, name).length) return undefined;
      continue;
    }
    const methods = model.methods.lookupAllByOwner(id, name);
    if (!methods.length) continue;
    const spelling = methods.length === 1 ? methods[0].returnType : undefined;
    return spelling ? writtenType(spelling, scope.id, scope.range) : undefined;
  }
  return undefined;
}

function writtenType(spelling: string, scope: ScopeId, range: Range): TypeRef {
  return {
    rawName: normalizeKotlinType(spelling),
    declaredSpelling: spelling,
    bindingRange: range,
    declaredAtScope: scope,
    source: 'self',
  };
}

/** The result of `make()`, or the class that `Dog()` constructs. */
function calleeType(
  name: string,
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
): TypeRef | undefined {
  const position = site.atRange;
  const claim = lookupNameClaim(from, name, scopes, { position, purpose: 'value', callee: true });
  const [binding, ...others] = claim.bindings;
  if (others.length) return undefined;
  if (binding && !isClassLike(binding.def.type))
    return binding.def.type === 'Function'
      ? findReceiverTypeBinding(from, name, scopes, { position })
      : undefined;
  // A class from a star import has no binding of its own.
  if (!binding && claim.status !== 'absent') return undefined;
  return { rawName: name, bindingRange: site.atRange, declaredAtScope: from, source: 'self' };
}

/** A property of an outer lambda's receiver hides one of the class around it. */
function baseType(
  name: string,
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | undefined {
  const position = site.atRange;
  const claim = lookupNameClaim(from, name, scopes, { position });
  const local = claim.scope && claim.scope.kind !== 'Class' && claim.scope.kind !== 'Module';
  const tree = scopes.scopeTree;
  for (let at = tree.getScope(from); !local && at?.kind === 'Block'; at = tree.getParent(at.id)) {
    const receiver = at.typeBindings.get('this');
    const owner = receiver && kotlinTypeOwner(receiver, scopes).definition;
    const type = owner && memberType(owner, { kind: 'field', name }, scopes, model);
    if (type) return type;
  }
  return findReceiverTypeBinding(from, name, scopes, { position });
}

function receiverType(
  file: string,
  fact: KotlinLambdaReceiver,
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | undefined {
  let type: TypeRef | undefined;
  if (fact.callee) type = calleeType(fact.callee, site, from, scopes);
  else if (fact.base) {
    type = baseType(fact.base, site, from, scopes, model);
    for (const step of fact.steps ?? []) {
      const owner = type && kotlinTypeOwner(type, scopes).definition;
      type = owner && memberType(owner, step, scopes, model);
    }
  }
  type ??= fact.type ? writtenType(fact.type, from, fact.lambda) : undefined;
  const nonNull = fact.nonNull || isKotlinSafeCall(file, site.atRange);
  return nonNull && type?.declaredSpelling?.endsWith('?')
    ? { ...type, declaredSpelling: type.declaredSpelling.replace(/\?+$/, '') }
    : type;
}

/** Could the call reach a function of the project instead of the standard one? */
function isReplaced(
  site: ReferenceSite,
  receiver: SymbolDefinition | undefined,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): boolean {
  const accepts = (def: SymbolDefinition) => kotlinArityCompatibility(def, site) !== 'incompatible';
  const hasMember = (owner: SymbolDefinition) =>
    [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)].some(
      (id) =>
        model.fields.lookupAllByOwner(id, site.name).length > 0 ||
        model.methods
          .lookupAllByOwner(id, site.name)
          .some((method) => !isKotlinStaticOnly(method) && accepts(method)),
    );
  if (visibleKotlinExtensions(site, site.name, scopes).some(accepts)) return true;
  if (site.name !== 'with') return receiver !== undefined && hasMember(receiver);

  const claim = lookupNameClaim(from, site.name, scopes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
  });
  if (claim.status !== 'absent' && !claim.bindings.length) return true;
  const callable = ['Function', 'Method'];
  if (claim.bindings.some(({ def }) => !callable.includes(def.type) || accepts(def))) return true;
  // A plain name can also be a member of any receiver around the call.
  for (let scope = scopes.scopeTree.getScope(from); scope; ) {
    const type = scope.typeBindings.get('this');
    const owner = type
      ? kotlinTypeOwner(type, scopes).definition
      : scope.kind === 'Class'
        ? scope.ownedDefs.find((def) => isClassLike(def.type))
        : undefined;
    if (owner && hasMember(owner)) return true;
    scope = scopes.scopeTree.getParent(scope.id);
  }
  return false;
}

/** Binds `this` in the lambda of every standard scope function. */
export function bindKotlinLambdaReceivers(
  file: ParsedFile,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel | undefined,
): void {
  const facts = kotlinLambdaReceivers.get(file.filePath);
  if (!facts || !model) return;
  const wanted = new Set(facts.map((fact) => fact.call));
  const calls = new Map<string, ReferenceSite>();
  for (const site of file.referenceSites) {
    if (site.kind !== 'call' || (site.name !== 'with' && !MEMBER_SCOPE_FUNCTIONS.has(site.name)))
      continue;
    const key = sourceRangeKey(site.atRange);
    if (wanted.has(key)) calls.set(key, site);
  }
  // An outer lambda comes first, so that `with(this)` inside it reads its receiver.
  for (const fact of facts) {
    const site = calls.get(fact.call);
    const scope = scopes.scopeTree.getScope(
      makeScopeId({ filePath: file.filePath, range: fact.lambda, kind: 'Block' }),
    );
    if (!site || !scope?.parent) continue;
    const type = receiverType(file.filePath, fact, site, scope.parent, scopes, model);
    const owner = type && kotlinTypeOwner(type, scopes).definition;
    if (isReplaced(site, owner, scope.parent, scopes, model)) continue;
    const bindings = scope.typeBindings as Map<string, TypeRef>;
    const known = type && (owner || EXTENSION_RECEIVERS.has(type.rawName));
    // An unknown receiver still hides the `this` around the lambda.
    bindings.set('this', known ? type : writtenType(KOTLIN_UNKNOWN_THIS, scope.id, fact.lambda));
    // `it` belongs to a lambda further out: this one has no parameter.
    bindings.delete('it');
  }
}
