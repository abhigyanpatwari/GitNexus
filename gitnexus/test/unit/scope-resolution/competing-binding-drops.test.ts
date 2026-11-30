/**
 * The summary `impact()`/`context()` read to report a lower bound when a
 * competing-binding barrier dropped a free call. Keyed by name, like the
 * unresolved-receiver summary, and counted separately from it. It is also a
 * receipt: a complete empty summary is the only state that reads as exact.
 */

import { describe, it, expect } from 'vitest';
import {
  MAX_COMPETING_BINDING_GROUP_NAMES,
  MAX_COMPETING_BINDING_NAMES,
  competingBindingCoverageComplete,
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
  filePath = 'app.py',
): ResolutionOutcome {
  return {
    kind: 'suppressed',
    reason,
    candidateIds: [],
    phase: 'free-call-fallback',
    filePath,
    name,
    range: { startLine: line, startCol: 0, endLine: line, endCol: 1 },
    siteKind,
  };
}

/** A test drop made in a test file. */
const droppedInTest = (name: string, line = nextLine++): ResolutionOutcome =>
  dropped(name, 'competing-binding-barrier', 'call', line, 'tests/test_app.py');

/** The receipt for drops outside test files, where both views agree. */
const receipt = (view: Record<string, unknown>, complete = true) => ({
  schemaVersion: 1,
  complete,
  ...view,
  excludingTests: view,
});

