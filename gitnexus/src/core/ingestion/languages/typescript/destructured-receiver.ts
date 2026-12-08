import type { TypeRef } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import {
  foldReceiverChainPosition,
  resolveCompoundReceiverTyped,
} from '../../scope-resolution/passes/compound-receiver.js';
import { declarationScope } from './module-kind.js';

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

function unsafeDereference(spelling: string, defaulted: boolean): boolean {
  const arms = new Set(spelling.split('|').map((arm) => arm.trim()));
  return arms.has('null') || (!defaulted && arms.has('undefined'));
}

function unsafeProjection(
  binding: TypeRef,
  ctx: LookupContext,
  guarded: boolean,
  defaultSteps: ReadonlySet<number>,
): boolean {
  const [base, ...path] = binding.rawName.split('.');
  for (let i = 0; i < path.length; i++) {
    const spelling = projectedSpelling(base, path.slice(0, i + 1), binding, ctx);
    if (!spelling) return true;
    const distance = path.length - 1 - i;
    if ((distance || !guarded) && unsafeDereference(spelling, defaultSteps.has(distance)))
      return true;
  }
  return false;
}

export const suppressDestructuredReceiver: Lookup = (binding, ctx) => {
  const name = ctx.site.explicitReceiver?.name;
  if (!name || !ctx.scopes.scopeTree.getScope(binding.declaredAtScope)?.lexicalNames?.has(name))
    return false;
  const facts = declarationScope(ctx.parsed.captureSideChannel);
  const range = ctx.site.atRange;
  const guarded = facts?.safeParamAccesses?.[`${range.startLine}:${range.startCol}`] === true;
  if (!binding.rawName.startsWith('__destruct_param_:')) {
    return !guarded && unsafeDereference(binding.declaredSpelling ?? binding.rawName, false);
  }
  const at = binding.bindingRange;
  const defaults = at && facts?.paramDefaultSteps?.[`${at.startLine}:${at.startCol}`];
  return unsafeProjection(binding, ctx, guarded, new Set(defaults));
};
