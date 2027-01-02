import type {
  ParameterTypeClass,
  ParsedFile,
  ScopeId,
  SymbolDefinition,
  TypeParameter,
} from 'gitnexus-shared';
import type { CppConstraintPayload } from './constraint-extractor.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { classifyCppParameterType, normalizeCppParamType, typeSpelling } from './arity-metadata.js';
import {
  cppMethodObject,
  cppObjectCanBind,
  cppObjectNoWorse,
  type CppImplicitObject,
} from './implicit-object.js';
import {
  cppBaseConversionRank,
  cppConversionBaseNames,
  cppConversionClass,
  cppConversionTemplateOwners,
  cppHasUnknownBase,
  cppMayDeriveFrom,
  cppNestedConversionType,
  definitionQualifiedName,
  isCppProjectScope,
  recordCppConversionType,
  sameCppConversionClass,
} from './member-lookup.js';
import {
  compareCppConversions,
  cppStandardConversionRank,
  isArithmeticType,
  isOpenStandardConversion,
} from './standard-conversions.js';
import { mentionsBaseParameter } from './template-parameters.js';

const userDefinedConversions = new Map<string, CppConversion[]>();
const pendingUserDefinedConversions: PendingUserDefinedConversion[] = [];
/** The complete name of each class, by its simple name and its identity. */
const classIdentitiesBySimpleName = new Map<string, Map<string, string>>();
const conversionAliases = new Set<string>();
// Only deduction can tell which types a template constructor or conversion
// function accepts. The class of Any(T) or operator T() is listed here.
const deducedConversions = { from: new Set<string>(), to: new Set<string>() };

interface CppConversion {
  /** A conversion-type-id whose meaning is independent of the declaring class's scope. */
  readonly builtinTarget?: string;
  /** Keep the written class name until all files' declarations are registered. */
  readonly classTarget?: string;
  readonly targetTypeClass?: ParameterTypeClass;
  readonly receiver?: CppImplicitObject;
  readonly requiresSelection?: boolean;
  readonly isDeleted?: boolean;
  /** Its requires-clause or explicit(condition) may rule it out for the class
   * arguments of the call. */
  readonly isConstrained?: boolean;
  /** Never converts implicitly, but still hides an inherited member. */
  readonly isExplicit?: boolean;
  readonly constructorParameter?: ParameterTypeClass;
  /** A function template that the argument does not deduce. */
  readonly isTemplate?: boolean;
  readonly deducedPackSource?: boolean;
}

interface PendingUserDefinedConversion extends CppConversion {
  readonly argType: string;
  readonly paramType: string;
  readonly ownerClassName: string;
}

export function clearCppUserDefinedConversions(): void {
  userDefinedConversions.clear();
  pendingUserDefinedConversions.length = 0;
  classIdentitiesBySimpleName.clear();
  conversionAliases.clear();
  deducedConversions.from.clear();
  deducedConversions.to.clear();
}

/** A failed lookup proves no mismatch if either class deduces a conversion,
 * has one whose type is not known (e.g. an alias of the argument type), or
 * could inherit one from a class outside the index. */
export function mayHaveOtherCppConversion(
  argType: string,
  paramType: string,
  isKnown: (type: ParameterTypeClass) => boolean,
): boolean {
  const sources = [argType, ...(cppConversionBaseNames(argType) ?? [])];
  const targets = [paramType, ...(cppConversionBaseNames(paramType, true) ?? [])];
  const deduces = (classes: ReadonlySet<string>, names: readonly string[]) =>
    names.some((name) => classes.has(name.split('::').at(-1) ?? ''));
  const unknown = (type?: ParameterTypeClass) => type !== undefined && !isKnown(type);
  return (
    cppHasUnknownBase(argType) ||
    cppHasUnknownBase(paramType) ||
    deduces(deducedConversions.from, sources) ||
    deduces(deducedConversions.to, targets) ||
    sources.some((name) =>
      lookupConversionTargets(name, '*')?.some(
        (op) => !op.isExplicit && unknown(op.targetTypeClass),
      ),
    ) ||
    targets.some((name) =>
      lookupConversionTargets('*', name)?.some(
        (ctor) => !ctor.isExplicit && unknown(ctor.constructorParameter),
      ),
    )
  );
}

