import type { Scope } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { goPackageDir, inferGoPackageName } from './package-clause.js';

interface PackageFiles {
  all: Set<string>;
  regular: Set<string>;
}

export interface GoDeclarationPackages {
  filesFor(file: string): ReadonlySet<string> | undefined;
  onePackage(files: ReadonlySet<string>): boolean;
}

const byScopeTree = new WeakMap<ScopeResolutionIndexes['scopeTree'], GoDeclarationPackages>();

export function goNamespaceFilesAreUnique(
  indexes: ScopeResolutionIndexes,
  files: ReadonlySet<string>,
) {
  return byScopeTree.get(indexes.scopeTree)?.onePackage(files) === true;
}

/** A Go package shares declarations across files in one directory and clause.
 * Its ordinary files cannot see declarations from the internal test variant. */
export function indexGoDeclarationPackages(
  indexes: ScopeResolutionIndexes,
  modules: ReadonlyMap<string, Scope>,
  contents: ReadonlyMap<string, string>,
): GoDeclarationPackages {
  const cached = byScopeTree.get(indexes.scopeTree);
  if (cached) return cached;
  const groups = new Map<string, PackageFiles>();
  const byFile = new Map<string, PackageFiles>();
  for (const file of modules.keys()) {
    const clause = inferGoPackageName(contents.get(file) ?? '');
    if (!clause) continue;
    const key = `${goPackageDir(file)}\0${clause}`;
    const group = groups.get(key) ?? { all: new Set<string>(), regular: new Set<string>() };
    group.all.add(file);
    if (!file.endsWith('_test.go')) group.regular.add(file);
    groups.set(key, group);
    byFile.set(file, group);
  }
  const packages: GoDeclarationPackages = {
    filesFor(file) {
      const group = byFile.get(file);
      return file.endsWith('_test.go') ? group?.all : group?.regular;
    },
    onePackage(files) {
      const first = files.values().next().value;
      const group = first === undefined ? undefined : byFile.get(first);
      return group !== undefined && Array.from(files).every((file) => byFile.get(file) === group);
    },
  };
  byScopeTree.set(indexes.scopeTree, packages);
  return packages;
}
