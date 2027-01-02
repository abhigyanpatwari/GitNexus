/**
 * Kleene 3-valued evaluator + curated predicate registry +
 * `cppConstraintCompatibility` hook export for SFINAE / `requires`-clause
 * filtering (issue #1579).
 *
 * Semantics:
 *   - `'incompatible'` → predicate provably fails for these argumentTypes
 *     (ISO `[temp.constr.atomic]` "not satisfied")
 *   - `'compatible'`   → predicate provably holds
 *   - `'unknown'`      → cannot decide (missing arg-type info, predicate
 *     not in registry, AST shape bailed during extraction). The shared
 *     filter keeps the candidate on `'unknown'` — monotonicity guarantee.
 *
 * Kleene rules (extension of ISO's 2-valued short-circuit conjunction in
 * `<https://en.cppreference.com/w/cpp/language/constraints>`):
 *   AND: incompatible if any child incompatible; compatible iff all
 *        children compatible; otherwise unknown.
 *   OR:  compatible if any child compatible; incompatible iff all
 *        children incompatible; otherwise unknown.
 *   NOT: flip compatible↔incompatible; pass through unknown.
 */

import type {
  ArityVerdict,
  Callsite,
  ConstraintContext,
  ParameterTypeClass,
  SymbolDefinition,
} from 'gitnexus-shared';
import {
  classifyCppParameterType,
  cvConversionCost,
  MAX_CPP_TEMPLATE_ARG_LENGTH,
  normalizeCppTemplateArgType,
  typeSpelling,
} from './arity-metadata.js';
import { CPP_FUNDAMENTAL_POINTEE, stripCppSpecifiers } from './interpret.js';
import { mentionsBaseParameter } from './template-parameters.js';
import {
  canonicalCppTypeTerm,
  unifyCppTypePattern,
  type CppTypeTerm,
} from './template-specialization.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';
import { classifyType, type TypeClass } from './type-classifier.js';
import {
  cppDeclaresTrait,
  cppRedefinesEnableIf,
  isCppNormalizedType,
  writtenCppShape,
  type CppKnownType,
} from './workspace-types.js';
import { conceptSizeTest, type ConceptCondition } from './concept-conditions.js';
import type {
  ConstraintExpr,
  CppConstraintPayload,
  CppReturnGuard,
  CppTemplateParamUnwrap,
} from './constraint-extractor.js';

interface ConstraintArgClass {
  readonly typeClass: TypeClass;
  readonly shape?: ParameterTypeClass;
  /** A deduced template argument retains the full type even when its class is shared. */
  readonly templateArgument?: string;
  /** A whole type with its references and qualifiers, as in f<T>() or Box<T>. */
  readonly isWritten?: boolean;
  /** A written type after its aliases. Another spelling is another type. */
  readonly exactType?: string;
}

type AtomicEvaluator = (args: readonly ConstraintArgClass[]) => ArityVerdict;

/**
 * Curated Tier-A predicate registry. Predicates that depend on pointer,
 * reference, or cv shape consult `ConstraintContext.argumentTypeClasses`.
 * Missing or unsupported shape returns 'unknown' to preserve monotonicity.
 */
// ISO `<type_traits>` treats `bool`, `char`, and the signed/unsigned char
// variants as integral types (§21.3.4 Table 48), so `is_integral_v<bool>`
// and `is_integral_v<char>` must both yield `true`. We keep the `TypeClass`
// enum precise (separate `'bool'` / `'char'` buckets) so that
// `is_same_v<bool, int>` still resolves to `'incompatible'`; the integral-
// family widening lives here in the predicate evaluators instead.
function isIntegralClass(c: TypeClass | undefined): boolean {
  return c === 'integral' || c === 'bool' || c === 'char';
}

// A typedef or using-declaration can give one type several unrelated names.
// Different spellings prove inequality only for types whose identity is known.
function knownBuiltinType(spelling: string): boolean {
  return CPP_FUNDAMENTAL_POINTEE.test(stripCppSpecifiers(spelling.replaceAll(/[&*]/g, ' ')));
}

function templateArgumentEquality(left: string, right: string): ArityVerdict {
  if (left === right) return 'compatible';
  return knownBuiltinType(left) && knownBuiltinType(right) ? 'incompatible' : 'unknown';
}

/** A class-like spelling might be an alias. Only decide these traits for a
 * proven type category, preserving the distinction between void and a scalar. */
function categoryVerdict(
  args: readonly ConstraintArgClass[],
  trait: 'fundamental' | 'compound' | 'scalar',
): ArityVerdict {
  const arg = args[0];
  if (!arg || arg.shape?.indirection === 'unknown') return 'unknown';
  const { typeClass, shape } = arg;
  const pointer = shape?.indirection === 'pointer';
  const reference = shape?.indirection === 'lvalue-ref' || shape?.indirection === 'rvalue-ref';
  const undecayed = typeClass === 'undecayed';
  const compound = pointer || reference || undecayed || typeClass === 'enum';
  if (!compound && !isIntegralClass(typeClass) && !['floating', 'void', 'null'].includes(typeClass))
    return 'unknown';
  if (trait === 'scalar') {
    return reference || undecayed || (!pointer && typeClass === 'void')
      ? 'incompatible'
      : 'compatible';
  }
  return compound === (trait === 'compound') ? 'compatible' : 'incompatible';
}

