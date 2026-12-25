import { makeScopeId, type ScopeId, type SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { declarationPosition, getKotlinPackageFact } from './package-facts.js';
import { kotlinWildcardCanSupply } from './standard-types.js';

export type ConstructorArity = {
  readonly min: number;
  readonly invokeAt?: string;
  readonly parameterTypes?: readonly string[];
  readonly names?: readonly string[];
  readonly requiredNames?: readonly string[];
  readonly sam?: true;
  readonly isPrivate?: true;
  readonly max?: number;
  readonly variadic?: { readonly index: number; readonly name: string };
};
export type KotlinClassifierEntry = readonly [
  position: string,
  arities: readonly ConstructorArity[],
  /** true for a root, names for nominal bases, absent for unknown/function types. */
  nominalBases?: true | readonly string[],
];
const classifiers = new Map<string, ReadonlyMap<string, KotlinClassifierEntry>>();

export function setKotlinClassifierEntries(
  file: string,
  entries: readonly KotlinClassifierEntry[],
): void {
  if (entries.length) classifiers.set(file, new Map(entries.map((entry) => [entry[0], entry])));
  else classifiers.delete(file);
}

export function getKotlinClassifierEntries(file: string): KotlinClassifierEntry[] {
  return [...(classifiers.get(file)?.values() ?? [])];
}

export function clearKotlinClassifierEntries(): void {
  classifiers.clear();
}

export function classifierEntry(def: SymbolDefinition) {
  return def.nameRange && classifiers.get(def.filePath)?.get(declarationPosition(def.nameRange));
}

// A supertype the index cannot resolve can add any relation. Prove every
// path from the declaration, and answer false if even one base is unknown.
export function onlyNominalBases(root: SymbolDefinition, scopes: ScopeResolutionIndexes): boolean {
  const pending = [root];
  const seen = new Set<string>();
  for (const def of pending) {
    if (seen.has(def.nodeId)) continue;
    seen.add(def.nodeId);
    const bases = classifierEntry(def)?.[2];
    if (!bases || !def.declarationRange) return false;
    if (bases === true) continue;
    const scope = makeScopeId({
      filePath: def.filePath,
      range: def.declarationRange,
      kind: 'Class',
    });
    for (const name of bases) {
      const parent = findClassBindingInScope(scope, name, scopes, undefined, {
        purpose: 'type',
        uniqueQualifiedNameFallback: false,
      });
      if (!parent) return false;
      pending.push(parent);
    }
  }
  return true;
}

/** Several source sets can declare one class, as `expect` and `actual` do. */
export function isSameKotlinClass(a: SymbolDefinition, b: SymbolDefinition): boolean {
  if (a.nodeId === b.nodeId) return true;
  if (!a.qualifiedName || a.qualifiedName !== b.qualifiedName) return false;
  const [first, second] = [getKotlinPackageFact(a.filePath), getKotlinPackageFact(b.filePath)];
  return (
    first?.status === 'known' &&
    second?.status === 'known' &&
    first.packageName === second.packageName
  );
}

// A wildcard can import the element class without introducing a lexical
// binding. Only a single visible declaration can supply its identity.
export function kotlinStarImportedClass(
  name: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
) {
  if (!kotlinWildcardCanSupply(name)) return;
  const file = scopes.scopeTree.getScope(scope)?.filePath;
  const moduleId = file && scopes.moduleScopes.get(file);
  if (!moduleId) return;
  let match: SymbolDefinition | undefined;
  for (const edge of scopes.imports.edgesAt(moduleId) ?? []) {
    if (edge.kind !== 'wildcard-expanded' || !edge.targetFile) continue;
    const pkg = getKotlinPackageFact(edge.targetFile);
    if (pkg?.status !== 'known') continue;
    const refs = scopes.workspaceFqnBindings?.get(pkg.packageName + '.' + name);
    const def = refs?.find((ref) => ref.def.filePath === edge.targetFile)?.def;
    if (!def || def.isExported === false || !isClassLike(def.type)) continue;
    if (match && match.nodeId !== def.nodeId) return;
    match = def;
  }
  return match;
}
