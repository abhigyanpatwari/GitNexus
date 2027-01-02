import type { ParameterTypeClass } from 'gitnexus-shared';
import {
  cppBaseConversionRank,
  cppMayDeriveFrom,
  cppNestedConversionType,
  derivesFromCppInstance,
  isOpenCppConversion,
  isOpenCppSpelling,
  sameCppConversionClass,
  sameCppTemplateInstance,
} from './member-lookup.js';
import { cvConversionCost, isCppPointerTypeClass, typeSpelling } from './arity-metadata.js';
import { canonicalArrayExtent } from './integer-literal.js';

type Shape = ParameterTypeClass;
type Cv = Shape['cv'];

const smallIntegers = new Set([
  'bool',
  'char',
  'signed char',
  'unsigned char',
  'short',
  'unsigned short',
  'char8_t',
  'char16_t',
]);
const stringCharacterTypes = new Set(['char', 'wchar_t', 'char8_t', 'char16_t', 'char32_t']);
const arithmetic = new Set([
  ...smallIntegers,
  ...stringCharacterTypes,
  'int',
  'unsigned int',
  'long',
  'unsigned long',
  'long long',
  'unsigned long long',
  'float',
  'double',
  'long double',
]);

export function isArithmeticType(type: string): boolean {
  return arithmetic.has(typeSpelling(type));
}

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
  // [dcl.init.ref]: an rvalue binds an lvalue reference only when it is exactly const. A
  // `const volatile int&` is rejected for the prvalue `1` (g++ runs the ellipsis overload).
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

/** A string literal is an array lvalue when a reference binds directly to it. */
function stringArrayReferenceRank(arg?: Shape, param?: Shape): number | undefined {
  if (
    arg?.base !== 'string' ||
    !stringCharacterTypes.has(arg.typeIdentity ?? '') ||
    param?.pointeeKind !== 'array' ||
    param.pointerDepth !== 0
  )
    return undefined;
  if (param.cv === 'unknown') return Number.NaN;
  if (
    param.indirection !== 'lvalue-ref' ||
    arg.typeIdentity !== param.base ||
    !param.cv.includes('const')
  )
    return Infinity;
  const bound = /\[(0|[1-9]\d*)\]$/.exec(param.typeIdentity ?? '')?.[1];
  if (
    !bound ||
    !arg.sourceArrayType ||
    arg.sourceArrayType.endsWith('[]') ||
    param.typeIdentity !== `${param.cv} ${param.base}[${bound}]`
  )
    return Number.NaN;
  if (arg.sourceArrayType !== `const ${param.base}[${bound}]`) return Infinity;
  return 0;
}

