export type JvmFunctionVisibility = 'public' | 'internal';

// Conventional Kotlin Multiplatform source sets share declarations up this
// hierarchy. A platform-specific declaration does not enter a sibling compilation.
const platformChildren: Record<string, readonly string[]> = {
  common: ['wasmWasi', 'web', 'native'],
  web: ['js', 'wasmJs'],
  native: ['apple', 'androidNative', 'linux', 'mingw'],
  apple: ['ios', 'macos', 'tvos', 'watchos'],
  androidNative: [
    'androidNativeArm32',
    'androidNativeArm64',
    'androidNativeX86',
    'androidNativeX64',
  ],
  ios: ['iosArm64', 'iosX64', 'iosSimulatorArm64'],
  macos: ['macosArm64', 'macosX64'],
  tvos: ['tvosArm64', 'tvosX64', 'tvosSimulatorArm64'],
  watchos: [
    'watchosArm32',
    'watchosArm64',
    'watchosDeviceArm64',
    'watchosX64',
    'watchosSimulatorArm64',
  ],
  linux: ['linuxArm64', 'linuxX64'],
  mingw: ['mingwX64'],
};
const sourceSetParents = new Map<string, readonly string[]>([
  ['main', []],
  ['test', ['main']],
  ['commonMain', []],
  ['commonTest', ['commonMain']],
  ['jvmMain', ['commonMain']],
  ['jvmTest', ['jvmMain', 'commonTest']],
  ['androidMain', ['commonMain', 'main']],
  ['androidTest', ['main', 'androidMain', 'commonTest']],
  ['androidDebug', ['androidMain']],
  ['androidRelease', ['androidMain']],
  ['androidUnitTest', ['androidMain', 'commonTest']],
  ['androidHostTest', ['androidMain', 'commonTest']],
  ['androidInstrumentedTest', ['androidMain']],
  ['androidDeviceTest', ['androidMain']],
  ['androidAndroidTest', ['androidMain', 'commonTest']],
]);
for (const [parent, children] of Object.entries(platformChildren)) {
  for (const child of children) {
    sourceSetParents.set(child + 'Main', [parent + 'Main']);
    sourceSetParents.set(child + 'Test', [child + 'Main', parent + 'Test']);
  }
}

// Compute each default compilation's closure once. Custom Gradle source-set
// dependencies have no reliable meaning from the directory name alone.
const visibleSourceSets = new Map(
  Array.from(sourceSetParents, ([name, parents]) => {
    const visible = new Set([name, ...parents]);
    for (const sourceSet of visible) {
      for (const parent of sourceSetParents.get(sourceSet) ?? []) visible.add(parent);
    }
    return [name, visible] as const;
  }),
);

function isPlatformVisible(fromSet: string | undefined, candidateSet: string): boolean {
  if (!fromSet || !sourceSetParents.has(candidateSet)) return true;
  return visibleSourceSets.get(fromSet)?.has(candidateSet) ?? true;
}

function sourceLayout(file: string) {
  const normalized = file.replaceAll('\\', '/');
  const layout = /(?:^|\/)src\/([^/]+)\/(?:java|kotlin)(?:\/|$)/.exec(normalized);
  if (layout) return { sourceSet: layout[1], moduleDirectory: normalized.slice(0, layout.index) };
  const src = normalized.lastIndexOf('/src/');
  if (src >= 0 || normalized.startsWith('src/'))
    return { moduleDirectory: src < 0 ? '' : normalized.slice(0, src) };
  // A file at the project root has no directory suggesting a separate
  // module. Distinct top-level folders can still be separate projects.
  const top = normalized.indexOf('/');
  return { custom: true, moduleDirectory: top < 0 ? '' : normalized.slice(0, top) };
}

/** A nested build or a literal Gradle include marks a separate project even
 * when both source layouts are custom. Only Kotlin settings supply include
 * facts that distinguish ordinary folders from included projects. */
