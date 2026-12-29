import type { BindingRef, ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { indexExportsByName } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';

import { isGoFunctionLocal } from './function-local.js';
import { goSimpleName, isExportedGoName } from './name-fallback-visibility.js';
import { isGoReceiverMember } from './namespace-member-visibility.js';

function isPackageDeclaration(file: ParsedFile, def: SymbolDefinition): boolean {
  return !isGoReceiverMember(def) && !isGoFunctionLocal(file, def);
}

/** Imports see exported names only. Same-package visibility is handled by package siblings. */
export function goModuleExports(file: ParsedFile): ReadonlyMap<string, SymbolDefinition> {
  return indexExportsByName(
    file.localDefs.filter(
      (def) => isExportedGoName(goSimpleName(def)) && isPackageDeclaration(file, def),
    ),
  );
}

/** Finalization can publish multiple wildcard edges to the same file. */
function dotImportTargets(scope: ScopeId, indexes: ScopeResolutionIndexes): Set<string> {
  const targets = new Set<string>();
  for (const edge of indexes.imports.edgesAt(scope) ?? []) {
    if (edge.kind !== 'wildcard-expanded' && edge.kind !== 'dynamic-resolved') continue;
    if (edge.targetFile !== null) targets.add(edge.targetFile);
  }
  return targets;
}

function addDotImport(
  target: ParsedFile,
  importer: ScopeId,
  indexes: ScopeResolutionIndexes,
  additions: Map<string, BindingRef[]>,
): void {
  const bindings = indexes.bindings.get(target.moduleScope);
  if (!bindings) return;
  const existing = indexes.bindings.get(importer);
  for (const [name, refs] of bindings) {
    if (!isExportedGoName(name) || existing?.has(name)) continue;
    const entries = additions.get(name) ?? [];
    for (const ref of refs) {
      // A method and a package function can share a name and binding bucket.
      if (ref.origin !== 'local' || !isPackageDeclaration(target, ref.def)) continue;
      if (entries.some((entry) => entry.def.nodeId === ref.def.nodeId)) continue;
      entries.push({ def: ref.def, origin: 'wildcard' });
    }
    if (entries.length) additions.set(name, entries);
  }
}

/** Publish Go dot imports (`import . "pkg"`) alongside package sibling bindings. */
export function expandGoDotImports(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const augmentations = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  const fileByPath = new Map(parsedFiles.map((file) => [file.filePath, file]));
  for (const { moduleScope } of parsedFiles) {
    const targets = dotImportTargets(moduleScope, indexes);
    if (!targets.size) continue;
    const additions = augmentations.get(moduleScope) ?? new Map<string, BindingRef[]>();
    for (const path of targets) {
      const target = fileByPath.get(path);
      if (target) addDotImport(target, moduleScope, indexes, additions);
    }
    if (additions.size) augmentations.set(moduleScope, additions);
  }
}

export function expandGoWildcardNames(
  targetModuleScope: ScopeId,
  parsedFiles: readonly ParsedFile[],
): readonly string[] {
  const target = parsedFiles.find((parsed) => parsed.moduleScope === targetModuleScope);
  return target ? [...goModuleExports(target).keys()] : [];
}
