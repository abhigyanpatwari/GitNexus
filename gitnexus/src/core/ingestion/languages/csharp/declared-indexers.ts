import { invocationFacts, invocationTypeNames } from './extension-facts.js';
import { convertsCsharpResult } from './numeric-index.js';
import { makeScopeId, type Scope, type ScopeId, type SymbolDefinition } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import {
  bindsTypeParameter,
  findEnclosingClassDef,
  lookupNameClaim,
  resolveQualifiedClassSpelling,
} from '../../scope-resolution/scope/walkers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';
import {
  csharpIndexerBase,
  csharpRootSliceResult,
  csharpImplicitIndexResults,
  hasCsharpConversion,
  isUnconstrainedCsharpParameter,
} from './indexer-bases.js';

const INDEXER_OWNER_TYPES = new Set(['Class', 'Struct', 'Record', 'Interface']);
const RANGE_PATTERN_MEMBERS = new Set(['Slice', 'Length', 'Count']);
const SPECIAL_INDEX_OPERANDS = new Set(['<lambda>', '<method>', '<range>', '<from-end>']);
const NON_NUMERIC_KEY_OPERANDS = new Set([
  'bool',
  'char',
  'string',
  'object',
  'null',
  ...SPECIAL_INDEX_OPERANDS,
]);
const NON_CONSTANT_ZERO = new Set(['nonzero', 'runtime']);

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type Context = NonNullable<IndexRoute['declarationContext']>;

const soleByScope = new WeakMap<Scope, SymbolDefinition | null | undefined>();
const typeDeclarations = new Set([...INDEXER_OWNER_TYPES, 'Enum']);
const valueDeclarations = new Set(['Method', 'Property', 'Field', 'Function', 'Variable']);

/** Undefined means this level has no indexers. Null stops lookup at an opaque overload set. */
function soleIndexer(scope: Scope): SymbolDefinition | null | undefined {
  if (soleByScope.has(scope)) return soleByScope.get(scope);
  const members = scope.ownedDefs.filter(
    (member) => member.type === 'Property' && member.parameterTypes !== undefined,
  );
  let only: SymbolDefinition | null | undefined;
  if (members.length) {
    const member = members[0];
    only =
      members.length === 1 && member.parameterTypes.length === 1 && member.declaredType
        ? member
        : null;
  }
  soleByScope.set(scope, only);
  return only;
}

function uniqueDefinition(types: readonly SymbolDefinition[]): SymbolDefinition | undefined {
  return types.every((def) => def.nodeId === types[0].nodeId) ? types[0] : undefined;
}

function indexerScope(owner: SymbolDefinition, ctx: Context): Scope | undefined {
  if (!owner.declarationRange) return;
  const id = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  return ctx.indexes.scopeTree.getScope(id);
}

/** Look at all parts before choosing the declaration that supplies the indexer.
 * Keep overload sets, conditional indexers and incomplete declarations opaque. */
function partialIndexerOwner(
  types: readonly SymbolDefinition[],
  ctx: Context,
): SymbolDefinition | undefined {
  const first = types[0];
  if (!invocationFacts(first, ctx.indexes)?.partial) return uniqueDefinition(types);
  const parts = invocationTypeNames(ctx.indexes)?.parts(first);
  if (!parts?.length) return;
  const ids = new Set(parts.map((part) => part.nodeId));
  if (types.some((type) => !ids.has(type.nodeId))) return;
  let owner: SymbolDefinition | undefined;
  for (const part of parts) {
    if (part.type !== first.type || !invocationFacts(part, ctx.indexes)?.partial) return;
    const scope = indexerScope(part, ctx);
    if (!scope) return;
    const member = soleIndexer(scope);
    if (member === undefined) continue;
    if (!member || owner) return;
    owner = part;
  }
  return owner;
}

