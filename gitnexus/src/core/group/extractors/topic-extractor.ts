import { inSeries } from '../../../lib/utils.js';
import { glob } from 'glob';
import { resolveGlobRoot } from '../../ingestion/utils/glob-root.js';
import Parser from 'tree-sitter';
import { createIgnoreFilter } from '../../../config/ignore-service.js';
import type { ContractExtractor, CypherExecutor } from '../contract-extractor.js';
import type { ExtractedContract, RepoHandle } from '../types.js';
import { readSafe } from './fs-utils.js';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import { scanFile } from './tree-sitter-scanner.js';
import {
  TOPIC_SCAN_GLOB,
  getProviderForFile,
  topicPreparations,
  type Broker,
  type TopicMeta,
} from './topic-patterns/index.js';

/**
 * Language-agnostic orchestrator for topic (message broker) contract
 * extraction. All grammar-specific knowledge lives in `topic-patterns/*`
 * — this file must not import any tree-sitter grammar directly.
 *
 * Flow per file:
 *   1. `getProviderForFile(rel)` → compiled plugin (or `undefined` if the
 *      file's extension isn't registered, in which case we skip it).
 *   2. `scanFile(parser, provider, content)` → list of `{meta, captures}`
 *      pairs, one per matched argument.
 *   3. `meta.decode(captures.value, captures)` → the static topic names
 *      under that language's escape rules. Skip subscription regexes after decoding.
 *   4. `makeContract(topic, meta, relPath)` → `ExtractedContract`.
 *
 * Adding a new language is a one-file edit in `topic-patterns/index.ts`.
 */

function makeContract(topicName: string, meta: TopicMeta, filePath: string): ExtractedContract {
  return {
    contractId: `topic::${topicName}`,
    type: 'topic',
    role: meta.role,
    symbolUid: '',
    symbolRef: { filePath: filePath.replace(/\\/g, '/'), name: meta.symbolName },
    symbolName: meta.symbolName,
    confidence: meta.confidence,
    meta: {
      broker: meta.broker satisfies Broker,
      topicName,
      extractionStrategy: 'tree_sitter',
    },
  };
}

export class TopicExtractor implements ContractExtractor {
  type = 'topic' as const;

  async canExtract(_repo: RepoHandle): Promise<boolean> {
    return true;
  }

  async extract(
    _dbExecutor: CypherExecutor | null,
    repoPath: string,
    _repo: RepoHandle,
  ): Promise<ExtractedContract[]> {
    // Honour `.gitnexusignore` / `.gitignore` via the shared IgnoreService —
    // mirrors `filesystem-walker.ts`. The 5-name hardcoded list
    // (`node_modules, .git, vendor, dist, build`) is preserved because every
    // entry is in `DEFAULT_IGNORE_LIST`, so default behaviour is unchanged
    // (#1185). The Go-specific `**/*_test.go` filter is layered on top via a
    // small wrapper so glob-level pruning is preserved (we never read those
    // files); the wrapper short-circuits before calling the base filter.
    const baseFilter = await createIgnoreFilter(repoPath);
    const ignoreFilter: typeof baseFilter = {
      ignored: (p) => p.relative().endsWith('_test.go') || baseFilter.ignored(p),
      childrenIgnored: (p) => baseFilter.childrenIgnored(p),
    };
    const files = await glob(TOPIC_SCAN_GLOB, {
      cwd: await resolveGlobRoot(repoPath),
      ignore: ignoreFilter,
      nodir: true,
    });

    // One parser reused across files; the scanner calls `setLanguage` per
    // file based on which plugin the registry returns.
    const parser = new Parser();
    const out: ExtractedContract[] = [];
    const releaseTrees = createTreeReleaser();
    const preparations = topicPreparations(files, (rel) => readSafe(repoPath, rel), releaseTrees);

    await inSeries(files, async (rel) => {
      const provider = getProviderForFile(rel);
      if (!provider) return;

      const content = readSafe(repoPath, rel);
      if (!content) return;
      const prepare = preparations.get(provider);
      const decode = prepare && (await prepare(rel, content));

      // Lets the previous files' dropped trees be freed (see native-tree-release.ts).
      await releaseTrees();
      const matches = scanFile(parser, provider, content);
      for (const match of matches) {
        const valueNode = match.captures.value;
        if (!valueNode) continue;
        const names = (decode ?? match.meta.decode)(valueNode, match.captures);
        for (const topicName of typeof names === 'string' ? [names] : (names ?? [])) {
          if (!topicName || (match.meta.allowsRegex && topicName.startsWith('^'))) continue;
          out.push(makeContract(topicName, match.meta, rel));
        }
      }
    });

    return this.dedupe(out);
  }

  private dedupe(items: ExtractedContract[]): ExtractedContract[] {
    const seen = new Set<string>();
    const out: ExtractedContract[] = [];
    for (const c of items) {
      const k = JSON.stringify([c.contractId, c.role, c.meta.broker, c.symbolRef.filePath]);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(c);
    }
    return out;
  }
}
