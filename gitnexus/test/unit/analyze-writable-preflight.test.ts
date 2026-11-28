import { describe, expect, it } from 'vitest';
import { shouldSkipWritablePreflight } from '../../src/cli/analyze.js';

describe('shouldSkipWritablePreflight', () => {
  it('skips when existing metadata matches current commit and no rebuild flag is set', () => {
    expect(
      shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', {
        force: false,
        skills: false,
        repairFts: false,
        parseCache: true,
      }),
    ).toBe(true);
  });

  it('probes when --force is set', () => {
    expect(shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { force: true })).toBe(
      false,
    );
  });

  it('probes when --skills is set', () => {
    expect(shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { skills: true })).toBe(
      false,
    );
  });

  it('probes when --repair-fts is set', () => {
    expect(
      shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { repairFts: true }),
    ).toBe(false);
  });

  it('probes when parseCache is false', () => {
    expect(
      shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { parseCache: false }),
    ).toBe(false);
  });

  it('probes when commit differs', () => {
    expect(shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'def456', {})).toBe(false);
  });

  it('probes when existing metadata is missing', () => {
    expect(shouldSkipWritablePreflight(null, 'abc123', {})).toBe(false);
  });
});
