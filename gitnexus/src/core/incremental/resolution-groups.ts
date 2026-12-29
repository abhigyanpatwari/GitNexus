import { getLanguageFromFilename } from 'gitnexus-shared';
import { getProviderForFile, providers } from '../ingestion/languages/index.js';
import type { LanguageProvider } from '../ingestion/language-provider.js';
import { propertyDispatchBudget } from '../ingestion/scope-resolution/property-dispatch-budget.js';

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
 * when the name alone cannot say (a base reached through `extends`). A provider's
 * own name predicate settles only the paths it claims: any other changed path
 * can be one of the files it followed, whatever language claims it (an `extends`
 * target is read as JSON under any name, `go.mod` or `base.ts` included). So a
 * provider's reader runs unless that provider claims every changed path, and
 * once per distinct reader.
 */
export async function collectResolutionConfigReads(
  repoPath: string,
  changedFiles: readonly string[],
  observed?: ResolutionConfigReads,
): Promise<ResolutionConfigReads> {
  const readers = Object.values(providers) as LanguageProvider[];
  const needed = new Set(
    readers
      .filter((provider) =>
        changedFiles.some((filePath) => !provider.isResolutionConfigFile?.(filePath)),
      )
      .map((provider) => provider.readResolutionConfigFiles),
  );
  const shared = new Map<unknown, Promise<ReadonlySet<string>>>();
  // Prefer paths observed during the pipeline. Unobserved family members
  // using the same loader can share these instead of rereading the disk.
  for (const provider of readers) {
    const files = observed?.get(provider.id);
    if (files && provider.readResolutionConfigFiles)
      shared.set(provider.readResolutionConfigFiles, Promise.resolve(files));
  }
  const pending: (readonly [string, Promise<ReadonlySet<string>>])[] = [];
  for (const provider of readers) {
    const read = provider.readResolutionConfigFiles;
    if (!read || !needed.has(read)) continue;
    const captured = observed?.get(provider.id);
    let files = captured ? Promise.resolve(captured) : shared.get(read);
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
): Set<string> {
  const changedGroups = new Set<string>();
  // A changed config file can re-target any import of the providers reading
  // it, so all of their files are candidates (row digests bound the rewrite).
  const configChanged = providersOfChangedConfig(changedFiles);
  const budgeted = propertyDispatchBudget() !== null;
  // Calls in unchanged context files can cross the threshold after a site
  // is added or removed elsewhere. Row digests still bound the writes.
  const recheckSources = budgeted && changedFiles.some(affectsDispatchBudget);
  for (const filePath of changedFiles) {
    for (const key of resolutionGroupKeys(filePath)) changedGroups.add(key);
  }

  const affected = new Set<string>();
  if (!recheckSources && changedGroups.size === 0 && configChanged.size === 0) return affected;
  for (const filePath of currentFiles) {
    if (
      (recheckSources && affectsDispatchBudget(filePath)) ||
      isAffectedFile(filePath, changedGroups, configChanged)
    )
      affected.add(filePath);
  }
  return affected;
}

/**
 * The providers that may own a file. Context files and extensionless sources can
 * be recognized by the language registry even when a provider does not own the
 * extension. Only its text names the language of any other extensionless script,
 * and a changed path may be deleted, so such a file counts for every provider
 * that classifies it by content.
 */
function sourceProviders(filePath: string): readonly LanguageProvider[] {
  const language = getLanguageFromFilename(filePath);
  const named = getProviderForFile(filePath) ?? (language && providers[language]);
  if (named) return [named];
  return Object.values(providers).filter((provider: LanguageProvider) =>
    provider.shouldClassifyFileContent?.(filePath),
  );
}

function affectsDispatchBudget(filePath: string): boolean {
  return sourceProviders(filePath).length > 0;
}

/** The provider and group a file may belong to, as one key each; none outside every group. */
function resolutionGroupKeys(filePath: string): string[] {
  return sourceProviders(filePath).flatMap((provider) => {
    const group = provider.incrementalResolutionGroup?.(filePath);
    return group === undefined ? [] : [`${provider.id}\0${group}`];
  });
}

/** The providers whose import resolution reads one of the changed files by its name. */
function providersOfChangedConfig(changedFiles: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const filePath of changedFiles) {
    for (const id of providersReadingConfig(filePath)) ids.add(id);
  }
  return ids;
}

function isAffectedFile(
  filePath: string,
  changedGroups: ReadonlySet<string>,
  configChanged: ReadonlySet<string>,
): boolean {
  if (sourceProviders(filePath).some(({ id }) => configChanged.has(id))) return true;
  return resolutionGroupKeys(filePath).some((key) => changedGroups.has(key));
}

/**
 * Current files whose provider read one of the changed files while building its
 * configuration (see `collectResolutionConfigReads`), whatever that file is called.
 */
export function collectResolutionConfigReadFiles(
  changedFiles: readonly string[],
  currentFiles: readonly string[],
  configReads: ResolutionConfigReads,
  changedSettings: ReadonlySet<string> = new Set(),
): Set<string> {
  const changed = changedFiles.map((filePath) => filePath.replaceAll('\\', '/'));
  const providerIds = new Set(changedSettings);
  for (const [id, files] of configReads) {
    if (changed.some((filePath) => files.has(filePath))) providerIds.add(id);
  }
  const affected = new Set<string>();
  if (!providerIds.size) return affected;
  for (const file of currentFiles) {
    if (sourceProviders(file).some(({ id }) => providerIds.has(id))) affected.add(file);
  }
  return affected;
}

/** Whether any current file belongs to a resolution group or is build
 * configuration a resolver reads. Repositories with neither never pay for
 * per-file row digests. */
export function hasResolutionGroups(currentFiles: readonly string[]): boolean {
  if (propertyDispatchBudget() !== null && currentFiles.some(affectsDispatchBudget)) return true;
  return currentFiles.some((filePath) => {
    if (configReaders.some((reader) => reader.reads(filePath))) return true;
    const provider = getProviderForFile(filePath);
    return provider?.incrementalResolutionGroup?.(filePath) !== undefined;
  });
}
