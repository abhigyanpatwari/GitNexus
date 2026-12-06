/**
 * Confining parameter rebindings to branch arms stays linear (#4483).
 *
 * Every rebinding of a formal in an arm asks the branch the same questions
 * (which statement last writes the name in each arm, does every arm construct
 * one class). Answering them again per rebinding scanned each arm once per
 * write: 300 writes per arm took about 13 s on a developer machine, against
 * about 0.15 s with one answer per branch and name. The budget sits far from
 * both, and `fastestWithin` makes up to three runs (a first run and at most
 * two retries) and passes on the first one within the budget, so a brief load
 * spike does not fail it; load that slows all three runs past the budget
 * still can.
 */
import { describe, expect, it } from 'vitest';
import type { CaptureMatch } from 'gitnexus-shared';
import { emitPhpScopeCaptures } from '../../../../src/core/ingestion/languages/php/index.js';
import { fastestWithin, timeWork } from '../../../helpers/timing-attempts.js';

const WRITES = 300;

/** Two arms, each writing the formal `$p` `WRITES` times, constructing `first` and `second`. */
function twoArmSource(first: string, second: string): string {
  const arm = (cls: string) =>
    Array.from({ length: WRITES }, () => `$p = new ${cls}(); $p->m();`).join(' ');
  return (
    `<?php\nclass A { public function m() {} }\nclass B { public function m() {} }\n` +
    `function f(A $p, bool $c) { if ($c) { ${arm(first)} } else { ${arm(second)} } $p->m(); }\n`
  );
}

describe('PHP branch rebinding confinement', () => {
  it.each([
    // Only the write that ends each arm continues, typed: both construct `A`.
    { shape: 'the same class', second: 'A', continuations: 2, typed: 2 },
    // Every write continues after the `if`, untyped.
    { shape: 'different classes', second: 'B', continuations: 2 * WRITES, typed: 0 },
  ])(
    `settles ${WRITES} writes per arm constructing $shape in linear time`,
    ({ second, continuations, typed }) => {
      const source = twoArmSource('A', second);
      const { ms, value } = fastestWithin(3_000, () =>
        timeWork(() => () => emitPhpScopeCaptures(source, 'arms.php')),
      );
      expect(ms).toBeLessThan(3_000);
      const resumed = value.filter(
        (match: CaptureMatch) => match['@type-binding.resume'] !== undefined,
      );
      expect(resumed).toHaveLength(continuations);
      expect(resumed.filter((match) => match['@type-binding.untyped'] === undefined)).toHaveLength(
        typed,
      );
    },
    120_000,
  );
});
