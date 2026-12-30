import type { ParsedFile, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';

export type ConstructorValueLookup = NonNullable<
  NonNullable<ReferenceSite['argumentDetails']>[number]['lookup']
>;

export interface ConstructorArgumentValue {
  readonly type: string;
  readonly isConstant?: true;
  readonly constantValue?: string;
}

// These framework fields have no source declaration in the indexed compilation.
export const frameworkGuid = 'System.Guid';

export function frameworkFieldType(owner: string | undefined, name: string): string | undefined {
  if (name !== 'Empty') return undefined;
  if (owner === frameworkGuid) return 'global::System.Guid';
  return owner === 'string' ? 'string' : undefined;
}

const memberCache = new WeakMap<ParsedFile, Map<string, SymbolDefinition[]>>();

/** Repeated operator/overload comparisons share the same source declaration index. */
export function declaredValueMembers(
  file: ParsedFile,
  owner: SymbolDefinition,
  name: string,
): readonly SymbolDefinition[] {
  let members = memberCache.get(file);
  if (!members) {
    members = new Map<string, SymbolDefinition[]>();
    for (const def of file.localDefs) {
      // Locals can carry the enclosing type's owner ID but only claim names lexically.
      if (def.type === 'Variable' || def.type === 'Function') continue;
      if (!def.ownerId || !def.qualifiedName) continue;
      const local = def.qualifiedName.slice(def.qualifiedName.lastIndexOf('.') + 1);
      const key = def.ownerId + '\0' + canonicalName(local);
      const existing = members.get(key);
      if (existing) existing.push(def);
      else members.set(key, [def]);
    }
    memberCache.set(file, members);
  }
  return members.get(owner.nodeId + '\0' + canonicalName(name)) ?? [];
}

/** Prefer an exact empty parameter list over a list filled with defaults.
 * Two default-only overloads are ambiguous, even at different arities. */
export function zeroArgumentOverload<
  T extends Pick<SymbolDefinition, 'parameterCount' | 'requiredParameterCount'>,
>(candidates: readonly T[]): T | undefined {
  const exact = candidates.filter((candidate) => candidate.parameterCount === 0);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const optional = candidates.filter((candidate) => candidate.requiredParameterCount === 0);
  return optional.length === 1 ? optional[0] : undefined;
}

/** Read a source method result only after proving the matching argument list. */
export function declaredValueType(
  def: SymbolDefinition,
  lookup: ConstructorValueLookup,
): string | undefined {
  if (lookup.kind === 'call') {
    if (def.type !== 'Method' || def.typeParameters?.length) return undefined;
    if (!lookup.fallbackType) return zeroArgumentOverload([def])?.returnType;
    const params = def.declaredParameterTypes ?? def.parameterTypes;
    const input = lookup.inputType;
    return input &&
      isCsharpReservedTypeKeyword(input) &&
      def.parameterCount === 1 &&
      params?.[0] === input
      ? def.returnType
      : undefined;
  }
  if (def.type !== 'Property') return undefined;
  if (def.valueNamespaceRestrictions?.includes('unreadable')) return undefined;
  return def.declaredType;
}
