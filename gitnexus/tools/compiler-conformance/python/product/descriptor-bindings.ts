import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { manifest } from '../check.mjs';
import { getResolutionOutcomes, useDirectoryFixture } from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';

type CallRange = { file: string; start: string; end: string };

const project = 'compiler-conformance/python-descriptor-binding';

describe('Python descriptor invocation', () => {
  const result = useDirectoryFixture(project);

  it('records a reason at every rejected call and both accesses to the class-stored function', () => {
    const config = manifest()[project];
    const expected: CallRange[] = [
      ...config.negativeSites.filter((site: { status: string }) => site.status === 'raises'),
      ...config.declines,
    ];
    const refusals = getResolutionOutcomes(result()).filter(
      (outcome) => outcome.kind === 'suppressed',
    );
    const actual = refusals.map(
      ({ filePath, range }) =>
        `${filePath}:${range.startLine}:${range.startCol}..${range.endLine}:${range.endCol}`,
    );
    assert.deepEqual(
      ordered(actual),
      ordered(expected.map(({ file, start, end }) => `${file}:${start}..${end}`)),
    );
    for (const outcome of refusals) {
      const field = outcome.name === 'assigned';
      assert.equal(outcome.reason, field ? 'overload-unknown' : 'overload-inapplicable');
      assert.equal(outcome.candidateIds.length, 1);
      const label = field ? 'Variable' : 'Method';
      assert.ok(outcome.candidateIds[0].endsWith(`:${label}:${outcome.name}`));
    }
  });
});
