import { createHash, type Hash } from 'node:crypto';
import { getLanguageFromFilename, type SupportedLanguages } from 'gitnexus-shared';
import { resolutionInputReaders } from '../ingestion/languages/analyze-config.js';
import type { ResolutionConfigReads } from './resolution-groups.js';

export interface ResolutionInputs {
  /** Only these per-provider digests may be persisted. */
  readonly digests: Record<string, string>;
  readonly reads: ResolutionConfigReads;
  readonly changed: ReadonlySet<string>;
}

/** Frame each setting separately so a large compilation database never has
 * to fit into a single JSON string. JSON escapes embedded line breaks. */
function digestSettings(settings: Iterable<unknown>): string | undefined {
  let hash: Hash | undefined;
  for (const entry of settings) {
    hash ??= createHash('sha256');
    hash.update(JSON.stringify(entry)).update('\n');
  }
  return hash?.digest('hex');
}

/** Compare the settings used to resolve this graph. Loading them again at
 * publication could stamp a later edit onto rows built with older settings. */
export function createResolutionInputTracker(
  repoPath: string,
  previous: Readonly<Record<string, string>> = {},
) {
  const digests: Record<string, string> = {};
  const reads = new Map<string, ReadonlySet<string>>();
  const changed = new Set<string>();
  const record = async (
    reader: (typeof resolutionInputReaders)[number],
    ids: readonly SupportedLanguages[],
    loaded?: unknown,
  ) => {
    const { settings, configFiles } = await reader.read(repoPath, loaded);
    const digest = digestSettings(settings);
    const paths = new Set(configFiles);
    for (const id of ids) {
      reads.set(id, paths);
      if (digest) digests[id] = digest;
      if (previous[id] !== digest) changed.add(id);
    }
  };
  const onResolutionConfig = async (language: SupportedLanguages, config: unknown) => {
    const reader = resolutionInputReaders.find(({ providers }) =>
      providers.some((id) => id === language),
    );
    if (reader && config !== undefined) await record(reader, [language], config);
  };
  return { digests, reads, changed, record, onResolutionConfig };
}

/** Before a no-op return, check only families with indexed sources. A single
 * load suffices for all members of each family. */
export async function captureResolutionInputs(
  repoPath: string,
  files: readonly string[],
  previous?: Readonly<Record<string, string>>,
): Promise<ResolutionInputs> {
  const active = new Set(files.map(getLanguageFromFilename));
  const tracker = createResolutionInputTracker(repoPath, previous);
  for (const reader of resolutionInputReaders) {
    const ids = reader.providers.filter((id) => active.has(id));
    if (ids.length) await tracker.record(reader, ids);
  }
  return tracker;
}
