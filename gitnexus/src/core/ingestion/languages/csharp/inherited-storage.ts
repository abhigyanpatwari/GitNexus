import {
  typeBindingTakeoverAt,
  type ParsedFile,
  type ReferenceSite,
  type Scope,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index-types.js';
import { canonicalName } from './identifiers.js';
import { csharpScalarType } from './heritage-type-shape.js';

const ACCESSIBLE = new Set(['public', 'protected', 'protected internal']);
type StorageAccess = 'static' | 'instance' | 'inaccessible';
type DeclaredMembers = Map<string, Map<string, StorageAccess | null>>;
interface InheritedStorage {
  members: DeclaredMembers;
  names: Set<string>;
}
const membersByWorkspace = new WeakMap<readonly ParsedFile[], InheritedStorage>();

function recordMember(
  members: DeclaredMembers,
  owner: string,
  name: string,
  storage: StorageAccess | null,
): void {
  let names = members.get(owner);
  if (!names) {
    names = new Map();
    members.set(owner, names);
  }
  // Every nearer declaration hides farther declarations, including overloads and non-storage members.
  names.set(name, names.has(name) ? null : storage);
}

function storageAccess(
  visibility: string | undefined,
  isStatic: boolean | undefined,
  getter: string | undefined,
): StorageAccess | null {
  if (visibility === 'private' || getter) return 'inaccessible';
  if (!visibility || !ACCESSIBLE.has(visibility)) return null;
  return isStatic ? 'static' : 'instance';
}

export const csharpStorageMro: ScopeResolver['buildMro'] = (graph, files, nodes) => {
  const hierarchy = buildMro(graph, files, nodes, defaultLinearize);
  const bases = new Set([...hierarchy.values()].flat());
  const storage: InheritedStorage = { members: new Map(), names: new Set() };
  for (const parsed of files) {
    for (const def of parsed.localDefs) {
      const owner = def.ownerId;
      const tail = def.qualifiedName?.split('.').at(-1);
      if (!owner || !tail || !bases.has(owner)) continue;
      const id =
        def.type === 'Property' ? resolveDefGraphId(parsed.filePath, def, nodes) : undefined;
      const field = id ? graph.getNode(id)?.properties : undefined;
      const access = storageAccess(field?.visibility, field?.isStatic, def.restrictedVisibility);
      const name = canonicalName(tail);
      if (access) storage.names.add(name);
      recordMember(storage.members, owner, name, access);
    }
  }
  membersByWorkspace.set(files, storage);
  return hierarchy;
};

function inheritedType(
  name: string,
  ancestors: readonly string[],
  ownsInstance: boolean,
  members: DeclaredMembers,
  workspace: WorkspaceResolutionIndex,
): TypeRef | null | undefined {
  for (const base of ancestors) {
    const access = members.get(base)?.get(name);
    if (access === undefined) continue;
    if (access === null) return undefined;
    if (access === 'inaccessible' || (access === 'instance' && !ownsInstance)) return null;
    const scope = workspace.classScopeByDefId.get(base);
    // A type parameter requires substitution through the inheritance edge.
    if (scope?.ownedDefs.some((def) => def.nodeId === base && def.typeParameters?.length))
      return undefined;
    const type = scope?.typeBindings.get(name);
    if (!type) return undefined;
    const spelling = type.declaredSpelling ?? type.rawName;
    return { ...type, rawName: csharpScalarType(spelling)?.name ?? spelling };
  }
  return undefined;
}

function readContext(
  start: Scope,
  site: ReferenceSite,
  name: string,
  scopes: ScopeResolutionIndexes,
  workspace: WorkspaceResolutionIndex,
) {
  let instance = true;
  let scope: Scope | undefined = start;
  while (scope) {
    if (
      scope.typeBindings.has(name) ||
      scope.bindings.has(name) ||
      scope.lexicalNames?.has(name) ||
      typeBindingTakeoverAt(scope, name, site.atRange)
    )
      return undefined;
    if (scope.kind === 'Class') {
      const owner = workspace.classScopeIdToDefId.get(scope.id);
      return owner && scope !== start
        ? { ancestors: scopes.methodDispatch.mroFor(owner), instance }
        : undefined;
    }
    if (
      (scope.kind === 'Function' && !scope.typeBindings.has('this')) ||
      scope.lexicalNames?.has('this')
    )
      instance = false;
    scope = scope.parent ? scopes.scopeTree.getScope(scope.parent) : undefined;
  }
  return undefined;
}

function applyInheritedRead(scope: Scope, reads: Map<string, TypeRef | null>): void {
  const blocked = new Set(scope.lexicalNames);
  for (const [name, type] of reads) {
    if (type) (scope.typeBindings as Map<string, TypeRef>).set(name, type);
    else blocked.add(name);
  }
  if (blocked.size !== (scope.lexicalNames?.size ?? 0))
    (scope as { lexicalNames?: ReadonlySet<string> }).lexicalNames = blocked;
}

type InheritedReads = Map<Scope, Map<string, TypeRef | null>>;

function collectInheritedRead(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  workspace: WorkspaceResolutionIndex,
  storage: InheritedStorage,
  readsByScope: InheritedReads,
): void {
  const name = site.explicitReceiver?.name;
  if (!name || !storage.names.has(name) || site.receiverChain || site.kind !== 'call') return;
  const scope = scopes.scopeTree.getScope(site.inScope);
  if (!scope || readsByScope.get(scope)?.has(name)) return;
  const context = readContext(scope, site, name, scopes, workspace);
  if (!context) return;
  const type = inheritedType(name, context.ancestors, context.instance, storage.members, workspace);
  if (type === undefined) return;
  const reads = readsByScope.get(scope) ?? new Map<string, TypeRef | null>();
  reads.set(name, type);
  readsByScope.set(scope, reads);
}

export const mirrorCsharpInheritedStorage: NonNullable<
  ScopeResolver['mirrorNamespaceTypeBindings']
> = (files, scopes, workspace) => {
  const storage = membersByWorkspace.get(files);
  membersByWorkspace.delete(files);
  if (!storage?.names.size) return;
  const readsByScope: InheritedReads = new Map();
  for (const parsed of files) {
    for (const site of parsed.referenceSites)
      collectInheritedRead(site, scopes, workspace, storage, readsByScope);
  }
  // Read every lexical scope before adding inherited facts. A sibling or enclosing caller's
  // validated receiver cannot make an inaccessible use in another context appear grounded.
  for (const [scope, reads] of readsByScope) applyInheritedRead(scope, reads);
};
