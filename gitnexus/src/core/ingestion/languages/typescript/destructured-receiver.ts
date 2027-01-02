import type { TypeRef } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
} from '../../scope-resolution/scope/walkers.js';
import {
  foldReceiverChainPosition,
  resolveCompoundReceiverTyped,
} from '../../scope-resolution/passes/compound-receiver.js';
import { callStrictNullChecks } from './global-declarations.js';
import { declarationScope, type ParamAccessGuard } from './module-kind.js';

type Lookup = NonNullable<ScopeResolver['suppressReceiverLookup']>;
type LookupContext = Parameters<Lookup>[1];

function projectedSpelling(
  base: string,
  path: readonly string[],
  binding: TypeRef,
  ctx: LookupContext,
): string | undefined {
  const anchor = binding.declaredAtScope;
  const chain = {
    baseReceiverName: base,
    truncated: false,
    steps: path.map((name) => ({ kind: 'field' as const, name })),
  };
  const position = foldReceiverChainPosition(chain, anchor, ctx.scopes, ctx.index);
  if (position?.def) return position.declaredType ?? position.def.qualifiedName;
  // Some constructor properties resolve through the ordinary dotted receiver walk.
  const resolved = resolveCompoundReceiverTyped(
    [base, ...path].join('.'),
    anchor,
    ctx.scopes,
    ctx.index,
  );
  return resolved?.declaredSpelling ?? resolved?.def.qualifiedName;
}

export function unsafeDereference(
  spelling: string | readonly string[],
  defaulted: boolean,
  guard: ParamAccessGuard | undefined,
): boolean {
  if (guard === true) return false;
  const arms =
    typeof spelling === 'string' ? spelling.split('|').map((arm) => arm.trim()) : spelling;
  return (
    (guard !== 'null' && arms.includes('null')) ||
    (guard !== 'undefined' && !defaulted && arms.includes('undefined'))
  );
}

// A guard on the initializer narrows every saved use. A later guard
// applies only at its own call, and may remove the other nullish arm.
function savedPropertyGuard(
  binding: TypeRef,
  site: LookupContext['site'],
  guards?: Record<string, ParamAccessGuard>,
): ParamAccessGuard | undefined {
  if (!guards) return;
  const selected = binding.bindingRange;
  const call = site.nameRange;
  const before = selected ? guards[selected.startLine + ':' + selected.startCol] : undefined;
  const at = site.atRange;
  const root = site.receiverChain && guards[at.startLine + ':' + at.startCol];
  const current = root || (call ? guards[call.startLine + ':' + call.startCol] : undefined);
  return before && current && before !== current ? true : (before ?? current);
}

function unsafeProjection(
  binding: TypeRef,
  ctx: LookupContext,
  guard: ParamAccessGuard | undefined,
  defaultSteps: ReadonlySet<number>,
): boolean {
  const [base, ...path] = binding.rawName.split('.');
  for (let i = 0; i < path.length; i++) {
    const spelling = projectedSpelling(base, path.slice(0, i + 1), binding, ctx);
    if (!spelling) return true;
    const distance = path.length - 1 - i;
    if (unsafeDereference(spelling, defaultSteps.has(distance), distance === 0 ? guard : undefined))
      return true;
  }
  return false;
}

/**
 * Formal bindings have lexical names. Projected locals instead retain
 * the optional slot spelling or the nullable union at their declaration.
 */
export const suppressDestructuredReceiver: Lookup = (binding, ctx) => {
  const name = ctx.site.explicitReceiver?.name;
  const facts = declarationScope(ctx.parsed.captureSideChannel);
  const member = ctx.site.nameRange;
  // A reassignment at this use can invalidate even a receiver whose
  // annotation was reduced to a single class before union dispatch.
  if (
    member &&
    facts?.receiverGuards?.assignments?.[member.startLine + ':' + member.startCol] === null
  )
    return true;
  const optionalSlot =
    binding.declaredSpelling?.endsWith('?') && binding.declaredSpelling === binding.rawName + '?';
  const field = 'nullableField' in binding;
  const projectedSlot = optionalSlot || 'nullableTuple' in binding || field;
  if (
    !name ||
    (!projectedSlot &&
      !ctx.scopes.scopeTree.getScope(binding.declaredAtScope)?.lexicalNames?.has(name))
  )
    return false;
  if (
    bindsTypeParameter(binding.declaredAtScope, binding.rawName, ctx.scopes) &&
    !findClassBindingInScope(binding.declaredAtScope, binding.rawName, ctx.scopes, undefined, {
      purpose: 'type',
      position: binding.lookupPosition,
      uniqueQualifiedNameFallback: false,
    })
  )
    return true;
  if (projectedSlot && callStrictNullChecks(ctx.site, ctx.scopes) === false) return false;
  const range = ctx.site.atRange;
  const guard = field
    ? savedPropertyGuard(binding, ctx.site, facts?.receiverGuards?.optionalAccess)
    : facts?.safeParamAccesses?.[`${range.startLine}:${range.startCol}`];
  if (optionalSlot) return guard !== true && guard !== 'undefined';
  if (!binding.rawName.startsWith('__destruct_param_:')) {
    return unsafeDereference(binding.declaredSpelling ?? binding.rawName, false, guard);
  }
  const at = binding.bindingRange;
  const defaults = at && facts?.paramDefaultSteps?.[`${at.startLine}:${at.startCol}`];
  return unsafeProjection(binding, ctx, guard, new Set(defaults));
};