function recordDeducedConversion(
  classes: Set<string>,
  className: string,
  parameters: readonly TypeParameter[],
  type: ParameterTypeClass | undefined,
) {
  const dependent = parameters.some(
    ({ name }) =>
      type?.base === name ||
      type?.templateArguments?.some((arg) => mentionsBaseParameter(arg, name)),
  );
  if (dependent) classes.add(className);
}

function lookupConversionTargets(argType: string, paramType: string): CppConversion[] | undefined {
  const source = cppConversionClass(argType).name;
  const target = cppConversionClass(paramType).name;
  // The index has the simple and the complete name of a class, but not detail::In.
  for (const from of [source, uniqueClassName(source)])
    for (const to of [target, uniqueClassName(target)]) {
      const found = from && to && userDefinedConversions.get(conversionKey(from, to));
      if (found) return found;
    }
  return undefined;
}

function constructorAccepts(conversion: CppConversion, arg: ParameterTypeClass): boolean {
  const source = conversion.constructorParameter;
  if (!source || conversion.deducedPackSource) return true;
  const own = conversion.targetTypeClass?.base;
  // [over.best.ics] A copy or move constructor is no user-defined conversion.
  if (
    own &&
    source.pointerDepth === 0 &&
    (source.indirection === 'lvalue-ref' || source.indirection === 'rvalue-ref') &&
    (own === source.base || sameCppConversionClass(own, source.base))
  )
    return false;
  return Number.isFinite(cppStandardConversionRank(arg.base, source.base, arg, source));
}

function conversionTargetMatchesParam(
  conversion: CppConversion,
  argTypeClass?: ParameterTypeClass,
  paramTypeClass?: ParameterTypeClass,
): boolean {
  if (conversion.isExplicit) return false;
  if (conversion.receiver && argTypeClass) {
    if (argTypeClass.pointerDepth > 0) return false;
    if (
      argTypeClass.cv !== 'unknown' &&
      !cppObjectCanBind(conversion.receiver, {
        cv: argTypeClass.cv,
        category: argTypeClass.valueCategory,
      })
    )
      return false;
  }
  if (argTypeClass && !constructorAccepts(conversion, argTypeClass)) return false;
  const result = conversion.targetTypeClass;
  if (!result || !paramTypeClass) return true;
  if (paramTypeClass.indirection === 'unknown') return true;
  return Number.isFinite(conversionResultRank(result, paramTypeClass));
}

/** The expression that a conversion function returns, not its source object. */
function conversionResult(result: ParameterTypeClass): ParameterTypeClass {
  const reference = result.referenceKind ?? result.indirection;
  const type = result.typeIdentity ?? result.base;
  return {
    ...result,
    // The copy has no entry of its own for the enclosing arguments after lookup.
    ...(type.includes('>::') && { typeIdentity: cppNestedConversionType(type, result) }),
    valueCategory: reference === 'lvalue-ref' ? 'lvalue' : 'rvalue',
  };
}

/** The standard conversion that follows a conversion function, from its result to the parameter. */
function conversionResultRank(result: ParameterTypeClass, param: ParameterTypeClass): number {
  return cppStandardConversionRank(result.base, param.base, conversionResult(result), param);
}

/** A class passed by value can still need an inaccessible or deleted copy constructor. */
function needsConversionSelection(
  conversion: CppConversion,
  type: string,
  shape?: ParameterTypeClass,
): boolean {
  if (conversion.requiresSelection) return true;
  if (!conversion.deducedPackSource) return false;
  return (
    !isArithmeticType(shape?.typeIdentity ?? type) &&
    type !== 'null' &&
    !type.startsWith('enum:') &&
    shape?.indirection !== 'pointer'
  );
}

export function hasCppUserDefinedConversion(
  argType: string,
  paramType: string,
  paramTypeClass?: ParameterTypeClass,
  argTypeClass?: ParameterTypeClass,
): boolean {
  for (const conversion of conversionCandidates(argType, paramType, false)) {
    if (
      !needsConversionSelection(conversion, argType, argTypeClass) &&
      conversionTargetMatchesParam(conversion, argTypeClass, paramTypeClass)
    )
      return true;
  }
  return false;
}

/** Conversion functions hide by conversion-type-id, irrespective of the receiver
 * qualifiers. A shared class spelling alone is insufficient in different scopes. */
function hidesConversion(local: CppConversion, inherited: CppConversion): boolean {
  if (inherited.builtinTarget) return local.builtinTarget === inherited.builtinTarget;
  const target = inherited.classTarget;
  if (!target || target !== local.classTarget) return false;
  const name = target.split('::').at(-1)!;
  return !conversionAliases.has(name) && hasUniqueCppConversionClass(target);
}

