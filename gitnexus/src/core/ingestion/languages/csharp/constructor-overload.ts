import type { SymbolDefinition } from 'gitnexus-shared';
import type {
  ConstructorCallSite,
  ReceiverMemberResolution,
} from '../../scope-resolution/contract/scope-resolver.js';
import {
  accessibleDeclaration,
  constructorRefusal,
  type ConstructorAccess,
} from './constructor-access.js';
import { hasImplicitNumericConversion } from './conversion-rank.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';

type Match = 'applicable' | 'inapplicable' | 'unknown';

/** Built-in vector element types have an identity conversion. Only reference
 * elements additionally support array covariance. */
function vectorConversion(actual: string, formal: string): Match {
  if (actual === 'null') return 'applicable';
  if (!actual.endsWith('[]'))
    return isCsharpReservedTypeKeyword(actual) ? 'inapplicable' : 'unknown';
  const from = actual.slice(0, -2);
  const to = formal.slice(0, -2);
  if (!isCsharpReservedTypeKeyword(from) || !isCsharpReservedTypeKeyword(to)) return 'unknown';
  return from === to || (from === 'string' && to === 'object') ? 'applicable' : 'inapplicable';
}

/** Every array type, whatever its rank or element type, converts to object. */
function isArrayType(type: string): boolean {
  return /\[,*\]$/u.test(type);
}

function conversion(actual: string, formal: string): Match {
  if (!actual) return 'unknown';
  if (formal.endsWith('[]')) return vectorConversion(actual, formal);
  if (!isCsharpReservedTypeKeyword(formal)) return 'unknown';
  if (actual === 'null')
    return formal === 'object' || formal === 'string' ? 'applicable' : 'inapplicable';
  if (formal === 'object' && isArrayType(actual)) return 'applicable';
  if (!isCsharpReservedTypeKeyword(actual)) return 'unknown';
  if (actual === formal || formal === 'object' || hasImplicitNumericConversion(actual, formal))
    return 'applicable';
  // Several integral conversions depend on the literal value. The site carries its type.
  if (actual === 'int' && integralConstantTargets.has(formal)) return 'unknown';
  return 'inapplicable';
}

const integralConstantTargets = new Set(['sbyte', 'byte', 'short', 'ushort', 'uint', 'ulong']);

function applicability(def: SymbolDefinition, args: readonly string[]): Match {
  const formals = def.declaredParameterTypes ?? def.parameterTypes ?? [];
  if (def.parameterCount === undefined) return 'unknown';
  const conversions = new Set(args.map((arg, i) => conversion(arg, formals[i] ?? '')));
  if (conversions.has('inapplicable')) return 'inapplicable';
  return conversions.has('unknown') ? 'unknown' : 'applicable';
}

function fitsArity(def: SymbolDefinition, arity: number): boolean {
  return arity >= (def.requiredParameterCount ?? 0) && arity <= (def.parameterCount ?? Infinity);
}

/** Compare conversions argument by argument. A better conversion for one
 * argument cannot compensate for a worse conversion for another. */
function better(left: SymbolDefinition, right: SymbolDefinition, args: readonly string[]): boolean {
  let wins = false;
  const a = left.declaredParameterTypes ?? left.parameterTypes ?? [];
  const b = right.declaredParameterTypes ?? right.parameterTypes ?? [];
  for (const [index, actual] of args.entries()) {
    if (a[index] === b[index]) continue;
    if (actual === b[index]) return false;
    if (actual !== a[index] && conversion(a[index], b[index]) !== 'applicable') return false;
    wins = true;
  }
  return wins || (left.parameterCount === args.length && right.parameterCount !== args.length);
}

function selectApplicable(
  candidates: readonly SymbolDefinition[],
  args: readonly string[],
): ReceiverMemberResolution {
  const viable = candidates.filter((def) => applicability(def, args) !== 'inapplicable');
  if (!viable.length) return constructorRefusal('constructor argument types', candidates);
  if (viable.some((def) => applicability(def, args) === 'unknown'))
    return constructorRefusal('constructor conversion is not proven', viable, 'unknown');
  const selected = viable.find((def) =>
    viable.every((other) => def === other || better(def, other, args)),
  );
  if (selected) return { kind: 'resolved', definition: selected };
  return constructorRefusal('ambiguous constructor overload', viable, 'ambiguous');
}

export function selectImportedConstructor(
  parts: readonly SymbolDefinition[],
  call: ConstructorCallSite,
  access: ConstructorAccess,
): ReceiverMemberResolution {
  const ctors = new Map(parts.flatMap(call.constructorsOf).map((def) => [def.nodeId, def]));
  const instances = [...ctors.values()].filter(
    (ctor) => !ctor.valueNamespaceRestrictions?.includes('static'),
  );
  const arity = call.site.arity;
  if (arity === undefined)
    return constructorRefusal('constructor argument count is unknown', instances, 'unknown');
  const candidates = instances.filter((ctor) => fitsArity(ctor, arity));
  if (!candidates.length) {
    if (arity === 0 && (!instances.length || parts[0].type === 'Struct'))
      return { kind: 'resolved', definition: parts[0] };
    return constructorRefusal('constructor argument count', instances.length ? instances : parts);
  }
  const args = call.site.argumentTypes ?? [];
  if (args.length !== arity)
    return constructorRefusal('constructor arguments are unknown', candidates, 'unknown');
  const accessible = candidates.filter((ctor) =>
    accessibleDeclaration([ctor], parts, access, true),
  );
  const result = selectApplicable(accessible, args);
  if (result.kind !== 'inapplicable') return result;
  const visible = new Set(accessible);
  const hidden = candidates.filter(
    (ctor) => !visible.has(ctor) && applicability(ctor, args) === 'applicable',
  );
  return hidden.length ? constructorRefusal('inaccessible constructor', hidden) : result;
}
