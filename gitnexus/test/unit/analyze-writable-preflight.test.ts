import { describe, expect, it } from 'vitest';
import { shouldSkipWritablePreflight } from '../../src/cli/analyze.js';
import { SCHEMA_FINGERPRINT } from '../../src/core/lbug/schema.js';

describe('shouldSkipWritablePreflight', () => {
  it('skips when existing metadata matches current commit and schema fingerprint and no rebuild flag is set', () => {
    expect(
      shouldSkipWritablePreflight(
        { lastCommit: 'abc123', schemaFingerprint: SCHEMA_FINGERPRINT },
        'abc123',
        {
          force: false,
          skills: false,
          repairFts: false,
          parseCache: true,
        },
      ),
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

  it('probes when commit matches but schema fingerprint mismatches (e.g. after a GitNexus upgrade)', () => {
    // A fingerprint that is the right length/shape but not this build's value.
    const staleFp = '000000000000';
    expect(staleFp).not.toBe(SCHEMA_FINGERPRINT); // sanity: our sentinel is not accidentally correct
    expect(
      shouldSkipWritablePreflight({ lastCommit: 'abc123', schemaFingerprint: staleFp }, 'abc123', {
        force: false,
      }),
    ).toBe(false);
  });

  it('probes when commit matches but schemaFingerprint is absent (backward-compat pre-fingerprint index)', () => {
    expect(
      shouldSkipWritablePreflight(
        { lastCommit: 'abc123', schemaFingerprint: undefined },
        'abc123',
        { force: false },
      ),
    ).toBe(false);
  });

  it('skips when commit matches AND schema fingerprint matches the current build', () => {
    expect(
      shouldSkipWritablePreflight(
        { lastCommit: 'abc123', schemaFingerprint: SCHEMA_FINGERPRINT },
        'abc123',
        { force: false },
      ),
    ).toBe(true);
  });
});
