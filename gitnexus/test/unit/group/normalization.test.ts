import { describe, expect, it } from 'vitest';
import { dedupeContracts, dedupeCrossLinks } from '../../../src/core/group/normalization.js';
import { contractNodeId } from '../../../src/core/group/bridge-db.js';
import type { CrossLink, StoredContract } from '../../../src/core/group/types.js';
import { makeContract } from './fixtures.js';

const caller = (symbolUid: string, name: string): StoredContract =>
  makeContract({
    role: 'consumer',
    symbolUid,
    symbolRef: { filePath: 'src/client.ts', name },
    symbolName: name,
  });

const link = (from: StoredContract, to = makeContract()): CrossLink => ({
  from,
  to,
  type: from.type,
  contractId: from.contractId,
  matchType: 'exact',
  confidence: 0.8,
});

describe('contract symbol identity', () => {
  it('distinguishes UID and name fallback identities in persisted node IDs', () => {
    const identities = [
      ['load:1', 'load'],
      ['load:2', 'load'],
      ['', 'load'],
      ['', 'reload'],
      ['load', 'reload'],
    ];
    const ids = identities.map(([uid, name]) =>
      contractNodeId('web', 'rpc', 'consumer', 'client.ts', uid, name),
    );
    expect(new Set(ids).size).toBe(identities.length);
    expect(contractNodeId('web', 'rpc', 'consumer', 'client.ts', 'load:1', 'renamed')).toBe(ids[0]);
  });

  it.each([
    ['distinct names', caller('load', 'load'), caller('reload', 'reload')],
    ['overloads', caller('load:1', 'load'), caller('load:2', 'load')],
    ['unresolved names', caller('', 'load'), caller('', 'reload')],
    ['UID versus name', caller('load', 'same'), caller('', 'load')],
  ])('preserves %s within one file', (_label, first, second) => {
    expect(dedupeContracts([first, second])).toEqual([first, second]);
    expect(dedupeCrossLinks([link(first), link(second)])).toHaveLength(2);
  });

  it.each([false, true])('merges a unique unresolved twin, reversed=%s', (reverse) => {
    const unresolved = caller('', 'load');
    unresolved.confidence = 1;
    unresolved.meta = { source: 'manifest', declared: true };
    const resolved = caller('load:1', 'load');
    resolved.service = 'web';
    const input = reverse ? [resolved, unresolved] : [unresolved, resolved];
    const result = dedupeContracts(input);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ symbolUid: 'load:1', service: 'web', confidence: 1 });
    expect(result[0].meta.declared).toBe(true);
    expect(dedupeContracts(result)).toEqual(result);
  });

  it('does not assign an unresolved name to one arbitrary overload', () => {
    const input = [caller('', 'load'), caller('load:1', 'load'), caller('load:2', 'load')];
    expect(dedupeContracts(input)).toEqual(input);
    expect(dedupeCrossLinks(input.map((c) => link(c)))).toHaveLength(3);
  });

  it('uses a UID across aliases while retaining contract scope', () => {
    const first = caller('load:1', 'load');
    const renamed = caller('load:1', 'renamed');
    expect(dedupeContracts([first, renamed])).toHaveLength(1);
    const scoped = [
      first,
      { ...first, repo: 'other' },
      { ...first, role: 'provider' as const },
      { ...first, contractId: 'http::GET::/other' },
      { ...first, symbolRef: { ...first.symbolRef, filePath: 'other.ts' } },
    ];
    expect(dedupeContracts(scoped)).toEqual(scoped);
  });

  it.each([false, true])('backfills endpoint UIDs and clears degraded, reversed=%s', (reverse) => {
    const consumer = caller('load:1', 'load');
    const unresolved = link(consumer, makeContract({ symbolUid: '' }));
    unresolved.confidence = 1;
    unresolved.degraded = true;
    const resolved = link(consumer);
    const result = dedupeCrossLinks(reverse ? [resolved, unresolved] : [unresolved, resolved]);
    expect(result).toHaveLength(1);
    expect(result[0].to.symbolUid).toBe('uid-1');
    expect(result[0].confidence).toBe(1);
    expect(result[0]).not.toHaveProperty('degraded');
    expect(dedupeCrossLinks(result)).toEqual(result);
  });

  it('keeps provider overloads and endpoint service scopes distinct', () => {
    const first = link(caller('load:1', 'load'));
    const overload = { ...first, to: { ...first.to, symbolUid: 'uid-2' } };
    const service = { ...first, to: { ...first.to, service: 'other' } };
    expect(dedupeCrossLinks([first, overload, service])).toEqual([first, overload, service]);
  });
});