/** An inherited constructor is hidden by one for the same parameter type. */
function hidesConstructor(local: CppConversion, inherited: CppConversion): boolean {
  const parameter = ({ constructorParameter: type }: CppConversion) =>
    type && [
      type.typeIdentity ?? type.base,
      type.templateArguments,
      type.indirection,
      type.pointerDepth,
      type.indirection !== 'value' && [type.cv, type.cvLevels, type.pointerCv],
    ];
  return JSON.stringify(parameter(local)) === JSON.stringify(parameter(inherited));
}

/** Matching members of the bases, unless a class on the way down hides them. */
function inheritedMembers(
  type: string,
  bases: ReadonlySet<string> | undefined,
  membersOf: (name: string) => readonly CppConversion[] | undefined,
  matches: (member: CppConversion) => boolean,
  hides: typeof hidesConversion,
) {
  if (!bases?.size) return [];
  const names = [type, ...bases];
  return [...bases].flatMap((base) => {
    const members = membersOf(base)?.filter(matches) ?? [];
    if (!members.length) return [];
    const derived = names.filter((name) => name === type || cppMayDeriveFrom(name, base));
    return members.filter(
      (member) => !derived.some((name) => membersOf(name)?.some((local) => hides(local, member))),
    );
  });
}

function inheritedConversions(
  argType: string,
  paramType: string,
  arg?: ParameterTypeClass,
  param?: ParameterTypeClass,
): CppConversion[] {
  const operators = inheritedMembers(
    argType,
    cppConversionBaseNames(argType),
    (name) => lookupConversionTargets(name, '*'),
    (op) => conversionTargetMatchesParam(op, arg, param),
    hidesConversion,
  );
  // An inherited constructor produces a temporary of the destination class.
  if (
    param &&
    param.indirection !== 'unknown' &&
    !Number.isFinite(conversionResultRank(classifyCppParameterType(paramType), param))
  )
    return operators;
  const constructors = inheritedMembers(
    paramType,
    cppConversionBaseNames(paramType, true),
    (name) => lookupConversionTargets('*', name),
    (ctor) => conversionTargetMatchesParam(ctor, arg),
    hidesConstructor,
  );
  return [...operators, ...constructors];
}

/** The conversions registered for the pair, and with both shapes known, those for a wildcard side. */
function conversionCandidates(
  argType: string,
  paramType: string,
  shapesKnown: boolean,
): Set<CppConversion> {
  const candidates = new Set(lookupConversionTargets(argType, paramType));
  for (const candidate of lookupConversionTargets('*', paramType) ?? []) {
    if (shapesKnown || candidate.deducedPackSource) candidates.add(candidate);
  }
  if (!shapesKnown) return candidates;
  for (const candidate of lookupConversionTargets(argType, '*') ?? []) candidates.add(candidate);
  return candidates;
}

function hasOpenSequence(
  { constructorParameter, targetTypeClass }: CppConversion,
  arg: ParameterTypeClass,
  param: ParameterTypeClass,
): boolean {
  if (constructorParameter) return isOpenStandardConversion(arg, constructorParameter);
  return !!targetTypeClass && isOpenStandardConversion(conversionResult(targetTypeClass), param);
}

/** Negative if `left` is better ([over.match.best]), and NaN if that is unknown. */
function compareSelection(
  left: CppConversion,
  right: CppConversion,
  arg: ParameterTypeClass,
  param: ParameterTypeClass,
): number {
  if (hasOpenSequence(left, arg, param) || hasOpenSequence(right, arg, param)) return Number.NaN;
  const { constructorParameter: a, targetTypeClass: result, receiver } = left;
  const { constructorParameter: b, targetTypeClass: otherResult, receiver: other } = right;
  if (a && b) {
    if (left.deducedPackSource || right.deducedPackSource) return Number.NaN;
    const rank = (source: ParameterTypeClass) =>
      cppStandardConversionRank(arg.base, source.base, arg, source);
    // Between equal conversions, a function wins over a function template.
    return (
      compareCppConversions(rank(a), rank(b), arg, a, b) ||
      Number(!!left.isTemplate) - Number(!!right.isTemplate)
    );
  }
  if (a || b || !result || !otherResult) return Number.NaN;
  const object = { cv: 'none', category: arg.valueCategory } as const;
  const order =
    Number(cppObjectNoWorse(other, receiver, object)) -
    Number(cppObjectNoWorse(receiver, other, object));
  // Only the kind of the second conversion orders two different result types.
  const kind = (type: ParameterTypeClass) => Math.floor(conversionResultRank(type, param));
  return order || kind(result) - kind(otherResult);
}

