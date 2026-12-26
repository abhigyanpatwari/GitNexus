import type { MethodInfo } from '../method-types.js';
import { declarationParameterTypes } from '../method-extractors/declaration-facts.js';
import { SupportedLanguages, type ParameterTypeClass } from 'gitnexus-shared';

/** Languages where class overload signatures are declaration-only contracts
 *  that should collapse to the implementation body's node ID. */
const SKIP_TYPE_HASH_LANGUAGES: ReadonlySet<SupportedLanguages> = new Set([
  SupportedLanguages.TypeScript,
  SupportedLanguages.JavaScript,
]);

/**
 * Compute arity for ID-generation purposes.
 * A variadic or unknown signature has no fixed arity.
 */
export function arityForIdFromInfo(info: MethodInfo): number | undefined {
  return info.signatureUnknown || info.parameters.some((p) => p.isVariadic)
    ? undefined
    : info.parameters.length;
}

/**
 * Key for the per-class method map built by `getMethodInfo` (parse-worker).
 *
 * `name:line` is NOT unique. Two callables can start on the same line with the
 * same name whenever one of them is SYNTHESIZED at a position that is not its
 * own declaration: a Java record's implicit component accessor is minted at the
 * component (`record P(int x, int y) { int x(int s) {…} }`), and a C# 12 primary
 * constructor at the owner's `parameter_list`
 * (`class Point(int x, int y) { public Point(int x) : this(x, 0) {} }`). Both are
 * appended LAST by their extractor, so under a `name:line` key the synthesized
 * entry silently destroyed the source-written method's MethodInfo and the two
 * ids collapsed onto one node (#2936).
 *
 * `line` is 1-based and `column` is 0-based — deliberately, because this is a
 * join key rather than a displayed location and both sides derive it from the
 * same node. Do not "normalize" one half; the join is the only contract.
 *
 * The KEY is never parsed by any consumer — `buildCollisionGroups`,
 * `typeTagForId` and `constTagForId` all iterate `.values()`. Keep it that way,
 * and never insert one MethodInfo under two keys: those consumers would then
 * count it twice and turn every singleton into a false collision group.
 */
export function methodInfoKey(name: string, line: number, column: number): string {
  return `${name}:${line}:${column}`;
}

/**
 * Build collision groups from a method map — groups methods by `name#arity`.
 * Call once per class, then pass to typeTagForId/constTagForId to avoid O(N²) scans.
 */
