import {
  makeScopeId,
  type CallResultAssignmentSite,
  type CaptureMatch,
  type IndexOperand,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type SourcePosition,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import { sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import type { LocalImportFacts } from './local-loaders.js';
import type { GeneratorRead } from './iteration.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { declarationScope } from './module-kind.js';
import { immutableAliasTarget } from './callable-aliases.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { nullablePromiseArm, PROMISE_APPLICATION } from './interpret.js';

export type CallableAnnotation =
  | 'indirect'
  | 'untyped'
  | 'noncallable'
  | {
      range: ReferenceSite['atRange'];
      arity: ReturnType<typeof import('./arity-metadata.js').computeTsArityMetadata>;
      returned?: CallableAnnotation;
    };

interface FallbackOperand {
  name: string;
  read: ReferenceSite['atRange'];
  fresh?: true;
}

export interface ReceiverFacts {
  /** Explicit receiver annotations, keyed by the binding rather than the class name. */
  declaredReceivers?: Record<string, true>;
  /** A runtime extends clause carries matching JSDoc type arguments. */
  documentedBase?: true;
  callArguments?: import('./argument-evidence.js').CallEvidence;
  /** JavaScript module specifiers used only to order compiler declarations. */
  programImports?: { specifier: string; at: SourcePosition; loader?: 'import' | 'require' }[];
  /** Immutable property names, indexed by the exported identifier or the consuming call. */
  exportedKeys?: Record<string, string>;
  importedKeys?: Record<string, string>;
  /** A direct named export that can be checked against its class shape after import. */
  exportedConstructors?: Record<string, string>;
  /** A direct, argument-free construction whose value declaration is in another file. */
  importedResults?: {
    scope: ScopeId;
    name: string;
    at: ReferenceSite['atRange'];
    getter?: true;
    iteration?: string;
  }[];
  /** Method signatures sharing a body but not its arity-specific graph ID. */
  overloadBodies?: Record<string, SourcePosition>;
  /** Single return of a zero-argument method on the same instance, by declaration. */
  delegatedMethods?: Record<string, string>;
  /** Prior member writes at a receiver use. Null includes multiple or dynamic keys. */
  changedReceivers?: Record<string, string | null>;
  /** Opaque writes invalidate callbacks. For Object.assign only the final key can be proven. */
  opaqueMemberWrites?: Record<string, true | string>;
  /** Reads guarding the alternative value of a member assignment, by written key. */
  memberFallbacks?: Record<
    string,
    | (FallbackOperand & {
        mode?: 'keep' | 'assign' | 'assign-binding' | 'stored' | 'opaque';
      })
    /** Keep the chosen expression only if each possible input is callable. */
    | { read: ReferenceSite['atRange']; requires: readonly FallbackOperand[] }
  >;
  /** A type application is syntax on the call, independent of its value arguments. */
  explicitCallTypes?: Record<string, true | readonly string[]>;
  /** Assignment annotations can expose a different callable signature from the initializer. */
  annotatedCallables?: Record<string, CallableAnnotation>;
  /** Namespace import assignments can introduce both a type and a value.
   * Following them as instance assignments loses the type's declaration scope. */
  namespaceAliases?: {
    scope: ScopeId;
    name: string;
    target: string;
    range: ReferenceSite['atRange'];
    exported: boolean;
  }[];
  /** An unwrapped call starts inside the written receiver's parentheses. */
  wrappedReceiverCalls?: Record<string, string>;
  /** Exact producer under an await consumed by a member invocation. */
  awaitedReceiverCalls?: Record<string, string>;
  /** Indices applied to an exact call result without a lexical chain. */
  indexedResults?: Record<string, IndexOperand[]>;
  /** Exact producer and result branch for a member call on the first step. */
  generatorValues?: Record<
    string,
    {
      name: string;
      scope: ScopeId;
      at: ReferenceSite['atRange'];
      awaited: boolean;
      read: GeneratorRead;
      origin?: ReferenceSite['atRange'];
    }
  >;
  /** Reads in the caller that install the member invoked in a shared closure. */
  invokedArgumentTargets?: Record<
    string,
    readonly Pick<ReferenceSite, 'name' | 'inScope' | 'atRange'>[]
  >;
  /** A receiver write displaced the initializer at this call. A null
   * entry rules out the old target. A null name retains a verified copy
   * of this even when the replacement itself is unknown. */
  changedLiteralCalls?: Record<
    string,
    | {
        name: string;
        at: ReferenceSite['atRange'];
        method?: ReferenceSite['atRange'];
        /** The value is the method declared at this exact RHS range. */
        inline?: true;
        /** The invocation's local receiver is a verified copy of this. */
        onThis?: true;
      }
    | { name: null; onThis: true; inline?: never }
    | null
  >;
  /** A class constructor can install an own method before the instance escapes. */
  initializedMethods?: {
    scope: ScopeId;
    key: string;
    target: NonNullable<ReceiverFacts['changedLiteralCalls']>[string];
  }[];
  /** The first direct call on an unescaped local const, keyed by construction. */
  firstInstanceCalls?: Record<string, string>;
  /** A nested literal may supply an exact property where element access is untyped. */
  nestedLiterals?: Record<
    string,
    ReferenceSite['atRange'] & {
      indexedField?: { base: string; key: string };
      savedValue?: true;
      /** A method returned this exact local receiver immediately before the call. */
      returnedReceiver?: string;
      /** An immediate call delegates through this to another field of the same object. */
      delegated?: { receiver: string; name: string; at: ReferenceSite['atRange'] };
    }
  >;
  /** The installation names either an inline method or a value at the assignment site. */
  prototypeCalls?: Record<
    string,
    { owner: string; method: string | { name: string; at: SourcePosition } }
  >;
  /** A prototype can escape through an alias or a call. Keep a known set
   * of overwritten properties when the source is a plain object. */
  prototypeEscapes?: Record<string, true | { receiver: string; keys: readonly string[] }>;
  /** Direct immutable value aliases by their source binding, before chain following. */
  valueAliases?: Record<string, string>;
  /** Identifier values selected by the source range of a private object and its data key. */
  literalValues?: Record<string, string>;
  /** A module object lost its initializer for one key or for any runtime key. */
  replacedLiteralMembers?: Record<string, true>;
  /** An initialization belongs to its class. An indexed write names a
   * receiver whose class can only be known after resolving imports. */
  staticMemberBlockers?: {
    scope: ScopeId;
    key: string | null;
    write?: ReferenceSite['atRange'];
    receiver?: string;
  }[];
  /** Bare operand name, or null for an awaited invocation. */
  awaitedValues?: Record<string, string | null>;
  /** Arguments of locally declared Promise types, indexed by the original binding. */
  shadowedPromises?: Record<string, { name: string; application: string; nested: boolean }>;
}

/** The chain follow consumes a promise only for an awaited initializer. */
export const awaitAliasQuery = `
(variable_declarator
  name: (identifier) @type-binding.name
  value: (await_expression [
    (identifier) @type-binding.type @type.awaited-value
    (call_expression function: [(identifier) (member_expression)] @type-binding.type)
  ]) @type-binding.awaited) @type-binding.alias

;; A method result belongs to the selected declaration in its own module.
(lexical_declaration
  kind: "const"
  (variable_declarator
    name: (identifier) @call-result-assignment.lhs @call-result-assignment.scope
    value: (await_expression
      "await" @call-result-assignment.element
      (call_expression
        function: [(member_expression) (subscript_expression)]) @call-result-assignment.call)))
`;

const SIMPLE_NAME = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u;
const FULFILLMENT =
  /^\(\s*[$_\p{ID_Start}][$\p{ID_Continue}]*\s*:\s*([$_\p{ID_Start}][$\p{ID_Continue}]*)\s*\)\s*=>/u;

// Receiver validation runs before the simple and compound lookup hooks.
export const thenableResults = new WeakMap<
  ReferenceSite,
  { def: SymbolDefinition; declaredSpelling: string; producer?: SymbolDefinition }
>();

type ReceiverContext = Parameters<NonNullable<ScopeResolver['suppressReceiverLookup']>>[1];

export function classMemberSide(
  peer: SymbolDefinition,
  owner: string,
  indexes: ReceiverContext['scopes'],
) {
  if (peer.type !== 'Method' || peer.ownerId !== owner || !peer.declarationRange) return;
  const id = makeScopeId({
    filePath: peer.filePath,
    range: peer.declarationRange,
    kind: 'Function',
  });
  const fn = indexes.scopeTree.getScope(id);
  if (fn?.lookupPolicy?.ownsClassStaticReceiver) return 'static';
  // A declaration can prove a static receiver without supplying an implementation.
  if (fn && !peer.isOverloadSignature) return 'instance';
}

export function classScope(scopes: ReceiverContext['scopes'], id: SymbolDefinition['nodeId']) {
  const owner = scopes.defs.get(id);
  if (!owner?.declarationRange) return;
  return scopes.scopeTree.getScope(
    makeScopeId({ filePath: owner.filePath, range: owner.declarationRange, kind: 'Class' }),
  );
}

/** Parameter properties are declared in the constructor scope rather than
 * the class body. An ordinary parameter with the same spelling is local. */
export function constructorParameterScope(
  ctor: SymbolDefinition | undefined,
  indexes: ReceiverContext['scopes'],
) {
  if (!ctor?.parameterCount) return;
  const range = ctor.declarationRange;
  if (!range) return null;
  return (
    indexes.scopeTree.getScope(makeScopeId({ filePath: ctor.filePath, range, kind: 'Function' })) ??
    null
  );
}

export function mayHaveParameterProperty(
  scope: Scope,
  name: string,
  indexes: ReceiverContext['scopes'],
) {
  return scope.bindings.get('constructor')?.some(({ def: ctor }) => {
    const body = constructorParameterScope(ctor, indexes);
    return (
      body === null ||
      body?.bindings
        .get(name)
        ?.some(({ def }) => def.type === 'Property' && def.ownerId === ctor.ownerId)
    );
  });
}

/** Select only a named, uniquely declared callback value. A type argument
 * belongs to its use, while a fixed callback type belongs to the producer. */
function fulfillment(
  binding: TypeRef,
  spelling: string,
  owner: SymbolDefinition,
  method: SymbolDefinition,
  at: ScopeId,
  scopes: ReceiverContext['scopes'],
) {
  const callback = method.declaredParameterTypes?.[0] ?? method.parameterTypes?.[0];
  const name = callback && FULFILLMENT.exec(callback)?.[1];
  if (!name || method.typeParameters?.length) return;
  const slot = owner.typeParameters?.findIndex((p) => p.name === name) ?? -1;
  const type = slot < 0 ? name : typeApplicationArguments(spelling)?.[slot];
  const from = slot < 0 ? at : binding.declaredAtScope;
  if (!type || !SIMPLE_NAME.test(type) || bindsTypeParameter(from, type, scopes)) return;
  const def = findClassBindingInScope(from, type, scopes, undefined, {
    position: slot < 0 ? method.declarationRange : binding.lookupPosition,
    purpose: 'type',
    uniqueQualifiedNameFallback: false,
  });
  if (!def) return;
  // Await recursively assimilates thenables. A second wrapper cannot
  // justify a method on that intermediate value.
  if (
    [def.nodeId, ...scopes.methodDispatch.mroFor(def.nodeId)].some((key) =>
      classScope(scopes, key)
        ?.bindings.get('then')
        ?.some(({ def: member }) => classMemberSide(member, key, scopes) !== 'static'),
    )
  )
    return;
  return {
    def,
    declaredSpelling: type,
    declaredAtScope: from,
    lookupPosition: slot < 0 ? method.declarationRange : binding.lookupPosition,
  };
}

function awaitedOwner(binding: TypeRef, spelling: string, scopes: ReceiverContext['scopes']) {
  const open = spelling.indexOf('<');
  const base = open < 0 ? spelling : spelling.slice(0, open).trim();
  return findClassBindingInScope(binding.declaredAtScope, base, scopes, undefined, {
    position: binding.lookupPosition,
    purpose: 'type',
    uniqueQualifiedNameFallback: false,
  });
}

/** No then member means identity. An unproved thenable must stop dispatch. */
function thenable(binding: TypeRef, spelling: string, scopes: ReceiverContext['scopes']) {
  if (bindsTypeParameter(binding.declaredAtScope, spelling, scopes)) return null;
  const owner = awaitedOwner(binding, spelling, scopes);
  if (!owner) return;
  for (const id of [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]) {
    const scope = classScope(scopes, id);
    if (scope && mayHaveParameterProperty(scope, 'then', scopes)) return null;
    const members = scope?.bindings
      .get('then')
      ?.filter(({ def }) => classMemberSide(def, id, scopes) !== 'static');
    if (!scope || !members?.length) continue;
    const method = members[0].def;
    if (members.length !== 1 || !method.declarationRange || method.type !== 'Method') return null;
    if (id !== owner.nodeId) return null;
    return fulfillment(binding, spelling, owner, method, scope.id, scopes) ?? null;
  }
}

/** An inherited method still returns a type declared by its original owner. */
function awaitedMemberBindings(
  binding: TypeRef,
  spelling: string,
  name: string,
  { scopes, index }: ReceiverContext,
) {
  const owner = awaitedOwner(binding, spelling, scopes);
  if (!owner) return;
  const own = index.classScopeByDefId.get(owner.nodeId)?.bindings.get(name);
  if (own?.length) return own;
  for (const base of scopes.methodDispatch.mroFor(owner.nodeId)) {
    const inherited = index.classScopeByDefId.get(base)?.bindings.get(name);
    if (inherited?.length) return inherited;
  }
}

function checkAwaitedMember(
  binding: TypeRef,
  context: ReceiverContext,
  spelling: string,
  member: { kind: 'field' | 'call'; name: string } | undefined,
  singleStep: boolean,
) {
  const { site, scopes, index } = context;
  let method: SymbolDefinition | undefined;
  if (member) {
    const members = awaitedMemberBindings(binding, spelling, member.name, context);
    if (!members) return false;
    if (member.kind === 'field') return members.some(({ def }) => def.type === 'Method');
    if (members.length !== 1 || members[0].def.type !== 'Method') return false;
    method = members[0].def;
    const type = index.declaredReturnTypeByCallableId.get(method.nodeId);
    if (!type || !method.returnType) return false;
    binding = type;
    spelling = method.returnType;
  }
  // A specialized method already checked its delivered value. Re-reading
  // Promise<T> at the declaration would lose its actual caller argument.
  if (singleStep && member?.kind === 'call' && thenableResults.has(site)) return false;
  const { value: target } = awaitedDelivery(binding, spelling, scopes);
  if (target === undefined) return false;
  if (!target || !singleStep) return true;
  thenableResults.set(site, { ...target, producer: method });
  return false;
}

/** Following a const alias replaces the binding range, even after await.
 * Read each initializer in its own scope so a nested namesake cannot
 * retroactively change which value the alias captured. */
function awaitedOperand(
  binding: TypeRef,
  { site, scopes, parsed }: ReceiverContext,
  facts: ReceiverFacts,
) {
  const { awaitedValues, valueAliases } = facts;
  if (!awaitedValues || !binding.bindingRange) return;
  const key = sourceRangeKey(binding.bindingRange);
  if (!valueAliases?.[key] || !site.explicitReceiver) return awaitedValues[key];
  const claim = lookupNameClaim(site.inScope, site.explicitReceiver.name, scopes, {
    purpose: 'value',
    position: site.atRange,
  });
  const at = claim.typeBinding?.bindingRange;
  if (
    !at ||
    claim.status === 'blocked' ||
    claim.scope?.filePath !== parsed.filePath ||
    sourceRangeKey(at) !== key
  )
    return;
  const target = immutableAliasTarget(claim.scope.id, at, scopes, parsed.filePath, valueAliases);
  if (!target || 'qualified' in target) return;
  const source = target.typeBinding;
  if (
    target?.scope?.filePath === parsed.filePath &&
    source?.bindingRange &&
    source.rawName === binding.rawName &&
    source.declaredAtScope === binding.declaredAtScope
  )
    return awaitedValues[sourceRangeKey(source.bindingRange)];
}

/** A function object and a call to that function have different types.
 * Consult the original lexical claim before using a propagated result. */
export const suppressAwaitedReceiver: ScopeResolver['suppressReceiverLookup'] = (
  binding,
  context,
) => {
  const { site, scopes, parsed } = context;
  const facts = declarationScope(parsed.captureSideChannel);
  const values = facts?.awaitedValues;
  // Following an alias consumes its await flag when it unwraps a built-in
  // promise. Its payload can still have a callable then of its own.
  const operand = facts && awaitedOperand(binding, context, facts);
  if (values && binding.source === 'return-annotation') {
    const name = values[sourceRangeKey(site.atRange)] ?? operand;
    if (
      name &&
      lookupNameClaim(site.inScope, name, scopes, {
        purpose: 'value',
        position: site.atRange,
      }).bindings.some(({ def }) => def.type === 'Function')
    )
      return true;
  }
  const position = binding.lookupPosition;
  const applications = facts?.shadowedPromises;
  const shadow =
    applications &&
    position &&
    scopes.scopeTree.getScope(binding.declaredAtScope)?.filePath === parsed.filePath &&
    applications[position.startLine + ':' + position.startCol];
  const delivered = operand !== undefined || (shadow?.nested && binding.rawName === shadow.name);
  if (!binding.awaited && !delivered && !site.explicitReceiver?.name.startsWith('await'))
    return false;
  const steps = decodeReceiverChain(site.receiverChain)?.steps;
  const first = steps?.[0];
  const member =
    (first?.kind === 'field' || first?.kind === 'call') && steps?.[1]?.kind === 'await'
      ? first
      : undefined;
  if (!binding.awaited && !delivered && steps?.[0]?.kind !== 'await' && !member) return false;
  return checkAwaitedMember(
    binding,
    context,
    shadow?.application ?? binding.declaredSpelling ?? binding.rawName,
    member,
    !steps || steps.length === (member ? 2 : 1),
  );
};

/** The await hook sees a spelling only. Preserve lexical shadowing before
 * alias propagation, including in JavaScript's later JSDoc captures. */
export function preservePromiseShadows(
  matches: CaptureMatch[],
  root: SyntaxNode,
  { promiseShadows }: LocalImportFacts,
  facts: ReceiverFacts,
) {
  if (!promiseShadows) return;
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const type = match['@type-binding.type'];
    const spelling = type && (nullablePromiseArm(type.text)?.rawTypeName ?? type.text);
    const name = spelling && PROMISE_APPLICATION.exec(spelling)?.[1];
    if (!name) continue;
    const { startLine, startCol } = type.range;
    const origin = root.namedDescendantForPosition({ row: startLine - 1, column: startCol });
    let shadow: { name: string; application: string; nested: boolean } | undefined;
    tsAwaitedType(spelling, (wrapper, application) => {
      for (let node: SyntaxNode | null = origin; node; node = node.parent) {
        if (!promiseShadows.get(node.id)?.has(wrapper)) continue;
        shadow = { name: wrapper, application, nested: application !== spelling };
        return true;
      }
      return false;
    });
    if (!shadow) continue;
    const anchor =
      match['@type-binding.parameter'] ??
      match['@type-binding.annotation'] ??
      match['@type-binding.return'];
    if (anchor) {
      const at = anchor.range;
      facts.shadowedPromises ??= {};
      facts.shadowedPromises[at.startLine + ':' + at.startCol] = shadow;
    }
    const text = shadow.nested ? name + '<' + shadow.name + '>' : shadow.name;
    const returned = match['@type-binding.return'];
    const range = returned?.range;
    const parent =
      range &&
      root.namedDescendantForPosition(
        { row: range.startLine - 1, column: range.startCol },
        { row: range.endLine - 1, column: range.endCol },
      );
    // Keep the provider's lexical decision on this owner. Hoisting under
    // the bare method name would lose it on the next class with that name.
    matches[i] = {
      ...match,
      '@type-binding.type': { ...type, text },
      ...((parent?.type === 'method_definition' ||
        parent?.type === 'method_signature' ||
        parent?.type === 'abstract_method_signature') && {
        '@type.member-return': { ...returned, name: '@type.member-return', text: '' },
      }),
    };
  }
}

/** Only an await consumes this wrapper. Retain any namespace on the result
 * so a producer's import cannot be rebound to a local namesake. */
export function tsAwaitedType(
  container: string,
  shadowed?: (name: string, application: string) => boolean,
): string | undefined {
  let type = container;
  for (let depth = 0; depth < 8; depth++) {
    const wrapper = PROMISE_APPLICATION.exec(type)?.[1];
    if (!wrapper) return depth ? type : undefined;
    const args = typeApplicationArguments(type);
    if (args?.length !== 1) return;
    if (shadowed?.(wrapper, type)) return wrapper;
    type = args[0];
  }
  if (!PROMISE_APPLICATION.test(type)) return type;
}

// A saved step is an iterator result. Its .value receiver already has
// exact evidence and cannot wait for a declaration of the built-in next().
const resolvedIteratorSteps = new WeakSet<CallResultAssignmentSite>();

export function recordAwaitedStep(
  site: CallResultAssignmentSite,
  steps: ReadonlySet<string> | undefined,
) {
  const selected = steps?.has(sourceRangeKey(site.callSite));
  if (site.element === 'await') {
    if (selected) resolvedIteratorSteps.add(site);
    else resolvedIteratorSteps.delete(site);
  }
  return selected;
}

export const isAwaitedAssignment: ScopeResolver['callResultAssignmentApplies'] = (
  site,
  indexes,
) => {
  if (site.element !== 'await' || resolvedIteratorSteps.has(site)) return false;
  const source = indexes.scopeTree.getScope(site.inScope)?.typeBindings.get(site.lhs)?.source;
  // The selected method may already have delivered a receiver-relative this.
  return source !== 'annotation' && source !== 'receiver-propagated';
};

export function shadowsPromiseName(
  result: TypeRef,
  name: string,
  indexes: ReceiverContext['scopes'],
) {
  return (
    bindsTypeParameter(result.declaredAtScope, name, indexes) ||
    lookupNameClaim(result.declaredAtScope, name, indexes, { purpose: 'type' }).status !== 'absent'
  );
}

function awaitedDelivery(
  result: TypeRef,
  spelling: string,
  indexes: ReceiverContext['scopes'],
  shadowed?: (name: string) => boolean,
) {
  let shadow: string | undefined;
  const type = tsAwaitedType(spelling, (name, application) => {
    const blocked = shadowed?.(name) ?? shadowsPromiseName(result, name, indexes);
    if (!blocked) return false;
    shadow = application;
    return true;
  });
  return { type, value: thenable(result, shadow ?? type ?? spelling, indexes) };
}

export function awaitedBinding(
  result: TypeRef,
  indexes: ReceiverContext['scopes'],
  shadowed?: (name: string) => boolean,
): TypeRef | undefined {
  const spelling = result.declaredSpelling ?? result.rawName;
  const { type, value } = awaitedDelivery(result, spelling, indexes, shadowed);
  if (value === null) return;
  if (value)
    return {
      rawName: value.declaredSpelling,
      declaredAtScope: value.declaredAtScope,
      lookupPosition: value.lookupPosition,
      source: result.source,
    };
  return type ? { ...result, rawName: type, declaredSpelling: undefined } : result;
}

export const tsAwaitedResult: ScopeResolver['callResultElementType'] = (
  _callee,
  result,
  route,
  indexes,
) => (route === 'await' ? awaitedBinding(result, indexes) : undefined);
