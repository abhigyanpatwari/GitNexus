import type { ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import {
  expandedSpreadArity,
  primitiveTypes,
  selectTsPrimitiveOverload,
} from './call-arguments.js';
import { receiverTypeIsOutOfScope } from './class-values.js';
import { indexedInvocationWorkspace } from './indexed-invocations.js';
import { nonNullableArms } from './interpret.js';
import { memberShape } from './module-kind.js';
import { declaredEarlier, guardedOwner, simpleUnionArm } from './union-receiver.js';

/** Overloaded union members can agree on one concrete positional signature. Equal
 * argument applicability alone does not establish that a common signature exists. */
function samePrimitiveSignature(left: SymbolDefinition, right: SymbolDefinition): boolean {
  const a = left.declaredParameterTypes;
  const b = right.declaredParameterTypes;
  return (
    !!a &&
    !!b &&
    // A representative with a different return type could misdirect a later call.
    left.returnType === right.returnType &&
    a.length === b.length &&
    left.parameterCount === a.length &&
    left.requiredParameterCount === a.length &&
    right.parameterCount === b.length &&
    right.requiredParameterCount === b.length &&
    a.every((type, index) => primitiveTypes.has(type) && type === b[index])
  );
}

function unionMethodSignature(
  methods: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): SymbolDefinition | null | undefined {
  if (methods.length === 1) {
    const method = methods[0];
    if (!method.declarationRange || method.typeParameters?.length) return null;
    if (site.arity === 0 && method.parameterCount === 0) return method;
    return selectTsPrimitiveOverload(methods, site, indexes);
  }
  const signatures = methods.filter((method) => method.isOverloadSignature);
  if (
    signatures.length < 2 ||
    methods.length - signatures.length > 1 ||
    signatures.some((signature) => signature.typeParameters?.length)
  )
    return null;
  return selectTsPrimitiveOverload(signatures, site, indexes);
}

function unionMember(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
) {
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    if (model.fields.lookupAllByOwner(id, site.name).some((field) => !staticOnly(field))) return;
    const methods = model.methods
      .lookupAllByOwner(id, site.name)
      .filter((method) => !staticOnly(method));
    if (!methods.length) continue;
    return { method: unionMethodSignature(methods, site, indexes), overloaded: methods.length > 1 };
  }
}

function unionArmNames(spelling: string) {
  if (!spelling.includes('|')) return;
  const names = nonNullableArms(spelling);
  if (names.length >= 2 && names.every(simpleUnionArm)) return names;
}

/** The checker takes the first compatible signature from its ordered union of
 * member types. For equally named methods in one file, declaration position
 * determines that order, including methods inherited from a base class. */
export function representativeUnionOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
): SymbolDefinition | null | undefined {
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  if (site.kind !== 'call') return undefined;
  const narrowed = guardedOwner(site, indexes, receiver, spelling, staticOnly);
  if (narrowed !== undefined && !Array.isArray(narrowed)) return narrowed;
  // A predicate can retain several structural peers. Use the same signature
  // order as an unguarded union without looking up their names at the use.
  const names = Array.isArray(narrowed) ? narrowed : unionArmNames(spelling);
  if (!names) return;
  let first: { owner: SymbolDefinition; method: SymbolDefinition } | undefined;
  const selected: SymbolDefinition[] = [];
  let hasOverloads = false;
  const lookup = (name: string) =>
    findClassBindingInScope(receiver.declaredAtScope, name, indexes, undefined, {
      position: receiver.lookupPosition,
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
  function acceptMember(owner: SymbolDefinition) {
    const member = unionMember(owner, site, indexes, model, staticOnly);
    if (!member?.method?.declarationRange) return false;
    const { method } = member;
    hasOverloads ||= member.overloaded;
    selected.push(method);
    // Across files the compiler uses Program source-file order. A path sort
    // or the order of the written union cannot establish that ordering.
    if (first && first.method.filePath !== method.filePath) return false;
    if (declaredEarlier(method.declarationRange, first?.method.declarationRange))
      first = { owner, method };
    return true;
  }
  for (const name of names) {
    const owner = typeof name === 'string' ? lookup(name) : name;
    if (!owner) return undefined;
    if (!acceptMember(owner)) return null;
  }
  if (!first) return null;
  const representative = first.method;
  if (
    hasOverloads &&
    selected.some(
      (method) => method !== representative && !samePrimitiveSignature(representative, method),
    )
  )
    return null;
  return first.owner;
}

/** A valid index can select a property whose written type cannot be called with these arguments. */
export const resolveIndexedInvocation: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
  excludeMember,
) => {
  if (!site.receiverChain || owner.type !== 'Class') return;
  const workspace = indexedInvocationWorkspace(indexes.scopeTree);
  if (workspace?.merged.has(owner.nodeId) !== false) return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const facts = file === undefined ? undefined : workspace.facts.get(file);
  const key = sourceRangeKey(site.atRange);
  const fixed = facts?.calls[key];
  if (fixed === undefined) return;
  const candidates = [
    ...model.methods.lookupAllByOwner(owner.nodeId, name),
    ...model.fields.lookupAllByOwner(owner.nodeId, name),
  ];
  if (candidates.length !== 1) return;
  const member = candidates[0];
  const shape = memberShape(member, workspace.facts.get(member.filePath));
  if (shape === undefined || excludeMember?.(member)) return;
  const spread = expandedSpreadArity(site, indexes, facts?.arguments?.[key]);
  const count = spread ?? fixed;
  const max = typeof shape === 'object' ? shape.max : shape;
  if (typeof max === 'string' || count > max)
    return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  if (spread === undefined && (site.arity !== fixed || typeof shape !== 'object')) return;
  const min = typeof shape === 'object' ? shape.min : member.requiredParameterCount;
  if (min === undefined || receiverTypeIsOutOfScope(owner, site, indexes)) return;
  if (count < min) return { kind: 'inapplicable', candidateIds: [member.nodeId] };
  return { kind: 'resolved', definition: member };
};
