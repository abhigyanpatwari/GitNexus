/**
 * A2 — references to a module-scope `const` must produce edges.
 *
 * A constant read only as a BARE IDENTIFIER (`Math.max(LIMIT, n)`, a default
 * parameter value, `return LIMIT`) produced no reference site at all, so
 * "who uses this constant?" — the question behind every dead-code trim and
 * constants refactor — answered with a confident zero rather than "unknown".
 *
 * The registries already accept it (`FIELD_KINDS` includes `Const`) and the
 * scope query already declares it (`@declaration.const`), so this is about the
 * reference SITE existing: JS/TS captured only `@reference.read.member`, which
 * requires a receiver a bare identifier does not have.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  FIXTURES,
  getRelationships,
  hasAccessesAtSite,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import path from 'path';

describe('JavaScript module-scope const references (A2)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-const-references'),
      () => {},
    );
  }, 60000);

  const readersOfConst = (): Set<string> =>
    new Set(
      getRelationships(result, 'ACCESSES')
        .filter((e) => e.target === 'DEFAULT_FETCH_LIMIT')
        .map((e) => e.source),
    );

  it('emits ACCESSES from same-file readers of the const', () => {
    const readers = readersOfConst();
    // fetchAll reads it twice (default param + Math.max); pageSize returns it.
    expect(readers).toContain('fetchAll');
    expect(readers).toContain('pageSize');
  });

  it('emits an edge for the cross-file named-import reader', () => {
    expect(readersOfConst()).toContain('consumerLimit');
  });

  it('does not emit edges to block-local values', () => {
    // The cross-file pass resolves through finalized bindings, which include
    // Const/Variable — block-locals among them. Same-file hits are skipped so
    // an inert local cannot gain an edge and survive pruning.
    const toLocal = getRelationships(result, 'ACCESSES').filter(
      (e) => e.target === 'localScratchValue',
    );
    expect(toLocal).toEqual([]);
  });

  // The out-of-core path (#RV-2). Nothing in the suite exercised
  // `GITNEXUS_DISK_SCOPE_INDEX`, and that is where the module-level set was
  // being built from scope-STRIPPED files: it came out empty, which the filter
  // read as "no def is module-level" and used to drop every
  // `Const`/`Variable`/`Static` ACCESSES edge in the repo — including the ones
  // this suite exists to prove exist. It failed silently, on the path large
  // repos take, and no test could see it.
  //
  // Parity is the assertion: the seal is a memory optimization and must not
  // change a single edge.
  describe('under the out-of-core scope seal', () => {
    let sealed: PipelineResult;

    beforeAll(async () => {
      const prev = process.env.GITNEXUS_DISK_SCOPE_INDEX;
      process.env.GITNEXUS_DISK_SCOPE_INDEX = '1';
      try {
        sealed = await runPipelineFromRepo(
          path.join(FIXTURES, 'javascript-const-references'),
          () => {},
        );
      } finally {
        if (prev === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
        else process.env.GITNEXUS_DISK_SCOPE_INDEX = prev;
      }
    }, 60000);

    const sealedReaders = (): Set<string> =>
      new Set(
        getRelationships(sealed, 'ACCESSES')
          .filter((e) => e.target === 'DEFAULT_FETCH_LIMIT')
          .map((e) => e.source),
      );

    it('keeps the const edges the unsealed run produced', () => {
      expect([...sealedReaders()].sort()).toEqual([...readersOfConst()].sort());
    });

    // WHOLESALE parity, not one field's readers.
    //
    // The two assertions around this one each pin a single name, and that is how
    // a second instance of the same defect got in: a different consumer of
    // `parsed.scopes` (`buildDirectImportMap`) was also reading scope-stripped
    // files under the seal, tier-2 import narrowing died repo-wide, and every
    // targeted assertion here still passed because none of them covered a
    // narrowed name. Comparing the whole ACCESSES set is the only shape that
    // notices a loss nobody thought to name.
    //
    // Reported as a sorted diff rather than a bare count so a failure says WHICH
    // edges moved.
    it('produces an identical ACCESSES edge set to the unsealed run', () => {
      const edgeSet = (r: PipelineResult): string[] =>
        getRelationships(r, 'ACCESSES')
          .map((e) => `${e.source} -> ${e.target} (${e.rel.reason})`)
          .sort();
      const unsealed = edgeSet(result);
      // Guard the guard: an empty set on both sides would compare equal and
      // assert nothing.
      expect(unsealed.length).toBeGreaterThan(0);
      expect(edgeSet(sealed)).toEqual(unsealed);
    });

    it('still withholds the block-local edge', () => {
      // The filter must fail OPEN when scopes are unavailable, not be disabled:
      // the block-local exclusion is a correctness property, not an optimization.
      const toLocal = getRelationships(sealed, 'ACCESSES').filter(
        (e) => e.target === 'localScratchValue',
      );
      expect(toLocal).toEqual([]);
    });
  });

  it('targets the Const node itself, not a same-named local', () => {
    const toConst = getRelationships(result, 'ACCESSES').filter(
      (e) => e.target === 'DEFAULT_FETCH_LIMIT',
    );
    expect(toConst.length).toBeGreaterThan(0);
    for (const e of toConst) {
      expect(e.targetLabel).toBe('Const');
      expect(e.targetFilePath).toContain('config.js');
    }
  });
});

for (const ext of ['js', 'jsx', 'ts', 'tsx']) {
  it(
    'reads array elements at their own sites and excludes binding patterns in ' + ext,
    async () => {
      const reader = 'reader.' + ext;
      const config = ext.startsWith('t') ? 'config.ts' : 'config.js';
      await assertCachedCalls(
        {
          [config]: 'export const LIMIT = 3;',
          'decoy.js': 'export const REMOTE = 1; export const LIMIT = 4;',
          [reader]: String.raw`import { LIMIT as REMOTE } from './config.js';
const LIMIT = 7;
export function values() { return [LIMIT,, [REMOTE], REMOTE, \u0052EMOTE]; }
export function shadow(REMOTE) { return [REMOTE]; }
export function declared(input) { const [REMOTE] = input; return [REMOTE]; }
export function assigned(input) { let REMOTE; [REMOTE] = input; }`,
        },
        [],
        (graph) => {
          const source = 'Function:' + reader + ':values';
          const local = 'Const:' + reader + ':LIMIT';
          const remote = 'Const:' + config + ':LIMIT';
          expect(getRelationships(graph, 'ACCESSES')).toHaveLength(4);
          expect(hasAccessesAtSite(graph, source, local, 3, 35)).toBe(true);
          for (const col of [44, 53, 61])
            expect(hasAccessesAtSite(graph, source, remote, 3, col)).toBe(true);
        },
      );
    },
  );
}
