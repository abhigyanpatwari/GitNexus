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

describe('PHP callable lexical names', () => {
  it.each([24, 48, 96])('masks only the file variables used by %i pairs of functions', (n) => {
    const ids = Array.from({ length: n }, (_, i) => i);
    const variables = ids.map((i) => `$v${i} = new A();`);
    const functions = ids.map(
      (i) => `function empty_${i}() { return 1; }\nfunction reads_${i}() { return isset($v${i}); }`,
    );
    const source = ['<?php', 'class A {}', ...variables, ...functions].join('\n');
    const masks = emitPhpScopeCaptures(source, 'file.php').flatMap((match) => {
      const names = match['@scope.lexical-names'];
      return names === undefined ? [] : [JSON.parse(names.text) as string[]];
    });
    expect(masks.length).toBe(n);
    expect(masks).toEqual(ids.map((i) => [`$v${i}`]));
  });
});

function nestedArrowSource(names: readonly string[]): string {
  const variables = names.map((name) => `${name} = 1;`).join('\n');
  const arrows = names.map((_, i) => `fn($unused${i} = null) => `).join('');
  const reads = names.map((name) => `${name} ?? 0`).join(', ');
  return `<?php\n${variables}\nfunction enclosed() { return ${arrows}[${reads}]; }\n`;
}

/** Counts actual Set insertions, including copies of file names into temporary scopes. */
function nestedArrowWork(count: number): number {
  const names = Array.from({ length: count }, (_, i) => `$nested_read_${i}`);
  const add = Set.prototype.add;
  let insertions = 0;
  Set.prototype.add = function (value: unknown) {
    if (typeof value === 'string' && value.startsWith('$nested_read_')) insertions++;
    return add.call(this, value);
  };
  let matches: readonly CaptureMatch[];
  try {
    matches = emitPhpScopeCaptures(nestedArrowSource(names), 'arrows.php');
  } finally {
    Set.prototype.add = add;
  }
  const masks = matches.filter((match) => match['@scope.lexical-names'] !== undefined);
  expect(masks.length).toBe(1);
  expect(masks[0]!['@scope.function']?.text).toMatch(/^function enclosed\(/);
  expect(new Set(JSON.parse(masks[0]!['@scope.lexical-names']!.text))).toEqual(new Set(names));
  return insertions;
}

it('forwards free names through nested arrows once to the enclosing function', () => {
  const small = nestedArrowWork(12);
  const large = nestedArrowWork(24);
  expect(large).toBeLessThan(2.5 * small);
});
