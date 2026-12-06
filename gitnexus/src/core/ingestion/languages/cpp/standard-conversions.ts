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

function sameTypeBindingRank(arg?: Shape, param?: Shape): number {
  // The aggregate qualifier of a reference to a pointer may also include the
  // qualifier on the pointer itself. Compare the pointees independently.
  const pointedCv = (shape?: Shape) =>
    shape?.pointerDepth === 1 && shape.cvLevels ? { ...shape, cv: shape.cvLevels[0] } : shape;
  const qualification = cvConversionCost(pointedCv(arg), pointedCv(param));
  if (!Number.isFinite(qualification)) return Infinity;
  // A qualification adjustment has exact-match rank at every pointer depth.
  const cost = Math.min(qualification, 0.75);
  if (!arg || !param) return cost;
  const ref = referenceKind(param);
  if (ref !== 'rvalue-ref' && ref !== 'lvalue-ref') return cost;
  const valueCategory = category(arg);
  if (isCppPointerTypeClass(param)) {
    const sourceCv = arg.pointerCv ?? 'none';
    const targetCv = referenceCv(param);
    if (!cvIncludes(targetCv, sourceCv)) return Infinity;
    if (ref === 'lvalue-ref' && targetCv !== 'const' && cost > 0) return Infinity;
  }
  if (param.forwardingReference || (ref === 'lvalue-ref' && referenceCv(param) === 'const')) {
    return valueCategory === 'rvalue' && ref === 'lvalue-ref' ? cost + 0.0625 : cost;
  }
  if (!valueCategory) return Math.max(cost, 0.25);
  return valueCategory === (ref === 'lvalue-ref' ? 'lvalue' : 'rvalue') ? cost : Infinity;
}

function cvIncludes(to: Cv, from: Cv): boolean {
  return (
    (!from.includes('const') || to.includes('const')) &&
    (!from.includes('volatile') || to.includes('volatile'))
  );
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
  const sourceCv =
    arg.pointerDepth === 1
      ? (arg.cvLevels?.[0] ?? arg.cv)
      : (arg.cvLevels?.at(-1) ?? (arg.cv === 'none' ? 'none' : undefined));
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

/** Only conversions established by the argument and parameter sidecars participate. */
export function cppStandardConversionRank(
  argType: string,
  paramType: string,
  arg?: Shape,
  param?: Shape,
): number {
  if (paramType === '...') return 5;
  if (
    arg?.sourceArrayType &&
    param?.pointeeKind === 'array' &&
    param.indirection === 'lvalue-ref'
  ) {
    return arg.sourceArrayType === param.typeIdentity ? 0 : Infinity;
  }
  // A function lvalue decays to a pointer unless binding it to a function reference.
  if (
    arg?.pointeeKind === 'function' &&
    arg.pointerDepth === 0 &&
    !(param?.pointeeKind === 'function' && param.pointerDepth === 0)
  ) {
    arg = { ...arg, indirection: 'pointer', pointerDepth: 1, valueCategory: 'rvalue' };
  }
  const from = arg?.typeIdentity ?? argType;
  const to = param?.typeIdentity ?? paramType;
  const argPointer = isCppPointerTypeClass(arg);
  const paramPointer = isCppPointerTypeClass(param);
  if (argPointer || paramPointer) {
    if (arg && param && argPointer && paramPointer) {
      if (
        from === to &&
        arg.pointerDepth === param.pointerDepth &&
        arg.pointeeKind === param.pointeeKind
      ) {
        return sameTypeBindingRank(arg, param);
      }
      return to === 'void' ? voidPointerRank(arg, param) : Infinity;
    }
    if (argType === 'null' && paramPointer && acceptsTemporary(param)) return 2;
    if (argPointer && !paramPointer && to === 'bool' && acceptsTemporary(param)) return 2;
    return Infinity;
  }
  if (from === to) return sameTypeBindingRank(arg, param);
  if (!acceptsTemporary(param)) return Infinity;
  if (argType === 'null' && to === 'bool') return 3;
  if (!arithmetic.has(arg?.base ?? argType) || !arithmetic.has(param?.base ?? paramType))
    return Infinity;
  if (to === 'int' && (from === 'bool' || from === 'char' || from === 'short')) return 1;
  return from === 'float' && to === 'double' ? 1 : 2;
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
  if (lp && rp && left.base === right.base && left.pointerDepth === right.pointerDepth) {
    const a = left.cvLevels ?? [left.cv];
    const b = right.cvLevels ?? [right.cv];
    if (a.length === b.length && a.some((cv, i) => cv !== b[i])) {
      const leftSubset = a.every((cv, i) => cvIncludes(b[i], cv));
      const rightSubset = b.every((cv, i) => cvIncludes(a[i], cv));
      return Number(rightSubset) - Number(leftSubset);
    }
  }
  // An object-pointer conversion is better than a conversion of that pointer to bool.
  if (isCppPointerTypeClass(arg) && lp !== rp) {
    if (lp && !right.pointeeKind && right.base === 'bool') return -1;
    if (rp && !left.pointeeKind && left.base === 'bool') return 1;
  }
  if (
    leftRank < 1 &&
    rightRank < 1 &&
    (referenceKind(left) === 'value' || referenceKind(right) === 'value')
  )
    return 0;
  return leftRank - rightRank;
}
