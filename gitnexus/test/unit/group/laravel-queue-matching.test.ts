import { describe, expect, it } from 'vitest';
import { normalizeContractId, runExactMatch } from '../../../src/core/group/matching.js';
import { laravelQueueContractId } from '../../../src/core/group/laravel-queue-contract.js';
import { LaravelQueueExtractor } from '../../../src/core/group/extractors/laravel-queue-extractor.js';
import type { RepoHandle, StoredContract } from '../../../src/core/group/types.js';

function stored(contractId: string, role: 'provider' | 'consumer', repo: string): StoredContract {
  return {
    contractId,
    type: 'laravel_queue',
    role,
    repo,
    symbolUid: 'u',
    symbolRef: { filePath: 'f.php', name: 'n' },
    symbolName: 'n',
    confidence: 1,
    meta: {},
  };
}

describe('laravel-queue group contracts', () => {
  it('preserves case in JSON tuple contract ids', () => {
    const id = laravelQueueContractId('broker-east', 'Emails');
    expect(id).toBe('laravel-queue::["broker-east","Emails"]');
    expect(normalizeContractId(id)).toBe(id);
  });

  it('matches two members on exact broker tuple only', () => {
    const shared = laravelQueueContractId('shared-broker', 'Orders');
    const caseMismatch = laravelQueueContractId('shared-broker', 'orders');
    const brokerMismatch = laravelQueueContractId('other-broker', 'Orders');
    const contracts = [
      stored(shared, 'provider', 'producer-member'),
      stored(shared, 'consumer', 'consumer-member'),
      stored(caseMismatch, 'consumer', 'consumer-member'),
      stored(brokerMismatch, 'consumer', 'consumer-member'),
    ];
    const { matched } = runExactMatch(contracts);
    expect(matched).toHaveLength(1);
    expect(matched[0]?.contractId).toBe(shared);
    expect(matched.some((link) => link.contractId === brokerMismatch)).toBe(false);
  });

  it('extracts strictly from persisted [appRoot, connection] broker payload with no root fallback', async () => {
    const extractor = new LaravelQueueExtractor({
      'apps/producer': {
        '': { redis: 'east-broker' },
      },
    });
    const repo: RepoHandle = {
      id: 'producer-index',
      path: 'apps/producer',
      repoPath: '/tmp/producer',
      storagePath: '/tmp/producer/.gitnexus',
    };
    let capturedCypher = '';
    const contracts = await extractor.extract(
      async (cypher) => {
        capturedCypher = cypher;
        return [
          {
            sourceId: 'Method:app/Dispatch.php:Dispatch.run#10',
            sourceLabel: 'Method',
            sourceName: 'Dispatch.run',
            filePath: 'app/Dispatch.php',
            edgeType: 'PUBLISHES_TO',
            reason: 'laravel-queue:publish:App.Jobs.SendEmail',
            broker: 'laravel-queue:["","redis"]',
            address: 'Emails',
          },
          {
            sourceId: 'Method:packages/billing/app/Dispatch.php:Dispatch.run#10',
            sourceLabel: 'Method',
            sourceName: 'Dispatch.run',
            filePath: 'packages/billing/app/Dispatch.php',
            edgeType: 'PUBLISHES_TO',
            reason: 'laravel-queue:publish:App.Jobs.BillJob',
            broker: 'laravel-queue:["packages/billing","redis"]',
            address: 'Emails',
          },
          {
            sourceId: 'Method:app/Dispatch.php:Dispatch.bad#10',
            sourceLabel: 'Method',
            sourceName: 'Dispatch.bad',
            filePath: 'app/Dispatch.php',
            edgeType: 'PUBLISHES_TO',
            reason: 'laravel-queue:publish:App.Jobs.Bad',
            broker: 'laravel-queue:["only-one"]',
            address: 'Emails',
          },
        ];
      },
      repo.repoPath,
      repo,
    );
    expect(capturedCypher).toContain("d.broker STARTS WITH 'laravel-queue:'");
    expect(capturedCypher).toContain(
      'ORDER BY filePath, reason, sourceId, edgeType, broker, address',
    );
    expect(contracts).toHaveLength(1);
    expect(contracts[0]?.contractId).toBe(laravelQueueContractId('east-broker', 'Emails'));
    expect(contracts[0]?.meta.laravelAppRoot).toBe('');
  });

  it('extracts __proto__ appRoot and connection entries safely when parsed from group config', async () => {
    const protoMapping = Object.defineProperty(
      {} as Record<string, Record<string, string>>,
      '__proto__',
      {
        value: Object.defineProperty({} as Record<string, string>, '__proto__', {
          value: 'proto-broker',
          enumerable: true,
          writable: true,
          configurable: true,
        }),
        enumerable: true,
        writable: true,
        configurable: true,
      },
    );
    const extractor = new LaravelQueueExtractor({ 'apps/producer': protoMapping });
    const repo: RepoHandle = {
      id: 'producer-index',
      path: 'apps/producer',
      repoPath: '/tmp/producer',
      storagePath: '/tmp/producer/.gitnexus',
    };
    const contracts = await extractor.extract(
      async () => [
        {
          sourceId: 'Method:app/Dispatch.php:Dispatch.run#10',
          sourceLabel: 'Method',
          sourceName: 'Dispatch.run',
          filePath: 'app/Dispatch.php',
          edgeType: 'PUBLISHES_TO',
          reason: 'laravel-queue:publish:App.Jobs.SendEmail',
          broker: 'laravel-queue:["__proto__","__proto__"]',
          address: 'Emails',
        },
      ],
      repo.repoPath,
      repo,
    );
    expect(contracts).toHaveLength(1);
    expect(contracts[0]?.contractId).toBe(laravelQueueContractId('proto-broker', 'Emails'));
  });
});
