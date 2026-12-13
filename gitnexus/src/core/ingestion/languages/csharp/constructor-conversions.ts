import type { SourcePosition, SymbolDefinition } from 'gitnexus-shared';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  frameworkGuid,
  type ConstructorArgumentValue,
  type ConstructorValueLookup,
} from './constructor-value-names.js';
import {
  collectionConversion,
  readSpan,
  utf8StringLiteral,
  collectionOperand,
  isSpanType,
  type CollectionType,
} from './constructor-collections.js';
import { hasImplicitNumericConversion } from './conversion-rank.js';
import { csharpArraySuffix, csharpTupleElementTypes } from './heritage-type-shape.js';
import { csharpSystemKeyword, isCsharpReservedTypeKeyword } from './identifiers.js';

export interface ConstructorTypeContext {
  readonly substitutions: ReadonlyMap<string, string>;
  readonly collectionTypeOf?: (
    spelling: string,
    formalOwner?: SymbolDefinition,
  ) => { readonly path: string; readonly argument?: string } | undefined;
  readonly nativeIntegerType?: (
    name: 'nint' | 'nuint',
    formalOwner?: SymbolDefinition,
  ) => string | undefined;
  readonly isBuiltinType?: (
    spelling: string,
    expected?: string,
    formalOwner?: SymbolDefinition,
  ) => boolean;
  readonly sourceConstruction?: (position: SourcePosition) => ReceiverMemberResolution | undefined;
  readonly argumentValue?: (lookup: ConstructorValueLookup) => ConstructorArgumentValue | undefined;
  readonly classParameterIdentity?: (name: string) => string | undefined;
  readonly closedTypeOf?: (
    name: string,
    formalOwner?: SymbolDefinition,
  ) =>
    | {
        readonly parts: readonly SymbolDefinition[];
        readonly identity: string;
        readonly directBases: readonly SymbolDefinition[];
      }
    | undefined;
  readonly directBases?: (decl: SymbolDefinition) => readonly SymbolDefinition[];
  readonly frameworkBases?: (decl: SymbolDefinition) => readonly CollectionType[];
  readonly typeOf: (
    name: string,
    formalOwner?: SymbolDefinition,
  ) => readonly SymbolDefinition[] | undefined;
}

export type Match = 'applicable' | 'inapplicable' | 'unknown';
type Category = 'reference' | 'value' | 'ref-like' | 'unknown' | 'literal';

export interface Operand {
  readonly name: string;
  readonly category: Category;
  /** Absent where two identical source spellings may denote different types. */
  readonly identity?: string;
  readonly parts?: readonly SymbolDefinition[];
  /** A closed type has its own identity. Its open owner's MRO erases type arguments. */
  readonly closedBases?: readonly SymbolDefinition[];
  readonly underlying?: Operand;
  readonly element?: Operand;
  readonly rank?: string;
  readonly collection?: CollectionType;
  readonly tuple?: readonly Operand[];
  /** Only tuple literal elements carry their expression's integer evidence. */
  readonly elementConstant?: string;
}

function declarationCategory(parts: readonly SymbolDefinition[]): Category {
  if (parts.some((p) => p.valueNamespaceRestrictions?.includes('static'))) return 'unknown';
  if (parts.some((p) => p.valueNamespaceRestrictions?.includes('ref'))) return 'ref-like';
  const first = parts[0];
  return first.type === 'Struct' ||
    first.type === 'Enum' ||
    first.valueNamespaceRestrictions?.includes('struct')
    ? 'value'
    : 'reference';
}

function builtin(name: string): Operand {
  return {
    name,
    identity: name,
    category: name === 'object' || name === 'string' ? 'reference' : 'value',
  };
}

function arrayOf(element: Operand, rank: string): Operand {
  return {
    name: element.name + rank,
    category: 'reference',
    element,
    rank,
    identity: element.identity && element.identity + rank,
  };
}

function nullable(underlying: Operand): Operand {
  if (underlying.category === 'reference') return underlying;
  return {
    name: underlying.name + '?',
    category: underlying.category,
    underlying,
    identity: underlying.identity && underlying.identity + '?',
  };
}

function declaredOperand(
  name: string,
  types: ConstructorTypeContext,
  owner?: SymbolDefinition,
): Operand | undefined {
  const parts = types.typeOf(name, owner);
  if (parts?.length) {
    return { name, category: declarationCategory(parts), identity: parts[0].nodeId, parts };
  }
  const closed = types.closedTypeOf?.(name, owner);
  if (closed) {
    return {
      name,
      category: declarationCategory(closed.parts),
      identity: closed.identity,
      parts: closed.parts,
      closedBases: closed.directBases,
    };
  }
  return undefined;
}

