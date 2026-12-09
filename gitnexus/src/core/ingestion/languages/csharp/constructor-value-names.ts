import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { canonicalName } from './identifiers.js';

export interface ConstructorValueLookup {
  readonly name: string;
  readonly kind: 'value' | 'call';
  readonly qualifier?: string;
  readonly fallbackType?: string;
}

export interface ConstructorArgumentValue {
  readonly type: string;
  readonly isConstant?: true;
  readonly constantValue?: string;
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

/** Only a readable value or a single parameterless, non-generic method supplies a type. */
export function declaredValueType(
  def: SymbolDefinition,
  kind: ConstructorValueLookup['kind'],
): string | undefined {
  if (kind === 'call')
    return def.type === 'Method' && def.parameterCount === 0 && !def.typeParameters?.length
      ? def.returnType
      : undefined;
  if (def.type !== 'Property') return undefined;
  if (def.valueNamespaceRestrictions?.includes('unreadable')) return undefined;
  return def.declaredType;
}
