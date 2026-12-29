import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelationships, useDirectoryFixture } from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';

describe('Field owner after a Python parameter is rebound', () => {
  const result = useDirectoryFixture('lang-resolution/python-takeover-field-owner');
  for (const [caller, operations] of [
    ['read_after', ['read']],
    ['write_after', ['read', 'write']],
  ] as const) {
    it('uses the owner of each access in ' + caller, () => {
      const accesses = getRelationships(result(), 'ACCESSES').filter(
        (edge) => edge.source === caller && edge.target === 'tag',
      );
      assert.deepEqual(
        ordered(accesses.map((edge) => edge.rel.reason + ' ' + edge.rel.targetId)),
        operations.map((operation) => operation + ' Property:app.py:B.tag'),
      );
    });
  }
});