describe('summarizeCompetingBindingDrops', () => {
  it('writes a complete empty receipt when no barrier dropped a call', () => {
    const empty = receipt({ counts: {}, totalSites: 0 });
    expect(summarizeCompetingBindingDrops([])).toEqual(empty);
    expect(summarizeCompetingBindingDrops([dropped('speedy', 'receiver-unresolved')])).toEqual(
      empty,
    );
  });

  it('marks the receipt incomplete when resolution outcomes were unavailable', () => {
    expect(summarizeCompetingBindingDrops([], false)).toEqual(
      receipt({ counts: {}, totalSites: 0 }, false),
    );
  });

  it('counts only call sites dropped at the barrier', () => {
    const summary = summarizeCompetingBindingDrops([
      dropped('speedy'),
      dropped('speedy'),
      dropped('slow'),
      dropped('speedy', 'receiver-unresolved'),
      dropped('speedy', 'competing-binding-barrier', 'read'),
    ]);
    expect(summary).toEqual(receipt({ counts: { speedy: 2, slow: 1 }, totalSites: 3 }));
  });

  it('counts a site recorded under an alias and its source name once', () => {
    const summary = summarizeCompetingBindingDrops([
      dropped('fast_impl', 'competing-binding-barrier', 'call', 900),
      dropped('speedy', 'competing-binding-barrier', 'call', 900),
    ]);
    expect(summary).toEqual(
      receipt({
        counts: { fast_impl: 1, speedy: 1 },
        totalSites: 1,
        sharedSites: [{ names: ['fast_impl', 'speedy'], sites: 1 }],
      }),
    );
  });

  it('counts a site recorded twice under one name once', () => {
    const summary = summarizeCompetingBindingDrops([
      dropped('speedy', 'competing-binding-barrier', 'call', 901),
      dropped('speedy', 'competing-binding-barrier', 'call', 901),
    ]);
    expect(summary).toEqual(receipt({ counts: { speedy: 1 }, totalSites: 1 }));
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

  it('counts drops in test files in the full view only', () => {
    const summary = summarizeCompetingBindingDrops([
      droppedInTest('speedy'),
      droppedInTest('only_tests'),
      dropped('speedy'),
    ]);
    expect(summary).toEqual({
      schemaVersion: 1,
      complete: true,
      counts: { speedy: 2, only_tests: 1 },
      totalSites: 3,
      excludingTests: { counts: { speedy: 1 }, totalSites: 1 },
    });
  });

  it('looks names up prototype-safely after a JSON round-trip', () => {
    const summary = JSON.parse(JSON.stringify(summarizeCompetingBindingDrops([dropped('speedy')])));
    expect(lookupCompetingBindingDropCount(summary, 'speedy')).toBe(1);
    expect(lookupCompetingBindingDropCount(summary, 'constructor')).toBeUndefined();
    expect(lookupCompetingBindingDropCount(undefined, 'speedy')).toBeUndefined();
  });
});

describe('shared-site groups', () => {
  const persisted = (outcomes: ResolutionOutcome[]) =>
    JSON.parse(JSON.stringify(summarizeCompetingBindingDrops(outcomes)));

  it('counts each site once across a three-name group', () => {
    const summary = persisted([
      dropped('fast_impl', 'competing-binding-barrier', 'call', 960),
      dropped('speedy', 'competing-binding-barrier', 'call', 960),
      dropped('slowpoke', 'competing-binding-barrier', 'call', 960),
      dropped('other', 'competing-binding-barrier', 'call', 961),
    ]);
    expect(summary.sharedSites).toEqual([{ names: ['fast_impl', 'slowpoke', 'speedy'], sites: 1 }]);
    const all = probeCompetingBindingBoundaries(summary, ['fast_impl', 'speedy', 'slowpoke']);
    expect(all.competing).toBe(1);
    expect(all.notes[0]).toContain('1 call site invoking');
    expect(probeCompetingBindingBoundaries(summary, ['speedy', 'other']).competing).toBe(2);
  });

  it('never overstates when shared groups were not all kept', () => {
    const summary = {
      ...persisted([
        dropped('fast_impl', 'competing-binding-barrier', 'call', 970),
        dropped('speedy', 'competing-binding-barrier', 'call', 970),
        dropped('other', 'competing-binding-barrier', 'call', 971),
      ]),
      omittedSharedGroups: 1,
    };
    expect(probeCompetingBindingBoundaries(summary, ['fast_impl', 'speedy']).competing).toBe(1);
  });

  it('counts an oversized name set once however many sites share it', () => {
    const names = Array.from(
      { length: MAX_COMPETING_BINDING_GROUP_NAMES + 1 },
      (_, i) => `name_${String(i).padStart(3, '0')}`,
    );
    const summary = persisted(
      [980, 981].flatMap((line) =>
        names.map((name) => dropped(name, 'competing-binding-barrier', 'call', line)),
      ),
    );
    expect(summary.totalSites).toBe(2);
    expect(summary.sharedSites).toBeUndefined();
    expect(summary.omittedSharedGroups).toBe(1);
    expect(readCompetingBindingDropSummary(summary)).toEqual(summary);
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
    ['a name counted more often than there are sites', { ...valid(), counts: { speedy: 2 } }],
    ['sites without names', { ...valid(), counts: {} }],
    ['an omitted-name count below the cap', { ...valid(), omittedNames: 3 }],
    ['a zero omitted-name count', { ...valid(), omittedNames: 0 }],
    [
      'more names than the cap',
      {
        ...valid(),
        counts: Object.fromEntries(
          Array.from({ length: MAX_COMPETING_BINDING_NAMES + 1 }, (_, i) => [`n${i}`, 1]),
        ),
        totalSites: MAX_COMPETING_BINDING_NAMES + 1,
      },
    ],
    ['an array', []],
    ['an empty shared-site list', { ...valid(), sharedSites: [] }],
    ['a one-name shared group', { ...valid(), sharedSites: [{ names: ['speedy'], sites: 1 }] }],
    [
      'unsorted shared names',
      { ...valid(), sharedSites: [{ names: ['speedy', 'fast_impl'], sites: 1 }] },
    ],
    [
      'more shared sites than sites',
      { ...valid(), sharedSites: [{ names: ['fast_impl', 'speedy'], sites: 2 }] },
    ],
    [
      'a shared group with zero sites',
      { ...valid(), sharedSites: [{ names: ['fast_impl', 'speedy'], sites: 0 }] },
    ],
    [
      'a repeated shared group',
      {
        ...valid(),
        counts: { speedy: 2 },
        totalSites: 2,
        sharedSites: [
          { names: ['fast_impl', 'speedy'], sites: 1 },
          { names: ['fast_impl', 'speedy'], sites: 1 },
        ],
      },
    ],
    ['a zero omitted-group count', { ...valid(), omittedSharedGroups: 0 }],
    ['no view without test files', { ...valid(), excludingTests: undefined }],
    [
      'a malformed view without test files',
      { ...valid(), excludingTests: { counts: { speedy: 2 }, totalSites: 1 } },
    ],
    [
      'more sites without test files than in all',
      { ...valid(), excludingTests: { counts: { speedy: 2 }, totalSites: 2 } },
    ],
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

  it('counts a site shared by several matched names once', () => {
    // Unrelated drops elsewhere keep the repository-wide total above the
    // matched figure, so only the shared-site groups can correct the sum.
    const summary = persisted([
      dropped('fast_impl', 'competing-binding-barrier', 'call', 950),
      dropped('speedy', 'competing-binding-barrier', 'call', 950),
      dropped('run', 'competing-binding-barrier', 'call', 951),
      dropped('elsewhere', 'competing-binding-barrier', 'call', 952),
      dropped('elsewhere', 'competing-binding-barrier', 'call', 953),
    ]);
    expect(summary.totalSites).toBe(4);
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
    expect(probeCompetingBindingBoundaries(summary, ['absent', 'gone']).notes).toEqual([
      expect.stringContaining('dropped-call counts for some names in this query'),
    ]);
  });

  it('sums unshared sites across names and shortens a long name list', () => {
    const names = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
    const summary = persisted(names.map((name) => dropped(name)));
    expect(summary.sharedSites).toBeUndefined();
    const result = probeCompetingBindingBoundaries(summary, names);
    expect(result.competing).toBe(7);
    expect(result.notes).toEqual([
      expect.stringContaining(
        '7 call sites invoking `a1`, `a2`, `a3`, `a4`, `a5` and 2 more were dropped because ' +
          'those names have competing bindings',
      ),
    ]);
  });

  it('flags drops beyond an incomplete traversal', () => {
    const summary = persisted([dropped('elsewhere')]);
    const incomplete = { traversalComplete: false };
    expect(probeCompetingBindingBoundaries(summary, ['speedy'], incomplete).notes).toEqual([
      expect.stringContaining('traversal was incomplete'),
    ]);
    expect(probeCompetingBindingBoundaries(persisted([]), ['speedy'], incomplete).notes).toEqual(
      [],
    );
    // Drops only in test files lie outside a walk that leaves tests out.
    const testsOnly = persisted([droppedInTest('elsewhere')]);
    expect(
      probeCompetingBindingBoundaries(testsOnly, ['speedy'], { ...incomplete, includeTests: false })
        .notes,
    ).toEqual([]);
  });

  it.each([
    ['excluded', [droppedInTest('speedy')], false, 0],
    ['included', [droppedInTest('speedy')], true, 1],
    ['mixed, excluded', [droppedInTest('speedy'), dropped('speedy')], false, 1],
    ['mixed, included', [droppedInTest('speedy'), dropped('speedy')], true, 2],
  ] as const)(
    'counts test-file drops only when tests are included (%s)',
    (_label, outcomes, includeTests, competing) => {
      const result = probeCompetingBindingBoundaries(persisted([...outcomes]), ['speedy'], {
        includeTests,
      });
      expect(result.competing).toBe(competing);
      expect(result.notes).toHaveLength(competing === 0 ? 0 : 1);
    },
  );

  it('reads all drops when the query does not say whether it includes tests', () => {
    const summary = persisted([droppedInTest('speedy')]);
    expect(probeCompetingBindingBoundaries(summary, ['speedy']).competing).toBe(1);
  });

  it('reports truncation from the view the query reads', () => {
    const outcomes = Array.from({ length: MAX_COMPETING_BINDING_NAMES + 1 }, (_, i) =>
      droppedInTest(`name${i}`),
    );
    const summary = persisted(outcomes);
    expect(probeCompetingBindingBoundaries(summary, ['absent']).notes).toHaveLength(1);
    expect(
      probeCompetingBindingBoundaries(summary, ['absent'], { includeTests: false }).notes,
    ).toEqual([]);
  });

  it('asks nothing of an empty name set', () => {
    expect(probeCompetingBindingBoundaries(undefined, [''])).toEqual({ notes: [], competing: 0 });
  });
});

describe('competingBindingCoverageComplete', () => {
  it('certifies a run that inspected every scope-capable file', () => {
    expect(
      competingBindingCoverageComplete({
        resolutionOutcomes: [],
        unavailableScopeLanguageFiles: 0,
        scopeExtractionFailures: [],
      }),
    ).toBe(true);
  });

  it('does not certify a run that skipped files for want of a grammar', () => {
    // The scope phase reports `resolutionOutcomes: []` even when it did not
    // run, so an empty list must not stand in for coverage.
    expect(
      competingBindingCoverageComplete({
        resolutionOutcomes: [],
        unavailableScopeLanguageFiles: 3,
        scopeExtractionFailures: [],
      }),
    ).toBe(false);
  });

  it('does not certify a run that omitted a file after a failed extraction', () => {
    expect(
      competingBindingCoverageComplete({
        resolutionOutcomes: [],
        unavailableScopeLanguageFiles: 0,
        scopeExtractionFailures: ['app.py'],
      }),
    ).toBe(false);
  });

  it('does not certify a run without resolution outcomes', () => {
    expect(
      competingBindingCoverageComplete({
        unavailableScopeLanguageFiles: 0,
        scopeExtractionFailures: [],
      }),
    ).toBe(false);
  });
});
