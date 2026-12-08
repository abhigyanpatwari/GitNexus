import type { ParameterTypeClass } from 'gitnexus-shared';
import { cvConversionCost, isCppPointerTypeClass } from './arity-metadata.js';

type Shape = ParameterTypeClass;
type Cv = Shape['cv'];

const arithmetic = new Set(['bool', 'char', 'int', 'double']);

function referenceKind(shape?: Shape) {
  return shape?.referenceKind ?? shape?.indirection;
}

function referenceCv(shape: Shape): Cv {
  return isCppPointerTypeClass(shape) ? (shape.pointerCv ?? 'none') : shape.cv;
}

function category(shape: Shape): Shape['valueCategory'] {
  if (shape.sourceArrayType) return 'rvalue';
  return shape.valueCategory ?? (referenceKind(shape) === 'lvalue-ref' ? 'lvalue' : undefined);
}

/** A converted prvalue can initialize an rvalue reference or a non-volatile const lvalue reference. */
function acceptsTemporary(param?: Shape): boolean {
  return !param || referenceKind(param) !== 'lvalue-ref' || referenceCv(param) === 'const';
}

// The aggregate qualifier of a reference to a pointer may also include the
// qualifier on the pointer itself. Compare the pointees independently.
function pointedCv(shape?: Shape) {
  return shape?.pointerDepth === 1 && shape.cvLevels ? { ...shape, cv: shape.cvLevels[0] } : shape;
}

/** A bare qualified scalar slot, enough for `cvConversionCost` to price the qualifiers of a pointer itself. */
function qualifierSlot(cv: Cv): Shape {
  return { base: 'int', cv, indirection: 'lvalue-ref', pointerDepth: 0 };
}

/**
 * The cost of binding a pointer argument to a reference to the pointer parameter:
 * Infinity when it cannot bind, else the pointee cost plus 0.25 per qualifier the
 * referenced pointer gains. `int* const&` is a worse binding than `int*&`.
 */
function pointerReferenceCost(arg: Shape, param: Shape, ref: string, cost: number): number {
  const sourceCv = arg.pointerCv ?? 'none';
  const targetCv = referenceCv(param);
  if (!cvIncludes(targetCv, sourceCv)) return Infinity;
  if (ref === 'lvalue-ref' && targetCv !== 'const' && cost > 0) return Infinity;
  return Math.min(cost + cvConversionCost(qualifierSlot(sourceCv), qualifierSlot(targetCv)), 0.75);
}

function referenceBindingRank(arg: Shape, param: Shape, ref: string, cost: number): number {
  const valueCategory = category(arg);
  if (param.forwardingReference || (ref === 'lvalue-ref' && referenceCv(param) === 'const')) {
    return valueCategory === 'rvalue' && ref === 'lvalue-ref' ? cost + 0.0625 : cost;
  }
  if (!valueCategory) return Math.max(cost, 0.25);
  const bound = ref === 'lvalue-ref' ? 'lvalue' : 'rvalue';
  return valueCategory === bound ? cost : Infinity;
}

function sameTypeBindingRank(arg?: Shape, param?: Shape): number {
  const qualification = cvConversionCost(pointedCv(arg), pointedCv(param));
  if (!Number.isFinite(qualification)) return Infinity;
  // A qualification adjustment has exact-match rank at every pointer depth.
  const cost = Math.min(qualification, 0.75);
  if (!arg || !param) return cost;
  const ref = referenceKind(param);
  if (ref !== 'rvalue-ref' && ref !== 'lvalue-ref') return cost;
  const bound = isCppPointerTypeClass(param) ? pointerReferenceCost(arg, param, ref, cost) : cost;
  return Number.isFinite(bound) ? referenceBindingRank(arg, param, ref, bound) : Infinity;
}

function cvIncludes(to: Cv, from: Cv): boolean {
  return (
    (!from.includes('const') || to.includes('const')) &&
    (!from.includes('volatile') || to.includes('volatile'))
  );
}

function pointeeCvOf(arg: Shape): Cv | undefined {
  if (arg.pointerDepth === 1) return arg.cvLevels?.[0] ?? arg.cv;
  return arg.cvLevels?.at(-1) ?? (arg.cv === 'none' ? 'none' : undefined);
}

function voidPointerRank(arg: Shape, param: Shape): number {
  if (
    param.pointerDepth !== 1 ||
    param.pointeeKind ||
    arg.pointeeKind === 'member' ||
    (arg.pointerDepth === 1 && arg.pointeeKind === 'function') ||
    !acceptsTemporary(param)
  )
    return Infinity;
  // Converting an object pointer to void* examines only the cv of the immediately pointed-to object.
  const sourceCv = pointeeCvOf(arg);
  if (sourceCv === undefined) return Infinity;
  const targetCv = param.cvLevels?.[0] ?? param.cv;
  return (
    2 +
    cvConversionCost(
      { ...arg, cv: sourceCv, cvLevels: undefined },
      { ...param, cv: targetCv, cvLevels: undefined },
    )
  );
}

/** Binding a named array to a reference to an array of that exact type. */
function arrayReferenceBindingRank(arg?: Shape, param?: Shape): number | undefined {
  if (
    arg?.sourceArrayType &&
    param?.pointeeKind === 'array' &&
    param.indirection === 'lvalue-ref'
  ) {
    return arg.sourceArrayType === param.typeIdentity ? 0 : Infinity;
  }
  return undefined;
}