/** Whether the object has one public base that declares the conversion function. */
function reachesBase(type: string, conversion: CppConversion): boolean {
  const base = [...(cppConversionBaseNames(type) ?? [])].find((name) =>
    lookupConversionTargets(name, '*')?.includes(conversion),
  );
  return !!base && cppBaseConversionRank(type, base) === 2;
}

/** Arithmetic conversions have no order beyond their rank. The promotions of wchar_t depend on the target. */
function isScalar(type?: ParameterTypeClass): boolean {
  const name = type?.typeIdentity ?? type?.base ?? '';
  return !type?.pointerDepth && name !== 'wchar_t' && isArithmeticType(name);
}

/**
 * The conversion that overload resolution selects to carry `argType` to
 * `paramType`, undefined when none applies. It is `'invalid'` when the
 * selection is certain to fail (a tie or a deleted member), and
 * `'unresolved'` when it depends on a base class, access, a constraint or a
 * missing type.
 */
function selectedConversion(
  argType: string,
  paramType: string,
  arg?: ParameterTypeClass,
  param?: ParameterTypeClass,
): CppConversion | undefined | 'unresolved' | 'invalid' {
  const known = arg !== undefined && param !== undefined;
  const inherited = inheritedConversions(argType, paramType, arg, param);
  const viable = [...conversionCandidates(argType, paramType, known)]
    .filter((candidate) => conversionTargetMatchesParam(candidate, arg, param))
    .concat(inherited);
  if (!known) return viable.length > 1 ? 'unresolved' : usable(viable[0]);
  const best = viable.filter(
    (candidate) => !viable.some((other) => compareSelection(other, candidate, arg, param) < 0),
  );
  if (best.length <= 1) return usable(best[0]);
  const certain = best.filter((candidate) => !candidate.isConstrained);
  // If a constraint holds, the call is ambiguous. So in a valid one the other is selected.
  if (certain.length < best.length)
    return certain.length === 1 && !best.some((candidate) => hasOpenSequence(candidate, arg, param))
      ? usable(certain[0])
      : 'unresolved';
  const tied = best.every(({ constructorParameter, targetTypeClass }) =>
    constructorParameter
      ? isScalar(arg) && isScalar(constructorParameter)
      : isScalar(param) && isScalar(targetTypeClass),
  );
  return tied ? 'invalid' : 'unresolved';

  function usable(selected?: CppConversion) {
    if (!selected) return;
    if (selected.isDeleted) return selected.isConstrained ? 'unresolved' : 'invalid';
    // The path to a base may be private or repeated.
    const isReachable = !inherited.includes(selected) || reachesBase(argType, selected);
    return !isReachable || needsConversionSelection(selected, argType, arg)
      ? 'unresolved'
      : selected;
  }
}

/** Even as the only function in a call, its parameter cannot be initialized. */
export function isInvalidCppConversion(arg: ParameterTypeClass, param: ParameterTypeClass) {
  return selectedConversion(arg.base, param.base, arg, param) === 'invalid';
}

/** The standard sequence before a constructor or after a conversion function is part of the same conversion. */
export function cppUserDefinedConversionRank(
  argType: string,
  paramType: string,
  arg?: ParameterTypeClass,
  param?: ParameterTypeClass,
): number {
  const match = selectedConversion(argType, paramType, arg, param);
  if (typeof match === 'string') return Number.NaN;
  return match ? 4 : Infinity;
}

/**
 * Whether the standard sequence inside a user-defined conversion depends on
 * unknown arguments, or the conversion on a constraint that can be false. The
 * constraint does not matter if the `other` parameter needs the same conversion.
 */
export function isOpenUserDefinedConversion(
  arg: ParameterTypeClass,
  param: ParameterTypeClass,
  other: ParameterTypeClass,
): boolean {
  const match = selectedConversion(arg.base, param.base, arg, param);
  if (typeof match !== 'object') return false;
  if (hasOpenSequence(match, arg, param)) return true;
  if (!match.isConstrained) return false;
  // The ellipsis needs no conversion.
  return other.base === '...' || match !== selectedConversion(arg.base, other.base, arg, other);
}