function nominal(name: string, types: ConstructorTypeContext, owner?: SymbolDefinition): Operand {
  if (name === utf8StringLiteral)
    return collectionOperand(name, { path: readSpan, item: builtin('byte') });
  if (isCsharpReservedTypeKeyword(name) && name !== 'void') return builtin(name);
  if (name === 'null' || name === 'default') return { name, category: 'literal' };
  const declared = declaredOperand(name, types, owner);
  if (declared) return declared;
  const system = csharpSystemKeyword(name.replace(/^global::/u, ''));
  if (system) return builtin(system);
  if (name === 'nint' || name === 'nuint') {
    const actual = types.nativeIntegerType ? types.nativeIntegerType(name, owner) : name;
    return actual ? builtin(actual) : { name, category: 'unknown' };
  }
  return collectionOrUnknown(name, types, owner);
}

function collectionOrUnknown(
  name: string,
  types: ConstructorTypeContext,
  owner?: SymbolDefinition,
): Operand {
  const collection = types.collectionTypeOf?.(name, owner);
  if (!collection)
    return types.isBuiltinType?.(name, frameworkGuid, owner)
      ? builtin(frameworkGuid)
      : { name, category: 'unknown' };
  // A using alias can name an array directly. Compare its element and rank
  // with the same rules that apply when the brackets appear at the call.
  if (csharpArraySuffix(collection.path)) return constructorOperand(collection.path, types, owner);
  const item = collection.path.endsWith('`1')
    ? constructorOperand(collection.argument ?? '', types, owner)
    : undefined;
  return collectionOperand(name, { path: collection.path, item });
}

function tupleOperand(
  name: string,
  types: ConstructorTypeContext,
  owner?: SymbolDefinition,
): Operand {
  const members = csharpTupleElementTypes(name);
  if (!members) return { name, category: 'unknown' };
  const tuple = members.map((t) => constructorOperand(t, types, owner));
  const identity = tuple.every((t) => t.identity !== undefined)
    ? '(' + tuple.map((t) => t.identity).join(',') + ')'
    : undefined;
  return { name, category: 'value', tuple, identity };
}

/** Resolve actuals at the call and formals at their declaration. Closed owners
 * supply the substitutions before nullable and array conversions are compared. */
export function constructorOperand(
  spelling: string,
  types: ConstructorTypeContext,
  owner?: SymbolDefinition,
): Operand {
  const name = spelling.trim();
  const array = csharpArraySuffix(name);
  if (array) {
    return array.ranks.reduceRight(
      (element, rank) => arrayOf(element, rank),
      constructorOperand(array.element, types, owner),
    );
  }
  if (name.endsWith('?')) return nullable(constructorOperand(name.slice(0, -1), types, owner));
  if (name.startsWith('(') && name.endsWith(')')) return tupleOperand(name, types, owner);
  const substituted = owner?.type === 'Constructor' && types.substitutions.get(name);
  if (substituted) return constructorOperand(substituted, types);
  return nominal(name, types, owner);
}

const constantBounds: ReadonlyMap<string, readonly [bigint, bigint]> = new Map([
  ['sbyte', [-128n, 127n]],
  ['byte', [0n, 255n]],
  ['short', [-32768n, 32767n]],
  ['ushort', [0n, 65535n]],
  ['uint', [0n, 4294967295n]],
  ['ulong', [0n, 18446744073709551615n]],
  ['nuint', [0n, 4294967295n]],
]);

// Contextual keywords such as nint and nuint may name a source declaration.
// Only built-ins use the keyword itself as their identity.
function builtinOperands(from: Operand, to: Operand): boolean {
  return from.identity === from.name && to.identity === to.name;
}

// The implicit enumeration conversion accepts numeric zero, including floating constants.
function enumConstantConversion(from: Operand, constant: string | null): Match {
  if (from.identity !== from.name || !numericEnumSources.has(from.name)) return 'inapplicable';
  if (constant === null) return 'unknown';
  return constant === '0' ? 'applicable' : 'inapplicable';
}

function constantConversion(from: Operand, to: Operand, constant?: string | null): Match {
  if (constant === undefined) return 'inapplicable';
  if (to.parts?.[0].type === 'Enum') return enumConstantConversion(from, constant);
  if (!builtinOperands(from, to)) return 'inapplicable';
  if (from.name !== 'int' && !(from.name === 'long' && to.name === 'ulong')) return 'inapplicable';
  const bounds = constantBounds.get(to.name);
  if (!bounds) return 'inapplicable';
  if (constant === null || !/^-?\d{1,20}$/u.test(constant)) return 'unknown';
  const value = BigInt(constant);
  return value >= bounds[0] && value <= bounds[1] ? 'applicable' : 'inapplicable';
}

