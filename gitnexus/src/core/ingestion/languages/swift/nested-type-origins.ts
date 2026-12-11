import type { ParsedFile, Scope, ScopeId, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { swiftPackageDirectory, swiftPackageRoots } from './declared-access.js';
import { swiftModuleKeysOf, swiftModuleSpecOf } from './target-grouping.js';
import { canonicalName } from './identifiers.js';
import { swiftConditionalLines } from './conditional-directive-preprocess.js';
import type { SwiftCaptureSideChannel } from './name-facts.js';
import { type TypePlacement, swiftFullTypeName } from './extension-owner-visibility.js';
import { swiftQualifiedArrayOrigin } from './array-identity.js';

interface NestedOrigin {
  name: string;
  scope: ScopeId;
  root: string;
  file: string;
  fileLocal: boolean;
  packageDirectory?: string;
  modules: ReadonlySet<string>;
}

const origins = new WeakMap<ScopeResolutionIndexes, ReadonlyMap<string, readonly NestedOrigin[]>>();
const configurations = new WeakMap<
  ScopeResolutionIndexes,
  { config: unknown; packages: ReadonlySet<string>; files: ReadonlyMap<string, ParsedFile> }
>();

function openingType(scope: Scope): SymbolDefinition | undefined {
  return scope.ownedDefs.find(
    (d) =>
      isClassLike(d.type) &&
      d.declarationRange?.startLine === scope.range.startLine &&
      d.declarationRange.startCol === scope.range.startCol,
  );
}

function collectNestedOrigins(
  file: ParsedFile,
  source: string,
  placement: (def: SymbolDefinition) => TypePlacement,
  indexes: ScopeResolutionIndexes,
  table: Map<string, NestedOrigin[]>,
  config: unknown,
  packages: ReadonlySet<string>,
): void {
  const facts = file.captureSideChannel as SwiftCaptureSideChannel | undefined;
  const access = new Map(
    (facts?.indexTypeAccess ?? []).map(([line, column, visibility]) => [
      `${line}:${column}`,
      visibility,
    ]),
  );
  const conditional = swiftConditionalLines(source);
  const modules = new Set(swiftModuleKeysOf(file.filePath, config));
  const packageDirectory = swiftPackageDirectory(file.filePath, packages);
  const visibleFromPackage = (scope: Scope) =>
    indexes.scopeTree.getAncestors(scope.id).every((id) => {
      const ancestor = indexes.scopeTree.getScope(id);
      if (!ancestor || ancestor.kind === 'Module') return true;
      if (ancestor.kind !== 'Class') return false;
      const visibility = access.get(`${ancestor.range.startLine}:${ancestor.range.startCol}`);
      return visibility === 'package' || visibility === 'public' || visibility === 'open';
    });
  for (const scope of file.scopes) {
    if (scope.kind !== 'Class' || !scope.parent || conditional.has(scope.range.startLine)) continue;
    const def = openingType(scope);
    if (!def) continue;
    const full = swiftFullTypeName(def, placement(def));
    if (!full?.includes('.')) continue;
    const visibility = access.get(`${scope.range.startLine}:${scope.range.startCol}`);
    if (!visibility || visibility === 'private') continue;
    const root = findClassBindingInScope(scope.parent, full.split('.')[0], indexes, undefined, {
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
    if (!root) continue;
    const list = table.get(full) ?? [];
    list.push({
      name: full.slice(full.lastIndexOf('.') + 1),
      scope: scope.parent,
      root: root.nodeId,
      file: file.filePath,
      fileLocal: visibility === 'fileprivate',
      ...(visibility === 'package' && packageDirectory && visibleFromPackage(scope)
        ? { packageDirectory }
        : {}),
      modules,
    });
    table.set(full, list);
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
  const packages = swiftPackageRoots(contents.keys());
  for (const file of files)
    collectNestedOrigins(
      file,
      contents.get(file.filePath) ?? '',
      placement,
      indexes,
      table,
      config,
      packages,
    );
  if (table.size) {
    origins.set(indexes, table);
    configurations.set(indexes, {
      config,
      packages,
      files: new Map(files.map((file) => [file.filePath, file])),
    });
  }
}

export function swiftQualifiedTypeOrigin(
  ref: TypeRef,
  indexes?: ScopeResolutionIndexes,
): ReturnType<typeof swiftQualifiedArrayOrigin> {
  const array = swiftQualifiedArrayOrigin(ref, indexes);
  if (array || !indexes) return array;
  const name = ref.declaredSpelling?.split('.').map(canonicalName).join('.');
  if (!name?.includes('.')) return undefined;
  const candidates = origins.get(indexes)?.get(name);
  if (!candidates) return undefined;
  const scope = ref.declaredAtScope;
  const from = indexes.scopeTree.getScope(scope)?.filePath;
  if (!from) return undefined;
  const context = configurations.get(indexes);
  if (!context) return undefined;
  const modules = swiftModuleKeysOf(from, context.config);
  const packageDirectory = swiftPackageDirectory(from, context.packages);
  const rootName = name.split('.')[0];
  const options = { purpose: 'type' as const, position: ref.lookupPosition };
  let root = findClassBindingInScope(scope, rootName, indexes, undefined, {
    ...options,
    uniqueQualifiedNameFallback: false,
  });
  const caller = context.files.get(from);
  if (
    !root &&
    caller &&
    packageDirectory !== undefined &&
    candidates.some((c) => c.packageDirectory === packageDirectory)
  ) {
    const facts = caller.captureSideChannel as SwiftCaptureSideChannel | undefined;
    if (
      facts?.indexTypeParameters?.some(([, names]) => names.includes(rootName)) ||
      facts?.indexAliases?.some((alias) => alias.name === rootName)
    )
      return undefined;
    // A package import can expose a top-level owner without adding a lexical binding.
    // Ask the scope walker for a unique root and require the corresponding written import.
    root = findClassBindingInScope(scope, rootName, indexes, undefined, {
      ...options,
      uniqueQualifiedNameFallback: true,
      classCandidateFilter: (def) => {
        if (def.qualifiedName !== rootName || def.ownerId) return false;
        const keys = swiftModuleKeysOf(def.filePath, context.config);
        if (keys.length !== 1) return false;
        const module = swiftModuleSpecOf(keys[0], context.config)?.name;
        return (
          !!module &&
          caller.parsedImports.some(
            (imp) =>
              imp.targetRaw.split('.')[0] === module &&
              (imp.kind === 'namespace' ||
                ('importedName' in imp &&
                  (imp.importedName === module || imp.importedName === rootName))),
          )
        );
      },
    });
  }
  const visible = candidates.filter(
    (c) =>
      c.root === root?.nodeId &&
      (c.file === from ||
        (!c.fileLocal && modules.some((key) => c.modules.has(key))) ||
        (c.packageDirectory !== undefined && c.packageDirectory === packageDirectory)),
  );
  if (visible.length !== 1) return undefined;
  return { spelling: visible[0].name, scope: visible[0].scope };
}
