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
import { isKotlinCheckedReceiver, KOTLIN_LAMBDA } from './argument-types.js';
import { kotlinArityCompatibility } from './arity.js';
import { bindMembersOfCast } from './casts.js';
import { acceptsLambda, declarationTypeScope } from './conversion-rank.js';
import {
  hiddenKotlinMember,
  isInnerKotlinExtension,
  kotlinClassScope,
  kotlinImplicitReceivers,
} from './implicit-receivers.js';
import { nonCallableTypes, resolvedLambdaTailName } from './lambda-types.js';
import { extensionReceiver, isKotlinMemberExtension } from './receiver-binding.js';
import { isKotlinSafeCall, kotlinLambdaReceivers } from './capture-side-channel.js';
import { kotlinWrittenType } from './interpret.js';
import {
  kotlinTypeAccepts,
  kotlinTypeOwner,
  kotlinTypeWithMember,
  visibleKotlinExtensions,
} from './member-lookup.js';
import { EXTENSION_RECEIVERS } from './standard-types.js';

/** An argument by its label, or else by its position. A trailing lambda is the last one. */
type ArgumentSlot = string | number | null;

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
  /** Where the call passes the lambda, and the receiver of `with`. */
  readonly lambdaSlot: ArgumentSlot;
  readonly receiverSlot?: ArgumentSlot;
  /** `kotlin.with(dog)`: only a variable named `kotlin` makes it another function. */
  readonly inPackage?: true;
  /** `dog!!`, or an argument already checked for null. A member call records its own. */
  readonly nonNull?: true;
}

/** Stands for a `this` whose type is not known. No type can be written this way. */
export const KOTLIN_UNKNOWN_THIS = '#unknown';

const TRAILING = null;
const MEMBER_SCOPE_FUNCTIONS = new Set(['run', 'apply']);
const PLAIN_NAME = /^[\p{L}_][\p{L}\p{Nd}_]*$/u;

const parts = (node: SyntaxNode): SyntaxNode[] =>
  node.namedChildren.filter((child) => !child.isExtra);

/** A call that looks like a standard scope function, and what its `this` is read from. */
export interface KotlinScopeFunctionCall {
  readonly lambda: SyntaxNode;
  readonly call: SyntaxNode;
  readonly receiver: SyntaxNode;
  readonly lambdaSlot: ArgumentSlot;
  readonly receiverSlot?: ArgumentSlot;
  readonly inPackage?: true;
}

interface CallArgument {
  readonly slot: ArgumentSlot;
  readonly label?: string;
  readonly value: SyntaxNode | undefined;
}

/** The arguments of a call as written. A trailing lambda is the last one. */
function callArguments(call: SyntaxNode): CallArgument[] {
  const suffix = parts(call).at(-1);
  if (suffix?.type !== 'call_suffix') return [];
  return parts(suffix).flatMap((group): CallArgument[] => {
    if (group.type === 'annotated_lambda') return [{ slot: TRAILING, value: lambdaOf(group) }];
    if (group.type !== 'value_arguments') return [];
    return parts(group).map((argument, index) => {
      const named = argument.children.some((child) => child.type === '=');
      const label = named ? parts(argument)[0]?.text : undefined;
      return { slot: label ?? index, label, value: parts(argument).at(-1) };
    });
  });
}

const lambdaOf = (node: SyntaxNode | undefined): SyntaxNode | undefined =>
  node?.type === 'annotated_lambda' || node?.type === 'parenthesized_expression'
    ? lambdaOf(parts(node).at(-1))
    : node?.type === 'lambda_literal'
      ? node
      : undefined;

/** The arguments of `with(receiver, block)` or `run(block)`, in that order. */
function standardArguments(call: SyntaxNode, parameters: readonly string[]) {
  const found = new Map<string, CallArgument>();
  for (const [index, argument] of callArguments(call).entries()) {
    const name = argument.slot === TRAILING ? 'block' : (argument.label ?? parameters[index]);
    if (!name || !parameters.includes(name) || found.has(name)) return undefined;
    found.set(name, argument);
  }
  return found.size === parameters.length ? found : undefined;
}

/**
 * The scope function calls of a file by the node of their lambda. Read from the call down,
 * because asking a deeply nested lambda for its parents is slow.
 */
