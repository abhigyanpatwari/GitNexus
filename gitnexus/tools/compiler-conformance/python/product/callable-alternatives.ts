import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelationships, useDirectoryFixture } from '../support/fixtures.js';

// CPython supplies the target for each executed branch. GitNexus additionally
// classifies the edges produced by following a selected callable value.
describe('Python callable-value-flow edge reasons', () => {
  const result = useDirectoryFixture('lang-resolution/python-callable-alternatives');

  const checks = [
    ['the default operand of or', [['32:4:32:9', 1]]],
    ['the callable left operand of or', [['27:4:27:9', 1]]],
    ['both conditional alternatives', [['37:4:37:9', 2]]],
    ['both callable alternatives of and/or', [['42:4:42:9', 2]]],
    [
      'comparison guards and their fallback',
      [
        ['55:4:55:7', 0],
        ['67:8:67:11', 1],
        ['71:8:71:11', 1],
      ],
    ],
  ] as const;
  for (const [description, sites] of checks) {
    it(`preserves the graph reason for ${description}`, () => {
      for (const [range, count] of sites) {
        const edges = getRelationships(result(), 'CALLS').filter(
          ({ sourceFilePath, rel }) =>
            sourceFilePath === 'app.py' &&
            rel.id.endsWith(`:${range}`) &&
            rel.reason === 'callable-value-flow',
        );
        assert.equal(edges.length, count, `app.py:${range}`);
      }
    });
  }
});