export function buildCollisionGroups(
  methodMap: Map<string, MethodInfo>,
): Map<string, MethodInfo[]> {
  const groups = new Map<string, MethodInfo[]>();
  for (const info of methodMap.values()) {
    const arity = arityForIdFromInfo(info);
    if (arity === undefined) continue;
    const key = `${info.name}#${arity}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(info);
  }
  return groups;
}

/**
 * Compute a type-based discriminator suffix for same-arity overloads.
 * Returns `~type1,type2` when the current method collides with another method
 * in the same class that has the same name and arity but different parameter types.
 * Returns `''` when there is no collision or types are unavailable.
 */
export function typeTagForId(
  methodMap: Map<string, MethodInfo>,
  methodName: string,
  arity: number | undefined,
  currentInfo: MethodInfo,
  language?: SupportedLanguages,
  /** Pre-built collision groups from buildCollisionGroups(). Avoids O(N) scan per call. */
  collisionGroups?: Map<string, MethodInfo[]>,
): string {
  if (arity === undefined) return '';

  // Zero-arity methods have no parameter types to disambiguate.
  if (arity === 0) return '';

  // TS/JS class overload signatures are declaration-only contracts that should
  // collapse to the implementation body's node ID, not be disambiguated.
  if (language && SKIP_TYPE_HASH_LANGUAGES.has(language)) return '';

  // Check if all parameters of this method have types (rawType or type)
  if (
    currentInfo.parameters.length > 0 &&
    currentInfo.parameters.some((p) => (p.rawType ?? p.type) === null)
  ) {
    return '';
  }

  // Use pre-built collision group if available, otherwise scan (backward compat)
  const groupKey = `${methodName}#${arity}`;
  const sameArityGroup =
    collisionGroups?.get(groupKey) ?? _buildGroup(methodMap, methodName, arity);

  // No collision — single method with this name+arity
  if (sameArityGroup.length < 2) return '';

  // Check that ALL methods in the collision group have full type info
  for (const info of sameArityGroup) {
    if (info.parameters.length > 0 && info.parameters.some((p) => (p.rawType ?? p.type) === null)) {
      return '';
    }
  }

  // Build type tag from current method's parameter types.
  // Prefer rawType (preserves generic/template args like vector<int>) over
  // type (simplified by extractSimpleTypeName which strips generics).
  const types = currentInfo.parameters.map((p) => (p.rawType ?? p.type) as string);
  return `~${types.join(',')}`;
}

/** Fallback: build a same-arity group by scanning the full map (O(N)). */
function _buildGroup(
  methodMap: Map<string, MethodInfo>,
  methodName: string,
  arity: number,
): MethodInfo[] {
  const group: MethodInfo[] = [];
  for (const info of methodMap.values()) {
    if (info.name !== methodName) continue;
    if (arityForIdFromInfo(info) !== arity) continue;
    group.push(info);
  }
  return group;
}

/**
 * Compute a const-qualifier suffix for C++ const/non-const method collisions.
 * Returns `$const` when the current method is const-qualified and a non-const
 * method with the same name and arity exists in the same class.
 * Returns `''` when there is no collision or the method is not const-qualified.
 */
export function constTagForId(
  methodMap: Map<string, MethodInfo>,
  methodName: string,
  arity: number | undefined,
  currentInfo: MethodInfo,
  /** Pre-built collision groups from buildCollisionGroups(). Avoids O(N) scan per call. */
  collisionGroups?: Map<string, MethodInfo[]>,
): string {
  if (!currentInfo.isConst) return '';
  if (arity === undefined) return '';

  // Use pre-built group if available
  const groupKey = `${methodName}#${arity}`;
  const group = collisionGroups?.get(groupKey);
  const candidates = group ?? _buildGroup(methodMap, methodName, arity);

  // Check if a non-const method exists in the collision group
  for (const info of candidates) {
    if (info === currentInfo) continue;
    if (info.isConst) continue;
    return '$const';
  }

  return '';
}

function parameterShapePart(type: string, typeClass: ParameterTypeClass): string {
  const cv = typeClass.indirection === 'value' ? 'none' : typeClass.cv;
  // The parser may supply a raw spelling where a scope carries the normalized
  // name. A preserved identity must yield the same key from either input.
  const base = typeClass.typeIdentity ? typeClass.base : type;
  const shape = `${base}:${cv}:${typeClass.indirection}:${typeClass.pointerDepth.toString()}`;
  // Multi-level pointers that differ only per level (`T* const*` vs `const T**`)
  // share `cv`; a qualified level joins the shape text. Depth 0 and 1, and
  // pointers with no qualifier at any level, keep their existing text.
  const parts = [shape];
  const levels = typeClass.cvLevels;
  if (
    (typeClass.pointerDepth > 1 || typeClass.referenceKind) &&
    levels?.some((level) => level !== 'none')
  ) {
    parts.push(levels.join('.'));
  }
  if (typeClass.referenceKind) parts.push(typeClass.referenceKind, typeClass.pointerCv ?? 'none');
  if (typeClass.typeIdentity) {
    parts.push(encodeURIComponent(typeClass.typeIdentity));
  }
  return parts.join(':');
}

/**
 * Disambiguate function-template overloads whose normalized parameter types
 * intentionally collapse to the same placeholder token (`T`, `U`, ...), but
 * whose C++ sidecar shape is semantically different (`T` vs `T*` / `T&`).
 *
 * Concrete signatures opt in. A value identity can distinguish parameters
 * sharing a normalized base even when no pointer or reference is present.
 */
export function parameterShapeIdTag(
  parameterTypes?: readonly string[],
  parameterTypeClasses?: readonly ParameterTypeClass[],
  includeConcreteShapes = false,
): string {
  if (
    parameterTypes === undefined ||
    parameterTypeClasses === undefined ||
    parameterTypes.length === 0
  ) {
    return '';
  }
  let hasTemplatePlaceholder = false;
  let hasDisambiguatingShape = false;
  const parts: string[] = [];
  for (let i = 0; i < parameterTypes.length; i++) {
    const type = parameterTypes[i];
    const typeClass = parameterTypeClasses[i];
    if (typeClass === undefined) return '';
    if (/^[A-Z]\w*$/.test(type)) hasTemplatePlaceholder = true;
    if (typeClass.indirection !== 'value' || (includeConcreteShapes && typeClass.typeIdentity))
      hasDisambiguatingShape = true;
    parts.push(parameterShapePart(type, typeClass));
  }
  if (!hasDisambiguatingShape || (!hasTemplatePlaceholder && !includeConcreteShapes)) return '';
  return `~shape:${parts.join('|')}`;
}

/** Convert MethodInfo from methodExtractor into flat properties for a graph node. */
export function buildMethodProps(info: MethodInfo): Record<string, unknown> {
  const parameters = info.signatureUnknown ? [] : info.parameters;
  const types = declarationParameterTypes(parameters);
  const typeClasses: ParameterTypeClass[] = [];
  let optionalCount = 0;
  let fixedArity = !info.signatureUnknown;
  for (const p of parameters) {
    if (p.typeClass !== undefined) typeClasses.push(p.typeClass);
    if (p.isOptional) optionalCount++;
    if (p.isVariadic) fixedArity = false;
  }
  return {
    parameterCount: fixedArity ? parameters.length : undefined,
    ...(fixedArity && optionalCount > 0
      ? { requiredParameterCount: parameters.length - optionalCount }
      : {}),
    ...(types.length > 0 ? { parameterTypes: types } : {}),
    ...(typeClasses.length === parameters.length && typeClasses.length > 0
      ? { parameterTypeClasses: typeClasses }
      : {}),
    returnType: info.returnType ?? undefined,
    visibility: info.visibility,
    isStatic: info.isStatic,
    isAbstract: info.isAbstract,
    isFinal: info.isFinal,
    ...(info.isVirtual ? { isVirtual: info.isVirtual } : {}),
    ...(info.isOverride ? { isOverride: info.isOverride } : {}),
    ...(info.isAsync ? { isAsync: info.isAsync } : {}),
    ...(info.isPartial ? { isPartial: info.isPartial } : {}),
    ...(info.isConst ? { isConst: info.isConst } : {}),
    ...(info.isDeleted ? { isDeleted: info.isDeleted } : {}),
    ...(info.annotations.length > 0 ? { annotations: info.annotations } : {}),
  };
}
