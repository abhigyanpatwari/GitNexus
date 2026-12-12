/**
 * Global free-call fallback plausibility guard for Lua.
 *
 * Vetoes `Method` candidates, cross-file unreturned `local`s, lexically shadowed
 * names, and names bound in `site.inScope` (or enclosing scopes) as a `Class` or
 * namespace import (so `m()` on a table never jumps to an unrelated global `m`).
 */

import type { ScopeId } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';

function hasLexicalOrClassOrNamespaceBindingInScope(
  startScopeId: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  let cur: ScopeId | null = startScopeId;
  while (cur !== null) {
    const scope = scopes.scopeTree.getScope(cur);
    if (!scope) break;
    // Check finalized bindings (locals, classes, namespace imports) in this scope.
    const scopeBindings = scopes.bindings.get(cur)?.get(name);
    if (scopeBindings && scopeBindings.length > 0) {
      for (const b of scopeBindings) {
        if (b.origin === 'local' || b.origin === 'namespace') return true;
        if (b.def.type === 'Class' || b.def.type === 'Variable') return true;
      }
    }
    // Check unresolved or resolved namespace import edges bound to `name` in this scope.
    const edges = scopes.imports?.edgesAt(cur);
    if (edges) {
      for (const edge of edges) {
        if (edge.localName === name && edge.kind === 'namespace') {
          // Only allow namespace import targeting a single-callable default export (`return fn`).
          if (edge.targetDefId !== undefined) {
            const targetDef = scopes.defs.get(edge.targetDefId);
            if (targetDef?.type === 'Function') return false;
          }
          return true;
        }
      }
    }
    // Check local NameClaims (parameters, for-binders, locals).
    if (scope.nameClaims) {
      for (const claim of scope.nameClaims) {
        if (claim.name === name) return true;
      }
    }
    cur = scope.parent;
  }
  return false;
}

export function luaIsGlobalNameFallbackPlausible(
  ctx: Parameters<NonNullable<ScopeResolver['isGlobalNameFallbackPlausible']>>[0],
): boolean {
  const { scopes, callerParsed, candidate, site } = ctx;
  if (candidate.type === 'Method') return false;
  if (candidate.filePath !== callerParsed.filePath && candidate.isExported === false) return false;
  if (
    scopes !== undefined &&
    site.inScope !== undefined &&
    hasLexicalOrClassOrNamespaceBindingInScope(site.inScope, site.name, scopes)
  ) {
    return false;
  }
  return true;
}