/** A function lvalue decays to a pointer unless binding it to a function reference. */
function decayFunctionLvalue(arg?: Shape, param?: Shape): Shape | undefined {
  if (
    arg?.pointeeKind === 'function' &&
    arg.pointerDepth === 0 &&
    !(param?.pointeeKind === 'function' && param.pointerDepth === 0)
  ) {
    return { ...arg, indirection: 'pointer', pointerDepth: 1, valueCategory: 'rvalue' };
  }
  return arg;
}

function pointerToPointerRank(from: string, to: string, arg: Shape, param: Shape): number {
  if (
    from === to &&
    arg.pointerDepth === param.pointerDepth &&
    arg.pointeeKind === param.pointeeKind
  ) {
    return sameTypeBindingRank(arg, param);
  }
  return to === 'void' ? voidPointerRank(arg, param) : Infinity;
}

/** Ranks a conversion in which the argument, the parameter or both are pointers. */
function pointerConversionRank(
  argType: string,
  from: string,
  to: string,
  arg?: Shape,
  param?: Shape,
): number {
  const argPointer = isCppPointerTypeClass(arg);
  const paramPointer = isCppPointerTypeClass(param);
  if (arg && param && argPointer && paramPointer) return pointerToPointerRank(from, to, arg, param);
  if (argType === 'null' && paramPointer && acceptsTemporary(param)) return 2;
  if (argPointer && !paramPointer && to === 'bool' && acceptsTemporary(param)) return 2;
  return Infinity;
}

/** Ranks a conversion between the arithmetic types and the null-to-bool conversion. */
function arithmeticConversionRank(
  argType: string,
  paramType: string,
  from: string,
  to: string,
  arg?: Shape,
  param?: Shape,
): number {
  if (argType === 'null' && to === 'bool') return 3;
  if (!arithmetic.has(arg?.base ?? argType) || !arithmetic.has(param?.base ?? paramType))
    return Infinity;
  if (to === 'int' && (from === 'bool' || from === 'char' || from === 'short')) return 1;
  return from === 'float' && to === 'double' ? 1 : 2;
}

/** Only conversions established by the argument and parameter sidecars participate. */
export function cppStandardConversionRank(
  argType: string,
  paramType: string,
  arg?: Shape,
  param?: Shape,
): number {
  if (paramType === '...') return 5;
  const arrayRank = arrayReferenceBindingRank(arg, param);
  if (arrayRank !== undefined) return arrayRank;
  arg = decayFunctionLvalue(arg, param);
  const from = arg?.typeIdentity ?? argType;
  const to = param?.typeIdentity ?? paramType;
  if (isCppPointerTypeClass(arg) || isCppPointerTypeClass(param)) {
    return pointerConversionRank(argType, from, to, arg, param);
  }
  if (from === to) return sameTypeBindingRank(arg, param);
  if (!acceptsTemporary(param)) return Infinity;
  return arithmeticConversionRank(argType, paramType, from, to, arg, param);
}

/** The order of two pointer parameters whose cv sets cross, when they do. */
function pointerQualificationOrder(
  left: Shape,
  right: Shape,
  leftPointer: boolean,
  rightPointer: boolean,
): number | undefined {
  if (
    !leftPointer ||
    !rightPointer ||
    left.base !== right.base ||
    left.pointerDepth !== right.pointerDepth
  ) {
    return undefined;
  }
  const a = left.cvLevels ?? [left.cv];
  const b = right.cvLevels ?? [right.cv];
  if (a.length !== b.length || !a.some((cv, i) => cv !== b[i])) return undefined;
  const leftSubset = a.every((cv, i) => cvIncludes(b[i], cv));
  const rightSubset = b.every((cv, i) => cvIncludes(a[i], cv));
  return Number(rightSubset) - Number(leftSubset);
}

/** An object-pointer conversion is better than a conversion of that pointer to bool. */
function pointerToBoolOrder(
  arg: Shape,
  left: Shape,
  right: Shape,
  leftPointer: boolean,
  rightPointer: boolean,
): number | undefined {
  if (!isCppPointerTypeClass(arg) || leftPointer === rightPointer) return undefined;
  if (leftPointer && !right.pointeeKind && right.base === 'bool') return -1;
  if (rightPointer && !left.pointeeKind && left.base === 'bool') return 1;
  return undefined;
}

/** Qualification adjustments form a partial order: neither destination wins if their cv sets cross. */
export function compareCppConversions(
  leftRank: number,
  rightRank: number,
  arg?: Shape,
  left?: Shape,
  right?: Shape,
): number {
  if (
    !arg ||
    arg.base === 'null' ||
    arg.indirection === 'unknown' ||
    !left ||
    !right ||
    leftRank >= 4 ||
    rightRank >= 4
  )
    return leftRank - rightRank;
  // Overloads differing only in a normalized by-value scalar still share a symbol key.
  if (
    left.indirection === 'value' &&
    right.indirection === 'value' &&
    left.base === right.base &&
    left.typeIdentity !== right.typeIdentity
  )
    return 0;
  const lp = isCppPointerTypeClass(left);
  const rp = isCppPointerTypeClass(right);
  const qualification = pointerQualificationOrder(left, right, lp, rp);
  if (qualification !== undefined) return qualification;
  const toBool = pointerToBoolOrder(arg, left, right, lp, rp);
  if (toBool !== undefined) return toBool;
  if (
    leftRank < 1 &&
    rightRank < 1 &&
    (referenceKind(left) === 'value' || referenceKind(right) === 'value')
  )
    return 0;
  return leftRank - rightRank;
}
