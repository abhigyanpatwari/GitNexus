/**
 * Adapter from `(ParsedImport, WorkspaceIndex)` to Kotlin declared-package
 * resolution. Package facts and module bindings are already present on the
 * parsed workspace, so this performs no source I/O and no path inference.
 */

import type { ParsedFile, ParsedImport, WorkspaceIndex } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { perFileSet } from '../../utils/per-file-set.js';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';
import { getKotlinPackageFact } from './package-facts.js';
import {
  buildKotlinPackageIndex,
  resolveKotlinModule,
  type KotlinPackageIndex,
} from './module-resolution.js';

export interface KotlinResolveContext {
  readonly fromFile: string;
  readonly allFilePaths: ReadonlySet<string>;
  /** Stable parsed-workspace identity supplied by the resolution pass. */
  readonly parsedFiles?: readonly ParsedFile[];
}

const getKotlinPackageIndex = perFileSet(
  (parsedFiles: readonly ParsedFile[]): KotlinPackageIndex =>
    buildKotlinPackageIndex(parsedFiles, getKotlinPackageFact),
);

const kotlinModuleBindings = perFileSet(
  (files: readonly ParsedFile[]) =>
    new Map(
      files.map((file) => [
        file.filePath,
        file.scopes.find((scope) => scope.id === file.moduleScope)?.bindings,
      ]),
    ),
);

/** A named or aliased import brings every visible overload into scope together. */
export const kotlinImportedOverloads: NonNullable<ScopeResolver['namedItems']> = (
  source,
  targetFile,
  _from,
  workspace,
) => {
  if (source.kind !== 'named' && source.kind !== 'alias') return undefined;
  // An import from an object or class may share a name with a top-level function.
  const fact = getKotlinPackageFact(targetFile);
  const qualifier = source.targetRaw.split('.').slice(0, -1).join('.');
  if (fact?.status !== 'known' || fact.packageName !== qualifier) return undefined;
  const refs = kotlinModuleBindings(workspace.parsedFiles)
    .get(targetFile)
    ?.get(source.importedName);
  if (!refs) return undefined;
  // Import the classifier alongside every factory. Selecting only the
  // functions loses construction and the type of an aliased receiver.
  const local = refs.filter(({ origin, def }) => origin === 'local' && def.filePath === targetFile);
  if (!local.some(({ def }) => def.type === 'Function')) return;
  if (local.some(({ def }) => def.type !== 'Function' && !isClassLike(def.type))) return;
  return local.map(({ def }) => def);
};

export function resolveKotlinImportTarget(
  parsedImport: ParsedImport,
  workspaceIndex: WorkspaceIndex,
): string | readonly string[] | null {
  const ctx = narrowContext(workspaceIndex);
  if (ctx === null || parsedImport.kind === 'dynamic-unresolved') return null;
  if (parsedImport.targetRaw === null || parsedImport.targetRaw === '') return null;

  const parsedFiles = ctx.parsedFiles;
  if (parsedFiles === undefined || parsedFiles.length === 0) return null;

  return resolveKotlinModule(parsedImport.targetRaw, getKotlinPackageIndex(parsedFiles));
}

function narrowContext(workspaceIndex: WorkspaceIndex): KotlinResolveContext | null {
  const ctx = workspaceIndex as KotlinResolveContext | undefined;
  if (
    ctx === undefined ||
    typeof (ctx as { fromFile?: unknown }).fromFile !== 'string' ||
    !((ctx as { allFilePaths?: unknown }).allFilePaths instanceof Set)
  ) {
    return null;
  }
  return ctx;
}