function projectRoots(
  paths: Iterable<string>,
  includedProjects?: ReadonlyMap<string, readonly (string | null)[]>,
) {
  const roots = new Set<string>();
  const completeSettings = new Map<string, boolean>();
  for (const file of paths) {
    const path = file.replaceAll('\\', '/');
    const match = /(?:^|\/)(?:(?:build|settings)\.gradle(?:\.kts)?|pom\.xml)$/.exec(path);
    if (!match) continue;
    const root = path.slice(0, match.index);
    roots.add(root);
    const children = includedProjects?.get(file) ?? [];
    if (path.endsWith('settings.gradle.kts')) {
      completeSettings.set(root, !children.includes(null));
    }
    for (const child of children) {
      if (child) roots.add(root ? root + '/' + child : child);
    }
  }
  return { roots, completeSettings };
}

export function jvmWorkspaceVisibility(
  paths: Iterable<string>,
  includedProjects?: ReadonlyMap<string, readonly (string | null)[]>,
): typeof isJvmSourceVisible {
  const { roots, completeSettings } = projectRoots(paths, includedProjects);
  if (!roots.size) return isJvmSourceVisible;

  const projects = new Map<string, string>();
  const project = (file: string) => {
    const cached = projects.get(file);
    if (cached !== undefined) return cached;
    let path = file.replaceAll('\\', '/');
    while (path.includes('/')) {
      path = path.slice(0, path.lastIndexOf('/'));
      if (roots.has(path)) break;
    }
    const root = roots.has(path) ? path : '';
    projects.set(file, root);
    return root;
  };
  return (from, candidate, visibility) => {
    if (visibility === 'internal') {
      const root = project(from);
      if (root !== project(candidate)) return false;
      const caller = sourceLayout(from);
      const target = sourceLayout(candidate);
      const complete = completeSettings.get(root);
      // A bare src/ segment suggests a module but proves no source set.
      // Computed includes can split even folders below the same src/.
      if (complete === false && (!caller.sourceSet || !target.sourceSet))
        return directory(from) === directory(candidate);
      if (roots.has(root) && caller.custom && target.custom) {
        if (complete) return true;
        // Groovy settings can include projects without a nested build file.
        // Apply the directory heuristic relative to the nearest build.
        const offset = root ? root.length + 1 : 0;
        return isJvmSourceVisible(from.slice(offset), candidate.slice(offset), visibility);
      }
    }
    return isJvmSourceVisible(from, candidate, visibility);
  };
}

function directory(file: string): string {
  const normalized = file.replaceAll('\\', '/');
  return normalized.slice(0, normalized.lastIndexOf('/') + 1);
}

/** Use conventional JVM/Kotlin source roots to rule out inaccessible candidates.
 * For paths with no source root, infer the project from top-level directories. */
export function isJvmSourceVisible(
  fromFile: string,
  candidateFile: string,
  visibility?: JvmFunctionVisibility,
): boolean {
  const from = sourceLayout(fromFile);
  const candidate = sourceLayout(candidateFile);
  // Two-argument JVM callers only restrict the conventional production root.
  if (visibility === undefined) {
    return from.sourceSet !== 'main' || !candidate.sourceSet || candidate.sourceSet === 'main';
  }
  if (visibility === 'internal' && from.moduleDirectory !== candidate.moduleDirectory) {
    const sharedRoot =
      from.custom && candidate.custom && (!from.moduleDirectory || !candidate.moduleDirectory);
    if (!sharedRoot) return false;
  }
  if (!candidate.sourceSet) return true;
  if (from.sourceSet === 'main' || from.sourceSet === 'commonMain') {
    return from.sourceSet === candidate.sourceSet;
  }
  // A platform production source set may depend on shared production sets.
  // Its tests can depend on it, never the other way around.
  if (from.sourceSet?.endsWith('Main') && /(?:^test|Test)(?:$|[A-Z])/.test(candidate.sourceSet))
    return false;
  return isPlatformVisible(from.sourceSet, candidate.sourceSet);
}
