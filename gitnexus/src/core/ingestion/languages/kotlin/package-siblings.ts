import { createJvmPackageSiblingVisibility } from '../jvm/package-siblings.js';
import { isJvmSourceVisible } from '../jvm/source-visibility.js';
import { kotlinPackageFunctionVisibility } from './capture-side-channel.js';
import { getKotlinPackageFact } from './package-facts.js';
import type { BindingRef, ScopeId } from 'gitnexus-shared';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';

function moduleDirectory(file: string): string {
  const normalized = file.replaceAll('\\', '/');
  // Prefer the source set boundary even if a package below it is named
  // src. For custom layouts keep the innermost src directory as the root.
  const sourceSet = normalized.search(/(?:^|\/)src\/[^/]+\/(?:kotlin|java)\//);
  const root = sourceSet < 0 ? normalized.lastIndexOf('/src/') : sourceSet;
  if (root >= 0) return normalized.slice(0, root);
  // Without a source set or build model, keep sibling directories under
  // one project together without exporting internals to another project.
  const top = normalized.indexOf('/');
  return top < 0 || normalized.startsWith('src/') ? '' : normalized.slice(0, top);
}

const kotlinPackageSiblingVisibility = createJvmPackageSiblingVisibility({
  languageLabel: 'kotlin',
  getPackageFact: getKotlinPackageFact,
  isPackageFunctionVisible: (caller, def) => {
    const visibility = kotlinPackageFunctionVisibility(def);
    return (
      isJvmSourceVisible(caller, def.filePath) &&
      (visibility === 'public' ||
        (visibility === 'internal' && moduleDirectory(caller) === moduleDirectory(def.filePath)))
    );
  },
});

export const populateKotlinPackageSiblings: typeof kotlinPackageSiblingVisibility.populateNamespaceSiblings =
  (...args) => {
    kotlinPackageSiblingVisibility.populateNamespaceSiblings(...args);
    const [parsedFiles, indexes] = args;
    const qualified = new Map<string, BindingRef[]>(
      [...(indexes.workspaceFqnBindings ?? [])].map(([name, refs]) => [name, [...refs]]),
    );
    const augmented = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
    for (const parsed of parsedFiles) {
      const fact = getKotlinPackageFact(parsed.filePath);
      if (fact?.status !== 'known' || fact.packageName.length === 0) continue;
      const moduleScope = parsed.scopes.find((scope) => scope.kind === 'Module');
      if (moduleScope === undefined) continue;
      for (const refs of moduleScope.bindings.values()) {
        for (const binding of refs) {
          const def = binding.def;
          if (
            binding.origin !== 'local' ||
            def.filePath !== parsed.filePath ||
            !isClassLike(def.type) ||
            def.qualifiedName === undefined
          )
            continue;
          const name = `${fact.packageName}.${def.qualifiedName}`;
          const ref: BindingRef = { def, origin: 'namespace' };
          const candidates = qualified.get(name) ?? [];
          candidates.push(ref);
          qualified.set(name, candidates);
          let own = augmented.get(moduleScope.id);
          if (own === undefined) {
            own = new Map();
            augmented.set(moduleScope.id, own);
          }
          const local = own.get(name) ?? [];
          local.push(ref);
          own.set(name, local);
        }
      }
    }
    // A global qualified spelling must establish one declared type. Keep
    // declaration-local augmentations, which can still prove their own owner.
    for (const [name, refs] of qualified) {
      const owners = new Set(
        refs.filter((ref) => isClassLike(ref.def.type)).map((ref) => ref.def.nodeId),
      );
      if (owners.size > 1) qualified.delete(name);
    }
    Object.assign(indexes, { workspaceFqnBindings: qualified });
  };

export const isKotlinPackageSiblingVisibilityIncomplete =
  kotlinPackageSiblingVisibility.isVisibilityIncomplete;

export const resolveKotlinSamePackageBase =
  kotlinPackageSiblingVisibility.resolveImplicitInheritanceBase;
