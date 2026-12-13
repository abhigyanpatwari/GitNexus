/**
 * Pipeline-level reproductions from magyargergo's review of #3182, each of
 * which produced an incorrect or missing CALLS edge at 6d3ac0d8:
 *
 *  1. finalize-algorithm.ts:1374 — a function NESTED in another function behind
 *     an `export *` barrel displaced the real exported value of the same name
 *     (0.85 edge to `wrapper.selected`, which is private to `wrapper`).
 *  3. finalize-algorithm.ts:1049 — `export class Unrelated { clash() {} }` in
 *     the barrel made `clash` a local name and switched the star-vs-star
 *     collision check off.
 *  4. free-call-fallback.ts:710 — `alpha(); precise();` vs `precise(); alpha();`
 *     after `import { alpha as precise }` gave different edges for one
 *     dependency. A precisely resolved site proves the edge in either order.
 */
import { describe, expect, it, runPipelineFromRepo } from '../../../support/fixtures.js';
import { runBarrelFixture } from '../../../../../test/helpers/barrel-resolution.js';

const run = runBarrelFixture(runPipelineFromRepo);

describe('#3182 review reproductions', () => {
  it('1. a nested function behind `export *` does not displace the exported value of the same name', async () => {
    const { calls } = await run('nested', {
      'package.json': '{ "name": "r", "private": true }\n',
      'lib.ts': `export function factory() { return () => 1; }\nexport const selected = factory();\nfunction wrapper() { function selected() {} return selected; }\nexport { wrapper };\n`,
      'index.ts': `export * from './lib';\n`,
      'caller.ts': `import { selected } from './index';\nexport function go() { return selected(); }\n`,
    });
    // `selected` is a `const` value (arrow returned by a call) — the graph
    // has no Function node for it, so the honest outcome is NO edge to a
    // callable named `selected`; above all, none to `wrapper`'s private one.
    expect(calls.filter((c) => c.target === 'selected')).toEqual([]);
  }, 120000);

  it('3. a class member in the barrel does not shadow a star-vs-star collision', async () => {
    const { calls, outcomes } = await run('shadow', {
      'package.json': '{ "name": "r", "private": true }\n',
      'a.ts': `export function clash() { return 'a'; }\n`,
      'b.ts': `export function clash() { return 'b'; }\n`,
      'index.ts': `export * from './a';\nexport * from './b';\nexport class Unrelated { clash() { return 0; } }\n`,
      'caller.ts': `import { clash } from './index';\nexport function go() { return clash(); }\n`,
    });
    expect(calls.filter((c) => c.target === 'clash')).toEqual([]);
    expect(outcomes.some((o) => o.kind === 'reexport-ambiguous' && o.name === 'clash')).toBe(true);
  }, 120000);

  it('4. `alpha(); precise();` and `precise(); alpha();` yield the same import-resolved edge', async () => {
    const base = {
      'package.json': '{ "name": "r", "private": true }\n',
      'lib.ts': `export function alpha() { return 1; }\n`,
    };
    const guessFirst = await run('order1', {
      ...base,
      'caller.ts': `import { alpha as precise } from './lib';\nexport function go() { alpha(); precise(); }\n`,
    });
    const preciseFirst = await run('order2', {
      ...base,
      'caller.ts': `import { alpha as precise } from './lib';\nexport function go() { precise(); alpha(); }\n`,
    });
    const expected = [
      {
        target: 'alpha',
        targetId: 'Function:lib.ts:alpha',
        targetFile: 'lib.ts',
        confidence: 0.85,
        reason: 'import-resolved',
      },
    ];
    expect(guessFirst.calls).toEqual(expected);
    expect(preciseFirst.calls).toEqual(expected);
  }, 120000);
});
