import type { ReferenceSite, Scope, ScopeId, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import { rustTypePathLookup } from './method-owners.js';
import { rustImportWorkspaceOf } from './qualified-call.js';

/** The function or impl that declares the type parameter `name` seen from `from`. */
function declaringScope(
  from: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
): { readonly scope: Scope; readonly bound?: string } | undefined {
  for (let id: ScopeId | null = from; id !== null; ) {
    const scope = scopes.scopeTree.getScope(id);
    const parameter = scope?.typeParameters?.find((entry) => entry.name === name);
    if (scope && parameter) return { scope, bound: parameter.bound };
    id = scope?.parent ?? null;
  }
  return undefined;
}

/** `T`, `&T`, `&'a mut T` and a standard pointer to one. `Vec<T>` has methods of its own. */
function dereferencesTo(spelling: string, name: string): boolean {
  let type = spelling.trim();
  for (;;) {
    const inner = /^(?:&\s*(?:'\w+\s+)?(?:mut\s+)?(.+)|(?:[\w:]+::)?(?:Box|Rc|Arc)\s*<(.+)>)$/su
      .exec(type)
      ?.slice(1)
      .find((part) => part !== undefined);
    if (inner === undefined) return type === name;
    type = inner.trim();
  }
}

/** Is `name`, seen from both places, one and the same type parameter of a function or impl? */
export function sameTypeParameter(
  name: string,
  first: ScopeId,
  second: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  const scope = declaringScope(first, name, scopes)?.scope;
  return scope !== undefined && declaringScope(second, name, scopes)?.scope.id === scope.id;
}

const pathLookups = new WeakMap<ImportResolutionWorkspace, ReturnType<typeof rustTypePathLookup>>();

/** The type a path with a `::` names, by the module rules that hold in `from`. */
export function rustTypeAtPath(
  path: string,
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const workspace = rustImportWorkspaceOf(scopes);
  let module: Scope | undefined = scopes.scopeTree.getScope(from);
  while (module && module.kind !== 'Module' && module.kind !== 'Namespace')
    module = module.parent === null ? undefined : scopes.scopeTree.getScope(module.parent);
  if (!workspace || !module) return undefined;
  let lookup = pathLookups.get(workspace);
  if (!lookup) pathLookups.set(workspace, (lookup = rustTypePathLookup(workspace)));
  return lookup(path, module);
}

const traitAt = (path: string, from: ScopeId, scopes: ScopeResolutionIndexes) =>
  path.includes('::')
    ? rustTypeAtPath(path, from, scopes)
    : findClassBindingInScope(from, path, scopes, undefined, {
        purpose: 'type',
        uniqueQualifiedNameFallback: false,
      });

/**
 * The trait whose method a call on a type parameter names. When two bounds declare the
 * method, rustc rejects the call (E0034), so neither is picked.
 */
export function rustBoundReceiverOwner(
  receiver: TypeRef,
  site: Pick<ReferenceSite, 'inScope' | 'name'>,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): SymbolDefinition | null | undefined {
  const name = receiver.rawName;
  const declared = declaringScope(receiver.declaredAtScope, name, scopes);
  if (!declared) return undefined;
  // Outside the item that declares it, the parameter stands for a type this cannot see.
  if (!sameTypeParameter(name, declared.scope.id, site.inScope, scopes)) return null;
  if (receiver.declaredSpelling && !dereferencesTo(receiver.declaredSpelling, name)) return null;
  const owners = new Map<string, SymbolDefinition>();
  for (const path of declared.bound?.split('+') ?? []) {
    const trait = traitAt(path.trim(), declared.scope.id, scopes);
    if (trait?.type !== 'Trait') continue;
    if (model.methods.lookupAllByOwner(trait.nodeId, site.name).length > 0)
      owners.set(trait.nodeId, trait);
  }
  return owners.size > 1 ? null : owners.values().next().value;
}
