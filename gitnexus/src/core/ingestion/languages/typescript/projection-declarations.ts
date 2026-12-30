import { makeScopeId, type SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { declarationScope } from './module-kind.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { classScope } from './awaited.js';
import { namespaceFamilyOwner } from '../../scope-resolution/scope/published-namespace-member.js';

export const INTERSECTION_LIMIT = 32;
/** A zero-argument callback's scalar result, stored as data in a method projection. */
export const CALLBACK_RESULT_PREFIX = ':callback:';

export type Workspace = {
  program?: import('./tsconfig.js').TsconfigScope;
  sourceOrder?: Map<string, number>;
  nestedImports?: Map<string, import('gitnexus-shared').ImportEdge[]>;
  files: Map<string, NonNullable<ReturnType<typeof declarationScope>>>;
  importedResults?: Map<string, SymbolDefinition>;
  getters: boolean;
  moduleQueries?: boolean;
  callbackResults?: boolean;
  documentedOverloads?: boolean;
  active: boolean;
};
const workspaces = new WeakMap<ScopeResolutionIndexes['scopeTree'], Workspace>();

export function registerProjectionWorkspace(indexes: ScopeResolutionIndexes, workspace: Workspace) {
  if (workspace.files.size) workspaces.set(indexes.scopeTree, workspace);
}

export function projectionWorkspace(indexes: ScopeResolutionIndexes) {
  return workspaces.get(indexes.scopeTree);
}

export function projectionDeclarations(indexes: ScopeResolutionIndexes) {
  return projectionWorkspace(indexes)?.files;
}

/** Keep each merge within its declaring scope. A class contributes instance
 * properties to a merged interface but never affects interface overload order. */
export function interfaceSiblings(
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  includeClass = false,
) {
  if (
    (owner.type !== 'Interface' && !(includeClass && owner.type === 'Class')) ||
    !owner.declarationRange ||
    !owner.qualifiedName
  )
    return;
  const scope = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  const name = owner.qualifiedName.slice(owner.qualifiedName.lastIndexOf('.') + 1);
  const bindings = indexes.scopeTree.getParent(scope)?.bindings.get(name);
  if (!bindings || bindings.length < 2) return;
  const siblings = bindings
    .map(({ def }) => def)
    .filter(
      (def) =>
        (def.type === 'Interface' || (includeClass && def.type === 'Class')) &&
        def.filePath === owner.filePath &&
        def.declarationRange,
    );
  if (siblings.length < 2 || !siblings.some((def) => def.nodeId === owner.nodeId)) return;
  return siblings;
}

export function functionFamily(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  if (def.type !== 'Function' || !def.declarationRange || !def.qualifiedName) return;
  const scope = makeScopeId({
    filePath: def.filePath,
    range: def.declarationRange,
    kind: 'Function',
  });
  const siblings = scopes.scopeTree.getParent(scope)?.bindings.get(def.qualifiedName);
  if (!siblings?.some((binding) => binding.def.isOverloadSignature)) return;
  const signatures = siblings
    .filter((binding) => binding.def.isOverloadSignature)
    .map((binding) => binding.def);
  return { scope, siblings, signatures };
}

/** Named bindings can omit computed members. Count both declarations at
 * shared keys (accessors or different sides) and the unnamed indexes. */
export function classMemberBindings(
  id: SymbolDefinition['nodeId'],
  indexes: ScopeResolutionIndexes,
  domains: number,
  extension?: SymbolDefinition['nodeId'],
  builtInArray = false,
) {
  const def = indexes.defs.get(id);
  const at = def?.declarationRange;
  if (def?.type !== 'Class' || !at) return;
  const shape = projectionDeclarations(indexes)?.get(def.filePath)?.projections?.[
    at.startLine + ':' + at.startCol
  ];
  if (shape?.kind !== 'shape' || shape.members > INTERSECTION_LIMIT) return;
  if (!builtInArray && shape.bases?.length && !indexes.methodDispatch.mroFor(id).length) return;
  const scope = classScope(indexes, id);
  const name = simpleQualifiedName(def);
  if (!scope?.parent || !name) return;
  // A merged interface or namespace can add keys absent from the class body.
  const owners =
    indexes.bindingAugmentations.get(scope.parent)?.get(name) ??
    indexes.scopeTree.getScope(scope.parent)?.bindings.get(name);
  if (!owners?.length) return;
  const paired =
    extension && owners.length === 2 && owners.some(({ def }) => def.nodeId === extension);
  const namespace = !paired && owners.length > 1 ? owners : undefined;
  if (namespace && namespaceFamilyOwner(namespace, indexes)?.nodeId !== id) return;
  const bindings = scope.bindings;
  let count = domains;
  for (const group of bindings.values()) count += group.length;
  if (count === shape.members) return { bindings, namespace };
}
