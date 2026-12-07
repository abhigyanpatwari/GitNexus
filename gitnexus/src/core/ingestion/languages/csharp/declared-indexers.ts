import { makeScopeId, type Scope, type ScopeId, type SymbolDefinition } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import {
  bindsTypeParameter,
  lookupNameClaim,
  resolveQualifiedClassSpelling,
} from '../../scope-resolution/scope/walkers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type Context = NonNullable<IndexRoute['declarationContext']>;

const soleByScope = new WeakMap<Scope, SymbolDefinition | null>();
const typeDeclarations = new Set(['Class', 'Struct', 'Record', 'Interface', 'Enum']);
const valueDeclarations = new Set(['Method', 'Property', 'Field', 'Function', 'Variable']);

function soleIndexer(scope: Scope): SymbolDefinition | null {
  const known = soleByScope.get(scope);
  if (known !== undefined) return known;
  const members = scope.ownedDefs.filter(
    (member) => member.type === 'Property' && member.parameterTypes !== undefined,
  );
  const only = members.length === 1 && members[0].parameterTypes.length === 1 ? members[0] : null;
  soleByScope.set(scope, only);
  return only;
}

function typeAt(
  name: string,
  scope: ScopeId,
  context: Context,
  position = context.position,
): SymbolDefinition | undefined {
  if (name.includes('.')) return resolveQualifiedClassSpelling(scope, name, context.indexes);
  if (bindsTypeParameter(scope, name, context.indexes)) return;
  const options = { purpose: 'type' as const, position };
  for (let at = scope; at; ) {
    const claim = lookupNameClaim(at, name, context.indexes, options);
    const types = claim.bindings
      .map((ref) => ref.def)
      .filter((def) => typeDeclarations.has(def.type));
    if (types.length)
      return types.every((def) => def.nodeId === types[0].nodeId) ? types[0] : undefined;
    // A method of the same name cannot stand for a written parameter type.
    if (
      claim.imports.length ||
      !claim.bindings.length ||
      !claim.bindings.every((ref) => valueDeclarations.has(ref.def.type))
    )
      return;
    at = claim.scope?.parent;
  }
}

interface Indexer {
  owner: SymbolDefinition;
  scope: ScopeId;
  member: SymbolDefinition;
  actuals?: readonly string[];
}

function visibleOwner(
  owner: SymbolDefinition,
  spelling: string,
  tiers: readonly (readonly string[])[] | undefined,
): boolean {
  const absolute = spelling.startsWith('global::');
  const name = spelling.replace(/^global::/u, '');
  const namespace = owner.namespacePrefix ?? '';
  if (!name.includes('.'))
    return !namespace || (!absolute && !!tiers?.some((tier) => tier.includes(namespace)));
  const fullName = [namespace, owner.qualifiedName].filter(Boolean).join('.');
  if (fullName === name) return true;
  if (absolute || !fullName.endsWith(`.${name}`)) return false;
  const prefix = fullName.slice(0, -name.length - 1);
  const enclosing = tiers?.[0]?.[0];
  return enclosing === prefix || !!enclosing?.startsWith(`${prefix}.`);
}

export function declaredCsharpIndexer(
  container: string,
  via: IndexRoute,
  tiers: readonly (readonly string[])[] | undefined,
): Indexer | undefined {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const spelling = container.split('<', 1)[0].trim();
  const name = spelling.replace(/^global::/u, '');
  const owner = typeAt(name, ctx.scope, ctx);
  if (!owner?.declarationRange || !['Class', 'Struct', 'Record'].includes(owner.type)) return;
  if (!visibleOwner(owner, spelling, tiers)) return;
  const actuals = typeApplicationArguments(container);
  if ((owner.typeParameters?.length ?? 0) !== (actuals?.length ?? 0)) return;
  const id = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  const scope = ctx.indexes.scopeTree.getScope(id);
  const member = scope && soleIndexer(scope);
  if (member?.declaredType) return { scope: id, owner, member, actuals };
}

function atomAtUse(name: string, indexer: Indexer, ctx: Context): string | undefined {
  const parameter = indexer.owner.typeParameters?.findIndex((p) => p.name === name) ?? -1;
  if (parameter >= 0) return indexer.actuals?.[parameter];
  if (isCsharpReservedTypeKeyword(name)) return name;
  // The next fold uses the container declaration's imports. Only reuse a concrete
  // name there when it identifies the same type as in the indexer's signature.
  const declared = typeAt(name, indexer.scope, ctx, indexer.member.declarationRange);
  if (declared && declared.nodeId === typeAt(name, ctx.scope, ctx)?.nodeId) return name;
}

export function declaredIndexerKey(indexer: Indexer, ctx: Context): string | undefined {
  return atomAtUse(indexer.member.parameterTypes[0], indexer, ctx);
}

export function declaredIndexerResult(
  indexer: Indexer,
  ctx: Context,
  frameworkName: (spelling: string, via: IndexRoute) => string | undefined,
): string | undefined {
  const value = indexer.member.declaredType;
  const args = typeApplicationArguments(value);
  if (!args) {
    if (!value.endsWith('[]')) return atomAtUse(value, indexer, ctx);
    const inner = atomAtUse(value.slice(0, -2).trimEnd(), indexer, ctx);
    return inner && `${inner}[]`;
  }
  const position = indexer.member.declarationRange;
  const scope = indexer.scope;
  const anchored = indexAccessRoute(
    undefined,
    { inScope: scope, atRange: position },
    ctx.indexes,
    { declaredAtScope: scope, lookupPosition: position },
    undefined,
    true,
  );
  const name = frameworkName(value, anchored);
  if (!name) return;
  const concrete = args.map((arg) => atomAtUse(arg, indexer, ctx));
  if (concrete.every((arg) => arg !== undefined)) return `${name}<${concrete.join(',')}>`;
}