/**
 * Order two user-defined conversion sequences of one argument. Sequences that
 * use different conversion functions or constructors are indistinguishable;
 * those that use the same conversion function are ordered by the standard
 * conversion that follows it ([over.ics.rank]). Undefined when the sequences do
 * not share one conversion function, so the caller keeps them tied.
 */
export function cppUserDefinedConversionOrder(
  arg: ParameterTypeClass,
  left: ParameterTypeClass,
  right: ParameterTypeClass,
): number | undefined {
  const first = selectedConversion(arg.base, left.base, arg, left);
  const second = selectedConversion(arg.base, right.base, arg, right);
  if (first === undefined || typeof first === 'string' || first !== second) return undefined;
  const result = first.targetTypeClass;
  if (result === undefined) return undefined;
  return compareCppConversions(
    conversionResultRank(result, left),
    conversionResultRank(result, right),
    result,
    left,
    right,
  );
}

function qualifiedConstructorOwner(
  owner: ParsedFile['scopes'][number],
  scopes: ReadonlyMap<ScopeId, ParsedFile['scopes'][number]>,
  name: string,
): string | undefined {
  const parts = [name];
  for (let id = owner.parent; id; ) {
    const parent = scopes.get(id);
    if (!parent) return undefined;
    if (parent.kind === 'Module') break;
    const def =
      parent.kind === 'Namespace'
        ? parent.ownedDefs.find((candidate) => candidate.type === 'Namespace')
        : parent.kind === 'Class' && parent.ownedDefs.find(isClassLike);
    if (!def) return undefined;
    const enclosing = normalizedSimpleName(def);
    if (!enclosing) return undefined;
    parts.unshift(enclosing);
    id = parent.parent;
  }
  return parts.length > 1 ? parts.join('::') : undefined;
}

function recordMethodConversions(
  def: SymbolDefinition,
  classDef: SymbolDefinition,
  className: string,
  ownerNames: readonly string[],
  inScope: ScopeId,
) {
  const parameters = [...(classDef.typeParameters ?? []), ...(def.typeParameters ?? [])];
  const object = cppMethodObject(def);
  const { isDeleted, isExplicit } = def;
  const isConstrained = object?.isConstrained || object?.conditionalExplicit;
  const requiresSelection = isDeleted || object?.conditionalExplicit || object?.restrictedAccess;
  if (
    simpleNameOf(def) === className &&
    def.parameterTypes?.[0] &&
    (def.requiredParameterCount ?? def.parameterTypes.length) <= 1
  ) {
    const constraints = def.templateConstraints as CppConstraintPayload | undefined;
    const source = def.parameterTypeClasses?.[0];
    if (!isExplicit) recordDeducedConversion(deducedConversions.to, className, parameters, source);
    for (const target of ownerNames) {
      registerPendingCppUserDefinedConversion(def.parameterTypes[0], target, target, {
        targetTypeClass: classifyCppParameterType(target),
        constructorParameter: source,
        isTemplate: !!def.typeParameters?.length,
        deducedPackSource: constraints?.deducedPackSource,
        requiresSelection: requiresSelection || constraints?.emptyPackNeedsSelection,
        isDeleted,
        isConstrained,
        isExplicit,
      });
    }
    return;
  }
  const convTarget = conversionOperatorTarget(def);
  if (convTarget === undefined) return;
  const { targetType, targetTypeClass, builtinTarget, classTarget } = convTarget;
  recordCppConversionType(targetTypeClass, { inScope, atRange: def.declarationRange });
  if (!isExplicit)
    recordDeducedConversion(deducedConversions.from, className, parameters, targetTypeClass);
  for (const owner of ownerNames) {
    registerPendingCppUserDefinedConversion(owner, targetType, owner, {
      targetTypeClass,
      builtinTarget,
      classTarget,
      receiver: object,
      requiresSelection,
      isDeleted,
      isConstrained,
      isExplicit,
    });
  }
}

