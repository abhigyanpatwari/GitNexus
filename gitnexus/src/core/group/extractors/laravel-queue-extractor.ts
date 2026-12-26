import type { ContractExtractor, CypherExecutor } from '../contract-extractor.js';
import type { ExtractedContract, LaravelQueuesMapping, RepoHandle } from '../types.js';
import { laravelQueueContractId } from '../laravel-queue-contract.js';

const LARAVEL_QUEUE_BROKER_PREFIX = 'laravel-queue:';

const LARAVEL_QUEUE_EDGES_QUERY = `
MATCH (src)-[r:CodeRelation]->(d:Destination)
WHERE r.type IN ['PUBLISHES_TO', 'CONSUMES_FROM']
  AND r.reason STARTS WITH 'laravel-queue:'
  AND d.broker STARTS WITH 'laravel-queue:'
  AND d.address IS NOT NULL AND d.broker IS NOT NULL
  AND src.filePath IS NOT NULL
RETURN src.id AS sourceId, labels(src)[0] AS sourceLabel, src.name AS sourceName,
       src.filePath AS filePath, r.type AS edgeType, r.reason AS reason,
       d.broker AS broker, d.address AS address
ORDER BY filePath, reason, sourceId, edgeType, broker, address`;

function parseLaravelQueueBroker(broker: string): readonly [string, string] | null {
  if (!broker.startsWith(LARAVEL_QUEUE_BROKER_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(broker.slice(LARAVEL_QUEUE_BROKER_PREFIX.length));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== 'string' ||
      typeof parsed[1] !== 'string'
    ) {
      return null;
    }
    return [parsed[0], parsed[1]];
  } catch {
    return null;
  }
}

function lookupPhysicalBroker(
  mapping: LaravelQueuesMapping,
  memberPath: string,
  appRoot: string,
  connection: string,
): string | undefined {
  const byMember = Object.prototype.hasOwnProperty.call(mapping, memberPath)
    ? mapping[memberPath]
    : undefined;
  if (byMember === undefined) return undefined;
  const byApp = Object.prototype.hasOwnProperty.call(byMember, appRoot)
    ? byMember[appRoot]
    : undefined;
  if (byApp === undefined) return undefined;
  return Object.prototype.hasOwnProperty.call(byApp, connection) ? byApp[connection] : undefined;
}

export class LaravelQueueExtractor implements ContractExtractor {
  type = 'laravel_queue' as const;

  constructor(private readonly mapping: LaravelQueuesMapping) {}

  async canExtract(_repo: RepoHandle): Promise<boolean> {
    return Object.keys(this.mapping).length > 0;
  }

  async extract(
    execute: CypherExecutor | null,
    _repoPath: string,
    repo: RepoHandle,
  ): Promise<ExtractedContract[]> {
    if (!execute) return [];
    const memberPath = repo.path;
    const rows = await execute(LARAVEL_QUEUE_EDGES_QUERY, {});
    const out: ExtractedContract[] = [];
    for (const row of rows) {
      const parsedBroker = parseLaravelQueueBroker(String(row.broker ?? ''));
      if (parsedBroker === null) continue;
      const [appRoot, connection] = parsedBroker;
      const physical = lookupPhysicalBroker(this.mapping, memberPath, appRoot, connection);
      if (physical === undefined) continue;

      const filePath = String(row.filePath ?? '').replaceAll('\\', '/');
      const queueName = String(row.address ?? '');
      const edgeType = String(row.edgeType ?? '');
      const role = edgeType === 'PUBLISHES_TO' ? 'provider' : 'consumer';
      const contractId = laravelQueueContractId(physical, queueName);
      const sourceId = String(row.sourceId ?? '');
      const sourceName = String(row.sourceName ?? '');
      const useGraphSymbol = sourceId.startsWith('Method:') || sourceId.startsWith('Function:');
      out.push({
        contractId,
        type: 'laravel_queue',
        role,
        symbolUid: useGraphSymbol ? sourceId : '',
        symbolRef: {
          filePath,
          name: useGraphSymbol ? sourceName : String(row.reason ?? 'laravel-queue'),
        },
        symbolName: useGraphSymbol ? sourceName : String(row.reason ?? 'laravel-queue'),
        confidence: 1,
        meta: {
          laravelAppRoot: appRoot,
          connection,
          queueName,
          physicalBrokerId: physical,
          extractionStrategy: 'graph',
        },
      });
    }
    return out;
  }
}
