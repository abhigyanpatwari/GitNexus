import type { ParameterTypeClass, ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { classifyCppParameterType, normalizeCppParamType } from './arity-metadata.js';
import { cppMethodObject, cppObjectCanBind, type CppImplicitObject } from './implicit-object.js';
import { cppStandardConversionRank } from './standard-conversions.js';

const userDefinedConversions = new Map<string, CppConversion[]>();
const pendingUserDefinedConversions: PendingUserDefinedConversion[] = [];
const classIdentitiesBySimpleName = new Map<string, Set<string>>();

// A conversion function is `operator` followed by a type name. A keyword or an
// alternative token after `operator` spells an overloaded operator instead, as
// does any punctuator (`operator +`, `operator ->`, `operator ""`).
const NON_CONVERSION_KEYWORD_OPERATORS =
  'and|and_eq|bitand|bitor|compl|not|not_eq|or|or_eq|xor|xor_eq|new|delete|co_await';
const CONVERSION_OPERATOR_NAME = new RegExp(
  `^operator\\s+(?!(?:${NON_CONVERSION_KEYWORD_OPERATORS})\\b)(?:::)?[A-Za-z_]`,
);

interface CppConversion {
  readonly targetTypeClass?: ParameterTypeClass;
  readonly receiver?: CppImplicitObject;
  readonly constructorParameter?: ParameterTypeClass;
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
}

function lookupConversionTargets(argType: string, paramType: string): CppConversion[] | undefined {
  const exact = userDefinedConversions.get(conversionKey(argType, paramType));
  if (exact !== undefined) return exact;
  if (!argType.includes('::')) return undefined;
  const simpleArgType = argType.split('::').pop() ?? '';
  if (simpleArgType === '' || isAmbiguousClassName(simpleArgType)) return undefined;
  return userDefinedConversions.get(conversionKey(simpleArgType, paramType));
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
  if (argTypeClass && conversion.constructorParameter) {
    const source = conversion.constructorParameter;
    if (
      !Number.isFinite(
        cppStandardConversionRank(argTypeClass.base, source.base, argTypeClass, source),
      )
    )
      return false;
  }
  const result = conversion.targetTypeClass;
  if (!result || !paramTypeClass || paramTypeClass.indirection === 'unknown') return true;
  // The destination binds the conversion's result expression, not its source object.
  const reference = result.referenceKind ?? result.indirection;
  const valueCategory = reference === 'lvalue-ref' ? 'lvalue' : 'rvalue';
  return Number.isFinite(
    cppStandardConversionRank(
      result.base,
      paramTypeClass.base,
      { ...result, valueCategory },
      paramTypeClass,
    ),
  );
}

export function hasCppUserDefinedConversion(
  argType: string,
  paramType: string,
  paramTypeClass?: ParameterTypeClass,
  argTypeClass?: ParameterTypeClass,
): boolean {
  return (
    lookupConversionTargets(argType, paramType)?.some((conversion) =>
      conversionTargetMatchesParam(conversion, argTypeClass, paramTypeClass),
    ) ?? false
  );
}

export function populateCppUserDefinedConversions(parsed: ParsedFile): void {
  const scopesById = new Map<ScopeId, (typeof parsed.scopes)[number]>();
  for (const scope of parsed.scopes) scopesById.set(scope.id, scope);

  for (const classScope of parsed.scopes) {
    if (classScope.kind !== 'Class') continue;
    const classDef = classScope.ownedDefs.find(isClassLike);
    if (classDef !== undefined) recordClassIdentity(classDef);
  }

  for (const classScope of parsed.scopes) {
    if (classScope.kind !== 'Class') continue;
    const classDef = classScope.ownedDefs.find(isClassLike);
    if (classDef === undefined) continue;
    const className = normalizedSimpleName(classDef);
    if (className === '') continue;

    const methodDefs = collectClassMethodDefs(classScope.id, parsed, scopesById);
    for (const def of methodDefs) {
      if (def.isExplicit === true || def.isDeleted === true) continue;
      const simpleName = simpleNameOf(def);
      if (simpleName === className && def.parameterTypes?.length === 1) {
        registerPendingCppUserDefinedConversion(def.parameterTypes[0], className, className, {
          targetTypeClass: classifyCppParameterType(className),
          constructorParameter: def.parameterTypeClasses?.[0],
        });
        continue;
      }
      const convTarget = conversionOperatorTarget(def, simpleName);
      if (convTarget !== undefined) {
        registerPendingCppUserDefinedConversion(className, convTarget.targetType, className, {
          targetTypeClass: convTarget.targetTypeClass,
          receiver: cppMethodObject(def),
        });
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
): SymbolDefinition[] {
  const methods: SymbolDefinition[] = [];
  const classScope = scopesById.get(classScopeId);
  if (classScope === undefined) return methods;

  for (const def of classScope.ownedDefs) {
    if (isCallableMember(def)) methods.push(def);
  }
  for (const scope of parsed.scopes) {
    if (scope.parent !== classScopeId) continue;
    if (scope.kind === 'Class') continue;
    for (const def of scope.ownedDefs) {
      if (isCallableMember(def)) methods.push(def);
    }
  }
  return methods;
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
  if (argType === paramType) return;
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

function conversionOperatorTarget(
  def: SymbolDefinition,
  simpleName: string,
): { targetType: string; targetTypeClass: ParameterTypeClass } | undefined {
  if (!CONVERSION_OPERATOR_NAME.test(simpleName)) return undefined;
  if (def.parameterCount !== undefined && def.parameterCount !== 0) return undefined;
  const rawReturnType = def.returnType?.trim();
  if (rawReturnType === undefined || rawReturnType === '') return undefined;
  const targetType = normalizeCppParamType(rawReturnType);
  if (targetType === '') return undefined;
  return {
    targetType,
    targetTypeClass: classifyCppParameterType(rawReturnType),
  };
}

function rebuildCppUserDefinedConversions(): void {
  userDefinedConversions.clear();
  for (const conversion of pendingUserDefinedConversions) {
    if (isAmbiguousClassName(conversion.ownerClassName)) continue;
    addUserDefinedConversionEntry(conversion.argType, conversion.paramType, conversion);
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

function isCallableMember(def: SymbolDefinition): boolean {
  return def.type === 'Method' || def.type === 'Constructor';
}