const REGISTRY = new Map<string, AtomicEvaluator>([
  ['is_fundamental_v', (args) => categoryVerdict(args, 'fundamental')],
  ['is_compound_v', (args) => categoryVerdict(args, 'compound')],
  ['is_scalar_v', (args) => categoryVerdict(args, 'scalar')],
  [
    'is_lvalue_reference_v',
    (args) => unaryShapeVerdict(args, (s) => s.indirection === 'lvalue-ref'),
  ],
  [
    'is_rvalue_reference_v',
    (args) => unaryShapeVerdict(args, (s) => s.indirection === 'rvalue-ref'),
  ],
  [
    'is_void_v',
    (args) => unaryVerdict(args, (arg) => isPlainValue(arg) && arg.typeClass === 'void'),
  ],
  [
    'is_integral_v',
    (args) => unaryVerdict(args, (arg) => isPlainValue(arg) && isIntegralClass(arg.typeClass)),
  ],
  [
    'is_floating_point_v',
    (args) => unaryVerdict(args, (arg) => isPlainValue(arg) && arg.typeClass === 'floating'),
  ],
  [
    'is_arithmetic_v',
    (args) =>
      unaryVerdict(
        args,
        (arg) =>
          isPlainValue(arg) && (isIntegralClass(arg.typeClass) || arg.typeClass === 'floating'),
      ),
  ],
  [
    'is_enum_v',
    (args) => unaryVerdict(args, (arg) => isPlainValue(arg) && arg.typeClass === 'enum'),
  ],
  [
    'is_class_v',
    (args) => unaryVerdict(args, (arg) => isPlainValue(arg) && arg.typeClass === 'class'),
  ],
  [
    'is_pointer_v',
    (args) =>
      unaryShapeVerdict(args, (shape) => shape.indirection === 'pointer' && shape.pointerDepth > 0),
  ],
  [
    'is_reference_v',
    (args) =>
      unaryShapeVerdict(
        args,
        (shape) => shape.indirection === 'lvalue-ref' || shape.indirection === 'rvalue-ref',
      ),
  ],
  [
    'is_const_v',
    (args) =>
      unaryShapeVerdict(args, (shape) => shape.cv === 'const' || shape.cv === 'const volatile', {
        requireTopLevelCv: true,
      }),
  ],
  [
    'is_volatile_v',
    (args) =>
      unaryShapeVerdict(args, (shape) => shape.cv === 'volatile' || shape.cv === 'const volatile', {
        requireTopLevelCv: true,
      }),
  ],
  [
    'is_same_v',
    (args) => {
      if (args.length < 2) return 'unknown';
      const [{ templateArgument: left, exactType: a }, { templateArgument: right, exactType: b }] =
        args;
      if (a !== undefined && b !== undefined) return a === b ? 'compatible' : 'incompatible';
      if (left !== undefined && right !== undefined) return templateArgumentEquality(left, right);
      if (left !== undefined || right !== undefined) return 'unknown';
      const [{ typeClass }, other] = args;
      // Two arrays can have different elements or bounds.
      if ([typeClass, other.typeClass].some((type) => /^un(?:known|decayed)$/.test(type)))
        return 'unknown';
      if (typeClass !== other.typeClass) return 'incompatible';
      // The shape of an alias such as a_t does not show which integer it names.
      return args[0].shape || other.shape ? 'unknown' : 'compatible';
    },
  ],
]);

function unaryVerdict(
  args: readonly ConstraintArgClass[],
  predicate: (arg: ConstraintArgClass) => boolean,
): ArityVerdict {
  const arg = args[0];
  if (arg === undefined || arg.typeClass === 'unknown') return 'unknown';
  return predicate(arg) ? 'compatible' : 'incompatible';
}

function unaryShapeVerdict(
  args: readonly ConstraintArgClass[],
  predicate: (shape: ParameterTypeClass) => boolean,
  options: { readonly requireTopLevelCv?: boolean } = {},
): ArityVerdict {
  const arg = args[0];
  if (arg === undefined || arg.typeClass === 'unknown') return 'unknown';
  const shape = arg.shape;
  if (shape === undefined || shape.indirection === 'unknown') {
    return 'unknown';
  }
  // const int& is not const, whereas a const int is.
  if (options.requireTopLevelCv && arg.isWritten && shape.indirection.endsWith('-ref'))
    return 'incompatible';
  if (
    options.requireTopLevelCv === true &&
    (shape.cv === 'unknown' || shape.indirection === 'pointer')
  ) {
    return 'unknown';
  }
  return predicate(shape) ? 'compatible' : 'incompatible';
}

function isPlainValue(arg: ConstraintArgClass): boolean {
  const shape = arg.shape;
  if (shape === undefined) return true;
  return shape.indirection === 'value';
}

function classifyConstraintArg(
  token: string | undefined,
  shape?: ParameterTypeClass,
): ConstraintArgClass {
  if (shape !== undefined && shape.base.startsWith('enum:')) {
    return { typeClass: 'enum', shape };
  }
  const typeClass = token === undefined || token === '' ? 'unknown' : classifyType(token);
  return { typeClass, ...(shape !== undefined ? { shape } : {}) };
}

function tokenForArg(ctx: ConstraintContext, argIdx: number): string | undefined {
  const shape = ctx.argumentTypeClasses?.[argIdx];
  // Calls can retain a width spelling such as "long". Classify it by the
  // normalized base and keep typeIdentity for equality and sizeof.
  if (shape?.base.startsWith('enum:')) return shape.base;
  const token = ctx.argumentTypes?.[argIdx];
  return token && shape?.base === 'int' && token === shape.typeIdentity ? shape.base : token;
}

/** An array or a function that a reference binds as it is. Its shape is the one
 * of the element, and a plain T takes the address instead. */
