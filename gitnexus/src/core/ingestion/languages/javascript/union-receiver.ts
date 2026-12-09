import type { ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { findClassBindingInScope, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { jsArityCompatibility } from './arity.js';

const MAX_UNION_SPELLING_LENGTH = 200;
const NULLISH_ARMS = new Set(['null', 'undefined']);
export const JS_UNION_ARM_RE =
  /^(?:[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*)(?:\.[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*)*$/u;

/** Unwrap one balanced outer `(...)` pair when it encloses the whole text. */
export function stripOuterBalancedParens(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return trimmed;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0 && i < trimmed.length - 1) return trimmed;
    }
  }
  return depth === 0 ? trimmed.slice(1, -1).trim() : trimmed;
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

  const unwrapped = stripOuterBalancedParens(spelling.trim());
  const rawArms = unwrapped.split('|').map((arm) => stripOuterBalancedParens(arm.trim()));
  if (rawArms.some((arm) => arm === '')) return null;

  const nonNull = rawArms.filter((arm) => !NULLISH_ARMS.has(arm));
  if (nonNull.length === 0) return null;
  if (!nonNull.every((arm) => JS_UNION_ARM_RE.test(arm))) return null;

  const unique = [...new Set(nonNull)];
  return unique.length >= 2 || rawArms.length >= 2 ? unique : undefined;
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
export function selectJsUnionReceiverOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
): SymbolDefinition | null | undefined {
  // Prefer `declaredSpelling` so namespace-qualified unions (`models.User|models.Admin`)
  // retain their qualifiers here even though `interpretJsTypeBinding` strips qualifiers
  // from `rawTypeName` to satisfy Case 4's `!rawName.includes('.')` gate.
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  const arms = parseJsUnionArms(spelling);
  if (!arms) return arms === undefined ? undefined : null;
  if (site.kind !== 'call') return null;

  let firstOwner: SymbolDefinition | undefined;
  let sharedMethod: SymbolDefinition | undefined;
  for (const arm of arms) {
    const owner = resolveArmOwner(arm, receiver, indexes);
    if (!owner) return null;
    const method = resolveUnionArmMethod(owner, site, indexes, model, staticOnly);
    if (!method) return null;
    if (sharedMethod === undefined) {
      sharedMethod = method;
      firstOwner = owner;
    } else if (method.nodeId !== sharedMethod.nodeId) {
      return null;
    }
  }
  const ownerId = sharedMethod?.ownerId;
  return (ownerId ? indexes.defs.get(ownerId) : undefined) ?? firstOwner ?? null;
}