const numericEnumSources = new Set([
  'sbyte',
  'byte',
  'short',
  'ushort',
  'int',
  'uint',
  'long',
  'ulong',
  'nint',
  'nuint',
  'float',
  'double',
  'decimal',
]);

export interface ConversionContext extends ConstructorTypeContext {
  readonly scopes: ScopeResolutionIndexes;
}

function sourceAncestors(from: Operand, context: ConversionContext): Set<string> {
  const seen = new Set<string>();
  const pending = [...(from.closedBases ?? from.parts ?? [])];
  for (const part of pending) {
    if (seen.has(part.nodeId)) continue;
    seen.add(part.nodeId);
    for (const id of context.scopes.methodDispatch.mroFor(part.nodeId)) {
      const base = context.scopes.defs.get(id);
      if (base) pending.push(base);
    }
    if (context.directBases) pending.push(...context.directBases(part));
  }
  return seen;
}

function* frameworkInterfaces(from: Operand, context: ConversionContext): Iterable<CollectionType> {
  if (!context.frameworkBases) return;
  const owners = new Set(from.parts);
  for (const id of sourceAncestors(from, context)) {
    const base = context.scopes.defs.get(id);
    if (base) owners.add(base);
  }
  for (const part of owners) yield* context.frameworkBases(part);
}

function inherits(from: Operand, to: Operand, context: ConversionContext): boolean {
  if (!from.parts || !to.parts || to.closedBases) return false;
  const ancestors = sourceAncestors(from, context);
  return to.parts.some(
    (part) =>
      ancestors.has(part.nodeId) ||
      context.scopes.methodDispatch.implementorsOf(part.nodeId).some((id) => ancestors.has(id)),
  );
}

function arrayConversion(from: Operand, to: Operand, context: ConversionContext): Match {
  if (from.rank !== to.rank || !from.element || !to.element) return 'inapplicable';
  if (from.element.category === 'unknown' || to.element.category === 'unknown') return 'unknown';
  if (from.element.category !== 'reference' || to.element.category !== 'reference')
    return 'inapplicable';
  return standardConversion(from.element, to.element, context);
}

function tupleConversion(
  left: readonly Operand[],
  right: readonly Operand[],
  context: ConversionContext,
): Match {
  if (left.length !== right.length) return 'inapplicable';
  const matches = new Set(
    left.map((element, index) =>
      standardConversion(element, right[index], context, element.elementConstant),
    ),
  );
  if (matches.has('inapplicable')) return 'inapplicable';
  return matches.has('unknown') ? 'unknown' : 'applicable';
}

function valueConversion(
  from: Operand,
  to: Operand,
  context: ConversionContext,
  constant?: string | null,
): Match {
  if (to.underlying)
    return standardConversion(from.underlying ?? from, to.underlying, context, constant);
  // Nullable values can box to an implemented interface. Sharing the
  // underlying declaration with a value parameter does not unwrap them.
  if (from.underlying)
    return to.category === 'reference' && inherits(from.underlying, to, context)
      ? 'applicable'
      : 'inapplicable';
  if (from.category === 'ref-like' && to.category === 'reference') return 'inapplicable';
  if (to.element) return arrayConversion(from, to, context);
  if (from.tuple && to.tuple) return tupleConversion(from.tuple, to.tuple, context);
  if (
    (builtinOperands(from, to) && hasImplicitNumericConversion(from.name, to.name)) ||
    inherits(from, to, context)
  )
    return 'applicable';
  // Variance and constructed base types need more than the open declaration's MRO.
  if (to.closedBases) {
    const target = to.parts?.[0];
    if (target?.type === 'Interface' || !from.parts?.some((part) => part.nodeId === target?.nodeId))
      return 'unknown';
  }
  return constantConversion(from, to, constant);
}

/** Standard implicit conversions do not invoke source-declared operators. */
export function standardConversion(
  from: Operand,
  to: Operand,
  context: ConversionContext,
  constant?: string | null,
): Match {
  if (to.category === 'unknown' || from.category === 'unknown') return 'unknown';
  if (from.identity !== undefined && from.identity === to.identity) return 'applicable';
  if (from.name === 'default') return 'applicable';
  if (from.name === 'null')
    return to.category === 'reference' || to.underlying || isSpanType(to)
      ? 'applicable'
      : 'inapplicable';
  if (to.name === 'object') return from.category === 'ref-like' ? 'inapplicable' : 'applicable';
  return (
    collectionConversion(
      from,
      to,
      (a, b) => standardConversion(a, b, context),
      () => frameworkInterfaces(from, context),
    ) ?? valueConversion(from, to, context, constant)
  );
}

