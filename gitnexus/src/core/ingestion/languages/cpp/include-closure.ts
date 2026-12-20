import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';

/** Files visible through literal includes, including the source file itself. */
export function createIncludeClosure(targetsOf: (filePath: string) => readonly string[]) {
  const visibleByFile = new Map<string, Set<string>>();
  return (filePath: string): ReadonlySet<string> => {
    const cached = visibleByFile.get(filePath);
    if (cached !== undefined) return cached;
    const visible = new Set<string>();
    const pending = [filePath];
    while (pending.length > 0) {
      const file = pending.pop();
      if (file === undefined || visible.has(file)) continue;
      visible.add(file);
      pending.push(...targetsOf(file));
    }
    visibleByFile.set(filePath, visible);
    return visible;
  };
}

const resolvedIncludes = new WeakMap<
  ScopeResolutionIndexes,
  ReturnType<typeof createIncludeClosure>
>();

/** After import resolution both namespace and using lookup see the same headers. */
export function cppIncludeClosure(indexes: ScopeResolutionIndexes) {
  let visibleFiles = resolvedIncludes.get(indexes);
  if (!visibleFiles) {
    visibleFiles = createIncludeClosure((filePath) => {
      const moduleScope = indexes.moduleScopes.byFilePath.get(filePath);
      if (moduleScope === undefined) return [];
      return (indexes.imports.edgesAt(moduleScope) ?? []).flatMap((edge) =>
        edge.targetFile !== null && edge.linkStatus !== 'unresolved' ? [edge.targetFile] : [],
      );
    });
    resolvedIncludes.set(indexes, visibleFiles);
  }
  return visibleFiles;
}

/** A declaration in a forwarding header is visible only after the
 * corresponding include in the caller. Reuse the resolved closure. */
export function cppHeaderVisibleBefore(
  scopes: ScopeResolutionIndexes,
  file: string,
  line: number,
  header: string,
): boolean {
  const scope = scopes.moduleScopes.byFilePath.get(file);
  if (!scope || file === header) return false;
  const includes = cppIncludeClosure(scopes);
  for (const edge of scopes.imports.edgesAt(scope) ?? []) {
    if (!edge.targetFile || edge.linkStatus === 'unresolved' || !edge.atRange) continue;
    if (edge.atRange.startLine < line && includes(edge.targetFile).has(header)) return true;
  }
  return false;
}
