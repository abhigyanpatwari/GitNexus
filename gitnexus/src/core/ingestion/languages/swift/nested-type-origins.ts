import type { ParsedFile, Scope, ScopeId, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { swiftModuleKeysOf } from './target-grouping.js';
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
  modules: ReadonlySet<string>;
}

const origins = new WeakMap<ScopeResolutionIndexes, ReadonlyMap<string, readonly NestedOrigin[]>>();
const configurations = new WeakMap<ScopeResolutionIndexes, unknown>();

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
  for (const file of files)
    collectNestedOrigins(
      file,
      contents.get(file.filePath) ?? '',
      placement,
      indexes,
      table,
      config,
    );
  if (table.size) {
    origins.set(indexes, table);
    configurations.set(indexes, config);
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
  const root = findClassBindingInScope(scope, name.split('.')[0], indexes, undefined, {
    purpose: 'type',
    position: ref.lookupPosition,
    uniqueQualifiedNameFallback: false,
  });
  const from = indexes.scopeTree.getScope(scope)?.filePath;
  if (!from) return undefined;
  const modules = swiftModuleKeysOf(from, configurations.get(indexes));
  const visible = candidates.filter(
    (c) =>
      c.root === root?.nodeId &&
      (c.file === from || (!c.fileLocal && modules.some((key) => c.modules.has(key)))),
  );
  if (visible.length !== 1) return undefined;
  return { spelling: visible[0].name, scope: visible[0].scope };
}
