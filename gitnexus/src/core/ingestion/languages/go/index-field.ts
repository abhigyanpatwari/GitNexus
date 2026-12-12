import type { SourcePosition, ScopeId } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import { findClassBindingInScope, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { matchingGoDelimiter, splitTopLevelGoList } from './generic-type-parameters.js';
import { goParameterConstraint } from './index-constant.js';
import { goTypeDeclarationKey, selectGoName } from './index-scalar.js';

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;
const roots = new WeakMap<ScopeResolutionIndexes['referenceSites'], Map<string, string>>();
function position(scope: ScopeId, at?: SourcePosition): string {
  return `${scope}@${at?.startLine}:${at?.startCol}`;
}
function fieldReceiver(via: NonNullable<Route['declarationContext']>): string | undefined {
  const sites = via.indexes.referenceSites;
  let names = roots.get(sites);
  if (!names) {
    names = new Map();
    for (const site of sites) {
      const chain = site.receiverChain ? decodeReceiverChain(site.receiverChain) : undefined;
      if (
        chain?.steps.length === 2 &&
        chain.steps[0].kind === 'field' &&
        chain.steps[1].kind === 'index'
      )
        names.set(position(site.inScope, site.atRange), chain.baseReceiverName);
    }
    roots.set(sites, names);
  }
  return names.get(position(via.useSite.inScope, via.useSite.atRange));
}
/** The parameter in a generic struct's field belongs to its receiver instantiation. */
export function goInstantiatedFieldKey(
  key: string,
  via: Route,
): { name: string; route: Route } | undefined {
  const ctx = via.declarationContext;
  if (!ctx || !/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(key)) return;
  const claim = lookupNameClaim(ctx.scope, key, ctx.indexes, {
    purpose: 'type',
    position: ctx.position,
  });
  if (claim.scope?.kind !== 'Class') return;
  const def = claim.bindings[0]?.def;
  if (!def || !goParameterConstraint(def, ctx.indexes)) return;
  const owner = claim.scope.ownedDefs.find((d) => d.type === 'Struct');
  const receiver = fieldReceiver(ctx);
  if (!owner || !receiver) return;
  const annotation = indexAccessRoute(
    { kind: 'binding', value: receiver },
    ctx.useSite,
    ctx.indexes,
    {},
  ).declarationContext?.operandBinding;
  if (!annotation) return;
  const raw = annotation.declaredSpelling ?? annotation.rawName;
  const match = /^\*?\s*([\p{L}_][\p{L}\p{Nd}_]*(?:\s*\.\s*[\p{L}_][\p{L}\p{Nd}_]*)?)\s*\[/u.exec(
    raw,
  );
  if (!match || matchingGoDelimiter(raw, match[0].length - 1) !== raw.length - 1) return;
  const scope = annotation.declaredAtScope,
    where = annotation.lookupPosition;
  const name = match[1].replaceAll(/\s/gu, '');
  const selected = name.includes('.')
    ? findClassBindingInScope(scope, name, ctx.indexes, undefined, { position: where })
    : selectGoName(name, { scope, position: where }, ctx.indexes, 'type');
  if (!selected || selected === 'predeclared') return;
  const target = 'def' in selected ? selected.def : selected;
  if (goTypeDeclarationKey(target) !== goTypeDeclarationKey(owner)) return;
  const parameters = claim.scope.ownedDefs.filter(
    (d) => d.type === 'Typedef' && goParameterConstraint(d, ctx.indexes),
  );
  const i = parameters.findIndex((d) => goTypeDeclarationKey(d) === goTypeDeclarationKey(def));
  const arg = splitTopLevelGoList(raw.slice(match[0].length, -1))[i];
  if (arg)
    return { name: arg, route: { ...via, declarationContext: { ...ctx, scope, position: where } } };
}
