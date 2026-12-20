import { createHash, type Hash } from 'node:crypto';
import { getLanguageFromFilename, type SupportedLanguages } from 'gitnexus-shared';
import {
  resolutionInputReaders,
  type ResolutionInputReader,
} from '../ingestion/languages/analyze-config.js';
import type { ResolutionConfigReads } from './resolution-groups.js';

export interface ResolutionInputs {
  /** Persist the digests, never the raw settings or the paths we followed. */
  readonly digests: Record<string, string>;
  readonly reads: ResolutionConfigReads;
  readonly changed: ReadonlySet<string>;
}

/** Frame each setting separately so a large compilation database never has
 * to fit into a single JSON string. JSON escapes embedded line breaks. */
function digestSettings(settings: Iterable<unknown>, shared?: string): string | undefined {
  let hash: Hash | undefined;
  for (const entry of settings) {
    if (!hash) {
      hash = createHash('sha256');
      if (shared) hash.update(shared).update('\n');
    }
    hash.update(JSON.stringify(entry)).update('\n');
  }
  return hash?.digest('hex') ?? shared;
}

/** Compare the settings used to resolve this graph. Loading them again at
 * publication could stamp a later edit onto rows built with older settings. */
export function createResolutionInputTracker(
  repoPath: string,
  previous: Readonly<Record<string, string>> = {},
) {
  const digests: Record<string, string> = {};
  const providers = new Set<SupportedLanguages>();
  const reads = new Map<string, ReadonlySet<string>>();
  const changed = new Set<string>();
  const record = async (
    reader: ResolutionInputReader,
    ids: readonly SupportedLanguages[],
    loaded?: unknown,
    files?: readonly string[],
  ) => {
    const scan = files && { files, providers: ids };
    const { settings, configFiles, settingsFor } = await reader.read(repoPath, loaded, scan);
    const shared = digestSettings(settings);
    const paths = new Set(configFiles);
    for (const id of ids) {
      const digest = settingsFor ? digestSettings(settingsFor(id), shared) : shared;
      reads.set(id, paths);
      if (digest) digests[id] = digest;
      if (previous[id] !== digest) changed.add(id);
    }
  };
  const onResolutionConfig = async (language: SupportedLanguages, config: unknown) => {
    providers.add(language);
    const reader = resolutionInputReaders.find(({ providers }) => providers.includes(language));
    if (!reader) return;
    if (config !== undefined) await record(reader, [language], config);
    else if (previous[language] !== undefined) changed.add(language);
  };
  return { digests, providers, reads, changed, record, onResolutionConfig };
}

/** Before a no-op return, check only families with indexed sources. A single
 * load suffices for all members of each family. */
export async function captureResolutionInputs(
  repoPath: string,
  files: readonly string[],
  previous?: Readonly<Record<string, string>>,
  indexedProviders?: readonly string[],
): Promise<ResolutionInputs> {
  // Content classification can override the extension. Only older indexes
  // need to reconstruct the provider inventory from filenames.
  const active = new Set<string | null>(
    indexedProviders ?? files.map((file) => getLanguageFromFilename(file)),
  );
  const tracker = createResolutionInputTracker(repoPath, previous);
  for (const reader of resolutionInputReaders) {
    const ids = reader.providers.filter((id) => active.has(id));
    if (ids.length) await tracker.record(reader, ids, undefined, files);
  }
  return tracker;
}
