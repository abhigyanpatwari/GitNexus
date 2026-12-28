import { loadPhpComposerConfig } from './import-target.js';

/** Composer manifests whose PSR-4 maps `import-target.ts` loads. */
export function isPhpResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return name === 'composer.json';
}

/** The resolver also reads package-local, ignored and oversized manifests. */
export function readPhpResolutionInputs(repoPath: string, loaded?: unknown) {
  const config =
    loaded === undefined
      ? loadPhpComposerConfig(repoPath)
      : (loaded as ReturnType<typeof loadPhpComposerConfig>);
  return { configFiles: [], settings: config ? composerSettings(config) : [] };
}

function* composerSettings(config: NonNullable<ReturnType<typeof loadPhpComposerConfig>>) {
  yield { incomplete: config.hasUnmodeledAutoload };
  for (const [prefix, paths] of config.psr4) yield ['mapping', prefix, paths];
  // An omitted authoritative set defaults to all mapped prefixes.
  for (const prefix of config.authoritativePsr4 ?? config.psr4.keys())
    yield ['authoritative', prefix];
}
