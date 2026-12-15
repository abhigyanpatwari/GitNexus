/**
 * Edge accounting for interface dispatch through a FIELD receiver (#2834).
 *
 * `this.repo.save(u)` is a dotted receiver, so it takes Case 0 in
 * `receiver-bound-calls.ts`; `r.save(u)` on a parameter is a bare name and
 * takes Case 4. #2829 gave Case 0 the fan-out and subtype closure Case 4
 * already had, and `generic-field-receiver-matrix.test.ts` pins that a field
 * receiver reaches its implementors. It compares targets as a set with one
 * implementor and one call site, so it cannot see two things this file pins:
 *
 *   - the closure: an implementor reached through a sub-interface and one
 *     reached through an abstract base, next to two direct implementors;
 *   - the count: two calls through the same receiver in one caller. Java and
 *     C# set `collapseMemberCallsByCallerTarget`, so they emit one edge per
 *     (caller, target); TypeScript and Kotlin emit one per call site.
 *
 * The collapse flag is per language provider, so each language gets its own
 * fixture. Every type lives in its own file, so a target is named by the file
 * it landed in: the five `save` methods share a name.
 *
 * The parameter caller is the Case 4 control. Its targets must equal the field
 * caller's, which is the Case 0 / Case 4 asymmetry #2813 was filed for.
 */
import path from 'path';
import type { ResolutionTests } from './resolution-matrix.js';
import { getRelationships } from './resolution-graph.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

export interface Fixture {
  language: string;
  files: Record<string, string>;
  /** Files the interface method and its implementations are declared in. */
  targets: string[];
  /** CALLS edges per target for two calls in one caller. */
  edgesPerTarget: 1 | 2;
}

/** Target file of every CALLS edge out of `caller` to the save method, with
 *  multiplicity, sorted. Deliberately not a set: the count is under test. */
function saveTargets(result: PipelineResult, caller: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target.toLowerCase() === 'save')
    .map((edge) => path.basename(edge.targetFilePath))
    .sort();
}

export function registerFieldDispatch(
  { describe, register, expect, useFixture }: ResolutionTests,
  FIXTURES: readonly Fixture[],
  checkRedeclaredField?: (result: () => PipelineResult) => void,
) {
  for (const fixture of FIXTURES) {
    const fieldCaller = fixture.language === 'C#' ? 'RunField' : 'runField';
    const paramCaller = fixture.language === 'C#' ? 'RunParam' : 'runParam';
    const expected = fixture.targets.flatMap((file) =>
      Array.from({ length: fixture.edgesPerTarget }, () => file),
    );

    describe(`${fixture.language} interface dispatch through a field receiver (#2834)`, () => {
      const result = useFixture('field-dispatch-counts', fixture.files, {}, 120000);
      register({
        title: 'reaches the declaration and every implementor, with the expected edge count',
        run() {
          expect(saveTargets(result(), fieldCaller)).toEqual(expected);
        },
      });

      register({
        title: 'gives the parameter receiver the same edges as the field receiver',
        run() {
          expect(saveTargets(result(), paramCaller)).toEqual(saveTargets(result(), fieldCaller));
        },
      });

      checkRedeclaredField?.(result);
    });
  }
}
