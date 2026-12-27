import {
  importNameFiltersAllow,
  makeScopeId,
  type BindingRef,
  type ImportEdge,
  type LookupPurpose,
  type NameClaimResult,
  type ParsedFile,
  type SourcePosition,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { isClassLike, lookupNameClaim } from './walkers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';

const namespaceBodies = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<SymbolDefinition['nodeId'], readonly ScopeId[]>
>();

function bodyScopes(def: SymbolDefinition, scopes: ScopeResolutionIndexes): readonly ScopeId[] {
  const range = def.declarationRange;
  if (!range) return [];
  const tree = scopes.scopeTree;
  let cache = namespaceBodies.get(tree);
  if (!cache) {
    cache = new Map();
    namespaceBodies.set(tree, cache);
  }
  const cached = cache.get(def.nodeId);
  if (cached) return cached;
  if (def.type !== 'Namespace') return [];
  const id = makeScopeId({ filePath: def.filePath, kind: 'Namespace', range });
  const bodies = [
    id,
    ...tree.getChildren(id).filter((child) => {
      const body = tree.getScope(child);
      return (
        body?.kind === 'Block' &&
        body.range.endLine === range.endLine &&
        body.range.endCol === range.endCol
      );
    }),
  ];
  cache.set(def.nodeId, bodies);
  return bodies;
}

interface Publication {
  readonly local: string;
  readonly ref: BindingRef;
}

function addPublication(
  byName: Map<string, Publication[]>,
  name: string,
  publication: Publication,
) {
  const published = byName.get(name);
  if (published) published.push(publication);
  else byName.set(name, [publication]);
}

const publicationsByBody = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<ScopeId, Map<string, Publication[]>>
>();

/** Index a namespace body's public spellings once per scope tree. */
function publicBindings(body: ScopeId, scopes: ScopeResolutionIndexes) {
  const tree = scopes.scopeTree;
  let bodies = publicationsByBody.get(tree);
  if (!bodies) {
    bodies = new Map();
    publicationsByBody.set(tree, bodies);
  }
  let byName = bodies.get(body);
  if (byName) return byName;
  byName = new Map<string, Publication[]>();
  for (const [local, bindings] of tree.getScope(body)?.bindings ?? []) {
    for (const ref of bindings) {
      if (ref.def.namedExports === undefined) continue;
      for (const name of ref.def.namedExports) {
        addPublication(byName, name, { local, ref });
      }
      for (const name of ref.def.typeOnlyExports ?? []) {
        const erased: BindingRef = {
          def: ref.def,
          origin: 'reexport',
          via: {
            kind: 'reexport',
            localName: name,
            targetExportedName: local,
            targetFile: ref.def.filePath,
            typeOnly: true,
          },
        };
        addPublication(byName, name, { local, ref: erased });
      }
    }
  }
  bodies.set(body, byName);
  return byName;
}

type SelectType = (members: Iterable<NamespaceMember>) => NamespaceMember | null;
const namespaceRoots = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  { names: Set<string>; selectType?: SelectType }
>();

/** Register a provider-selected group under a common set of published bodies. */
export function registerNamespaceFamily(
  id: ScopeId,
  family: readonly BindingRef[],
  scopes: ScopeResolutionIndexes,
) {
  const siblings = family.filter(({ def }) => def.type === 'Namespace');
  if (scopes.namespaceFqnBindings.has(id)) return;

  const exports = siblings.length > 1 ? namespaceExportsForBindings(siblings, scopes) : undefined;
  const bodies = siblings.flatMap(({ def }) => bodyScopes(def, scopes));
  const cache = namespaceBodies.get(scopes.scopeTree);
  for (const { def } of family) cache?.set(def.nodeId, bodies);
  if (!exports) return;
  const tables = scopes.namespaceFqnBindings as Map<string, typeof exports>;
  const accessible = scopes.accessibleNamespacesByScope as Map<ScopeId, readonly string[]>;
  tables.set(id, exports);
  for (const body of bodies) {
    if (scopes.scopeTree.getScope(body)?.kind !== 'Namespace') continue;
    // A project-global namespace already has a table spanning all its files.
    if (!accessible.has(body)) accessible.set(body, [id]);
  }
}

function declaredNamespaceRoots(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  indexFamily: (def: SymbolDefinition, scopes: ScopeResolutionIndexes) => void,
): Set<string> {
  const roots = new Set<string>();
  for (const file of files) {
    for (const def of file.localDefs) {
      if (def.type === 'Namespace' && def.qualifiedName) {
        roots.add(def.qualifiedName.split('.')[0]!);
        indexFamily(def, scopes);
      }
    }
  }
  return roots;
}

/** Register names once after finalization. Other receivers can skip lexical namespace lookup. */
export function indexPublishedNamespaceRoots(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  indexFamily: (def: SymbolDefinition, scopes: ScopeResolutionIndexes) => void,
  selectType?: SelectType,
) {
  const roots = declaredNamespaceRoots(files, scopes, indexFamily);
  if (!roots.size) return;
  const bodies = namespaceBodies.get(scopes.scopeTree);
  for (const file of files) {
    for (const entry of file.parsedImports) {
      if (!('localName' in entry) || roots.has(entry.localName)) continue;
      if (entry.kind === 'namespace' && !entry.typeOnly) {
        roots.add(entry.localName);
        continue;
      }
      const bindings = scopes.bindings.get(file.moduleScope)?.get(entry.localName);
      if (bindings?.some(({ def }) => def.type === 'Namespace' || bodies?.has(def.nodeId)))
        roots.add(entry.localName);
    }
  }
  namespaceRoots.set(scopes.scopeTree, { names: roots, selectType });
}

/** Family registration gives every declaration the same body list. Preserve
 * the augmented value for direct calls and reject unrelated namesakes. */
export function namespaceFamilyOwner(
  owners: Iterable<Pick<BindingRef, 'def'>>,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  let family: readonly ScopeId[] | undefined;
  let owner: SymbolDefinition | undefined;
  for (const { def } of owners) {
    const bodies = bodyScopes(def, scopes);
    if (!bodies.length || (family && bodies !== family)) return;
    family = bodies;
    if (def.isOverloadSignature) continue;
    if (!owner || owner.type === 'Namespace') owner = def;
    else if (def.type !== 'Namespace' && def.nodeId !== owner.nodeId) return;
  }
  return owner;
}

/** Make a verified local alias eligible for lexical namespace lookup. */
export function registerNamespaceAlias(scopes: ScopeResolutionIndexes, name: string): void {
  namespaceRoots.get(scopes.scopeTree)?.names.add(name);
}

function importedMember(
  edge: ImportEdge,
  first: string,
  scopes: ScopeResolutionIndexes,
  purpose: LookupPurpose,
) {
  const target = edge.namespaceTargetFile ?? edge.targetFile;
  if (!target || !first || (purpose === 'value' && edge.typeOnly)) return;
  if (!importNameFiltersAllow(edge.nameFilters, first)) return;
  // Population runs before the workspace index mirrors the finalized module tables.
  const published = scopes.moduleExports?.get(target, first);
  if (purpose === 'value' && published?.typeOnly) return;
  if (published) return published;
  const def = scopes.namespaceExportsByFile?.get(target)?.get(first);
  if (def) return { def, namespaceTargetFile: undefined };
}

/** A single segment on an imported module must be looked up in its
 * published exports. Null means the import owns this name but cannot
 * provide a target. Undefined leaves other receiver forms to the caller. */
export function publishedImportMember(
  claim: NameClaimResult,
  name: string,
  scopes: ScopeResolutionIndexes,
  purpose: LookupPurpose,
): SymbolDefinition | null | undefined {
  const { imports } = claim;
  if (imports.length !== 1 || imports[0].kind !== 'namespace') return;
  if (claim.status === 'blocked' || claim.bindings.some((binding) => binding.origin === 'local'))
    return null;
  return importedMember(imports[0], name, scopes, purpose)?.def ?? null;
}

/** Resolve a type as published, including aliases with no class body. */
export function publishedTypeMember(
  claim: NameClaimResult,
  members: readonly string[],
  scopes: ScopeResolutionIndexes,
) {
  if (claim.status === 'blocked') return;
  if (members.length === 1) {
    const member = publishedImportMember(claim, members[0], scopes, 'type');
    if (member !== undefined) return member ?? undefined;
  }
  return publishedNamespaceMember(claim.bindings, members, scopes, 'type', claim.imports)?.def;
}

/** A module can publish another module handle before a declared namespace. */
function importedNamespaceValue(
  edge: ImportEdge,
  [first, ...members]: readonly string[],
  scopes: ScopeResolutionIndexes,
  purpose: LookupPurpose,
) {
  let published = importedMember(edge, first, scopes, purpose);
  // A direct namespace export may itself be an alias target. Other direct
  // members retain their ordinary module lookup and overload handling.
  if (!published || (!members.length && !bodyScopes(published.def, scopes).length)) return;
  // Every hop consumes a written segment, including in a cycle of re-exports.
  let index = 0;
  while (published.namespaceTargetFile && index < members.length) {
    const next = scopes.moduleExports?.get(published.namespaceTargetFile, members[index++]);
    if (!next || (purpose === 'value' && next.typeOnly)) return null;
    published = next;
  }
  if (index === members.length) {
    const { def } = published;
    const scope = scopes.moduleScopes.get(def.filePath);
    if (!scope || !def.qualifiedName) return;
    return new Map([[def.nodeId, { def, local: def.qualifiedName, scope }]]);
  }
  return namespaceCandidates(
    [{ def: published.def, origin: 'import', via: edge }],
    index ? members.slice(index) : members,
    scopes,
    purpose,
  );
}

/** A declared namespace may be local, imported under an alias, or project-global. */
export function declaredNamespaceValue(
  qualifier: string,
  name: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
  position?: SourcePosition,
) {
  const roots = namespaceRoots.get(scopes.scopeTree)?.names;
  if (!roots) return;
  const dot = qualifier.indexOf('.');
  const root = dot < 0 ? qualifier : qualifier.slice(0, dot);
  if (!roots.has(root)) return;
  const claim = lookupNameClaim(scope, root, scopes, { purpose: 'value', position });
  const path = dot < 0 ? [name] : [...qualifier.slice(dot + 1).split('.'), name];
  const imported = claim.imports.find((edge) => edge.kind === 'namespace');
  if (imported) {
    if (claim.imports.length !== 1 || claim.bindings.some((binding) => binding.origin === 'local'))
      return;
    return importedNamespaceValue(imported, path, scopes, 'value');
  }
  const candidates = namespaceCandidates(claim.bindings, path, scopes, 'value');
  // A merged class or function also owns its own static members.
  if (candidates === null) {
    const family = claim.scope?.bindings.get(root) ?? claim.bindings;
    if (family.some(({ def }) => def.type === 'Class' || def.type === 'Function')) return;
  }
  return candidates;
}

/** A single published class-like value supports static dispatch. Preserve
 * the distinction between a blocked publication and an unrelated path. */
export function declaredNamespaceClass(
  path: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
  position?: SourcePosition,
): SymbolDefinition | null | undefined {
  if (!namespaceRoots.has(scopes.scopeTree)) return;
  const dot = path.lastIndexOf('.');
  if (dot < 1) return;
  const published = declaredNamespaceValue(
    path.slice(0, dot),
    path.slice(dot + 1),
    scope,
    scopes,
    position,
  );
  if (published === undefined) return;
  const owner = published?.size === 1 ? published.values().next().value?.def : undefined;
  return owner && isClassLike(owner.type) ? owner : null;
}

/** Resolve a path through the exports of lexically selected namespace declarations. */
export function publishedNamespaceMember(
  bindings: readonly BindingRef[],
  members: readonly string[],
  scopes: ScopeResolutionIndexes,
  purpose: LookupPurpose,
  imports?: readonly ImportEdge[],
) {
  const candidates =
    imports?.length === 1 &&
    imports[0]?.kind === 'namespace' &&
    !bindings.some((binding) => binding.origin === 'local')
      ? importedNamespaceValue(imports[0], members, scopes, purpose)
      : namespaceCandidates(bindings, members, scopes, purpose);
  if (!candidates) return candidates;
  if (candidates.size === 1) return candidates.values().next().value;
  if (purpose !== 'type') return null;
  return namespaceRoots.get(scopes.scopeTree)?.selectType?.(candidates.values()) ?? null;
}

export interface NamespaceMember {
  scope: ScopeId;
  local: string;
  def: SymbolDefinition;
}

/** A declaration can claim a name even when it exports no member for this lookup purpose. */
function collectNamespaceMembers(
  bodies: readonly ScopeId[],
  name: string,
  scopes: ScopeResolutionIndexes,
  purpose: LookupPurpose,
  candidates: Map<string, NamespaceMember>,
): boolean {
  let known = false;
  for (const body of bodies) {
    const published = publicBindings(body, scopes).get(name);
    if (
      published ||
      scopes.scopeTree
        .getScope(body)
        ?.bindings.get(name)
        ?.some(({ def }) => def.namedExports !== undefined)
    )
      known = true;
    for (const { local, ref } of published ?? []) {
      if (purpose === 'value' && ref.via?.typeOnly) continue;
      candidates.set(ref.def.nodeId, { scope: body, local, def: ref.def });
    }
  }
  return known;
}

function namespaceMemberCandidates(
  owners: readonly BindingRef[],
  name: string,
  scopes: ScopeResolutionIndexes,
  purpose: LookupPurpose,
) {
  let known = false;
  const candidates = new Map<string, NamespaceMember>();
  const seen = owners.length > 1 ? new Set<readonly ScopeId[]>() : undefined;
  for (const { def } of owners) {
    const bodies = bodyScopes(def, scopes);
    if (seen?.has(bodies)) continue;
    seen?.add(bodies);
    if (collectNamespaceMembers(bodies, name, scopes, purpose, candidates)) known = true;
  }
  if (!candidates.size) return known ? null : undefined;
  if (purpose !== 'value' || candidates.size === 1) return candidates;

  // Provider-registered augmentations share a value with their owner. Keep
  // its overloads for dispatch and leave unrelated publications ambiguous.
  const owner = namespaceFamilyOwner(candidates.values(), scopes);
  if (!owner || owner.type === 'Namespace') return candidates;
  for (const [id, { def }] of candidates) {
    if (def.type === 'Namespace') candidates.delete(id);
  }
  return candidates;
}

function namespaceCandidates(
  bindings: readonly BindingRef[],
  members: readonly string[],
  scopes: ScopeResolutionIndexes,
  purpose: LookupPurpose,
) {
  let owners = bindings;
  for (const [index, name] of members.entries()) {
    const candidates = namespaceMemberCandidates(owners, name, scopes, purpose);
    if (!candidates || index === members.length - 1) return candidates;
    owners = [...candidates.values()].map(({ def }) => ({ def, origin: 'local' }));
  }
  return undefined;
}

function mergeNamespaceBodyExports(
  exports: Map<string, Map<string, BindingRef>>,
  publications: ReadonlyMap<string, readonly Publication[]>,
) {
  for (const [name, members] of publications) {
    let published = exports.get(name);
    if (!published) {
      published = new Map();
      exports.set(name, published);
    }
    for (const { ref } of members) {
      const previous = published.get(ref.def.nodeId);
      if (!previous || (previous.via?.typeOnly && !ref.via?.typeOnly))
        published.set(ref.def.nodeId, ref);
    }
  }
}

/** Collect the visible exports when several namespace declarations form one scope. */
export function namespaceExportsForBindings(
  owners: readonly BindingRef[],
  scopes: ScopeResolutionIndexes,
): Map<string, BindingRef[]> {
  const exports = new Map<string, Map<string, BindingRef>>();
  for (const { def } of owners) {
    if (def.type !== 'Namespace') continue;
    for (const id of bodyScopes(def, scopes)) {
      mergeNamespaceBodyExports(exports, publicBindings(id, scopes));
    }
  }
  return new Map([...exports].map(([name, refs]) => [name, [...refs.values()]]));
}
