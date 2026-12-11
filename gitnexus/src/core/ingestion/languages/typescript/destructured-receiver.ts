import type { TypeRef } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  foldReceiverChainPosition,
  resolveCompoundReceiverTyped,
} from '../../scope-resolution/passes/compound-receiver.js';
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
  return (guard !== 'null' && arms.has('null')) || (!defaulted && arms.has('undefined'));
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
 * Refuses a receiver only when it is a local bound by a destructured formal of
 * its declaring scope: `lexicalNames` is captured for those formals alone
 * (`captureDestructuredParamNames`). Every other receiver, and every receiver in
 * a file with no destructured parameter, returns false at the first check,
 * before any guard fact is read.
 */
export const suppressDestructuredReceiver: Lookup = (binding, ctx) => {
  const name = ctx.site.explicitReceiver?.name;
  if (!name || !ctx.scopes.scopeTree.getScope(binding.declaredAtScope)?.lexicalNames?.has(name))
    return false;
  const facts = declarationScope(ctx.parsed.captureSideChannel);
  const range = ctx.site.atRange;
  const guard = facts?.safeParamAccesses?.[`${range.startLine}:${range.startCol}`];
  if (!binding.rawName.startsWith('__destruct_param_:')) {
    return unsafeDereference(binding.declaredSpelling ?? binding.rawName, false, guard);
  }
  const at = binding.bindingRange;
  const defaults = at && facts?.paramDefaultSteps?.[`${at.startLine}:${at.startCol}`];
  return unsafeProjection(binding, ctx, guard, new Set(defaults));
};
