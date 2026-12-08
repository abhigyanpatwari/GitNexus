import { getProviderForFile, providers } from '../ingestion/languages/index.js';
import type { LanguageProvider } from '../ingestion/language-provider.js';

const configReaders: readonly { id: string; reads: (filePath: string) => boolean }[] =
  Object.values(providers).flatMap((provider: LanguageProvider) =>
    provider.isResolutionConfigFile
      ? [{ id: provider.id, reads: provider.isResolutionConfigFile }]
      : [],
  );

/** Providers whose import resolution reads this path as build configuration. */
function providersReadingConfig(filePath: string): string[] {
  return configReaders.filter((reader) => reader.reads(filePath)).map((reader) => reader.id);
}

/** Files a provider's resolution configuration was built from, by provider id. */
export type ResolutionConfigReads = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Ask each provider which files its resolver followed to build its configuration
 * when the name alone cannot say (a base reached through `extends`). Only a
 * changed file that no provider owns and no name explains can be one of them, so
 * the repository is read only then, and once per distinct reader.
 */
export async function collectResolutionConfigReads(
  repoPath: string,
  changedFiles: readonly string[],
): Promise<ResolutionConfigReads> {
  const unexplained = changedFiles.some(
    (filePath) => !getProviderForFile(filePath) && providersReadingConfig(filePath).length === 0,
  );
  if (!unexplained) return new Map();
  const shared = new Map<unknown, Promise<ReadonlySet<string>>>();
  const pending: (readonly [string, Promise<ReadonlySet<string>>])[] = [];
  for (const provider of Object.values(providers) as LanguageProvider[]) {
    const read = provider.readResolutionConfigFiles;
    if (!read) continue;
    let files = shared.get(read);
    if (!files) {
      files = read(repoPath).then((paths) => new Set(paths));
      shared.set(read, files);
    }
    pending.push([provider.id, files]);
  }
  return new Map(await Promise.all(pending.map(async ([id, files]) => [id, await files] as const)));
}

/**
 * Collect current files whose resolution may change with a sibling or with a
 * build configuration file they resolve through. Provider keys are
 * language-local, and changed paths may include deleted files. Two linear
 * passes avoid rescanning the repository for every changed file.
 */
export function collectResolutionGroupFiles(
  changedFiles: readonly string[],
  currentFiles: readonly string[],
  configReads: ResolutionConfigReads = new Map(),
): Set<string> {
  const changedGroups = new Set<string>();
  // A changed config file can re-target any import of the providers reading
  // it, so all of their files are candidates (row digests bound the rewrite).
  const configChanged = new Set<string>();
  for (const filePath of changedFiles) {
    for (const id of providersReadingConfig(filePath)) configChanged.add(id);
    const posix = filePath.replaceAll('\\', '/');
    for (const [id, files] of configReads) if (files.has(posix)) configChanged.add(id);
    const provider = getProviderForFile(filePath);
    if (!provider?.incrementalResolutionGroup) continue;
    const group = provider.incrementalResolutionGroup(filePath);
    if (group !== undefined) changedGroups.add(`${provider.id}\0${group}`);
  }

  const affected = new Set<string>();
  if (changedGroups.size === 0 && configChanged.size === 0) return affected;
  for (const filePath of currentFiles) {
    const provider = getProviderForFile(filePath);
    if (!provider) continue;
    if (configChanged.has(provider.id)) {
      affected.add(filePath);
      continue;
    }
    if (!provider.incrementalResolutionGroup) continue;
    const group = provider.incrementalResolutionGroup(filePath);
    if (group !== undefined && changedGroups.has(`${provider.id}\0${group}`)) {
      affected.add(filePath);
    }
  }
  return affected;
}

/** Whether any current file belongs to a resolution group or is build
 * configuration a resolver reads. Repositories with neither never pay for
 * per-file row digests. */
export function hasResolutionGroups(currentFiles: readonly string[]): boolean {
  return currentFiles.some((filePath) => {
    if (configReaders.some((reader) => reader.reads(filePath))) return true;
    const provider = getProviderForFile(filePath);
    return provider?.incrementalResolutionGroup?.(filePath) !== undefined;
  });
}