export function kotlinScopeFunctionCalls(root: SyntaxNode): Map<number, KotlinScopeFunctionCall> {
  const calls = new Map<number, KotlinScopeFunctionCall>();
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = parts(call)[0];
    let from: SyntaxNode | undefined;
    let name = callee;
    if (callee?.type === 'navigation_expression') {
      const suffix = parts(callee)[1];
      from = parts(callee)[0];
      name = suffix?.type === 'navigation_suffix' ? parts(suffix).at(-1) : undefined;
    }
    if (name?.type !== 'simple_identifier') continue;
    const isWith = name.text === 'with';
    if (isWith ? from && from.text !== 'kotlin' : !from || !MEMBER_SCOPE_FUNCTIONS.has(name.text))
      continue;
    const found = standardArguments(call, isWith ? ['receiver', 'block'] : ['block']);
    const block = found?.get('block');
    const lambda = lambdaOf(block?.value);
    const receiver = isWith ? found?.get('receiver')?.value : from;
    // These lambdas take no parameter.
    if (!block || !lambda || !receiver || parts(lambda)[0]?.type === 'lambda_parameters') continue;
    calls.set(lambda.id, {
      lambda,
      call,
      receiver,
      lambdaSlot: block.slot,
      ...(isWith && { receiverSlot: found?.get('receiver')?.slot }),
      ...(isWith && from && { inPackage: true }),
    });
  }
  return calls;
}

