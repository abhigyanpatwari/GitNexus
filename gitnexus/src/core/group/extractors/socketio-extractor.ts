import Parser from 'tree-sitter';
import { getProviderForFile } from '../../ingestion/languages/index.js';
import { getLanguageGrammar } from '../../tree-sitter/parser-loader.js';
import { globIterate } from 'glob';
import { generateId } from '../../../lib/utils.js';
import { resolveGlobRoot } from '../../ingestion/utils/glob-root.js';
import { createIgnoreFilter } from '../../../config/ignore-service.js';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import { getTreeSitterBufferSize } from '../../ingestion/constants.js';
import { ParseTimeoutError, parseSourceSafe } from '../../tree-sitter/safe-parse.js';
import type { CypherExecutor } from '../contract-extractor.js';
import type { ExtractedContract, RepoHandle } from '../types.js';
import { readSafe } from './fs-utils.js';
import type { Endpoint } from '../../ingestion/socketio-endpoint.js';

function fileContracts(filePath: string, endpoints: Endpoint[]): ExtractedContract[] {
  const contracts: ExtractedContract[] = [];
  const seen = new Set<string>();

  for (const { eventName, operation, origin, namespace } of endpoints) {
    if (eventName === 'connect' || eventName === 'disconnect') continue;
    const inbound = operation === 'client.emit' || operation === 'server.on';
    const role = operation.endsWith('.emit') ? 'provider' : 'consumer';
    const contractId =
      'socketio::' + JSON.stringify([inbound ? 'in' : 'out', origin, namespace, eventName]);
    const key = role + contractId;
    if (seen.has(key)) continue;
    seen.add(key);
    const symbolName = filePath.split('/').pop()!;

    contracts.push({
      contractId,
      type: 'socketio',
      role,
      symbolUid: generateId('File', filePath),
      symbolRef: { filePath, name: symbolName },
      symbolName,
      confidence: 0.8,
      meta: { eventName, operation, origin, namespace, extractionStrategy: 'tree_sitter' },
    });
  }
  return contracts;
}

export class SocketIOExtractor {
  constructor(private readonly servers: Record<string, string> = {}) {}

  async extract(
    _dbExecutor: CypherExecutor | null,
    repoPath: string,
    repo: RepoHandle,
  ): Promise<ExtractedContract[]> {
    const files = globIterate('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py}', {
      cwd: await resolveGlobRoot(repoPath),
      nodir: true,
      ignore: await createIgnoreFilter(repoPath),
    });
    const parser = new Parser();
    const releaseTrees = createTreeReleaser();
    const contracts: ExtractedContract[] = [];

    for await (const filePath of files) {
      const content = readSafe(repoPath, filePath);
      if (!content) continue;

      const provider = getProviderForFile(filePath);
      if (!provider?.socketIoEndpoints) continue;
      await releaseTrees();
      parser.setLanguage(getLanguageGrammar(provider.id, filePath));
      let tree: Parser.Tree;
      try {
        tree = parseSourceSafe(
          parser,
          content,
          undefined,
          {
            bufferSize: getTreeSitterBufferSize(content),
          },
          filePath,
        );
      } catch (error) {
        if (error instanceof ParseTimeoutError) continue;
        throw error;
      }
      const endpoints = provider.socketIoEndpoints(
        tree,
        content,
        filePath,
        this.servers[`${repo.path}/${filePath}`],
      );
      for (const contract of fileContracts(filePath, endpoints)) contracts.push(contract);
    }

    return contracts;
  }
}
