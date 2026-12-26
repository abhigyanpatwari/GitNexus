import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  findEnclosingClassDef,
} from '../../scope-resolution/scope/walkers.js';
import { invocationFacts, invocationTypeNames } from './extension-facts.js';
import { canonicalName } from './identifiers.js';

/** The name lookup has already grouped declarations by qualified type.
 * Use a stable identity for every part, even when the caller and callee
 * see different file-local declarations first. */
function partialIdentity(parts: readonly SymbolDefinition[], scopes: ScopeResolutionIndexes) {
  const names = invocationTypeNames(scopes);
  const first = parts[0];
  if (
    !parts.every(
      (part) =>
        part.type === first.type &&
        invocationFacts(part, scopes)?.partial === true &&
        names?.sameAssembly(part.filePath, first.filePath),
    )
  )
    return;
  return parts.reduce((a, b) => (a.nodeId < b.nodeId ? a : b));
}

// A bound proves conversions from the caller's type parameter to the bound.
// It cannot establish an identity conversion or a conversion in reverse.
export function argumentConversionType(
  scope: ScopeId,
  spelling: string,
  scopes: ScopeResolutionIndexes,
) {
  const name = canonicalName(spelling);
  if (name && bindsTypeParameter(scope, name, scopes)) {
    return findClassBindingInScope(scope, name, scopes, undefined, {
      uniqueQualifiedNameFallback: false,
    });
  }
  return conversionType(scope, spelling, scopes);
}

// Delegate declarations also take part in C# lexical type lookup.
export function conversionType(
  scope: ScopeId,
  spelling: string,
  scopes: ScopeResolutionIndexes,
  uniqueQualifiedNameFallback = true,
) {
  const name = canonicalName(spelling);
  if (!name) return undefined;
  const owner = findEnclosingClassDef(scope, scopes);
  const names = invocationTypeNames(scopes);
  if (names) {
    const shadowed =
      (owner && names.typeParameter(owner, name)) ||
      [scope, ...scopes.scopeTree.getAncestors(scope)].some((id) =>
        scopes.scopeTree.getScope(id)?.typeParameters?.some((p) => canonicalName(p.name) === name),
      );
    if (shadowed) return undefined;
    const path = scopes.scopeTree.getScope(scope)?.filePath;
    const matches = names.lookupAt(path, scope, spelling, owner);
    if (matches === null) return undefined;
    if (matches?.some((def) => def.type === 'Delegate'))
      return matches.length === 1 ? matches[0] : undefined;
    if (matches && matches.length > 1) return partialIdentity(matches, scopes);
  }
  return findClassBindingInScope(scope, spelling, scopes, undefined, {
    uniqueQualifiedNameFallback,
  });
}