export function captureKotlinLambdaReceiver(
  { lambda, call, receiver, ...slots }: KotlinScopeFunctionCall,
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
    ...slots,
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

/**
 * The written type of a property, or of a method that has no overloads. `null` when there
 * is such a member without a known type.
 */
function memberType(
  owner: SymbolDefinition,
  step: MixedChainStep,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | null | undefined {
  const name = step.name;
  if (!name) return undefined;
  for (const id of [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]) {
    const def = scopes.defs.get(id);
    const scope = def && kotlinClassScope(def, scopes);
    if (!scope) continue;
    if (step.kind === 'field') {
      const type = scope.typeBindings.get(name);
      if (type && type.source !== 'return-annotation') return type;
      if (model.fields.lookupAllByOwner(id, name).length) return null;
      continue;
    }
    const methods = model.methods.lookupAllByOwner(id, name);
    if (!methods.length) continue;
    const spelling = methods.length === 1 ? methods[0].returnType : undefined;
    return spelling ? kotlinWrittenType(spelling, scope.id, scope.range) : null;
  }
  return undefined;
}

/** The type of a bare `cat` or `cat()` that a receiver around it has. */
function receiverMemberType(
  step: MixedChainStep,
  claim: ReturnType<typeof lookupNameClaim>,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | null | undefined {
  const kind = claim.scope?.kind;
  if (kind && kind !== 'Class' && kind !== 'Module') return undefined;
  for (const { scope, types } of kotlinImplicitReceivers(from, scopes)) {
    // The name itself leads to what this class declares.
    if (claim.scope?.id === scope.id) return undefined;
    for (const receiver of types) {
      const owner = 'rawName' in receiver ? kotlinTypeOwner(receiver, scopes).definition : receiver;
      const type = owner && memberType(owner, step, scopes, model);
      if (type !== undefined) return type;
    }
  }
  return undefined;
}

/** The result of `make()`, or the class that `Dog()` constructs. */
function calleeType(
  name: string,
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | null | undefined {
  const position = site.atRange;
  const claim = lookupNameClaim(from, name, scopes, { position, purpose: 'value', callee: true });
  const member = receiverMemberType({ kind: 'call', name }, claim, from, scopes, model);
  if (member !== undefined) return member;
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

/** Is the name declared where the call can see it? The module also lists its functions' locals. */
function isDeclared(
  name: string,
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  const claim = lookupNameClaim(from, name, scopes, { position: site.atRange });
  const { scope, bindings } = claim;
  if (!bindings.length || scope?.kind !== 'Module') return claim.status !== 'absent';
  return bindings.some(
    ({ def, origin }) =>
      origin !== 'local' || scope.ownedDefs.some((own) => own.nodeId === def.nodeId),
  );
}

function baseType(
  name: string,
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | null | undefined {
  const position = site.atRange;
  const claim = lookupNameClaim(from, name, scopes, { position });
  const member = receiverMemberType({ kind: 'field', name }, claim, from, scopes, model);
  return member !== undefined ? member : findReceiverTypeBinding(from, name, scopes, { position });
}

function receiverType(
  file: string,
  fact: KotlinLambdaReceiver,
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): TypeRef | undefined {
  let type: TypeRef | null | undefined;
  if (fact.callee) type = calleeType(fact.callee, site, from, scopes, model);
  else if (fact.base) {
    type = baseType(fact.base, site, from, scopes, model);
    for (const step of fact.steps ?? []) {
      const { kind, name } = step;
      if (type && name && (kind === 'field' || kind === 'call'))
        type = kotlinTypeWithMember(type, { kind, name }, site, scopes, model);
      const owner = type && kotlinTypeOwner(type, scopes).definition;
      type = owner && memberType(owner, step, scopes, model);
    }
  }
  // The file's own guess goes by name only, so it cannot replace a member that was found.
  if (type === null) return undefined;
  type ??= fact.type ? kotlinWrittenType(fact.type, from, fact.lambda) : undefined;
  const nonNull = fact.nonNull || isKotlinSafeCall(file, site.atRange);
  return nonNull && type?.declaredSpelling?.endsWith('?')
    ? { ...type, declaredSpelling: type.declaredSpelling.replace(/\?+$/, '') }
    : type;
}

type Verdict = boolean | undefined;

/** Yes if one answer is yes, and open if one answer is. */
const anyOf = (verdicts: readonly Verdict[]): Verdict =>
  verdicts.includes(true) || (verdicts.includes(undefined) ? undefined : false);

/** The written type of the parameter that an argument goes to. */
function parameterAt(def: SymbolDefinition, slot: ArgumentSlot) {
  const types = def.declaredParameterTypes ?? def.parameterTypes;
  const last = (def.parameterCount ?? 0) - 1;
  let index = slot ?? last;
  if (typeof index === 'string') index = def.parameterNames?.indexOf(index) ?? -1;
  return { type: types?.[index], isLast: index === last };
}

function takesLambda(def: SymbolDefinition, slot: ArgumentSlot): Verdict {
  const { type, isLast } = parameterAt(def, slot);
  const plain = type?.replace(/\?$/, '');
  if (def.typeParameters?.some(({ name }) => name === plain)) return true;
  const verdict = type ? acceptsLambda(type, KOTLIN_LAMBDA) : undefined;
  if (verdict !== undefined) return verdict;
  // A class, an alias or an interface with one method was looked up where it is declared.
  const tail = isLast ? resolvedLambdaTailName(def) : undefined;
  if (tail !== undefined) return tail !== false;
  if (type?.includes('->')) return true;
  return plain && nonCallableTypes.has(plain) ? false : undefined;
}

/** Can the call reach a function of the project instead of the standard one? */
function isReplaced(
  fact: KotlinLambdaReceiver,
  site: ReferenceSite,
  type: TypeRef | undefined,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): Verdict {
  const hidden = hiddenKotlinMember(from, scopes);
  const accepts = (def: SymbolDefinition): Verdict => {
    if (hidden(def) || kotlinArityCompatibility(def, site) === 'incompatible') return false;
    const takes = [takesLambda(def, fact.lambdaSlot)];
    if (fact.receiverSlot !== undefined) {
      const { type: formal } = parameterAt(def, fact.receiverSlot);
      const scope = formal && declarationTypeScope(def, scopes);
      takes.push(
        scope
          ? kotlinTypeAccepts(kotlinWrittenType(formal, scope, fact.lambda), def, type, scopes)
          : undefined,
      );
    }
    if (takes.includes(false)) return false;
    return takes.includes(undefined) ? undefined : true;
  };
  const invokes = (property: TypeRef | null | undefined): Verdict => {
    if (!property) return undefined;
    if (property.declaredSpelling?.includes('->')) return true;
    const { definition, key } = kotlinTypeOwner(property, scopes);
    if (EXTENSION_RECEIVERS.has(key)) return false;
    if (!definition) return undefined;
    return [definition.nodeId, ...scopes.methodDispatch.mroFor(definition.nodeId)].some(
      (id) => model.methods.lookupAllByOwner(id, 'invoke').length > 0,
    );
  };
  const memberOf = (owner: SymbolDefinition): Verdict => {
    const verdicts: Verdict[] = [];
    for (const id of [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]) {
      if (model.fields.lookupAllByOwner(id, site.name).length)
        verdicts.push(
          invokes(memberType(owner, { kind: 'field', name: site.name }, scopes, model)),
        );
      // An extension in the class needs the class around the call, not before the dot.
      for (const method of model.methods.lookupAllByOwner(id, site.name))
        if (!isKotlinMemberExtension(method)) verdicts.push(accepts(method));
    }
    return anyOf(verdicts);
  };
  const reachedFrom = (receiver: TypeRef | SymbolDefinition | undefined): Verdict => {
    const extensions = visibleKotlinExtensions(site, site.name, scopes).map((def) => {
      const formal = accepts(def) !== false && extensionReceiver(def, scopes);
      if (!formal) return false;
      const taken = kotlinTypeAccepts(formal, def, receiver, scopes);
      return taken && accepts(def);
    });
    const written = receiver && 'rawName' in receiver ? receiver : undefined;
    const owner = written ? kotlinTypeOwner(written, scopes).definition : receiver;
    // Without a null check only an extension can be called.
    const nullable = written?.declaredSpelling?.endsWith('?') === true;
    const members = owner && !nullable ? memberOf(owner as SymbolDefinition) : false;
    return anyOf([members, ...extensions]);
  };
  if (site.name !== 'with') return reachedFrom(type);

  // A plain name can also be a member of any receiver around the call.
  const verdicts = kotlinImplicitReceivers(from, scopes).flatMap(({ types }) =>
    types.map(reachedFrom),
  );
  // One that does not take these arguments does not hide the next one further out.
  const lookup = { position: site.atRange, purpose: 'value', callee: true } as const;
  for (let scope: ScopeId | null | undefined = from; scope; ) {
    const claim = lookupNameClaim(scope, site.name, scopes, lookup);
    if (claim.status === 'absent') break;
    for (const { def } of claim.bindings) {
      if (extensionReceiver(def, scopes) && def.type === 'Function') continue;
      if (def.type === 'Function' || def.type === 'Method') verdicts.push(accepts(def));
      else if (isClassLike(def.type)) verdicts.push(undefined);
      else verdicts.push(invokes(findReceiverTypeBinding(scope, site.name, scopes, lookup)));
    }
    if (!claim.bindings.length) verdicts.push(undefined);
    scope = claim.scope?.parent;
  }
  return anyOf(verdicts);
}

/**
 * A function in the lambda was given the class around it as `this` when it was read. It has
 * the `this` of the lambda, unless it declares a receiver.
 */
function inheritLambdaThis(
  file: ParsedFile,
  lambdas: ReadonlySet<ScopeId>,
  scopes: ScopeResolutionIndexes,
): void {
  const tree = scopes.scopeTree;
  for (const scope of file.scopes) {
    if (scope.kind !== 'Function' || !scope.typeBindings.has('this')) continue;
    if (scope.ownedDefs.some(isInnerKotlinExtension)) continue;
    for (let at = tree.getParent(scope.id); at; at = tree.getParent(at.id)) {
      if (at.kind === 'Class' || at.kind === 'Module') break;
      // The function in between has the right one already.
      if (at.kind === 'Function' && at.typeBindings.has('this')) break;
      if (!lambdas.has(at.id)) continue;
      (scope.typeBindings as Map<string, TypeRef>).delete('this');
      break;
    }
  }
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
  const lambdaScope = (fact: KotlinLambdaReceiver) =>
    makeScopeId({ filePath: file.filePath, range: fact.lambda, kind: 'Block' });
  inheritLambdaThis(file, new Set(facts.map(lambdaScope)), scopes);
  // An outer lambda comes first, so that `with(this)` inside it reads its receiver.
  for (const fact of facts) {
    const site = calls.get(fact.call);
    const scope = scopes.scopeTree.getScope(lambdaScope(fact));
    if (!site || !scope?.parent) continue;
    const isPackage = !isKotlinVariable(site, scope.parent, scopes, model);
    // `kotlin.run { … }` is the function without a receiver.
    if (fact.inPackage ? !isPackage : fact.base === 'kotlin' && !fact.steps && isPackage) continue;
    const type = receiverType(file.filePath, fact, site, scope.parent, scopes, model);
    const replaced = fact.inPackage
      ? false
      : isReplaced(fact, site, type, scope.parent, scopes, model);
    if (replaced) continue;
    const bindings = scope.typeBindings as Map<string, TypeRef>;
    const known =
      replaced === false &&
      type &&
      (kotlinTypeOwner(type, scopes).definition || EXTENSION_RECEIVERS.has(type.rawName));
    // An unknown receiver still hides the `this` around the lambda.
    const bound = known ? type : kotlinWrittenType(KOTLIN_UNKNOWN_THIS, scope.id, fact.lambda);
    bindings.set('this', bound);
    // `it` belongs to a lambda further out: this one has no parameter.
    if (replaced === false) bindings.delete('it');
    const { startLine, startCol } = fact.lambda;
    bindMembersOfCast(
      file,
      scope,
      'this',
      { from: { startLine, startCol }, type: bound },
      scopes,
      model,
    );
  }
}

/** Is `kotlin` a variable here, and not the package? */
function isKotlinVariable(
  site: ReferenceSite,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): boolean {
  return (
    isDeclared('kotlin', site, from, scopes) || !!baseType('kotlin', site, from, scopes, model)
  );
}
