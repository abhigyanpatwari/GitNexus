/**
 * The summary `impact()`/`context()` read to report a lower bound when a
 * competing-binding barrier dropped a free call. Keyed by name, like the
 * unresolved-receiver summary, and counted separately from it. It is also a
 * receipt: a complete empty summary is the only state that reads as exact.
 */

import { describe, it, expect } from 'vitest';
import {
  MAX_COMPETING_BINDING_NAMES,
  lookupCompetingBindingDropCount,
  probeCompetingBindingBoundaries,
  readCompetingBindingDropSummary,
  summarizeCompetingBindingDrops,
} from '../../../src/core/ingestion/scope-resolution/competing-binding-drops.js';
import type { ResolutionOutcome } from '../../../src/core/ingestion/scope-resolution/resolution-outcome.js';

let nextLine = 1;

function dropped(
  name: string,
  reason: 'competing-binding-barrier' | 'receiver-unresolved' = 'competing-binding-barrier',
  siteKind: 'call' | 'read' = 'call',
  line = nextLine++,
): ResolutionOutcome {
  return {
    kind: 'suppressed',
    reason,
    candidateIds: [],
    phase: 'free-call-fallback',
    filePath: 'app.py',
    name,
    range: { startLine: line, startCol: 0, endLine: line, endCol: 1 },
    siteKind,
  };
}

describe('summarizeCompetingBindingDrops', () => {
  it('writes a complete empty receipt when no barrier dropped a call', () => {
    const empty = { schemaVersion: 1, complete: true, counts: {}, totalSites: 0 };
    expect(summarizeCompetingBindingDrops([])).toEqual(empty);
    expect(summarizeCompetingBindingDrops([dropped('speedy', 'receiver-unresolved')])).toEqual(
      empty,
    );
  });

  it('marks the receipt incomplete when resolution outcomes were unavailable', () => {
    expect(summarizeCompetingBindingDrops([], false)).toEqual({
      schemaVersion: 1,
      complete: false,
      counts: {},
      totalSites: 0,
    });
  });

  it('counts only call sites dropped at the barrier', () => {
    const summary = summarizeCompetingBindingDrops([
      dropped('speedy'),
      dropped('speedy'),
      dropped('slow'),
      dropped('speedy', 'receiver-unresolved'),
      dropped('speedy', 'competing-binding-barrier', 'read'),
    ]);
    expect(summary).toEqual({
      schemaVersion: 1,
      complete: true,
      counts: { speedy: 2, slow: 1 },
      totalSites: 3,
    });
  });

  it('counts a site recorded under an alias and its source name once', () => {
    const summary = summarizeCompetingBindingDrops([
      dropped('fast_impl', 'competing-binding-barrier', 'call', 900),
      dropped('speedy', 'competing-binding-barrier', 'call', 900),
    ]);
    expect(summary).toEqual({
      schemaVersion: 1,
      complete: true,
      counts: { fast_impl: 1, speedy: 1 },
      totalSites: 1,
    });
  });

  it('caps distinct names and reports the truncation', () => {
    const outcomes = Array.from({ length: MAX_COMPETING_BINDING_NAMES + 1 }, (_, i) =>
      dropped(`name${i}`),
    );
    const summary = summarizeCompetingBindingDrops(outcomes);
    expect(Object.keys(summary.counts)).toHaveLength(MAX_COMPETING_BINDING_NAMES);
    expect(summary.totalSites).toBe(MAX_COMPETING_BINDING_NAMES + 1);
    expect(summary.omittedNames).toBe(1);
  });

  it('looks names up prototype-safely after a JSON round-trip', () => {
    const summary = JSON.parse(JSON.stringify(summarizeCompetingBindingDrops([dropped('speedy')])));
    expect(lookupCompetingBindingDropCount(summary, 'speedy')).toBe(1);
    expect(lookupCompetingBindingDropCount(summary, 'constructor')).toBeUndefined();
    expect(lookupCompetingBindingDropCount(undefined, 'speedy')).toBeUndefined();
  });
});

