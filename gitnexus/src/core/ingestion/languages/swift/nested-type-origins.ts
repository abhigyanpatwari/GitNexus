import type { ParsedFile, Scope, ScopeId, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { swiftPackageDirectory, swiftPackageRoots } from './declared-access.js';
import { swiftModuleKeysOf } from './target-grouping.js';
import { canonicalName } from './identifiers.js';
import { swiftUnavailableLines } from './conditional-directive-preprocess.js';
import type { SwiftCaptureSideChannel } from './name-facts.js';
import {
  type TypePlacement,
  swiftFullTypeName,
  swiftVisibleModuleKeys,
} from './extension-owner-visibility.js';
import { swiftExtensionOwnerReader } from './target-siblings.js';
import { contains, swiftQualifiedArrayOrigin } from './array-identity.js';

interface NestedOrigin {
  name: string;
  scope: ScopeId;
  root: string;
  file: string;
  fileLocal: boolean;
  privateMember: boolean;
  exported: boolean;
  packageDirectory?: string;
  modules: ReadonlySet<string>;
}

const origins = new WeakMap<ScopeResolutionIndexes, ReadonlyMap<string, readonly NestedOrigin[]>>();
const configurations = new WeakMap<
  ScopeResolutionIndexes,
  {
    config: unknown;
    packages: ReadonlySet<string>;
    files: ReadonlyMap<string, ParsedFile>;
    extensions: ReadonlyMap<ScopeId, string>;
    visibleKeysOf: ReturnType<typeof swiftVisibleModuleKeys>;
  }
>();

function openingType(scope: Scope): SymbolDefinition | undefined {
  return scope.ownedDefs.find(
    (d) =>
      isClassLike(d.type) &&
      d.declarationRange?.startLine === scope.range.startLine &&
      d.declarationRange.startCol === scope.range.startCol,
  );
}

function packageVisible(access: string | undefined): boolean {
  return access === 'package' || publiclyVisible(access);
}

function publiclyVisible(access: string | undefined): boolean {
  return access === 'public' || access === 'open';
}

function collectNestedOrigins(
  file: ParsedFile,
  source: string,
  placement: (def: SymbolDefinition) => TypePlacement,
  indexes: ScopeResolutionIndexes,
  table: Map<string, NestedOrigin[]>,
  visibility: {
    config: unknown;
    packages: ReadonlySet<string>;
    access: ReadonlyMap<string, string>;
    extensions: Map<ScopeId, string>;
  },
): void {
  const { config, packages, access, extensions } = visibility;
  const extensionOwner = swiftExtensionOwnerReader(source);
  const scopeAccess = (scope: Scope) =>
    access.get(`${file.filePath}:${scope.range.startLine}:${scope.range.startCol}`);
  const conditional = swiftUnavailableLines(source);
  const modules = new Set(swiftModuleKeysOf(file.filePath, config));
  const packageDirectory = swiftPackageDirectory(file.filePath, packages, config);
  const ancestorsAllow = (scope: Scope, root: SymbolDefinition, allows: typeof packageVisible) =>
    indexes.scopeTree.getAncestors(scope.id).every((id) => {
      const ancestor = indexes.scopeTree.getScope(id);
      if (!ancestor || ancestor.kind === 'Module') return true;
      if (ancestor.kind !== 'Class') return false;
      const visibility = scopeAccess(ancestor);
      if (visibility) return allows(visibility);
      // An extension has no nominal access of its own. Its top-level owner bounds visibility.
      const range = root.declarationRange;
      return (
        !!range &&
        !!root.qualifiedName &&
        extensionOwner(ancestor) === root.qualifiedName &&
        !conditional.has(ancestor.range.startLine) &&
        allows(access.get(`${root.filePath}:${range.startLine}:${range.startCol}`))
      );
    });
  function recordNestedType(scope: Scope, def: SymbolDefinition, parent: ScopeId): void {
    const full = swiftFullTypeName(def, placement(def));
    if (!full?.includes('.')) return;
    const visibility = scopeAccess(scope);
    if (!visibility) return;
    const parts = full.split('.');
    // Only a direct child shares access with extensions of the outer type.
    if (visibility === 'private' && parts.length !== 2) return;
    const root = findClassBindingInScope(parent, parts[0], indexes, undefined, {
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
    if (!root) return;
    const list = table.get(full) ?? [];
    list.push({
      name: full.slice(full.lastIndexOf('.') + 1),
      scope: parent,
      root: root.nodeId,
      file: file.filePath,
      fileLocal: visibility === 'fileprivate',
      privateMember: visibility === 'private',
      exported: publiclyVisible(visibility) && ancestorsAllow(scope, root, publiclyVisible),
      ...(packageVisible(visibility) &&
      packageDirectory &&
      ancestorsAllow(scope, root, packageVisible)
        ? { packageDirectory }
        : {}),
      modules,
    });
    table.set(full, list);
  }
  for (const scope of file.scopes) {
    if (scope.kind !== 'Class' || !scope.parent || conditional.has(scope.range.startLine)) continue;
    const def = openingType(scope);
    if (def) recordNestedType(scope, def, scope.parent);
    else if (scope.parent === file.moduleScope) {
      const owner = extensionOwner(scope);
      if (owner && !owner.includes('.')) extensions.set(scope.id, owner);
    }
  }
}

export function prepareSwiftNestedTypeOrigins(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  contents: ReadonlyMap<string, string>,
  placement: (def: SymbolDefinition) => TypePlacement,
  config: unknown,
): void {
  const table = new Map<string, NestedOrigin[]>();
  const extensions = new Map<ScopeId, string>();
  const packages = swiftPackageRoots(contents.keys());
  const access = new Map<string, string>();
  for (const file of files) {
    const facts = file.captureSideChannel as SwiftCaptureSideChannel | undefined;
    for (const [line, col, visibility] of facts?.indexTypeAccess ?? [])
      access.set(`${file.filePath}:${line}:${col}`, visibility);
  }
  for (const file of files)
    collectNestedOrigins(file, contents.get(file.filePath) ?? '', placement, indexes, table, {
      config,
      packages,
      access,
      extensions,
    });
  if (table.size) {
    origins.set(indexes, table);
    configurations.set(indexes, {
      config,
      packages,
      extensions,
      files: new Map(files.map((file) => [file.filePath, file])),
      visibleKeysOf: swiftVisibleModuleKeys(files, config),
    });
  }
}

function nestedNameClaim(
  caller: ParsedFile,
  name: string,
  position: TypeRef['lookupPosition'],
): boolean {
  const facts = caller.captureSideChannel as SwiftCaptureSideChannel | undefined;
  return !!(
    facts?.indexTypeParameters?.some(
      ([range, names]) => names.includes(name) && (!position || contains(range, position)),
    ) || facts?.indexAliases?.some((alias) => alias.name === name)
  );
}

export function swiftQualifiedTypeOrigin(
  ref: TypeRef,
  indexes?: ScopeResolutionIndexes,
): ReturnType<typeof swiftQualifiedArrayOrigin> {
  const array = swiftQualifiedArrayOrigin(ref, indexes);
  if (array || !indexes) return array;
  const written = ref.declaredSpelling?.split('.').map(canonicalName).join('.');
  if (!written) return undefined;
  const scope = ref.declaredAtScope;
  const declarationScope = indexes.scopeTree.getScope(scope);
  const from = declarationScope?.filePath;
  if (!from) return undefined;
  const context = configurations.get(indexes);
  if (!context) return undefined;
  const caller = context.files.get(from);
  const extension = declarationScope.parent && context.extensions.get(declarationScope.parent);
  const position = ref.lookupPosition ?? declarationScope.range;
  const simple = !written.includes('.');
  if (simple && (!extension || !caller || nestedNameClaim(caller, written, position))) return;
  const name = simple ? extension + '.' + written : written;
  const candidates = origins.get(indexes)?.get(name);
  if (!candidates) return;
  const modules = swiftModuleKeysOf(from, context.config);
  const packageDirectory = swiftPackageDirectory(from, context.packages, context.config);
  const rootName = name.split('.')[0];
  const options = { purpose: 'type' as const, position: ref.lookupPosition };
  let root = findClassBindingInScope(scope, rootName, indexes, undefined, {
    ...options,
    uniqueQualifiedNameFallback: false,
  });
  const visibleKeys = caller && context.visibleKeysOf?.(caller, modules, rootName);
  const importedRoot = (key: string) => !modules.includes(key) && visibleKeys?.has(key) === true;
  const accessible = candidates.filter((c) =>
    c.privateMember
      ? c.file === from && extension === rootName
      : c.file === from ||
        (!c.fileLocal && modules.some((key) => c.modules.has(key))) ||
        (caller &&
          (c.exported ||
            (packageDirectory !== undefined && c.packageDirectory === packageDirectory)) &&
          [...c.modules].some(importedRoot)),
  );
  if (!root && caller && accessible.length) {
    if (nestedNameClaim(caller, rootName, position)) return undefined;
    // An import can expose a top-level owner without adding a lexical binding.
    // Require a unique root exposed by a direct import or re-export.
    root = findClassBindingInScope(scope, rootName, indexes, undefined, {
      ...options,
      uniqueQualifiedNameFallback: true,
      classCandidateFilter: (def) => {
        if (def.qualifiedName !== rootName || def.ownerId) return false;
        const keys = swiftModuleKeysOf(def.filePath, context.config);
        return keys.length === 1 && importedRoot(keys[0]);
      },
    });
  }
  const visible = accessible.filter((c) => c.root === root?.nodeId);
  if (visible.length !== 1) return undefined;
  return { spelling: visible[0].name, scope: visible[0].scope };
}
