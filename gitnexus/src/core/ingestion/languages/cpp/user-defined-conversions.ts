import type { ParameterTypeClass, ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import {
  classifyCppParameterType,
  cvConversionCost,
  isCppPointerTypeClass,
  normalizeCppParamType,
} from './arity-metadata.js';

const userDefinedConversions = new Map<string, Array<ParameterTypeClass | undefined>>();
const pendingUserDefinedConversions: PendingUserDefinedConversion[] = [];
const classIdentitiesBySimpleName = new Map<string, Set<string>>();

const NON_CONVERSION_SPACE_OPERATORS = new Set([
  'operator new',
  'operator new[]',
  'operator delete',
  'operator delete[]',
  'operator co_await',
]);

interface PendingUserDefinedConversion {
  readonly argType: string;
  readonly paramType: string;
  readonly ownerClassName: string;
  readonly targetTypeClass?: ParameterTypeClass;
}

export function clearCppUserDefinedConversions(): void {
  userDefinedConversions.clear();
  pendingUserDefinedConversions.length = 0;
  classIdentitiesBySimpleName.clear();
}

function lookupConversionTargets(
  argType: string,
  paramType: string,
): Array<ParameterTypeClass | undefined> | undefined {
  const exact = userDefinedConversions.get(conversionKey(argType, paramType));
  if (exact !== undefined) return exact;
  if (!argType.includes('::')) return undefined;
  const simpleArgType = argType.split('::').pop() ?? '';
  if (simpleArgType === '' || isAmbiguousClassName(simpleArgType)) return undefined;
  return userDefinedConversions.get(conversionKey(simpleArgType, paramType));
}

function isPrvalueToNonConstLvalueRef(
  targetTypeClass: ParameterTypeClass,
  paramTypeClass: ParameterTypeClass,
): boolean {
  return (
    paramTypeClass.indirection === 'lvalue-ref' &&
    paramTypeClass.cv !== 'unknown' &&
    paramTypeClass.cv !== 'const' &&
    paramTypeClass.cv !== 'const volatile' &&
    targetTypeClass.indirection !== 'unknown' &&
    targetTypeClass.indirection !== 'lvalue-ref'
  );
}

function conversionTargetMatchesParam(
  targetTypeClass: ParameterTypeClass | undefined,
  paramTypeClass: ParameterTypeClass | undefined,
): boolean {
  if (targetTypeClass === undefined) return true;
  if (paramTypeClass === undefined || paramTypeClass.indirection === 'unknown') return true;
  if (isCppPointerTypeClass(targetTypeClass) !== isCppPointerTypeClass(paramTypeClass)) {
    return false;
  }
  if (targetTypeClass.pointerDepth !== paramTypeClass.pointerDepth) return false;
  // A prvalue/rvalue conversion operator result cannot bind to a non-const lvalue reference.
  if (isPrvalueToNonConstLvalueRef(targetTypeClass, paramTypeClass)) return false;
  return Number.isFinite(cvConversionCost(targetTypeClass, paramTypeClass));
}

export function hasCppUserDefinedConversion(
  argType: string,
  paramType: string,
  paramTypeClass?: ParameterTypeClass,
): boolean {
  const targets = lookupConversionTargets(argType, paramType);
  if (targets === undefined) return false;
  return targets.some((targetTypeClass) =>
    conversionTargetMatchesParam(targetTypeClass, paramTypeClass),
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
        registerPendingCppUserDefinedConversion(def.parameterTypes[0], className, className);
        continue;
      }
      const convTarget = conversionOperatorTarget(def, simpleName);
      if (convTarget !== undefined) {
        registerPendingCppUserDefinedConversion(
          className,
          convTarget.targetType,
          className,
          convTarget.targetTypeClass,
        );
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
  addUserDefinedConversionEntry(argType, paramType, targetTypeClass);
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
  targetTypeClass?: ParameterTypeClass,
): void {
  if (argType === '' || paramType === '') return;
  if (argType === paramType) return;
  pendingUserDefinedConversions.push({ argType, paramType, ownerClassName, targetTypeClass });
}

function addUserDefinedConversionEntry(
  argType: string,
  paramType: string,
  targetTypeClass?: ParameterTypeClass,
): void {
  const key = conversionKey(argType, paramType);
  const bucket = userDefinedConversions.get(key) ?? [];
  bucket.push(targetTypeClass);
  userDefinedConversions.set(key, bucket);
}

function conversionOperatorTarget(
  def: SymbolDefinition,
  simpleName: string,
): { targetType: string; targetTypeClass: ParameterTypeClass } | undefined {
  if (
    !simpleName.startsWith('operator ') ||
    simpleName.startsWith('operator ""') ||
    NON_CONVERSION_SPACE_OPERATORS.has(simpleName)
  ) {
    return undefined;
  }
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
    addUserDefinedConversionEntry(
      conversion.argType,
      conversion.paramType,
      conversion.targetTypeClass,
    );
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