function isUndecayed(shape: ParameterTypeClass): boolean {
  return shape.pointerDepth === 0 && /^(?:array|function)$/.test(shape.pointeeKind ?? '');
}

function shapeForTemplateParam(
  ctx: ConstraintContext,
  paramName: string,
  argIdx: number,
  def?: SymbolDefinition,
): ParameterTypeClass | undefined {
  const argShape = ctx.argumentTypeClasses?.[argIdx];
  if (argShape === undefined) return undefined;

  const paramShape = def?.parameterTypeClasses?.[argIdx];
  if (paramShape === undefined) return argShape;
  if (paramShape.base !== paramName || paramShape.indirection !== 'value') return;
  if (isUndecayed(argShape)) return { ...argShape, indirection: 'pointer', pointerDepth: 1 };
  // The argument int*& is written for T, so T keeps the reference.
  if (ctx.explicitTypeArguments && argShape.referenceKind)
    return { ...argShape, indirection: argShape.referenceKind };
  // The declared type of x in f(x) may be const U&. When the call proves
  // deduction for a by-value parameter, T is U. Preserve pointee qualifiers.
  if (!argShape.singleArgumentDeduction || argShape.indirection === 'unknown') return argShape;
  if (argShape.pointerDepth) return { ...argShape, indirection: 'pointer', pointerCv: 'none' };
  return { ...argShape, indirection: 'value', cv: 'none' };
}

/** What the workspace knows about a written type. The type of a deduced argument
 * is written where the argument is declared, any other type at the call. */
export type CppTypeLookup = (
  shape: ParameterTypeClass,
  argument?: number,
) => CppKnownType | undefined;

interface CppConstraintContext extends ConstraintContext {
  readonly knownType?: CppTypeLookup;
}

/** Constraints that differ give their overloads different graph nodes, and
 * an unknown name then counts as a class. A guard picks one of two overloads
 * that are otherwise equal. A name that may be an alias must not decide it. */
function certainArgument(
  arg: ConstraintArgClass,
  name: string,
  { paramArgIndex, paramUnwraps }: CppConstraintPayload,
  knownType: CppTypeLookup,
): ConstraintArgClass {
  const written = arg.shape;
  if (written?.indirection === 'pointer' || arg.typeClass === 'undecayed') return arg;
  const known =
    written && written.indirection !== 'unknown'
      ? knownType(written, paramArgIndex[name])
      : undefined;
  if (!known) return { typeClass: 'unknown' };
  const { shape, typeClass } = known;
  // Deduction drops the reference of an argument. A fixed T may be a reference.
  if (shape.indirection.endsWith('ref') && !written?.valueCategory) return { typeClass: 'unknown' };
  const indirection = shape.pointerDepth ? 'pointer' : 'value';
  // A parameter of type T drops the argument's own cv, and T& keeps it. For const T&
  // the const is not part of T, also if it comes from an alias.
  const unwrap = Object.hasOwn(paramUnwraps ?? {}, name) ? paramUnwraps?.[name] : undefined;
  const provided = unwrap && 'qualifiers' in unwrap ? unwrap.qualifiers : undefined;
  const cv = unwrap ? qualifierAfterDeduction(shape.cv, provided) : 'unknown';
  const deduced: ParameterTypeClass = { ...shape, indirection, cv };
  // Without a template argument is_same has no answer. std::size_t has the shape
  // of int but is another type.
  return known.isNormalized ? { typeClass, shape: deduced } : { ...arg, typeClass, shape: deduced };
}

const REFERENCE_SUFFIX: Partial<Record<ParameterTypeClass['indirection'], string>> = {
  'lvalue-ref': '&',
  'rvalue-ref': '&&',
};

/** One spelling for all the ways to write a type, with its reference and cv. */
function shapeIdentity(shape: ParameterTypeClass): string | undefined {
  const cv = shape.pointerDepth ? (shape.pointerCv ?? 'none') : shape.cv;
  const type = templateParamIdentity(shape, shape.pointerDepth, cv);
  return type && type + (REFERENCE_SUFFIX[shape.indirection] ?? '');
}

/** An argument that the call writes out. It keeps its reference and cv. The name
 * can be an alias, and one that the workspace does not know proves nothing. */
