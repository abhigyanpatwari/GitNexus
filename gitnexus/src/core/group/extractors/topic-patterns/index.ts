import * as path from 'node:path';
import { decodeGoTopic, prepareGoTopics } from '../../../ingestion/languages/go/sarama.js';
import { pythonRouteStringLiteral } from '../../../ingestion/languages/python/string-literal.js';
import type { CompiledPatterns } from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';
import { JAVA_TOPIC_PROVIDER } from './java.js';
import { GO_TOPIC_PROVIDER } from './go.js';
import { decodePythonTopic, PYTHON_TOPIC_PROVIDER } from './python.js';
import {
  JAVASCRIPT_TOPIC_PROVIDER,
  TYPESCRIPT_TOPIC_PROVIDER,
  TSX_TOPIC_PROVIDER,
} from './node.js';

export type { TopicMeta, Broker } from './types.js';

type PrepareTopicFile = (file: string, source: string) => Promise<TopicMeta['decode'] | undefined>;
type TopicProvider = CompiledPatterns<TopicMeta> & {
  prepare?: (
    files: readonly string[],
    readFile: (file: string) => string | null,
    releaseTrees: () => Promise<void>,
  ) => PrepareTopicFile;
};

/** Bind a language's literal reader once when every pattern uses the same decoder. */
function withDecoder(
  provider: CompiledPatterns<Omit<TopicMeta, 'decode'>>,
  decode: TopicMeta['decode'],
): CompiledPatterns<TopicMeta> {
  return {
    ...provider,
    patterns: provider.patterns.map(({ query, meta }) => ({ query, meta: { ...meta, decode } })),
  };
}

/**
 * File-extension → compiled-plugin registry for topic extraction. The
 * top-level orchestrator (`topic-extractor.ts`) looks up the plugin for
 * each file it visits and delegates the scanning to `tree-sitter-scanner`.
 *
 * Keys are lowercase extensions including the leading dot. To add a new
 * language, drop a `topic-patterns/<lang>.ts` that exports a compiled
 * provider, import it here and register the extension(s). No edits to
 * `topic-extractor.ts` are required.
 */
const REGISTRY: Record<string, TopicProvider> = {
  '.java': JAVA_TOPIC_PROVIDER,
  '.go': { ...withDecoder(GO_TOPIC_PROVIDER, decodeGoTopic), prepare: prepareGoTopics },
  '.py': withDecoder(PYTHON_TOPIC_PROVIDER, decodePythonTopic(pythonRouteStringLiteral)),
  '.js': JAVASCRIPT_TOPIC_PROVIDER,
  '.jsx': JAVASCRIPT_TOPIC_PROVIDER,
  '.ts': TYPESCRIPT_TOPIC_PROVIDER,
  '.tsx': TSX_TOPIC_PROVIDER,
};

/**
 * Glob pattern for files worth scanning. Kept here so adding a new
 * language to the registry also widens the glob automatically via a
 * single edit.
 */
export const TOPIC_SCAN_GLOB = '**/*.{ts,tsx,js,jsx,java,go,py}';

/**
 * Return the compiled provider registered for the given file's
 * extension, or `undefined` if the extension is not registered.
 */
export function getProviderForFile(rel: string): CompiledPatterns<TopicMeta> | undefined {
  const ext = path.extname(rel).toLowerCase();
  return REGISTRY[ext];
}

/** Per-extraction hooks receive only the provider's already filtered source files. */
export function topicPreparations(
  files: readonly string[],
  readFile: (file: string) => string | null,
  releaseTrees: () => Promise<void>,
) {
  const preparations = new Map<CompiledPatterns<TopicMeta>, PrepareTopicFile>();
  for (const provider of new Set(Object.values(REGISTRY))) {
    if (!provider.prepare) continue;
    const sources = files.filter((file) => getProviderForFile(file) === provider);
    if (sources.length > 1)
      preparations.set(provider, provider.prepare(sources, readFile, releaseTrees));
  }
  return preparations;
}
