import type { ScopeId } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  findEnclosingClassDef,
} from '../../scope-resolution/scope/walkers.js';
import { invocationTypeNames } from './extension-facts.js';
import { canonicalName } from './identifiers.js';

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
  }
  return findClassBindingInScope(scope, spelling, scopes, undefined, {
    uniqueQualifiedNameFallback,
  });
}
