import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURES, getRelationships, useFixture } from './helpers.js';

describe('field owner after a parameter is rebound', () => {
  const result = useFixture('python-takeover-field-owner', {
    'app.py': readFileSync(join(FIXTURES, 'python-takeover-field-owner', 'app.py'), 'utf8'),
  });

  it.each([
    ['read_after', ['read']],
    ['write_after', ['read', 'write']],
  ] as const)('uses the owner of each access in %s', (caller, operations) => {
    const accesses = getRelationships(result(), 'ACCESSES').filter(
      (edge) => edge.source === caller && edge.target === 'tag',
    );
    expect(accesses.map((edge) => [edge.rel.reason, edge.rel.targetId])).toEqual(
      expect.arrayContaining(operations.map((operation) => [operation, 'Property:app.py:B.tag'])),
    );
    expect(accesses).toHaveLength(operations.length);
  });
});
