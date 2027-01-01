import type { ParameterTypeClass, ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { CppConstraintPayload } from './constraint-extractor.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { classifyCppParameterType, normalizeCppParamType, typeSpelling } from './arity-metadata.js';
import { cppMethodObject, cppObjectCanBind, type CppImplicitObject } from './implicit-object.js';
import {
  cppConversionBaseNames,
  cppConversionClass,
  sameCppConversionClass,
} from './member-lookup.js';
import {
  compareCppConversions,
  cppStandardConversionRank,
  isArithmeticType,
} from './standard-conversions.js';

const userDefinedConversions = new Map<string, CppConversion[]>();
const pendingUserDefinedConversions: PendingUserDefinedConversion[] = [];
const classIdentitiesBySimpleName = new Map<string, Set<string>>();
const conversionAliases = new Set<string>();

interface CppConversion {
  /** A conversion-type-id whose meaning is independent of the declaring class's scope. */
  readonly builtinTarget?: string;
  /** Keep the written class name until all files' declarations are registered. */
  readonly classTarget?: string;
  readonly targetTypeClass?: ParameterTypeClass;
  readonly receiver?: CppImplicitObject;
  readonly requiresSelection?: boolean;
  readonly constructorParameter?: ParameterTypeClass;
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
}

function lookupConversionTargets(argType: string, paramType: string): CppConversion[] | undefined {
  argType = cppConversionClass(argType).name;
  paramType = cppConversionClass(paramType).name;
  const exact = userDefinedConversions.get(conversionKey(argType, paramType));
  if (exact !== undefined) return exact;
  if (!argType.includes('::')) return undefined;
  const simpleArgType = argType.split('::').pop() ?? '';
  if (simpleArgType === '' || isAmbiguousClassName(simpleArgType)) return undefined;
  return userDefinedConversions.get(conversionKey(simpleArgType, paramType));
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

/** The standard conversion that follows a conversion function, from its result to the parameter. */
function conversionResultRank(result: ParameterTypeClass, param: ParameterTypeClass): number {
  // The destination binds the conversion's result expression, not its source object.
  const reference = result.referenceKind ?? result.indirection;
  const valueCategory = reference === 'lvalue-ref' ? 'lvalue' : 'rvalue';
  return cppStandardConversionRank(result.base, param.base, { ...result, valueCategory }, param);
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

/** Inherited members may be hidden, inaccessible, or reached through multiple subobjects. */
function inheritedConversionMayApply(
  argType: string,
  paramType: string,
  arg?: ParameterTypeClass,
  param?: ParameterTypeClass,
): boolean {
  const declared = lookupConversionTargets(argType, '*');
  for (const base of cppConversionBaseNames(argType) ?? []) {
    const operators = lookupConversionTargets(base, '*');
    if (
      operators?.some((op) => {
        if (declared?.some((local) => hidesConversion(local, op))) return false;
        return conversionTargetMatchesParam(op, arg, param);
      })
    )
      return true;
  }
  // An inherited constructor produces a temporary of the destination class.
  if (
    param &&
    param.indirection !== 'unknown' &&
    !Number.isFinite(conversionResultRank(classifyCppParameterType(paramType), param))
  )
    return false;
  for (const base of cppConversionBaseNames(paramType, true) ?? []) {
    const constructors = lookupConversionTargets('*', base);
    if (constructors?.some((ctor) => conversionTargetMatchesParam(ctor, arg))) return true;
  }
  return false;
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

/**
 * The one conversion that carries `argType` to `paramType`: undefined when none
 * applies, `'unresolved'` when several do, or one needs selection (a deleted,
 * conditionally explicit or inaccessible one), or an inherited one may apply.
 */
function soleConversion(
  argType: string,
  paramType: string,
  arg?: ParameterTypeClass,
  param?: ParameterTypeClass,
): CppConversion | undefined | 'unresolved' {
  let match: CppConversion | undefined;
  for (const candidate of conversionCandidates(
    argType,
    paramType,
    arg !== undefined && param !== undefined,
  )) {
    if (!conversionTargetMatchesParam(candidate, arg, param)) continue;
    // A deleted conversion participates in overload resolution. Multiple viable
    // conversion functions or constructors require selection within that set.
    if (needsConversionSelection(candidate, argType, arg) || match) return 'unresolved';
    match = candidate;
  }
  if (inheritedConversionMayApply(argType, paramType, arg, param)) return 'unresolved';
  return match;
}

/** The standard sequence before a constructor or after a conversion function is part of the same conversion. */
export function cppUserDefinedConversionRank(
  argType: string,
  paramType: string,
  arg?: ParameterTypeClass,
  param?: ParameterTypeClass,
): number {
  const match = soleConversion(argType, paramType, arg, param);
  if (match === 'unresolved') return Number.NaN;
  return match ? 4 : Infinity;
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
  const first = soleConversion(arg.base, left.base, arg, left);
  const second = soleConversion(arg.base, right.base, arg, right);
  if (first === undefined || first === 'unresolved' || first !== second) return undefined;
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

export function populateCppUserDefinedConversions(parsed: ParsedFile): void {
  const scopesById = new Map<ScopeId, (typeof parsed.scopes)[number]>();
  for (const scope of parsed.scopes) scopesById.set(scope.id, scope);

  recordConversionNames(parsed);

  for (const classScope of parsed.scopes) {
    if (classScope.kind !== 'Class') continue;
    const classDef = classScope.ownedDefs.find(isClassLike);
    if (classDef === undefined) continue;
    const className = normalizedSimpleName(classDef);
    if (className === '') continue;

    const qualified = qualifiedConstructorOwner(classScope, scopesById, className);
    const ownerNames = qualified ? [className, qualified] : [className];
    const methodDefs = collectClassMethodDefs(classScope.id, parsed, scopesById, className);
    for (const def of methodDefs) {
      if (def.isExplicit === true) continue;
      const object = cppMethodObject(def);
      const requiresSelection =
        def.isDeleted || object?.conditionalExplicit || object?.restrictedAccess;
      const simpleName = simpleNameOf(def);
      if (
        simpleName === className &&
        def.parameterTypes?.[0] &&
        (def.requiredParameterCount ?? def.parameterTypes.length) <= 1
      ) {
        const constraints = def.templateConstraints as CppConstraintPayload | undefined;
        for (const target of ownerNames) {
          registerPendingCppUserDefinedConversion(def.parameterTypes[0], target, target, {
            targetTypeClass: classifyCppParameterType(target),
            constructorParameter: def.parameterTypeClasses?.[0],
            deducedPackSource: constraints?.deducedPackSource,
            requiresSelection: requiresSelection || constraints?.emptyPackNeedsSelection,
          });
        }
        continue;
      }
      const convTarget = conversionOperatorTarget(def);
      if (convTarget !== undefined) {
        for (const owner of ownerNames) {
          registerPendingCppUserDefinedConversion(owner, convTarget.targetType, owner, {
            targetTypeClass: convTarget.targetTypeClass,
            builtinTarget: convTarget.builtinTarget,
            classTarget: convTarget.classTarget,
            receiver: object,
            requiresSelection,
          });
        }
      }
    }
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
  const identities = classIdentitiesBySimpleName.get(simpleName) ?? new Set<string>();
  identities.add(normalizedQualifiedClassName(def));
  classIdentitiesBySimpleName.set(simpleName, identities);
}

function isAmbiguousClassName(simpleName: string): boolean {
  return (classIdentitiesBySimpleName.get(simpleName)?.size ?? 0) > 1;
}

export function hasUniqueCppConversionClass(type: string): boolean {
  const name = type.split('::').at(-1) ?? '';
  return classIdentitiesBySimpleName.get(name)?.size === 1;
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