/** Array extents and the top-level cv of the element, including a pointer element. */
function namedArrayParts(spelling?: string) {
  const first = spelling?.indexOf('[') ?? -1;
  if (!spelling || first < 1) return undefined;
  const bounds = spelling
    .slice(first)
    .replace(/\[(\d[\w']*)\]/g, (_, token: string) => `[${canonicalArrayExtent(token)}]`);
  if (!/^(?:\[(?:0|[1-9]\d*)?\])+$/.test(bounds)) return undefined;
  const element = spelling.slice(0, first);
  const star = element.lastIndexOf('*');
  const qualified = element.slice(star + 1).trimStart();
  const cv = /^(const volatile|const|volatile)(?: |$)/.exec(qualified)?.[1] as Cv | undefined;
  const type = element.slice(0, star + 1) + qualified.slice(cv?.length ?? 0).trimStart();
  return { type, cv: cv ?? 'none', bounds };
}

function arrayBoundRank(source: string, target: string): number {
  if (source === target) return 0;
  if (source.startsWith('[]')) return Number.NaN;
  const unknownOuterBound = '[]' + source.slice(source.indexOf(']') + 1);
  return target === unknownOuterBound ? 0 : Infinity;
}

function withoutPointers(type: string): string {
  let end = type.length;
  while (/[\s*]/.test(type.charAt(end - 1))) end--;
  return type.slice(0, end);
}

/** Whether both elements are one class, or equal pointers to it, with one name per scope. */
function isSameElementClass(source: string, target: string): boolean {
  const [from, to] = [source, target].map(withoutPointers);
  if (source.slice(from.length) !== target.slice(to.length)) return false;
  return sameCppConversionClass(from, to) && !isOpenCppSpelling(from, to);
}

/** Direct array binding preserves inner extents and can add cv to the element. */
export function arrayReferenceBindingRank(arg?: Shape, param?: Shape): number | undefined {
  const literalRank = stringArrayReferenceRank(arg, param);
  if (literalRank !== undefined) return literalRank;
  if (!arg?.sourceArrayType || param?.pointeeKind !== 'array' || param.pointerDepth !== 0)
    return undefined;
  if (param.indirection !== 'lvalue-ref') return Infinity;
  const source = namedArrayParts(arg.sourceArrayType);
  const target = namedArrayParts(param.typeIdentity);
  if (!source || !target) return Number.NaN;
  if (!cvIncludes(target.cv, source.cv)) return Infinity;
  if (source.type !== target.type && !isSameElementClass(source.type, target.type)) {
    if (isArithmeticType(source.type) && isArithmeticType(target.type)) return Infinity;
    // A reference cannot add cv below an unqualified pointer element.
    if (source.type.endsWith('*') && target.type.endsWith('*') && !target.cv.includes('const'))
      return Infinity;
    return Number.NaN;
  }
  return arrayBoundRank(source.bounds, target.bounds);
}

/** Between two direct bindings, prefer fewer qualifiers and a known outer bound. */
function arrayElementReferenceOrder(arg: Shape, left: Shape, right: Shape): number | undefined {
  if (!arg.sourceArrayType || left.pointeeKind !== 'array' || right.pointeeKind !== 'array')
    return undefined;
  if (left.pointerDepth !== 0 || right.pointerDepth !== 0) return undefined;
  const a = namedArrayParts(left.typeIdentity);
  const b = namedArrayParts(right.typeIdentity);
  if (!a || !b) return undefined;
  if (a.type !== b.type) return undefined;
  const leftKnown = !a.bounds.startsWith('[]');
  const rightKnown = !b.bounds.startsWith('[]');
  const leftNoWorse = cvIncludes(b.cv, a.cv) && (leftKnown || !rightKnown);
  const rightNoWorse = cvIncludes(a.cv, b.cv) && (rightKnown || !leftKnown);
  return Number(rightNoWorse) - Number(leftNoWorse);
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

/** Only Derived* converts to Base*. Two pointers to pointers are unrelated. */
function mayBindBasePointer(arg: Shape, param: Shape): boolean {
  const isPlain = (shape: Shape) => shape.pointerDepth === 1 && !shape.pointeeKind;
  return isPlain(arg) && isPlain(param) && acceptsTemporary(param);
}

function pointerToPointerRank(from: string, to: string, arg: Shape, param: Shape): number {
  if (
    from === to &&
    arg.pointerDepth === param.pointerDepth &&
    arg.pointeeKind === param.pointeeKind
  ) {
    return sameTypeBindingRank(arg, param);
  }
  if (
    mayBindBasePointer(arg, param) &&
    cppMayDeriveFrom(from, to) &&
    Number.isFinite(sameTypeBindingRank(arg, param))
  )
    return cppBaseConversionRank(from, to);
  return to === 'void' ? voidPointerRank(arg, param) : Infinity;
}

/** Two pointers: the deprecated mutable-char binding of a string literal, else the pointee conversion. */
function pointerPairRank(
  argType: string,
  from: string,
  to: string,
  arg: Shape,
  param: Shape,
): number {
  // g++ diagnoses its deprecated mutable-char pointer binding even with an ellipsis alternative.
  if (
    argType === 'string' &&
    arg.typeIdentity &&
    from === to &&
    param.pointerDepth === 1 &&
    param.cv === 'none'
  )
    return Number.NaN;
  return pointerToPointerRank(from, to, arg, param);
}

/** A string literal converting to a library string class, when the target names one. */
function stringLiteralClassRank(from: string, to: string): number | undefined {
  if (to === 'std::wstring') return from === 'wchar_t' ? 4 : Infinity;
  if (to === 'std::string' || to === 'std::string_view') return from === 'char' ? 4 : Infinity;
  // The unqualified name can denote a local class or a standard-library using declaration.
  return to === 'string' ? Number.NaN : undefined;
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
  if (arg && param && argPointer && paramPointer) {
    return pointerPairRank(argType, from, to, arg, param);
  }
  if (!acceptsTemporary(param)) return Infinity;
  if (argType === 'string' && !paramPointer) {
    const literalRank = stringLiteralClassRank(from, to);
    if (literalRank !== undefined) return literalRank;
  }
  if (arg?.maybeNullPointerConstant && paramPointer) return Number.NaN;
  if ((argType === 'null' || arg?.nullPointerConstant) && paramPointer) return 2;
  return argPointer && !paramPointer && to === 'bool' ? 2 : Infinity;
}

/** Ranks a conversion between arithmetic types. */
function arithmeticConversionRank(from: string, to: string, arg?: Shape): number {
  // The underlying enum type can affect promotion preference between arithmetic
  // destinations. Tie those destinations while preserving an exact enum overload.
  if (arg?.base.startsWith('enum:unscoped:') && arithmetic.has(to)) return 2;
  if (!arithmetic.has(from) || !arithmetic.has(to)) return Infinity;
  if (to === 'int' && smallIntegers.has(from)) return 1;
  // The provider models 32-bit int. The signedness and width of wchar_t
  // depend on the target, so its possible integer destinations stay tied.
  if (from === 'char32_t' && to === 'unsigned int') return 1;
  return from === 'float' && to === 'double' ? 1 : 2;
}

/** An argument is captured as "enum:n::Color" or "enum:unscoped:n::Color". */
export function withoutEnumKind(type: string): string {
  // Ranking asks this for every pair of types, and few of them are enums.
  return type.startsWith('enum:') ? type.replace(/^enum:(?:unscoped:)?/, '') : type;
}

function conversionType(type: string, shape?: Shape): string {
  const name = shape?.typeIdentity ?? typeSpelling(withoutEnumKind(type));
  return cppNestedConversionType(name, shape);
}

/** Whether the rank assumes that two template instances are equal without proof. */
export function isOpenStandardConversion(arg: Shape, param: Shape): boolean {
  const sameInstance = sameCppTemplateInstance(arg, param);
  if (sameInstance === undefined) return true;
  const isDerived = !sameInstance && derivesFromCppInstance(arg, param);
  if (isDerived !== false) return isDerived === undefined;
  const target = conversionType(param.base, param);
  const from = conversionType(arg.base, arg);
  return target.includes('>::')
    ? isOpenCppConversion(from, target)
    : isOpenCppSpelling(from, target);
}

/** std::string has one conversion function, and it returns std::string_view. */
export function standardStringViewRank(
  argType: string,
  paramType: string,
  arg?: Shape,
  param?: Shape,
): number {
  if (isCppPointerTypeClass(arg) || isCppPointerTypeClass(param)) return Infinity;
  const from = conversionType(argType, arg);
  const isString = /^std::(?:w|u8|u16|u32)?string$/.test(from);
  const isView = conversionType(paramType, param) === from + '_view';
  // The conversion function is const, so a volatile string cannot call it.
  const converts = isString && isView && !arg?.cv.includes('volatile');
  return converts && acceptsTemporary(param) ? 4 : Infinity;
}

/** From Box<int> to Box<char>, which can be its base. The bare names are equal. */
function otherInstanceRank(arg: Shape, param: Shape): number {
  const isPointer = isCppPointerTypeClass(arg);
  if (isPointer !== isCppPointerTypeClass(param)) return Infinity;
  if (isPointer && !mayBindBasePointer(arg, param)) return Infinity;
  if (derivesFromCppInstance(arg, param) === false) return Infinity;
  return Math.max(sameTypeBindingRank(arg, param), 2);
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
  const from = conversionType(argType, arg);
  const target = conversionType(paramType, param);
  const isInstance = arg?.templateArguments && param?.templateArguments && !from.includes('>::');
  const sameInstance = isInstance && sameCppTemplateInstance(arg, param);
  const isSameName = sameCppConversionClass(from, target);
  // A variable spells its type as Box<int>, and a temporary as Box.
  if (isInstance && sameInstance === false && sameCppConversionClass(arg.base, param.base))
    return otherInstanceRank(arg, param);
  const isSame = isInstance && sameInstance !== false;
  const to = isSame || isSameName ? from : target;
  if (isCppPointerTypeClass(arg) || isCppPointerTypeClass(param)) {
    return pointerConversionRank(argType, from, to, arg, param);
  }
  if (from === to) return sameTypeBindingRank(arg, param);
  if (cppMayDeriveFrom(from, to) && Number.isFinite(sameTypeBindingRank(arg, param))) {
    return cppBaseConversionRank(from, to);
  }
  if (!acceptsTemporary(param)) return Infinity;
  return arithmeticConversionRank(from, to, arg);
}

/** Two parameters can spell one type with different qualifiers. */
export function isSameConversionType(left: Shape, right: Shape): boolean {
  const type = conversionType(left.base, left);
  if (type !== conversionType(right.base, right)) return false;
  const isInstance = left.templateArguments && right.templateArguments && !type.includes('>::');
  return !isInstance || sameCppTemplateInstance(left, right) === true;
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

/** An identity conversion beats an inaccessible or ambiguous base, which can only block the call. */
function identityOverBlockedBase(
  leftRank: number,
  rightRank: number,
  arg?: Shape,
  left?: Shape,
  right?: Shape,
): number | undefined {
  if (!arg) return undefined;
  if (Number.isNaN(leftRank) && rightRank < 1 && left && cppMayDeriveFrom(arg.base, left.base)) {
    return 1;
  }
  if (Number.isNaN(rightRank) && leftRank < 1 && right && cppMayDeriveFrom(arg.base, right.base)) {
    return -1;
  }
  return undefined;
}

/** Two object pointers: a conversion to a base beats one to `void*`. */
function voidPointerOrder(
  leftRank: number,
  rightRank: number,
  arg: Shape,
  left: Shape,
  right: Shape,
): number | undefined {
  if (!isCppPointerTypeClass(left) || !isCppPointerTypeClass(right)) return undefined;
  if (!Number.isFinite(leftRank) || !Number.isFinite(rightRank)) return undefined;
  if (left.base === 'void' && cppMayDeriveFrom(arg.base, right.base)) return 1;
  if (right.base === 'void' && cppMayDeriveFrom(arg.base, left.base)) return -1;
  return undefined;
}

/** Order from the shapes and qualifiers of two viable parameters, when they decide it. */
function compareParameterShapes(
  leftRank: number,
  rightRank: number,
  arg: Shape,
  left: Shape,
  right: Shape,
): number | undefined {
  const voidOrder = voidPointerOrder(leftRank, rightRank, arg, left, right);
  if (voidOrder !== undefined) return voidOrder;
  const lp = isCppPointerTypeClass(left);
  const rp = isCppPointerTypeClass(right);
  const directArrayOrder =
    leftRank === 0 && rightRank === 0 ? arrayElementReferenceOrder(arg, left, right) : undefined;
  const qualification = directArrayOrder ?? pointerQualificationOrder(left, right, lp, rp);
  if (qualification !== undefined) return qualification;
  const toBool = pointerToBoolOrder(arg, left, right, lp, rp);
  if (toBool !== undefined) return toBool;
  const hasValueParameter = referenceKind(left) === 'value' || referenceKind(right) === 'value';
  return leftRank < 1 && rightRank < 1 && hasValueParameter ? 0 : undefined;
}

/** Qualification adjustments form a partial order: neither destination wins if their cv sets cross. */
export function compareCppConversions(
  leftRank: number,
  rightRank: number,
  arg?: Shape,
  left?: Shape,
  right?: Shape,
): number {
  const identity = identityOverBlockedBase(leftRank, rightRank, arg, left, right);
  if (identity !== undefined) return identity;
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
  return compareParameterShapes(leftRank, rightRank, arg, left, right) ?? leftRank - rightRank;
}