export function populateCppUserDefinedConversions(parsed: ParsedFile): void {
  const scopesById = new Map<ScopeId, (typeof parsed.scopes)[number]>();
  for (const scope of parsed.scopes) scopesById.set(scope.id, scope);

  recordConversionNames(parsed);
  for (const name of cppConversionTemplateOwners(parsed.filePath))
    deducedConversions.from.add(name);

  for (const classScope of parsed.scopes) {
    if (classScope.kind !== 'Class') continue;
    const classDef = classScope.ownedDefs.find(isClassLike);
    if (classDef === undefined) continue;
    const className = normalizedSimpleName(classDef);
    if (className === '') continue;

    const qualified = qualifiedConstructorOwner(classScope, scopesById, className);
    const ownerNames = qualified ? [className, qualified] : [className];
    const methodDefs = collectClassMethodDefs(classScope.id, parsed, scopesById, className);
    for (const def of methodDefs)
      recordMethodConversions(def, classDef, className, ownerNames, classScope.id);
  }

  rebuildCppUserDefinedConversions();
}

export function registerCppUserDefinedConversion(
  argType: string,
  paramType: string,
  targetTypeClass?: ParameterTypeClass,
): void {
  if (argType === '' || paramType === '') return;
  if (argType === paramType) return;
  addUserDefinedConversionEntry(argType, paramType, { targetTypeClass });
}

function collectClassMethodDefs(
  classScopeId: ScopeId,
  parsed: ParsedFile,
  scopesById: ReadonlyMap<ScopeId, (typeof parsed.scopes)[number]>,
  className: string,
): SymbolDefinition[] {
  const methods = new Map<string, SymbolDefinition>();
  const classScope = scopesById.get(classScopeId);
  if (classScope === undefined) return [];
  // The method and function queries can capture the same constructor declaration.
  const collect = (def: SymbolDefinition) => {
    if (!isCallableMember(def, className)) return;
    const key = def.declarationRange ? sourceRangeKey(def.declarationRange) : def.nodeId;
    if (!methods.has(key) || def.type !== 'Function') methods.set(key, def);
  };
  classScope.ownedDefs.forEach(collect);
  for (const scope of parsed.scopes) {
    if (scope.parent !== classScopeId) continue;
    if (scope.kind === 'Class') continue;
    scope.ownedDefs.forEach(collect);
  }
  return [...methods.values()];
}

function conversionKey(argType: string, paramType: string): string {
  return `${argType}\0${paramType}`;
}

function registerPendingCppUserDefinedConversion(
  argType: string,
  paramType: string,
  ownerClassName: string,
  conversion: CppConversion,
): void {
  if (argType === '' || paramType === '') return;
  // The name alone erases S* in S(S*). Keep that candidate for shape checking.
  if (argType === paramType && !conversion.constructorParameter?.pointerDepth) return;
  pendingUserDefinedConversions.push({ argType, paramType, ownerClassName, ...conversion });
}

function addUserDefinedConversionEntry(
  argType: string,
  paramType: string,
  conversion: CppConversion,
): void {
  const key = conversionKey(argType, paramType);
  const bucket = userDefinedConversions.get(key) ?? [];
  bucket.push(conversion);
  userDefinedConversions.set(key, bucket);
}

/** Only builtin names can be compared across scopes. Specifiers commute within
 * the base type, while each qualifier belongs to a particular pointer level. */
function builtinConversionTypeId(target: string): string | undefined {
  const tokens = target.match(/\w+|[^\s\w]/g);
  if (!tokens?.length || !tokens.every((token) => BUILTIN_TYPE_TOKENS.has(token))) return undefined;
  const base: string[] = [];
  const modifiers: string[] = [];
  for (const token of tokens) {
    if (token === '*' || token === '&' || token === 'const' || token === 'volatile')
      modifiers.push(token);
    else base.push(token);
  }
  base.sort((left, right) => left.localeCompare(right, 'en'));
  const scalar = typeSpelling(base.join(' '));
  return [scalar, ...modifiers].join(' ').replaceAll('volatile const', 'const volatile');
}

const BUILTIN_TYPE_TOKENS = new Set([
  'void',
  'bool',
  'char',
  'wchar_t',
  'char8_t',
  'char16_t',
  'char32_t',
  'short',
  'int',
  'long',
  'signed',
  'unsigned',
  'float',
  'double',
  'const',
  'volatile',
  '*',
  '&',
]);

