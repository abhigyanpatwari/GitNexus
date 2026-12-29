import type { ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { findClassBindingInScope, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { excludedInstance } from '../typescript/union-receiver.js';
import { jsArityCompatibility } from './arity.js';
import { classMemberSide } from '../typescript/awaited.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';

export const MAX_UNION_SPELLING_LENGTH = 200;
const NULLISH_ARMS: ReadonlySet<string> = new Set(['null', 'undefined']);
const JS_UNION_ARM_RE =
  /^(?:[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*)(?:\.[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*)*$/u;

/** Strip every balanced pair enclosing the entire type. The shallowest
 * interior token distinguishes ((A | B)) from (A) | (B) in one scan. */
export function stripOuterBalancedParens(text: string): string {
  let value = text.trim();
  if (!value.startsWith('(') || !value.endsWith(')')) return value;
  let depth = 0;
  let wrappers: number | undefined;
  for (const ch of value) {
    if (ch === ')') {
      if (--depth < 0) return value;
      continue;
    }
    if (/\s/u.test(ch)) continue;
    if (ch !== '(' || wrappers !== undefined) wrappers = Math.min(depth, wrappers ?? depth);
    if (ch === '(') depth++;
  }
  if (depth !== 0) return value;
  for (let i = wrappers ?? 0; i > 0; i--) value = value.slice(1, -1).trim();
  return value;
}

/**
 * Parse a JSDoc union spelling (`User|Admin`, `User | Admin | null`,
 * `(ns.User | ns.Admin)`) into deduplicated non-nullish class-reference arms.
 *
 * Returns `undefined` when the spelling is not a multi-member union, or
 * `null` when a union carries non-reference arms (generics, arrays, records)
 * whose receiver should be suppressed rather than guessed by fallback.
 */
export function parseJsUnionArms(spelling: string): readonly string[] | null | undefined {
  if (!spelling.includes('|')) return undefined;
  if (spelling.length > MAX_UNION_SPELLING_LENGTH) return null;

  const unwrapped = stripOuterBalancedParens(spelling);
  const rawArms = unwrapped.split('|').map(stripOuterBalancedParens);
  if (rawArms.includes('')) return null;

  const nonNull = rawArms.filter((arm) => !NULLISH_ARMS.has(arm));
  if (nonNull.length === 0) return null;
  if (!nonNull.every((arm) => JS_UNION_ARM_RE.test(arm))) return null;

  return [...new Set(nonNull)];
}

function resolveArmOwner(
  arm: string,
  receiver: TypeRef,
  indexes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const lookup = {
    position: receiver.lookupPosition,
    purpose: 'type' as const,
    uniqueQualifiedNameFallback: false,
  };
  if (!arm.includes('.')) {
    return findClassBindingInScope(receiver.declaredAtScope, arm, indexes, undefined, lookup);
  }
  const root = arm.slice(0, arm.indexOf('.'));
  const claim = lookupNameClaim(receiver.declaredAtScope, root, indexes, {
    position: receiver.lookupPosition,
    purpose: receiver.lookupPurpose ?? 'type',
  });
  if (claim.scope && claim.imports.some((edge) => edge.kind === 'namespace')) {
    return findClassBindingInScope(claim.scope.id, arm, indexes, undefined, lookup);
  }
  return undefined;
}

function resolveUnionArmMethod(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
): SymbolDefinition | null {
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    if (model.fields.lookupAllByOwner(id, site.name).some((field) => !staticOnly(field))) {
      return null;
    }
    const methods = model.methods
      .lookupAllByOwner(id, site.name)
      .filter((method) => !staticOnly(method));
    if (methods.length === 0) continue;
    if (methods.length > 1) return null;
    if (jsArityCompatibility(methods[0], site) === 'incompatible') return null;
    return methods[0];
  }
  return null;
}

/**
 * Resolve a JSDoc union-typed receiver (`@param {User|Admin} x`) only when
 * every non-nullish arm resolves in scope and inherits/declares the exact same
 * compatible method declaration. Any ambiguity, missing arm, or divergent
 * method declaration returns `null` so fallback edges are suppressed.
 */
function selectedJsUnionMember(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
) {
  // The scope may omit a long or unchanged spelling. The interpreter keeps
  // unsupported unions intact in rawName so the same validation still applies.
  const arms = parseJsUnionArms(receiver.declaredSpelling ?? receiver.rawName);
  if (arms === undefined) return undefined;
  if (arms === null || site.kind !== 'call') return null;

  let firstOwner: SymbolDefinition | undefined;
  let sharedMethod: SymbolDefinition | undefined;
  const excluded = excludedInstance(site, receiver, indexes);
  for (const arm of arms) {
    const owner = resolveArmOwner(arm, receiver, indexes);
    if (!owner) return null;
    if (excluded?.(owner)) continue;
    const method = resolveUnionArmMethod(owner, site, indexes, model, staticOnly);
    if (!method) return null;
    if (sharedMethod === undefined) {
      sharedMethod = method;
      firstOwner = owner;
    } else if (method.nodeId !== sharedMethod.nodeId) {
      return null;
    }
  }
  if (!sharedMethod || !firstOwner) return null;
  const ownerId = sharedMethod.ownerId;
  return {
    method: sharedMethod,
    owner: (ownerId ? indexes.defs.get(ownerId) : undefined) ?? firstOwner,
  };
}

export function selectJsUnionReceiverOwner(...args: Parameters<typeof selectedJsUnionMember>) {
  const selected = selectedJsUnionMember(...args);
  // null blocks fallback for an ambiguous union. undefined allows the ordinary lookup.
  return selected === null ? null : selected?.owner;
}

export const resolveJsUnionResult: NonNullable<ScopeResolver['resolveDeclaredReceiverMember']> = (
  receiver,
  _name,
  site,
  indexes,
  model,
) => {
  if (receiver.source !== 'return-annotation') return;
  const selected = selectedJsUnionMember(
    receiver,
    site,
    indexes,
    model,
    (member) => !!member.ownerId && classMemberSide(member, member.ownerId, indexes) === 'static',
  );
  if (selected === null) return { kind: 'inapplicable', candidateIds: [] };
  if (selected) return { kind: 'resolved', definition: selected.method };
};
