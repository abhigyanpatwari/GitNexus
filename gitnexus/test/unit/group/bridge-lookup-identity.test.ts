import { expect, it } from 'vitest';
import {
  createContractLookupIndex,
  findContractNode,
  indexContract,
} from '../../../src/core/group/bridge-db.js';
import { makeContract } from './fixtures.js';

const caller = (symbolUid: string) =>
  makeContract({
    repo: 'client',
    role: 'consumer',
    symbolUid,
    symbolName: 'load',
    symbolRef: { filePath: 'client.ts', name: 'load' },
  });

it.each([
  { uids: ['a', 'b'] },
  { uids: ['b', 'a'] },
  { uids: ['', 'a', 'b'] },
  { uids: ['a', '', 'b'] },
  { uids: ['a', 'b', ''] },
])('refuses ambiguous name-only links regardless of insertion order $uids', ({ uids }) => {
  const index = createContractLookupIndex();
  for (const uid of uids) indexContract(index, caller(uid), `node-${uid}`);
  expect(findContractNode(index, 'client', 'consumer', '', 'client.ts', 'load')).toBeNull();
  expect(findContractNode(index, 'client', 'consumer', 'a', 'client.ts', 'load')).toBe('node-a');
  expect(findContractNode(index, 'client', 'consumer', 'b', 'client.ts', 'load')).toBe('node-b');
});

it.each([false, true])(
  'keeps a uniquely resolved symbol across contract IDs, reversed=%s',
  (reverse) => {
    const resolved = caller('a');
    const unresolved = { ...caller(''), contractId: 'http::GET::/other' };
    const index = createContractLookupIndex();
    const contracts = reverse ? [resolved, unresolved] : [unresolved, resolved];
    for (const contract of contracts)
      indexContract(index, contract, contract.symbolUid || 'unknown');
    expect(findContractNode(index, 'client', 'consumer', '', 'client.ts', 'load')).toBe('a');
    indexContract(index, { ...resolved, contractId: 'http::GET::/alias' }, 'alias');
    expect(findContractNode(index, 'client', 'consumer', '', 'client.ts', 'load')).toBe('alias');
  },
);
