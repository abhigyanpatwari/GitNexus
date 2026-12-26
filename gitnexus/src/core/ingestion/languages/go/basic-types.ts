import type { TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';

export const GO_RANGE_INTEGERS = new Set([
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
  'byte',
  'rune',
]);
const BASIC_TYPES = new Set([
  ...GO_RANGE_INTEGERS,
  'bool',
  'string',
  'float32',
  'float64',
  'complex64',
  'complex128',
]);

export function isGoPredeclaredScalar(type: TypeRef, indexes: ScopeResolutionIndexes): boolean {
  // Predeclared basic types have no members. A package can declare its own
  // type under the same name, so verify the spelling where the type was written.
  const spelling = type.declaredSpelling ?? type.rawName;
  if (!BASIC_TYPES.has(spelling)) return false;
  const declaration = lookupNameClaim(type.declaredAtScope, spelling, indexes, {
    purpose: 'type',
    position: type.lookupPosition,
  });
  return declaration.status === 'absent';
}
