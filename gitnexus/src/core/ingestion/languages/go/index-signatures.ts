import type { GoArityMetadata } from './arity-metadata.js';
import { splitTopLevelGoList } from './generic-type-parameters.js';
import type { GoIndexType } from './index-scalar.js';
import type { GoElementSpelling, GoStructure, GoTypeSite } from './index-structure.js';

type ResolveType = (spelling: GoElementSpelling) => GoIndexType | undefined;
type DifferentTypes = (left: GoElementSpelling, right: GoElementSpelling) => boolean;
export interface GoScopedSignature {
  readonly signature: GoArityMetadata;
  readonly site?: GoTypeSite;
}

/** Embedded interface methods retain the lexical scope of their declaration. */
export function* goInterfaceLayers(
  key: GoStructure,
  resolve: ResolveType,
): Generator<GoStructure | undefined> {
  const pending = [key];
  const seen = new Set<string>();
  for (const next of pending) {
    yield next;
    for (const element of next.embedded ?? []) {
      const marker = `${next.site?.scope}:${next.site?.position?.startLine}:${next.site?.position?.startCol}:${element}`;
      if (seen.has(marker)) continue;
      seen.add(marker);
      const base = resolve({ site: next.site, element });
      if (base?.kind === 'interface') pending.push(base);
      else yield undefined;
    }
  }
}

function resultTypes(result: string | undefined): readonly string[] {
  if (!result) return [];
  return result.startsWith('(') && result.endsWith(')')
    ? splitTopLevelGoList(result.slice(1, -1))
    : [result];
}

export function differentGoSignatures(
  actual: GoScopedSignature,
  required: GoScopedSignature,
  different: DifferentTypes,
): boolean {
  const a = actual.signature,
    b = required.signature;
  // A variadic signature has no maximum count, but its parameter types are known.
  const isKnown = (signature: GoArityMetadata) =>
    signature.parameterCount !== undefined || signature.parameterTypes !== undefined;
  if (!isKnown(a) || !isKnown(b)) return false;
  if (a.parameterCount !== b.parameterCount) return true;
  if (
    a.requiredParameterCount !== undefined &&
    b.requiredParameterCount !== undefined &&
    a.requiredParameterCount !== b.requiredParameterCount
  )
    return true;
  const listsDiffer = (left: readonly string[], right: readonly string[]) =>
    left.length !== right.length ||
    left.some(
      (text, i) =>
        text.startsWith('...') !== right[i].startsWith('...') ||
        different(
          { element: text.replace(/^\.\.\./u, ''), site: actual.site },
          { element: right[i].replace(/^\.\.\./u, ''), site: required.site },
        ),
    );
  if (listsDiffer(resultTypes(a.returnType), resultTypes(b.returnType))) return true;
  return (
    !!a.parameterTypes && !!b.parameterTypes && listsDiffer(a.parameterTypes, b.parameterTypes)
  );
}

function collectInterfaceMethods(shape: GoStructure, resolve: ResolveType) {
  const members = new Map<string, GoScopedSignature>();
  let complete = true;
  for (const layer of goInterfaceLayers(shape, resolve)) {
    if (layer?.needsMethod === undefined) complete = false;
    for (const method of layer?.methods ?? []) {
      // Two embedded interfaces may each supply a private method of the same spelling.
      const prefix = /^\p{Lu}/u.test(method.name) ? '' : method.declaringPackage;
      if (prefix === undefined) {
        complete = false;
        continue;
      }
      members.set(prefix + method.name, { signature: method, site: layer.site });
    }
  }
  return { members, complete };
}

/** Identity of two interface literals compares all their methods in both directions. */
export function differentGoInterfaces(
  left: GoStructure,
  right: GoStructure,
  resolve: ResolveType,
  different: DifferentTypes,
): boolean {
  const actual = collectInterfaceMethods(left, resolve);
  const required = collectInterfaceMethods(right, resolve);
  for (const [name, wanted] of required.members) {
    const found = actual.members.get(name);
    if (found && differentGoSignatures(found, wanted, different)) return true;
    if (!found && actual.complete) return true;
  }
  return (
    required.complete && [...actual.members.keys()].some((name) => !required.members.has(name))
  );
}