function conversionOperatorTarget(def: SymbolDefinition):
  | {
      targetType: string;
      targetTypeClass: ParameterTypeClass;
      builtinTarget?: string;
      classTarget?: string;
    }
  | undefined {
  if (!cppMethodObject(def)?.isConversionFunction) return undefined;
  if (def.parameterCount !== undefined && def.parameterCount !== 0) return undefined;
  const rawReturnType = def.returnType?.trim();
  if (rawReturnType === undefined || rawReturnType === '') return undefined;
  const targetType = normalizeCppParamType(rawReturnType);
  if (targetType === '') return undefined;
  return {
    targetType,
    targetTypeClass: classifyCppParameterType(rawReturnType),
    builtinTarget: builtinConversionTypeId(rawReturnType),
    // Do not erase references, pointers or template arguments for hiding.
    classTarget: /^(?:::)?\w+(?:::\w+)*$/.test(rawReturnType) ? rawReturnType : undefined,
  };
}

function rebuildCppUserDefinedConversions(): void {
  userDefinedConversions.clear();
  for (const conversion of pendingUserDefinedConversions) {
    if (isAmbiguousClassName(conversion.ownerClassName)) continue;
    addUserDefinedConversionEntry(conversion.argType, conversion.paramType, conversion);
    if (conversion.constructorParameter)
      addUserDefinedConversionEntry('*', conversion.paramType, conversion);
    if (conversion.receiver) addUserDefinedConversionEntry(conversion.argType, '*', conversion);
  }
}

function recordConversionNames(parsed: ParsedFile): void {
  for (const scope of parsed.scopes) {
    for (const def of scope.ownedDefs) {
      if (def.type === 'TypeAlias' || def.type === 'Typedef')
        conversionAliases.add(simpleNameOf(def));
    }
    if (scope.kind !== 'Class') continue;
    const classDef = scope.ownedDefs.find(isClassLike);
    if (classDef !== undefined) recordClassIdentity(classDef);
  }
}

function recordClassIdentity(def: SymbolDefinition): void {
  const simpleName = normalizedSimpleName(def);
  if (simpleName === '') return;
  const identities = classIdentitiesBySimpleName.get(simpleName) ?? new Map<string, string>();
  const completeName = definitionQualifiedName(def);
  identities.set(normalizedQualifiedClassName(def) + '\0' + completeName, completeName);
  classIdentitiesBySimpleName.set(simpleName, identities);
}

function isAmbiguousClassName(simpleName: string): boolean {
  return (classIdentitiesBySimpleName.get(simpleName)?.size ?? 0) > 1;
}

export function isAmbiguousCppConversionClass(type: string): boolean {
  return isAmbiguousClassName(type.split('::').at(-1) ?? '');
}

export function hasUniqueCppConversionClass(type: string): boolean {
  return uniqueClassName(cppConversionClass(type).name) !== undefined;
}

/** The indexed name of the only class that a written name can denote. A path can leave
 * out an inline or an enclosing namespace. ext::Path can only be app::Path if the project
 * declares ext. */
function uniqueClassName(type: string): string | undefined {
  const path = type.replace(/^::/, '').split('::');
  const name = path.at(-1) ?? '';
  const classes = [...(classIdentitiesBySimpleName.get(name)?.values() ?? [])];
  if (path.length === 1) return classes.length === 1 ? name : undefined;
  const [match, ...others] = classes.filter((complete) => {
    let matched = 0;
    for (const part of complete.split('.')) if (part === path[matched]) matched++;
    return matched === path.length;
  });
  if (match) return others.length ? undefined : match.replaceAll('.', '::');
  const isProject = classes.length === 1 && isCppProjectScope(path.slice(0, -1).join('::'));
  return isProject ? name : undefined;
}

function normalizedQualifiedClassName(def: SymbolDefinition): string {
  const qualifiedName = def.qualifiedName ?? simpleNameOf(def);
  if (qualifiedName === '' || !qualifiedName.includes('.')) return `${def.filePath}:${def.nodeId}`;
  return qualifiedName
    .split('.')
    .map((part) => normalizeCppParamType(part))
    .join('.');
}

function normalizedSimpleName(def: SymbolDefinition): string {
  return normalizeCppParamType(simpleNameOf(def));
}

function simpleNameOf(def: SymbolDefinition): string {
  return def.qualifiedName?.split('.').pop() ?? def.qualifiedName ?? '';
}

function isClassLike(def: SymbolDefinition): boolean {
  return def.type === 'Class' || def.type === 'Struct' || def.type === 'Interface';
}

function isCallableMember(def: SymbolDefinition, className: string): boolean {
  // The grammar captures an inline constructor definition as a function without a return type.
  return (
    def.type === 'Method' ||
    def.type === 'Constructor' ||
    (def.type === 'Function' && !def.returnType && simpleNameOf(def) === className)
  );
}