describe('readCompetingBindingDropSummary', () => {
  const valid = () =>
    JSON.parse(JSON.stringify(summarizeCompetingBindingDrops([dropped('speedy')])));

  it('accepts a persisted receipt, including a complete empty one', () => {
    expect(readCompetingBindingDropSummary(valid())).toEqual(valid());
    const empty = JSON.parse(JSON.stringify(summarizeCompetingBindingDrops([])));
    expect(readCompetingBindingDropSummary(empty)).toEqual(empty);
  });

  it.each([
    ['missing (an index written before the receipt)', undefined],
    ['the pre-receipt shape', { counts: { speedy: 1 }, totalSites: 1 }],
    ['an unknown schema version', { ...valid(), schemaVersion: 2 }],
    ['a non-boolean completeness flag', { ...valid(), complete: 'yes' }],
    ['a non-integer total', { ...valid(), totalSites: 1.5 }],
    ['a negative count', { ...valid(), counts: { speedy: -1 } }],
    ['a zero count', { ...valid(), counts: { speedy: 0 } }],
    ['a string count', { ...valid(), counts: { speedy: '1' } }],
    ['names without sites', { ...valid(), totalSites: 0 }],
    ['sites without names', { ...valid(), counts: {} }],
    ['an omitted-name count below the cap', { ...valid(), omittedNames: 3 }],
    ['an array', []],
  ])('rejects %s', (_label, value) => {
    expect(readCompetingBindingDropSummary(value)).toBeUndefined();
  });
});

describe('probeCompetingBindingBoundaries', () => {
  const persisted = (outcomes: ResolutionOutcome[], inputComplete = true) =>
    JSON.parse(JSON.stringify(summarizeCompetingBindingDrops(outcomes, inputComplete)));

  it('is exact for a complete empty receipt', () => {
    expect(probeCompetingBindingBoundaries(persisted([]), ['speedy', 'run'])).toEqual({
      notes: [],
      competing: 0,
    });
  });

  it.each([
    ['missing', undefined],
    ['invalid', { counts: {}, totalSites: 0 }],
  ])('reports unverified coverage when the receipt is %s', (_label, value) => {
    const result = probeCompetingBindingBoundaries(value, ['speedy']);
    expect(result.competing).toBe(0);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain('was not recorded or its metadata is invalid');
  });

  it('reports partial coverage when the run could not inspect its outcomes', () => {
    const result = probeCompetingBindingBoundaries(persisted([], false), ['speedy']);
    expect(result.competing).toBe(0);
    expect(result.notes).toEqual([expect.stringContaining('coverage is partial')]);
  });

  it('matches drops at any queried name, not only the first', () => {
    const summary = persisted([dropped('run'), dropped('run'), dropped('unrelated')]);
    const result = probeCompetingBindingBoundaries(summary, ['speedy', 'run']);
    expect(result.competing).toBe(2);
    expect(result.notes).toEqual([
      expect.stringContaining('2 call sites invoking `run` were dropped because the name has'),
    ]);
  });

  it('sums several matched names without exceeding the distinct sites dropped', () => {
    const summary = persisted([
      dropped('fast_impl', 'competing-binding-barrier', 'call', 950),
      dropped('speedy', 'competing-binding-barrier', 'call', 950),
      dropped('run', 'competing-binding-barrier', 'call', 951),
    ]);
    const result = probeCompetingBindingBoundaries(summary, ['speedy', 'fast_impl', 'run']);
    expect(result.competing).toBe(2);
    expect(result.notes[0]).toContain('invoking `fast_impl`, `run`, `speedy` were dropped');
    expect(result.notes[0]).toContain('those names have competing bindings');
  });

  it('does not match a name through the prototype', () => {
    const result = probeCompetingBindingBoundaries(persisted([dropped('speedy')]), [
      'constructor',
      'toString',
    ]);
    expect(result).toEqual({ notes: [], competing: 0 });
  });

  it('reports truncation only when a queried name could be among the omitted', () => {
    const outcomes = Array.from({ length: MAX_COMPETING_BINDING_NAMES + 1 }, (_, i) =>
      dropped(`name${i}`),
    );
    const summary = persisted(outcomes);
    const missing = probeCompetingBindingBoundaries(summary, ['absent']);
    expect(missing.notes).toEqual([
      expect.stringContaining('the dropped-call count for `absent` cannot be determined'),
    ]);
    const kept = Object.keys(summary.counts)[0];
    expect(probeCompetingBindingBoundaries(summary, [kept]).notes).toHaveLength(1);
  });

  it('flags drops beyond an incomplete traversal', () => {
    const summary = persisted([dropped('elsewhere')]);
    expect(probeCompetingBindingBoundaries(summary, ['speedy'], false).notes).toEqual([
      expect.stringContaining('traversal was incomplete'),
    ]);
    expect(probeCompetingBindingBoundaries(persisted([]), ['speedy'], false).notes).toEqual([]);
  });

  it('asks nothing of an empty name set', () => {
    expect(probeCompetingBindingBoundaries(undefined, [''])).toEqual({ notes: [], competing: 0 });
  });
});
