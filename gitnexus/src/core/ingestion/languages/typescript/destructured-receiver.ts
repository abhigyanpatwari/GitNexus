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

function unsafeDereference(
  spelling: string,
  defaulted: boolean,
  guard: ParamAccessGuard | undefined,
): boolean {
  if (guard === true) return false;
  const arms = new Set(spelling.split('|').map((arm) => arm.trim()));
  return (
    (guard !== 'null' && arms.has('null')) ||
    (guard !== 'undefined' && !defaulted && arms.has('undefined'))
  );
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
  const optionalSlot =
    binding.declaredSpelling?.endsWith('?') && binding.declaredSpelling === binding.rawName + '?';
  const tupleSlot = optionalSlot || 'nullableTuple' in binding;
  if (
    !name ||
    (!tupleSlot && !ctx.scopes.scopeTree.getScope(binding.declaredAtScope)?.lexicalNames?.has(name))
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
  if (tupleSlot && callStrictNullChecks(ctx.site, ctx.scopes) === false) return false;
  const facts = declarationScope(ctx.parsed.captureSideChannel);
  const range = ctx.site.atRange;
  const guard = facts?.safeParamAccesses?.[`${range.startLine}:${range.startCol}`];
  if (optionalSlot) return guard !== true && guard !== 'undefined';
  if (!binding.rawName.startsWith('__destruct_param_:')) {
    return unsafeDereference(binding.declaredSpelling ?? binding.rawName, false, guard);
  }
  const at = binding.bindingRange;
  const defaults = at && facts?.paramDefaultSteps?.[`${at.startLine}:${at.startCol}`];
  return unsafeProjection(binding, ctx, guard, new Set(defaults));
};