function typeAt(
  name: string,
  scope: ScopeId,
  context: Context,
  position = context.position,
  select: (types: readonly SymbolDefinition[]) => SymbolDefinition | undefined = uniqueDefinition,
): SymbolDefinition | undefined {
  if (name.includes('.')) {
    const qualified = resolveQualifiedClassSpelling(scope, name, context.indexes);
    return qualified && select([qualified]);
  }
  if (bindsTypeParameter(scope, name, context.indexes)) return;
  const options = { purpose: 'type' as const, position };
  let at = scope;
  while (at) {
    const claim = lookupNameClaim(at, name, context.indexes, options);
    const types = claim.bindings
      .map((ref) => ref.def)
      .filter((def) => typeDeclarations.has(def.type));
    if (types.length) return select(types);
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

interface IndexOwner {
  owner: SymbolDefinition;
  scope: Scope;
  actuals?: readonly (string | undefined)[];
}

interface Indexer extends IndexOwner {
  member: SymbolDefinition;
}

type NamespaceTiers = (scope: ScopeId) => readonly (readonly string[])[] | undefined;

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

function lookupIndexerOwner(
  written: string,
  ctx: Context,
  tiers: NamespaceTiers,
  parent?: IndexOwner,
): IndexOwner | null | undefined {
  const scope = parent?.scope.id ?? ctx.scope;
  const spelling = written.split('<', 1)[0].trim();
  const owner = typeAt(
    spelling.replace(/^global::/u, ''),
    scope,
    ctx,
    parent?.owner.declarationRange,
    (types) => partialIndexerOwner(types, ctx),
  );
  if (!owner?.declarationRange || !visibleOwner(owner, spelling, tiers(scope))) return;
  // A class cannot inherit an indexer from the interfaces it implements.
  if (parent && parent.owner.type !== 'Interface' && owner.type === 'Interface') return null;
  if (!INDEXER_OWNER_TYPES.has(owner.type)) return;
  const args = typeApplicationArguments(written);
  if ((owner.typeParameters?.length ?? 0) !== (args?.length ?? 0)) return;
  const body = indexerScope(owner, ctx);
  if (!body) return;
  const actuals = parent ? args?.map((arg) => atomAtUse(arg, parent, ctx)) : args;
  return { scope: body, owner, actuals };
}

function* indexerOwners(
  container: string,
  ctx: Context,
  tiers: NamespaceTiers,
): Generator<IndexOwner | null> {
  let level = lookupIndexerOwner(container, ctx, tiers);
  const seen = new Set<Scope>();
  while (level && !seen.has(level.scope)) {
    seen.add(level.scope);
    const base = csharpIndexerBase(level.scope, ctx.indexes.scopeTree);
    if (base === null) {
      // Only a checked direct indexer is known across partial declarations.
      if (invocationFacts(level.owner, ctx.indexes)?.partial) yield level;
      return;
    }
    yield level;
    if (base === undefined) return; // No single known next level.
    level = base ? lookupIndexerOwner(base, ctx, tiers, level) : null;
  }
  if (level === null) yield null;
}

/** A level only hides base indexers when it supplies an applicable candidate.
 * The terminal null is yielded only after exhausting a known class chain. */
export function* declaredCsharpIndexer(
  container: string,
  via: IndexRoute,
  tiers: NamespaceTiers,
): Generator<Indexer | null> {
  const ctx = via.declarationContext;
  if (!ctx) return;
  let hadIndexer = false;
  for (const level of indexerOwners(container, ctx, tiers)) {
    if (!level) {
      if (hadIndexer) yield null;
      return;
    }
    const member = soleIndexer(level.scope);
    if (member === null) return;
    if (member) {
      hadIndexer = true;
      yield { ...level, member };
    }
  }
}

/** Count/Length and Slice can bind ranges even without a range-typed indexer. */
export function mayUseCsharpRangePattern(
  container: string,
  ctx: Context,
  tiers: NamespaceTiers,
): boolean {
  for (const level of indexerOwners(container, ctx, tiers)) {
    if (!level) return false;
    if (
      level.scope.ownedDefs.some((def) =>
        RANGE_PATTERN_MEMBERS.has(def.qualifiedName?.split('.').at(-1)),
      )
    )
      return true;
  }
  return true;
}

export function declaredRootSliceResult(indexer: Indexer, ctx: Context): string | undefined {
  const type = csharpRootSliceResult(indexer.scope, ctx.indexes.scopeTree);
  return type && atomAtUse(type, indexer, ctx);
}

function closedConversionOwner(
  name: string,
  ctx: Context,
  tiers: NamespaceTiers,
  targets?: readonly string[],
): boolean {
  for (const level of indexerOwners(name, ctx, tiers)) {
    if (!level) return true;
    if (!hasCsharpConversion(level.scope, ctx.indexes.scopeTree)) continue;
    const results = csharpImplicitIndexResults(level.scope, ctx.indexes.scopeTree);
    if (
      !targets ||
      !results ||
      results.some((from) => targets.some((to) => convertsCsharpResult(from, to)))
    )
      return false;
  }
  return false;
}

function nominalOperand(operand: NonNullable<IndexRoute['operand']>) {
  const member = operand.kind === 'literal' && operand.value.startsWith('<member>.');
  if (operand.kind !== 'type' && !member) return;
  const name = member ? operand.value.slice('<member>.'.length).split('.', 1)[0] : operand.value;
  if (!isCsharpReservedTypeKeyword(name)) return { name, member };
}

function csharpIndexOwner(receiver: string, ctx: Context) {
  const { inScope, atRange } = ctx.useSite;
  if (receiver === '<this>') return findEnclosingClassDef(inScope, ctx.indexes);
  const claim = lookupNameClaim(inScope, receiver, ctx.indexes, {
    purpose: 'value',
    position: atRange,
  });
  const binding = claim.typeBinding;
  if (!binding) return;
  return typeAt(
    binding.declaredSpelling ?? binding.rawName,
    binding.declaredAtScope ?? inScope,
    ctx,
    binding.lookupPosition ?? atRange,
  );
}

/** Select a directly declared member of the value at the subscript. */
export function csharpIndexMemberDeclaration(
  receiver: string,
  member: string,
  ctx: Context,
): { definition: SymbolDefinition; body: Scope } | undefined {
  const owner = csharpIndexOwner(receiver, ctx);
  if (!owner?.declarationRange) return;
  const body = ctx.indexes.scopeTree.getScope(
    makeScopeId({ filePath: owner.filePath, range: owner.declarationRange, kind: 'Class' }),
  );
  if (!body) return;
  // The C# query captures both field declarators and properties as Property.
  const fields = body.ownedDefs.filter(
    (def) => def.type === 'Property' && def.qualifiedName?.split('.').at(-1) === member,
  );
  if (fields.length === 1) return { definition: fields[0], body };
}

/** A member's enum name binds in its declaring class, even when the caller
 * has another type of the same name. */
function memberEnumeration(marker: string, ctx: Context): SymbolDefinition | undefined {
  if (!marker.startsWith('<member>.')) return;
  const [receiver, member, extra] = marker.slice('<member>.'.length).split('.');
  if (!member || extra !== undefined) return;
  const field = csharpIndexMemberDeclaration(receiver, member, ctx);
  const binding = field?.body.typeBindings.get(member);
  if (!field || !binding) return;
  const type = typeAt(
    binding.declaredSpelling ?? binding.rawName,
    binding.declaredAtScope ?? field.body.id,
    ctx,
    binding.lookupPosition ?? field.definition.nameRange,
  );
  return type?.type === 'Enum' ? type : undefined;
}

/** A nominal source can supply a conversion operator, including through a base class. */
export function excludesCsharpPrimitiveConversion(
  via: IndexRoute,
  tiers: NamespaceTiers,
  target?: SymbolDefinition,
  allowed?: readonly string[],
): boolean {
  const ctx = via.declarationContext;
  const operand = via.operand;
  if (!ctx || !operand) return false;
  const nominal = nominalOperand(operand);
  if (!nominal) return false;
  const { name, member } = nominal;
  const binding = ctx.operandBinding;
  const scope = binding?.declaredAtScope ?? ctx.useSite.inScope;
  const position = binding?.lookupPosition ?? ctx.useSite.atRange;
  const anchor = { ...ctx, scope, position };
  if (!member && isUnconstrainedCsharpParameter(name, scope, ctx.indexes.scopeTree)) return true;
  const declared = typeAt(name, scope, anchor);
  if (!declared || declared.nodeId === target?.nodeId) return false;
  if (declared.type === 'Enum') {
    if (!member) return true;
    const value = lookupNameClaim(scope, name, ctx.indexes, { purpose: 'value', position });
    return !value.typeBinding && value.bindings.every(({ def }) => def.nodeId === declared.nodeId);
  }
  return (
    !member &&
    declared.type !== 'Interface' &&
    closedConversionOwner(name, anchor, tiers, target ? [] : allowed)
  );
}

/** Only enums and complete nonnullable structs exclude ordinary reference conversions. */
export function incompatibleCsharpDeclaredKey(
  key: string,
  via: IndexRoute,
  tiers: NamespaceTiers,
): boolean {
  const ctx = via.declarationContext;
  if (!ctx || !via.operand) return false;
  const [source, literal] = via.operand.value.split(':');
  if (isUnconstrainedCsharpParameter(key, ctx.scope, ctx.indexes.scopeTree)) {
    return (
      isCsharpReservedTypeKeyword(source) ||
      source === 'null' ||
      SPECIAL_INDEX_OPERANDS.has(source) ||
      source.endsWith('*') ||
      excludesCsharpPrimitiveConversion(via, tiers, undefined, [])
    );
  }
  const target = typeAt(key, ctx.scope, ctx);
  if (
    !target ||
    (target.type !== 'Enum' &&
      !(target.type === 'Struct' && closedConversionOwner(key, ctx, tiers)))
  )
    return false;
  if (NON_NUMERIC_KEY_OPERANDS.has(source) || source.endsWith('*')) return true;
  if (target.type === 'Enum') {
    const enumeration = memberEnumeration(source, ctx);
    if (enumeration) return enumeration.nodeId !== target.nodeId;
  }
  if (!isCsharpReservedTypeKeyword(source))
    return excludesCsharpPrimitiveConversion(via, tiers, target);
  // Numeric constants equal to zero convert to every enum, including 0L and 0.0.
  if (target.type === 'Struct' || ctx.operandBinding?.source === 'parameter-annotation')
    return true;
  if (NON_CONSTANT_ZERO.has(literal)) return true;
  return literal !== undefined && /^-?\d+$/u.test(literal) && BigInt(literal) !== 0n;
}

function atomAtUse(name: string, indexer: IndexOwner, ctx: Context): string | undefined {
  const parameter = indexer.owner.typeParameters?.findIndex((p) => p.name === name) ?? -1;
  if (parameter >= 0) return indexer.actuals?.[parameter];
  if (isCsharpReservedTypeKeyword(name)) return name;
  // A concrete type must denote the same symbol at the declaring class and the use.
  const declared = typeAt(name, indexer.scope.id, ctx, indexer.owner.declarationRange);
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
  const scope = indexer.scope.id;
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
