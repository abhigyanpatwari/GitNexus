import path from 'node:path';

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
  ['androidMain', ['commonMain']],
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
  const layout = /^(?:(.*)\/)?src\/([^/]+)\/(?:java|kotlin)(?:\/|$)/.exec(normalized);
  return {
    sourceSet: layout?.[2],
    moduleDirectory: layout ? (layout[1] ?? '') : path.posix.dirname(normalized),
  };
}

/** Use conventional JVM/Kotlin source roots to rule out inaccessible candidates.
 * A custom layout supplies no source-set evidence; only neighboring files can
 * establish shared ownership for an internal declaration there. */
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
  if (visibility === 'internal' && from.moduleDirectory !== candidate.moduleDirectory) return false;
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