const operatorsByScope = new WeakMap<ScopeResolutionIndexes, Map<string, SymbolDefinition[]>>();

function implicitOperators(
  scopes: ScopeResolutionIndexes,
): ReadonlyMap<string, SymbolDefinition[]> {
  let operators = operatorsByScope.get(scopes);
  if (operators) return operators;
  operators = new Map();
  for (const def of scopes.defs.byId.values()) {
    if (!def.ownerId || !def.valueNamespaceRestrictions?.includes('implicit conversion')) continue;
    const entries = operators.get(def.ownerId) ?? [];
    entries.push(def);
    operators.set(def.ownerId, entries);
  }
  operatorsByScope.set(scopes, operators);
  return operators;
}

/** In an operator declared by Box<T>, Box<T> is the constructed owner
 * participating in this conversion. Keep its actual argument identity. */
function operatorOperand(
  spelling: string,
  operand: Operand,
  op: SymbolDefinition,
  context: ConversionContext,
): Operand {
  const part = operand.closedBases && operand.parts?.find((def) => def.nodeId === op.ownerId);
  const parameters = part?.typeParameters;
  if (part && parameters?.length) {
    const name = part.qualifiedName?.split('.').at(-1);
    const self = name + '<' + parameters.map((p) => p.name).join(',') + '>';
    if (spelling.replace(/\s+/gu, '') === self) return operand;
  }
  return constructorOperand(spelling, context, op);
}

function operatorMatch(
  from: Operand,
  to: Operand,
  op: SymbolDefinition,
  context: ConversionContext,
  constant?: string | null,
): Match {
  const input = (op.declaredParameterTypes ?? op.parameterTypes)?.[0];
  if (!input || !op.returnType) return 'unknown';
  const parameter = operatorOperand(input, from, op, context);
  const result = operatorOperand(op.returnType, to, op, context);
  const before = standardConversion(from, parameter, context, constant);
  const after = standardConversion(result, to, context);
  if (before === 'inapplicable' || after === 'inapplicable') return 'inapplicable';
  return before === 'applicable' && after === 'applicable' ? 'applicable' : 'unknown';
}

export function implicitConversion(
  from: Operand,
  to: Operand,
  context: ConversionContext,
  constant?: string | null,
): Match {
  const standard = standardConversion(from, to, context, constant);
  if (standard !== 'inapplicable') return standard;
  const source = from.underlying ?? from;
  const target = to.underlying ?? to;
  if (!source.parts && !target.parts) return 'inapplicable';
  const owners = new Set([
    ...(source.parts ?? []).map((part) => part.nodeId),
    ...(target.parts ?? []).map((part) => part.nodeId),
    ...sourceAncestors(source, context),
    ...sourceAncestors(target, context),
  ]);
  const operators = implicitOperators(context.scopes);
  const matches = [...owners]
    .flatMap((id) => operators.get(id) ?? [])
    .map((op) =>
      operatorMatch(
        from.underlying && to.underlying ? source : from,
        target,
        op,
        context,
        constant,
      ),
    )
    .filter((match) => match !== 'inapplicable');
  if (matches.length === 0) return 'inapplicable';
  return matches.length === 1 ? matches[0] : 'unknown';
}

const unsignedTargets: ReadonlyMap<string, readonly string[]> = new Map([
  ['sbyte', ['byte', 'ushort', 'uint', 'ulong', 'nuint']],
  ['short', ['ushort', 'uint', 'ulong', 'nuint']],
  ['int', ['uint', 'ulong', 'nuint']],
  ['nint', ['nuint', 'ulong']],
  ['long', ['ulong']],
]);

/** Better conversion target uses type-to-type conversions, never the value of
 * the call-site constant. Signed integral targets also win their specified ties. */
export function betterTarget(a: Operand, b: Operand, context: ConversionContext): boolean {
  const ab = implicitConversion(a, b, context);
  const ba = implicitConversion(b, a, context);
  if (ab === 'applicable' && ba !== 'applicable') return true;
  if (ba === 'applicable') return false;
  const left = a.underlying ?? a;
  const right = b.underlying ?? b;
  return (
    builtinOperands(left, right) && unsignedTargets.get(left.name)?.includes(right.name) === true
  );
}
