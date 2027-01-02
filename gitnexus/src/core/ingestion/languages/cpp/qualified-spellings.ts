/** Join the declarations of one function that name a type with and without its namespace. */
import type { ParameterTypeClass, SymbolDefinition } from 'gitnexus-shared';
import { stripTemplateArguments } from '../../utils/template-arguments.js';

export type SameParameterType = (left: ParameterTypeClass, right: ParameterTypeClass) => boolean;
type Declarations = readonly SymbolDefinition[];

const PATH = /[\p{XID_Continue}:]+/gu;
// Comparing every pair is only worthwhile for a few classes with one name.
const MAX_SIMILAR_GROUPS = 16;

function lastSegments(text: string): string {
  return text.replace(PATH, (path) => {
    const end = path.lastIndexOf('::');
    return end < 0 ? path : path.slice(end + 2);
  });
}

function withoutNamespaces(_key: string, value: unknown): unknown {
  if (typeof value === 'string') return lastSegments(value);
  if (!value || typeof value !== 'object' || !('typeIdentity' in value)) return value;
  // Only the qualified spelling needs an identity next to its base name.
  const { typeIdentity = '', ...shape } = value as ParameterTypeClass;
  const name = lastSegments(stripTemplateArguments(typeIdentity));
  return name === lastSegments(shape.base) ? shape : value;
}

/** Equal for f(const std::string&) and f(const string&). */
export function unqualifiedSignature(signature: string): string {
  return JSON.stringify(JSON.parse(signature), withoutNamespaces);
}

function joinSimilar(
  groups: readonly Declarations[],
  isSame: SameParameterType,
  hasBody: (def: SymbolDefinition) => boolean,
): readonly Declarations[] {
  if (groups.length < 2 || groups.length > MAX_SIMILAR_GROUPS) return groups;
  const matches = ([left]: Declarations, [right]: Declarations) =>
    !!left.parameterTypeClasses?.every((type, i) => {
      const other = right.parameterTypeClasses?.[i];
      return other && isSame(type, other);
    });
  const partners = groups.map((group) =>
    groups.flatMap((other, i) => (other !== group && matches(group, other) ? [i] : [])),
  );
  return groups.flatMap((group, i) => {
    const [partner, ...others] = partners[i];
    if (partner === undefined || others.length || partners[partner].length > 1) return [group];
    // Two bodies are two functions.
    if (group.some(hasBody) && groups[partner].some(hasBody)) return [group];
    return i < partner ? [[...group, ...groups[partner]]] : [];
  });
}

/** After "using namespace std", a body can write "const string&" where its prototype
 * has "const std::string&". Join them if no other declaration could be meant. */
export function joinQualifiedSpellings(
  groups: readonly Declarations[],
  keyOf: (def: SymbolDefinition) => string | undefined,
  isSame: SameParameterType,
  hasBody: (def: SymbolDefinition) => boolean,
): readonly Declarations[] {
  if (groups.length < 2) return groups;
  const similar = new Map<string | Declarations, Declarations[]>();
  for (const group of groups) {
    const key = keyOf(group[0]) ?? group;
    const same = similar.get(key);
    if (same) same.push(group);
    else similar.set(key, [group]);
  }
  if (similar.size === groups.length) return groups;
  return [...similar.values()].flatMap((same) => joinSimilar(same, isSame, hasBody));
}
