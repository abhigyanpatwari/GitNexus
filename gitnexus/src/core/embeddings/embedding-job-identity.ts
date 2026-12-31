import { createHash } from 'node:crypto';
import type { EmbeddingIdentity } from './embedding-identity.js';
import type { EmbeddingConfig } from './types.js';
import type { ContentRetention } from '../../storage/repo-meta.js';

export interface EmbeddingGraphIdentity {
  generation: string;
  coveredContent: string;
  revision: string;
  analyzer: string;
  parser: string;
  schema: string;
  vectorSchema: string;
}

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

// A model/dimension match cannot establish that old, unchecked GPU vectors
// belong to the CPU-compatible space selected by the startup probe.
export const LOCAL_EMBEDDING_VALIDATION_VERSION = 'cpu-parity-v1';

export function isEmbeddingRuntimeCompatible(
  recorded: Partial<EmbeddingIdentity> | undefined,
  expected: EmbeddingIdentity,
): boolean {
  return expected.provider !== 'local' || recorded?.runtimeVersion === expected.runtimeVersion;
}

/** In-graph legacy vectors carry no runtime receipt. An embedding checkpoint
 * names the run that wrote it, not the cached rows that run reused, so it
 * cannot prove their provenance: unchecked local legacy vectors are never served. */
export const legacyVectorsServable = (expected: EmbeddingIdentity): boolean =>
  isEmbeddingRuntimeCompatible(undefined, expected);

export function embeddingVectorIdentity(vector: EmbeddingIdentity): string {
  const fields: (string | number)[] = [vector.provider, vector.model, vector.dimensions];
  if (vector.provider === 'local' && vector.runtimeVersion !== undefined)
    fields.push(vector.runtimeVersion);
  return digest(fields);
}

/**
 * Digest of everything that shapes the embedding INPUT (text version,
 * chunking, retention, length caps). The persisted
 * `vectorGeneration.inputIdentity` of a completed analyze; the input half
 * of the sibling-reuse gate (#3631). Callers pass a RESOLVED config, as
 * {@link embeddingJobIdentity} requires.
 */
export function embeddingInputIdentity(
  textVersion: string,
  config: Pick<
    EmbeddingConfig,
    'chunkSize' | 'overlap' | 'maxSnippetLength' | 'maxDescriptionLength' | 'maxInputChars'
  > &
    Partial<Pick<EmbeddingConfig, 'chunkStrategy'>>,
  contentRetention: ContentRetention = 'full',
): string {
  return digest([
    'source-aware-ast-inputs:v1',
    textVersion,
    config.chunkStrategy ?? 'ast',
    contentRetention,
    config.chunkSize,
    config.overlap,
    config.maxSnippetLength,
    config.maxDescriptionLength,
    config.maxInputChars,
  ]);
}

/** Explicit fields exclude credentials and scheduling settings from persisted identity. */
export function embeddingJobIdentity(
  graph: EmbeddingGraphIdentity,
  vector: EmbeddingIdentity,
  textVersion: string,
  config: Pick<
    EmbeddingConfig,
    'chunkSize' | 'overlap' | 'maxSnippetLength' | 'maxDescriptionLength' | 'maxInputChars'
  > &
    Partial<Pick<EmbeddingConfig, 'chunkStrategy'>>,
  contentRetention: ContentRetention = 'full',
): { identity: string; sourceIdentity: string; vectorIdentity: string; inputIdentity: string } {
  const source = [
    graph.generation,
    graph.coveredContent,
    graph.revision,
    graph.analyzer,
    graph.parser,
    graph.schema,
    graph.vectorSchema,
  ];
  if (
    source.some((value) => typeof value !== 'string' || !value) ||
    !vector.model ||
    !/^(local|http:[a-f0-9]{64})$/.test(vector.provider) ||
    !Number.isSafeInteger(vector.dimensions) ||
    vector.dimensions < 1 ||
    (vector.runtimeVersion !== undefined &&
      (typeof vector.runtimeVersion !== 'string' ||
        !vector.runtimeVersion ||
        vector.runtimeVersion.length > 128)) ||
    !textVersion ||
    ![
      config.chunkSize,
      config.overlap,
      config.maxSnippetLength,
      config.maxDescriptionLength,
      config.maxInputChars,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    config.chunkSize < 1 ||
    config.overlap >= config.chunkSize ||
    config.maxInputChars < 2 ||
    !['ast', 'fixed'].includes(config.chunkStrategy ?? 'ast') ||
    !['full', 'symbol', 'none'].includes(contentRetention)
  )
    throw new Error('Incomplete embedding job identity');
  const sourceIdentity = digest(source);
  const vectorIdentity = embeddingVectorIdentity(vector);
  const inputIdentity = embeddingInputIdentity(textVersion, config, contentRetention);
  return {
    sourceIdentity,
    vectorIdentity,
    inputIdentity,
    identity: digest([1, sourceIdentity, vectorIdentity, inputIdentity]),
  };
}