function fixedArgument(written: string, knownType?: CppTypeLookup): ConstraintArgClass {
  const arg = classifyTemplateArgument(written);
  if (!knownType || !arg.shape) return arg;
  // The shape of a pointer has no place for its own const.
  const hasPointerCv = /\*\s*(?:const|volatile)/.test(written);
  // "char const*" and "long int" are the deduced const char* and long.
  const isNormalized = isCppNormalizedType(written);
  const spelling = hasPointerCv || isNormalized ? undefined : shapeIdentity(arg.shape);
  // void(int) and int S::* are neither values nor object pointers.
  const isFunction = arg.shape.pointeeKind === 'function' && !/\(\s*[*&]/.test(written);
  if (isFunction || /::\s*\*/.test(written)) return { typeClass: 'unknown' };
  const known = knownType(arg.shape);
  const isPlain = arg.shape.indirection === 'value';
  const templateArgument = spelling ?? written;
  if (!known) return isPlain ? { typeClass: 'unknown' } : { ...arg, templateArgument };
  const { shape } = known;
  const result = { ...arg, templateArgument, shape };
  // The category of a pointer or a reference does not depend on its target.
  if (shape.indirection === 'value') result.typeClass = known.typeClass;
  const isExact = known.isExact && !isNormalized && !hasPointerCv;
  return isExact ? { ...result, exactType: shapeIdentity(shape) } : result;
}

function guardFails(
  guard: CppReturnGuard,
  argument: (name: string) => ConstraintArgClass,
  namespace?: string,
): boolean {
  // With "using enable_if_t = T" a false condition does not remove the overload.
  if (guard.guardName && cppRedefinesEnableIf(guard.guardName, namespace)) return false;
  const verdict = (expr: ConstraintExpr): ArityVerdict => {
    if (expr.kind === 'unknown') return 'unknown';
    if (expr.kind !== 'atomic') return evaluateLogical(expr, verdict);
    if (expr.isUnqualified && cppDeclaresTrait(expr.name)) return 'unknown';
    return REGISTRY.get(expr.name)?.(expr.args.map(argument)) ?? 'unknown';
  };
  return verdict(guard) === 'incompatible';
}

/** Public surface — registered as `ScopeResolver.constraintCompatibility`. */
export function cppConstraintCompatibility(
  _callsite: Callsite,
  def: SymbolDefinition,
  context: ConstraintContext,
  knownType?: CppTypeLookup,
  returnGuard?: CppReturnGuard,
): ArityVerdict {
  const payload = def.templateConstraints as CppConstraintPayload | undefined;
  if (payload === undefined) return 'unknown';
  const ctx: CppConstraintContext = { ...context, knownType };
  const argument = (name: string) => {
    const arg = resolveTemplateParamConstraintArg(name, payload, ctx, def);
    return knownType && !explicitTypeArgument(name, ctx, def)
      ? certainArgument(arg, name, payload, knownType)
      : arg;
  };
  if (returnGuard && guardFails(returnGuard, argument, def.namespacePrefix)) return 'incompatible';
  // A false local concept rejects a candidate even when a non-type
  // parameter prevents ordering. Raw trailing trait names lose their
  // qualifiers in the payload and cannot establish a verdict by name.
  const verdict = (sameType?: CppSameType) =>
    payload.trailingClause &&
    evaluate(payload.trailingClause, payload, ctx, def, 'local', sameType) === 'incompatible'
      ? 'incompatible'
      : evaluate(payload.expr, payload, ctx, def, 'all', sameType);
  const known = verdict();
  if (known !== 'unknown') return known;
  // The alias I in Pair<T, I> cannot be looked up here. If the constraint is
  // false even when I matches the argument, the candidate is never viable.
  return verdict((given) => given) === 'incompatible' ? 'incompatible' : 'unknown';
}

/** Keeping a candidate with an unknown guard is safe. Promoting it because
 * of that guard would claim, for example, to know a record's ABI layout. */
export function hasUnknownConceptGuard(
  def: SymbolDefinition,
  payload: CppConstraintPayload,
  ctx: ConstraintContext,
): boolean {
  const unknown = (expr: ConstraintExpr): boolean => {
    // A proven alternative makes the other guards irrelevant, even inside
    // a conjunction with a shared requirement we cannot evaluate.
    if (expr.kind === 'or' && evaluate(expr, payload, ctx, def) === 'compatible') return false;
    if (expr.kind === 'and' || expr.kind === 'or') return expr.children.some(unknown);
    if (expr.kind !== 'atomic') return false;
    const kind = expr.condition?.kind;
    return (kind === 'size' || kind === 'trait') && evaluate(expr, payload, ctx, def) === 'unknown';
  };
  return unknown(payload.expr) || (!!payload.trailingClause && unknown(payload.trailingClause));
}

/** A disjunction can be proven even when one of its branches requires substitution. */
export function provenCppConstraints(def: SymbolDefinition, ctx: ConstraintContext): boolean {
  const data = def.templateConstraints as CppConstraintPayload;
  if (!data.constraintOrder) return false;
  const trailingOnly = data.expr.kind === 'unknown';
  const proven = (expr: ConstraintExpr) => evaluate(expr, data, ctx, def) === 'compatible';
  return (
    (trailingOnly || proven(data.expr)) && (!data.trailingClause || proven(data.trailingClause))
  );
}

function evaluateConceptCondition(
  condition: ConceptCondition,
  arg: ConstraintArgClass,
): ArityVerdict {
  if (condition.kind === 'opaque') return 'unknown';
  if (condition.kind === 'trait') return REGISTRY.get(condition.name)?.([arg]) ?? 'unknown';
  const result =
    condition.kind === 'size' ? conceptSizeTest(condition, arg.shape) : condition.value;
  if (result === undefined) return 'unknown';
  return result ? 'compatible' : 'incompatible';
}

/** Short-circuit on decisive evidence, even if another operand is unknown. */
function evaluateLogical(
  expr: Extract<ConstraintExpr, { kind: 'and' | 'or' | 'not' }>,
  verdict: (child: ConstraintExpr) => ArityVerdict,
): ArityVerdict {
  if (expr.kind === 'not') {
    const value = verdict(expr.child);
    if (value === 'unknown') return 'unknown';
    return value === 'compatible' ? 'incompatible' : 'compatible';
  }
  const decisive = expr.kind === 'and' ? 'incompatible' : 'compatible';
  let result: ArityVerdict = expr.kind === 'and' ? 'compatible' : 'incompatible';
  for (const child of expr.children) {
    const value = verdict(child);
    if (value === decisive) return decisive;
    if (value === 'unknown') result = 'unknown';
  }
  return result;
}

function evaluate(
  expr: ConstraintExpr,
  payload: CppConstraintPayload,
  ctx: ConstraintContext,
  def?: SymbolDefinition,
  predicates: 'all' | 'local' = 'all',
  sameType?: CppSameType,
): ArityVerdict {
  const argument = (name: string) =>
    resolveTemplateParamConstraintArg(name, payload, ctx, def, sameType);
  switch (expr.kind) {
    case 'unknown':
      return 'unknown';
    case 'atomic': {
      if (expr.condition) return evaluateConceptCondition(expr.condition, argument(expr.args[0]));
      const evaluator = predicates === 'all' ? REGISTRY.get(expr.name) : undefined;
      return evaluator?.(expr.args.map(argument)) ?? 'unknown';
    }
    case 'and':
    case 'or':
    case 'not':
      return evaluateLogical(expr, (child) =>
        evaluate(child, payload, ctx, def, predicates, sameType),
      );
  }
}

/** What a call such as f<int>(1.5) writes for a parameter. */
function explicitTypeArgument(name: string, ctx: ConstraintContext, def?: SymbolDefinition) {
  const list = ctx.argumentTypeClasses?.[0]?.explicitTypeArguments;
  const args = list ? extractTemplateArguments(list) : ctx.explicitTypeArguments;
  const index = args ? (def?.typeParameters?.findIndex((param) => param.name === name) ?? -1) : -1;
  return index < 0 ? undefined : args?.[index];
}

function resolveTemplateParamConstraintArg(
  paramName: string,
  payload: CppConstraintPayload,
  ctx: CppConstraintContext,
  def?: SymbolDefinition,
  sameType?: CppSameType,
): ConstraintArgClass {
  const fixed = explicitTypeArgument(paramName, ctx, def);
  if (fixed) return fixedArgument(fixed, ctx.knownType);
  const arg = deducedConstraintArg(paramName, payload, ctx, def, sameType);
  if (!arg.shape || arg.shape.indirection === 'unknown') return arg;
  const known = ctx.knownType?.(arg.shape, payload.paramArgIndex[paramName]);
  if (!known) return arg;
  // The parameter of f<Color>(c) spells the enum Color like a class.
  const isEnum = arg.typeClass === 'class' && known.typeClass === 'enum';
  const typeClass = isEnum ? 'enum' : arg.typeClass;
  return known.isNormalized ? { typeClass, shape: arg.shape } : { ...arg, typeClass };
}

function deducedConstraintArg(
  paramName: string,
  payload: CppConstraintPayload,
  ctx: CppConstraintContext,
  def?: SymbolDefinition,
  sameType?: CppSameType,
): ConstraintArgClass {
  // JSON parsing restores Object.prototype on both deduction maps.
  if (!Object.hasOwn(payload.paramArgIndex, paramName)) return { typeClass: 'unknown' };
  const argIdx = payload.paramArgIndex[paramName];
  const { paramUnwraps } = payload;
  const unwrap =
    paramUnwraps && Object.hasOwn(paramUnwraps, paramName) ? paramUnwraps[paramName] : undefined;
  if (unwrap === undefined) {
    const shape = shapeForTemplateParam(ctx, paramName, argIdx, def);
    const token = tokenForArg(ctx, argIdx);
    const arg = classifyConstraintArg(token, shape);
    // Deducing a by-value parameter discards top-level cv, not pointee cv.
    if (!shape) return arg;
    return { ...arg, templateArgument: templateParamIdentity(shape, shape.pointerDepth, 'none') };
  }
  // The index locates T in Pair<T, int>. Its slot alone cannot prove the
  // fixed argument or a repeated occurrence of T matches the actual type.
  const param = def?.parameterTypeClasses?.[argIdx];
  if (unwrap.kind === 'template-arg' && def && param?.templateArguments) {
    return classifyTemplateArgument(nestedArgument(paramName, def, param, ctx, argIdx, sameType));
  }
  return unwrapConstraintArg(unwrap, ctx, argIdx);
}

// Only a const, non-volatile lvalue reference can bind a temporary. Its
// const may come from the pattern (const T&) or the argument (T = const U).
function rejectsTemporary(param?: ParameterTypeClass, arg?: ParameterTypeClass) {
  if (!param || arg?.valueCategory !== 'rvalue') return false;
  if ((param.referenceKind ?? param.indirection) !== 'lvalue-ref') return false;
  const cv = param.pointerDepth ? (param.pointerCv ?? 'none') : param.cv;
  const actual = referenceQualifier(arg);
  return (
    cv.includes('volatile') || actual.includes('volatile') || (cv !== 'const' && actual !== 'const')
  );
}

export interface CppDeduction {
  readonly type: string;
  readonly index: number;
  /** Fixed pattern components are looked up at the parameter declaration. */
  readonly declaredBy?: SymbolDefinition;
}

/** A common spelling denotes the type at the call. Null proves a mismatch,
 * while undefined means that lookup could not establish either verdict. */
export type CppSameType = (
  left: CppDeduction,
  right: CppDeduction,
) => CppDeduction | null | undefined;

// Integral widths and signedness have several spellings. C++ also allows
// reordering specifiers such as "double long" and "signed char".
function fundamentalKey(type: string) {
  return typeSpelling(type)
    .split(' ')
    .sort((a, b) => a.localeCompare(b))
    .join(' ');
}

// A contradiction in any slot rules out implicit deduction, even if only T
// contributes to the result of f(Pair<T, U>, U). Reuse the same comparisons
// as return-type inference, but keep overloads on inconclusive evidence.
export function conflictingTemplateArguments(
  def: SymbolDefinition,
  site: Callsite & ConstraintContext,
  sameType?: CppSameType,
  supplied = 0,
) {
  if (
    !def.typeParameters?.length ||
    supplied >= def.typeParameters.length ||
    !site.argumentTypeClasses
  )
    return false;
  let conflict = false;
  const compare: CppSameType = (a, b) => {
    if (CPP_FUNDAMENTAL_POINTEE.test(a.type) && CPP_FUNDAMENTAL_POINTEE.test(b.type)) {
      if (a.type === b.type || fundamentalKey(a.type) === fundamentalKey(b.type)) return a;
      conflict = true;
      return null;
    }
    const common = sameType?.(a, b);
    if (common === null) conflict = true;
    return common;
  };
  // Only a supplied parameter can convert instead of being deduced.
  for (let i = supplied; i < def.typeParameters.length; i++) {
    const { name } = def.typeParameters[i];
    cppDeducedTemplateArgument(name, def, site, compare);
    if (conflict) return true;
  }
  return false;
}

/** An omitted argument permits the template default (undefined). If an
 * argument was supplied but its type is unknown, suppress the default (null). */
export function cppDeducedTemplateArgument(
  name: string,
  def: SymbolDefinition,
  site: Callsite & ConstraintContext,
  sameType?: CppSameType,
): string | null | undefined {
  const arity = site.arity ?? site.argumentTypes?.length;
  if (!arity) return;
  const payload = def.templateConstraints as CppConstraintPayload | undefined;
  if (payload && Object.hasOwn(payload.paramArgIndex, name)) {
    const index = payload.paramArgIndex[name];
    if (index >= arity) return;
    if (rejectsTemporary(def.parameterTypeClasses?.[index], site.argumentTypeClasses?.[index]))
      return null;
    return (
      resolveTemplateParamConstraintArg(name, payload, site, def, sameType).templateArgument ?? null
    );
  }

  return repeatedArgument(name, def, site, arity, sameType);
}

// The constraint index omits repeated and nested parameters. Every supplied
// occurrence must bind to the same type, including those in Wrap<Wrap<T>>.
function repeatedArgument(
  name: string,
  def: SymbolDefinition,
  site: ConstraintContext,
  arity: number,
  sameType: CppSameType = (a, b) => (a.type === b.type ? a : null),
): string | null | undefined {
  // Types that could not be shown to be equal. Any two of them can still
  // contradict one another and rule out this overload.
  const distinct: CppDeduction[] = [];
  let incomplete = false;
  for (const { type, index } of cppTemplateArgumentUses(name, def, site, arity, sameType)) {
    if (!type) {
      incomplete = true;
      continue;
    }
    const next = { type, index };
    let matched = false;
    for (const [i, seen] of distinct.entries()) {
      const common = sameType(seen, next);
      if (common === null) return null;
      if (!common) continue;
      distinct[i] = common;
      matched = true;
    }
    if (!matched) distinct.push(next);
  }
  return incomplete || distinct.length > 1 ? null : distinct[0]?.type;
}

// A function template must deduce the same type at all occurrences. A class
// template has already fixed the type, so its direct uses can convert separately.
export function* cppTemplateArgumentUses(
  name: string,
  def: SymbolDefinition,
  site: ConstraintContext,
  arity: number,
  sameType?: CppSameType,
) {
  for (const [i, param] of (def.parameterTypeClasses ?? []).entries()) {
    if (i >= arity) break;
    let type: string | undefined;
    if (param.base === name) {
      type = directArgument(param, def, site, i);
    } else if (param.templateArguments?.some((part) => mentionsBaseParameter(part, name))) {
      type = nestedArgument(name, def, param, site, i, sameType);
    } else continue;
    if (rejectsTemporary(param, site.argumentTypeClasses?.[i])) type = undefined;
    yield { index: i, param, type };
  }
}

// The deduction index has no single unwrap for a parameter used more than
// once. In f(const T&, T*) the two occurrences need different adjustments.
function directArgument(
  param: ParameterTypeClass,
  def: SymbolDefinition,
  site: ConstraintContext,
  index: number,
): string | undefined {
  if (param.indirection === 'value') {
    const arg = shapeForTemplateParam(site, param.base, index, def);
    return arg && templateParamIdentity(arg, arg.pointerDepth, 'none');
  }
  const cv = param.pointerDepth ? pointeeCv(param, 0) : param.cv;
  if (cv === 'unknown' || param.indirection === 'unknown' || param.pointeeKind) return;
  const qualifiers: ('const' | 'volatile')[] = [];
  if (cv.includes('const')) qualifiers.push('const');
  if (cv.includes('volatile')) qualifiers.push('volatile');
  if (param.indirection === 'pointer') {
    return unwrapConstraintArg(
      { kind: 'pointer', depth: param.pointerDepth, qualifiers },
      site,
      index,
    ).templateArgument;
  }
  const type = unwrapConstraintArg(
    { kind: 'lvalue-ref', qualifiers },
    site,
    index,
  ).templateArgument;
  if (param.indirection !== 'rvalue-ref') return type;
  const category = site.argumentTypeClasses?.[index]?.valueCategory;
  if (category === 'rvalue') return type;
  // Only a deduced T&& binds an lvalue as T = U&. A fixed class parameter
  // and const T&& are ordinary rvalue references.
  if (type && param.forwardingReference && category === 'lvalue') return type + '&';
}

// Function deduction permits qualification conversions on the outer pointer
// chain. A qualifier inside the template argument list still has to match.
function acceptsNestedPointer(param: ParameterTypeClass, arg: ParameterTypeClass) {
  if (param.pointerDepth !== arg.pointerDepth) return false;
  if (!param.pointerDepth) return true;
  const pointee = (shape: ParameterTypeClass) =>
    shape.pointerDepth === 1 ? { ...shape, cv: pointeeCv(shape, 0) } : shape;
  if (pointeeCv(param, 0) === 'unknown' || pointeeCv(arg, 0) === 'unknown') return false;
  const cost = cvConversionCost(pointee(arg), pointee(param));
  if (cost && param.referenceKind === 'lvalue-ref' && param.pointerCv !== 'const') return false;
  return Number.isFinite(cost);
}

function nestedArgument(
  name: string,
  def: SymbolDefinition,
  param: ParameterTypeClass,
  site: ConstraintContext,
  index: number,
  sameType?: CppSameType,
): string | undefined {
  const arg = site.argumentTypeClasses?.[index];
  if (!arg?.templateArguments || !param.templateArguments || !acceptsNestedPointer(param, arg))
    return;
  if (param.templateArguments.length !== arg.templateArguments.length) return;
  // Include variables from the enclosing class and the member template.
  const payload = def.templateConstraints as CppConstraintPayload | undefined;
  const names = new Set(def.typeParameters?.map((p) => p.name) ?? payload?.templateParams);
  // Fixed slots can use aliases from two different scopes. Once equal,
  // use the argument's spelling on both sides of structural deduction.
  let patternShape = param;
  if (sameType && param.templateArguments.length > 1) {
    const variables = [...names];
    const args = [...param.templateArguments];
    for (const [i, type] of args.entries()) {
      if (variables.some((variable) => mentionsBaseParameter(type, variable))) continue;
      const given = arg.templateArguments[i];
      if (!sameType({ type, index, declaredBy: def }, { type: given, index })) return;
      args[i] = given;
    }
    patternShape = { ...param, templateArguments: args };
  }
  const pattern = templateParamIdentity(patternShape, 0, 'none');
  const actual = templateParamIdentity(arg, 0, 'none');
  if (!pattern || !actual || Math.max(pattern.length, actual.length) > MAX_CPP_TEMPLATE_ARG_LENGTH)
    return;
  const bindings = new Map<string, CppTypeTerm>();
  // A repeated parameter can occur twice inside the same argument.
  // Compare before unification loses the reason it failed (mismatch
  // versus missing type evidence). Both spellings come from this argument.
  const matched = unifyCppTypePattern(pattern, actual, names, bindings, {
    sourceSpelling: true,
    sameBinding: (a, b) => {
      const left = { type: canonicalCppTypeTerm(a), index };
      const right = { type: canonicalCppTypeTerm(b), index };
      const common = sameType?.(left, right);
      if (!common) return;
      return common.type === left.type ? a : b;
    },
  });
  if (!matched) return;
  const bound = bindings.get(name);
  return bound && canonicalCppTypeTerm(bound);
}

/** Keep every surviving pointer level. The aggregate cv field alone cannot
 * distinguish int* const from const int*. */
function templateParamIdentity(
  shape: ParameterTypeClass,
  depth: number,
  outer: ParameterTypeClass['cv'],
): string | undefined {
  if (outer === 'unknown' || shape.indirection === 'unknown' || shape.pointeeKind) return undefined;
  const base = shape.typeIdentity ?? shape.base;
  if (!base || base === 'unknown') return undefined;
  const args = shape.templateArguments ? `<${shape.templateArguments.join(', ')}>` : '';
  let spelling = shape.typeIdentity ?? shape.base + args;
  for (let level = 0; level <= depth; level++) {
    const cv = level === depth ? outer : pointeeCv(shape, level);
    if (cv === 'unknown') return undefined;
    if (level > 0) spelling += '*';
    if (cv === 'none') continue;
    spelling = level === 0 ? `${cv} ${spelling}` : `${spelling} ${cv}`;
  }
  return normalizeCppTemplateArgType(spelling);
}

function pointeeCv(shape: ParameterTypeClass, level: number): ParameterTypeClass['cv'] {
  return shape.cvLevels?.[level] ?? (shape.pointerDepth === 1 ? shape.cv : 'unknown');
}

function qualifierAfterDeduction(
  cv: ParameterTypeClass['cv'],
  provided: Extract<CppTemplateParamUnwrap, { kind: 'pointer' }>['qualifiers'],
): ParameterTypeClass['cv'] {
  if (!provided || cv === 'unknown') return cv;
  const keepConst = cv.includes('const') && !provided.includes('const');
  const keepVolatile = cv.includes('volatile') && !provided.includes('volatile');
  if (keepConst) return keepVolatile ? 'const volatile' : 'const';
  return keepVolatile ? 'volatile' : 'none';
}

function undecayedArgument(base: string, cv: ParameterTypeClass['cv']): ConstraintArgClass {
  return { typeClass: 'undecayed', shape: { base, cv, indirection: 'value', pointerDepth: 0 } };
}

/** The T of T* for a pointer to an array or a function. The name of a function
 * is such a pointer too, while the name of an array points to its first element. */
function compoundPointee(shape: ParameterTypeClass, depth: number): ConstraintArgClass {
  const isFunction = shape.pointeeKind === 'function';
  const levels = isFunction ? Math.max(shape.pointerDepth, 1) : shape.pointerDepth;
  if (levels !== depth || shape.pointeeKind === 'member') return { typeClass: 'unknown' };
  return undecayedArgument(shape.base, isFunction ? 'none' : 'unknown');
}

function unwrapConstraintArg(
  unwrap: CppTemplateParamUnwrap,
  ctx: ConstraintContext,
  argIdx: number,
): ConstraintArgClass {
  const argShape = ctx.argumentTypeClasses?.[argIdx];
  const argToken = tokenForArg(ctx, argIdx);

  switch (unwrap.kind) {
    case 'pointer': {
      if (argShape?.pointeeKind) return compoundPointee(argShape, unwrap.depth);
      if (argShape?.indirection !== 'pointer' || argShape.pointerDepth < unwrap.depth)
        return { typeClass: 'unknown' };
      const remDepth = argShape.pointerDepth - unwrap.depth;
      const cv = qualifierAfterDeduction(pointeeCv(argShape, remDepth), unwrap.qualifiers);
      // The base of a literal is "string", and its elements are characters.
      const isLiteral =
        argShape.base === 'string' && CPP_FUNDAMENTAL_POINTEE.test(argShape.typeIdentity ?? '');
      const base = (isLiteral && argShape.typeIdentity) || argShape.base;
      const peeledShape: ParameterTypeClass = {
        base,
        typeIdentity: argShape.typeIdentity,
        cv,
        indirection: remDepth > 0 ? 'pointer' : 'value',
        pointerDepth: remDepth,
      };
      // The original token can still include the pointer removed by deduction.
      return {
        ...classifyConstraintArg(base, peeledShape),
        templateArgument: templateParamIdentity(argShape, remDepth, cv),
      };
    }
    case 'lvalue-ref':
      return unwrapReferenceArgument(unwrap, argShape, argToken);
    case 'template-arg':
      return unwrapContainerArgument(unwrap, argShape);
  }
}

function referenceQualifier(shape: ParameterTypeClass, token?: string): ParameterTypeClass['cv'] {
  if (!shape.pointerDepth) return shape.cv;
  if (shape.pointerCv) return shape.pointerCv;
  // The string classifier drops outer pointer cv for a by-value parameter.
  // Read the written type as a reference when that qualifier is still present.
  if (!token?.includes('*')) return 'none';
  return classifyCppParameterType(token, '&').pointerCv ?? 'none';
}

function unwrapReferenceArgument(
  unwrap: Extract<CppTemplateParamUnwrap, { kind: 'lvalue-ref' }>,
  shape: ParameterTypeClass | undefined,
  token: string | undefined,
): ConstraintArgClass {
  if (!shape) return classifyConstraintArg(token);
  if (shape.indirection === 'unknown') return { typeClass: 'unknown' };
  if (shape.sourceArrayType || isUndecayed(shape)) {
    // The qualifiers of the elements are those of the array.
    const cv = qualifierAfterDeduction(
      shape.pointerDepth > 1 ? 'unknown' : shape.cv,
      unwrap.qualifiers,
    );
    return undecayedArgument(shape.base, cv);
  }
  // The name of a function and a pointer to it have the same shape here.
  if (shape.pointeeKind === 'function') return { typeClass: 'unknown' };
  // T& keeps the argument's qualifiers. A qualifier written on const T&
  // belongs to the reference pattern, even when T is itself a pointer.
  const cv = qualifierAfterDeduction(referenceQualifier(shape, token), unwrap.qualifiers);
  return {
    ...classifyConstraintArg(token, {
      base: shape.base,
      typeIdentity: shape.typeIdentity,
      cv,
      indirection: shape.pointerDepth ? 'pointer' : 'value',
      pointerDepth: shape.pointerDepth,
    }),
    templateArgument: templateParamIdentity(shape, shape.pointerDepth, cv),
  };
}

function unwrapContainerArgument(
  unwrap: Extract<CppTemplateParamUnwrap, { kind: 'template-arg' }>,
  argShape: ParameterTypeClass | undefined,
): ConstraintArgClass {
  if (argShape === undefined || argShape.indirection === 'unknown') {
    return { typeClass: 'unknown' };
  }
  if (unwrap.pointerDepth > 0) {
    if (argShape.indirection !== 'pointer' || argShape.pointerDepth !== unwrap.pointerDepth) {
      return { typeClass: 'unknown' };
    }
  } else if (argShape.indirection === 'pointer') {
    return { typeClass: 'unknown' };
  }
  if (argShape.base.replaceAll(/\s+/g, '') !== unwrap.containerBase) {
    return { typeClass: 'unknown' };
  }
  return classifyTemplateArgument(argShape.templateArguments?.[unwrap.argIndex]);
}

function classifyTemplateArgument(rawElem: string | undefined): ConstraintArgClass {
  if (rawElem === undefined || rawElem === '' || rawElem === 'unknown') {
    return { typeClass: 'unknown' };
  }
  if (rawElem.startsWith('enum:')) {
    return {
      typeClass: 'enum',
      templateArgument: rawElem,
      shape: { base: rawElem, cv: 'none', indirection: 'value', pointerDepth: 0 },
    };
  }
  // int*& is a reference. Conversion ranking looks through it to the pointer.
  const elemShape = writtenCppShape(rawElem);
  const arg = classifyConstraintArg(elemShape.base, elemShape);
  return { ...arg, templateArgument: rawElem, isWritten: true };
}

/** Exposed for unit tests — lets `cpp-constraint.test.ts` assert
 *  `expect(getRegistrySize()).toBe(4)` without exporting the Map itself. */
export function getRegistrySize(): number {
  return REGISTRY.size;
}

/** Exposed for unit tests covering the Kleene 3-valued truth table
 *  directly, without an AST round-trip. */
export function evaluateForTest(
  expr: ConstraintExpr,
  payload: CppConstraintPayload,
  ctx: ConstraintContext,
): ArityVerdict {
  return evaluate(expr, payload, ctx);
}
