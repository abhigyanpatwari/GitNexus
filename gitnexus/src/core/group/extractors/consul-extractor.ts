import { posix } from 'node:path';
import { globIterate } from 'glob';
import Parser from 'tree-sitter';
import { createIgnoreFilter } from '../../../config/ignore-service.js';
import { generateId } from '../../../lib/utils.js';
import { getTreeSitterBufferSize } from '../../ingestion/constants.js';
import { getProviderForFile, providers } from '../../ingestion/languages/index.js';
import { getMaxFileSizeBytes } from '../../ingestion/utils/max-file-size.js';
import { createTreeReleaser } from '../../tree-sitter/native-tree-release.js';
import { getLanguageGrammar } from '../../tree-sitter/parser-loader.js';
import { ParseTimeoutError, parseSourceSafe } from '../../tree-sitter/safe-parse.js';
import type { CypherExecutor } from '../contract-extractor.js';
import { manifestSymbolUid } from './manifest-extractor.js';
import type { ExtractedContract, RepoHandle } from '../types.js';
import { readSafeBounded } from './fs-utils.js';

function fileContract(
  filePath: string,
  serviceName: string,
  role: 'consumer' | 'provider',
): ExtractedContract {
  const symbolName = posix.basename(filePath);
  return {
    contractId: `consul::${serviceName}`,
    type: 'consul',
    role,
    symbolUid: generateId('File', filePath),
    symbolRef: { filePath, name: symbolName },
    symbolName,
    confidence: 0.8,
    meta: { serviceName, extractionStrategy: 'tree_sitter' },
  };
}

export class ConsulExtractor {
  private readonly owners: Map<string, string>;

  constructor(services: Record<string, string> = {}) {
    this.owners = new Map(Object.entries(services));
  }

  async extract(
    _db: CypherExecutor | null,
    repoPath: string,
    repo: RepoHandle,
  ): Promise<ExtractedContract[]> {
    const registered = new Set<string>();
    const registrations = new Set<string>();
    const pendingClients = new Map<string, Set<string>>();
    const patterns = Object.values(providers).flatMap((provider) =>
      provider.consulEndpoints ? provider.extensions.map((ext) => `**/*${ext}`) : [],
    );
    const options = {
      cwd: repoPath,
      nodir: true as const,
      ignore: await createIgnoreFilter(repoPath),
    };
    const settingsByPath = new Map<string, ReadonlyMap<string, string>>();
    for (const { consulConfig } of Object.values(providers)) {
      if (!consulConfig) continue;
      for await (const file of globIterate(`**/${consulConfig.filename}`, options)) {
        const content = await readSafeBounded(repoPath, file, 1024 * 1024);
        settingsByPath.set(
          file.replaceAll('\\', '/'),
          content ? consulConfig.readSettings(content) : new Map(),
        );
      }
    }
    const maxFileSizeBytes = getMaxFileSizeBytes();
    const files = globIterate(patterns, options);
    const parser = new Parser();
    const releaseTrees = createTreeReleaser();
    const contracts: ExtractedContract[] = [];
    for await (const file of files) {
      const filePath = file.replaceAll('\\', '/');
      const provider = getProviderForFile(filePath);
      if (!provider?.consulEndpoints) continue;
      const content = await readSafeBounded(repoPath, filePath, maxFileSizeBytes);
      if (!content) continue;
      await releaseTrees();
      parser.setLanguage(getLanguageGrammar(provider.id, filePath));
      let tree: Parser.Tree;
      try {
        tree = parseSourceSafe(
          parser,
          content,
          undefined,
          { bufferSize: getTreeSitterBufferSize(content) },
          filePath,
        );
      } catch (error) {
        if (error instanceof ParseTimeoutError) continue;
        throw error;
      }

      let settings: ReadonlyMap<string, string> | undefined;
      if (provider.consulConfig && settingsByPath.size) {
        for (let dir = posix.dirname(filePath); ; dir = posix.dirname(dir)) {
          settings = settingsByPath.get(posix.join(dir, provider.consulConfig.filename));
          if (settings || dir === '.') break;
        }
      }
      const providersInFile = new Set<string>();
      const consumersInFile = new Set<string>();
      const lookups = new Set<string>();
      for (const { serviceName, role } of provider.consulEndpoints(tree, {
        registrations,
        lookups,
        settings,
      })) {
        if (role === 'provider') {
          const owner = this.owners.get(serviceName);
          if (owner !== undefined && owner !== repo.path) continue;
          registered.add(serviceName);
          providersInFile.add(serviceName);
        } else {
          consumersInFile.add(serviceName);
        }
      }
      for (const name of providersInFile) contracts.push(fileContract(filePath, name, 'provider'));
      for (const name of consumersInFile) {
        contracts.push(fileContract(filePath, name, 'consumer'));
        lookups.delete(name);
      }
      if (lookups.size) pendingClients.set(filePath, lookups);
    }

    // Startup and usage can be in different files. Resolve after the scan so
    // glob order cannot change which client calls count as dependencies.
    for (const [filePath, lookups] of pendingClients) {
      for (const name of lookups) {
        if (registrations.has(name)) contracts.push(fileContract(filePath, name, 'consumer'));
      }
    }

    // Keep the real file when available. External registrations have no
    // indexed provider symbol, so use the same stable ID as manifest links.
    for (const [serviceName, owner] of this.owners) {
      if (owner !== repo.path || registered.has(serviceName)) continue;
      const contractId = `consul::${serviceName}`;
      contracts.push({
        contractId,
        type: 'consul',
        role: 'provider',
        symbolUid: manifestSymbolUid(repo.path, contractId),
        symbolRef: { filePath: '', name: serviceName },
        symbolName: serviceName,
        confidence: 1,
        meta: { serviceName, extractionStrategy: 'consul_services' },
      });
    }
    return contracts;
  }
}
