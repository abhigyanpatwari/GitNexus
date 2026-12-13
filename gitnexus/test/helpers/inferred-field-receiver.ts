/**
 * Cross-language matrix for #2807: can a class field whose type is INFERRED —
 * from its initializer, or from a constructor call assigned to it — act as a
 * call receiver?
 *
 * ── HOW TO READ A ROW ─────────────────────────────────────────────────────────
 *
 * Every row in every language runs the SAME statement shape,
 * `<receiver>.inner().compute(x)`, and only the receiver FORM varies. The
 * question this file answers is not "did both links resolve" — it is **does an
 * inference-typed field behave like that language's own control row**.
 *
 * That distinction is the whole design. Several languages lose the SECOND link
 * (`Inner.compute`) even for a plain local, because they have no return-type
 * annotation to carry the chain — JavaScript has none at all, and the Python,
 * Dart and PHP fixtures here declare none. That is a separate
 * return-type-inference gap and NOT what #2807 was about. Comparing an inferred
 * field against the language's control row isolates the field-typing question
 * from it; comparing against "both links present" would have falsely accused
 * four languages and falsely cleared none.
 *
 * ── MEASURED STATE ────────────────────────────────────────────────────────────
 *
 *   language    control        inferred field (init)   assigned field (this/self)
 *   ----------  -------------  ----------------------  --------------------------
 *   TypeScript  both links     both links  (#2807)     both links  (#2807)
 *   JavaScript  Outer.inner    Outer.inner (#2807)     Outer.inner (already ok)
 *   Python      Outer.inner    n/a — no field decls    Outer.inner (#2807)
 *   Ruby        both links     n/a — no field decls    both links  (#2807)
 *   Kotlin      both links     both links (was ok)     n/a — needs a type
 *   PHP         Outer.inner    n/a — see below         Outer.inner (was ok)
 *   Dart        Outer.inner    Outer.inner (#2807)     Outer.inner (#2807)
 *   Swift       both links     both links  (#2807)     optional field (#2807)
 *
 * Swift's second link (`Inner.compute`) arrived with #3498, when Swift started
 * walking up to the Module scope for hoisted return types. Dart walks up too
 * since #3498, but its `Outer` rows keep one link: later classes in the Dart
 * fixture redeclare `inner`, which overwrites `Outer.inner`'s hoisted binding,
 * and the owner-checked walk declines rather than borrow another class's type.
 *
 * Shapes marked n/a do not exist in that language: Python and Ruby have no
 * field DECLARATIONS at all (a field is created by assignment, so only the
 * assigned column is meaningful), PHP property initializers accept only
 * constant expressions so `private $p = new Outer();` is not writable, and
 * Kotlin/Swift cannot declare a stored property with neither a type nor an
 * initializer, so their "assigned" shape is always annotated and already
 * resolves through the annotation.
 *
 * Kotlin and PHP were already correct before #2807 and are pinned here so a
 * change to the shared fold cannot regress them unnoticed — the two languages
 * that got receiver typing for free are exactly the ones nobody would think to
 * re-check.
 *
 * ── THE OTHER HALF: A FIELD MUST NOT BE TYPED BY AN ALIEN `this` ─────────────
 *
 * Typing a field from `this.p = new Outer()` is only half the question; the
 * other half is WHICH `this`. The first cut of the TypeScript pattern was
 * context-free, so it typed a class's field from any `this.p = new …` in the
 * file — inside a non-arrow callback, an object-literal method, a static
 * method, or at module top level, none of which are that class's instance. The
 * TypeScript section carries one guard row per shape; see the comment on them.
 * They are written so a regression SWAPS a target rather than emptying the set,
 * because a row that asserts an empty result passes just as well when the
 * fixture stopped working.
 *
 * A `static` member reaches the same Class scope by a SECOND route that has no
 * `this` in it at all — its own declaration. JavaScript and TypeScript keep
 * static and instance members in separate namespaces, so `p = new Outer();
 * static p = new Alien();` is legal and `this.p` is `Outer`; both bindings
 * landed on one scope at one strength and the `>=` tie-break gave the field to
 * whichever matched last. Dart forbids that same-name pair outright, so its
 * version of the defect is a static METHOD's receiver-less write
 * (`libraryZ = Other()`, which in Dart's static scope names a library variable)
 * displacing the constructor's binding. All three languages carry a row, and
 * Dart carries the counterweight too: a static field DECLARATION is read by
 * bare name from instance methods in ordinary Dart, so its binding must survive.
 *
 * ── HOW THE HARD CASES WERE FIXED ─────────────────────────────────────────────
 *
 * Dart is the one language here that writes a field with NO receiver prefix, so
 * `r = Outer()` in a constructor is syntactically identical to assigning a
 * local. It binds only when the class declares that field AND the enclosing
 * member binds no name that shadows it — exactly when Dart itself resolves the
 * bare name to the field. A `this.`-prefixed write needs neither test. The
 * shadowing cases are asserted, not described: a body-local, a formal parameter,
 * a closure parameter, a catch binding and a for-in variable each get a row.
 * "Local declarations" alone was the first attempt and was wrong in both
 * directions — a parameter write retyped the field to the wrong class AND
 * displaced the constructor's correct binding, so the shadow rows below assert
 * the SURVIVING correct target rather than an absence.
 *
 * That shadow set gated WRITES only, which left the mirror-image defect on the
 * READ side: a bare-name read of a shadowing binder the resolver cannot type
 * (`for (final conn in xs) { conn.inner(); }`) walked past the local and picked
 * up the very class binding the write side had just minted, so a missing edge
 * became a WRONG one. The fix publishes `shadows ∩ fields` on the member's
 * Function scope as `Scope.ownsReceivers` (#2701) — the same language-neutral
 * masking primitive TypeScript uses for a non-arrow `this`. Because the receiver
 * walk consults `typeBindings` before the mask at every scope, a shadow the
 * resolver CAN type still wins, which the annotated-parameter and typed-local
 * rows pin. All SEVEN binder shapes the read-side defect was measured in get a
 * row of their own — for-in (`final` and `var`), untyped formal parameter, plain
 * local, catch binding, closure parameter and record pattern — rather than the
 * two it shipped with plus an argument that the rest route through the same
 * enumeration: the grammar-derived coverage test at the bottom of this file
 * gates the PATTERN family only, so it never covered the other four (#2807
 * review, S8). Two costs are taken knowingly and are visible in the rows: the
 * mask is body-wide, so a read of the genuine field elsewhere in a shadowing
 * member loses its edge; and only names the class declares as FIELDS are masked,
 * so the same defect against a library-level variable is still open. Both are
 * recorded on `dartShadowedFieldsCapture` in `languages/dart/captures.ts`.
 *
 * Swift reached parity only once a SEPARATE defect was fixed alongside: its
 * methods are emitted as `Function` nodes while the scope extractor derives
 * `Method` from the declaration anchor, so every label-scoped bridge key missed
 * and two same-named methods in one file collapsed onto whichever registered
 * first — the second method's calls were attributed to the first. That masked
 * this row entirely; Swift's `let p = Outer()` binding had been correct all
 * along.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ResolutionTests } from './resolution-matrix.js';
import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';
import { getRelationships, writeFixtureRepo } from './resolution-graph.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
import { cleanupTempDirSync } from './test-db.js';

/** One receiver form under test, with the exact CALLS targets it emits today. */
interface Row {
  readonly name: string;
  /** Exact node id of the method holding the chained statement. */
  readonly callerId: string;
  /** Every distinct CALLS target id, sorted. */
  readonly targets: readonly string[];
  readonly status: 'resolves' | 'known-gap';
}

export interface LanguageCase {
  readonly language: string;
  readonly file: string;
  readonly source: string;
  readonly rows: readonly Row[];
}

export function registerInferredFields(
  { describe, register, expect, beforeAll, runPipelineFromRepo }: ResolutionTests,
  CASES: readonly LanguageCase[],
) {
  describe('inference-typed field receivers across languages (#2807)', () => {
    const results = new Map<string, PipelineResult>();

    beforeAll(async () => {
      for (const testCase of CASES) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gn-matrix-${testCase.language}-`));
        try {
          writeFixtureRepo(dir, { [testCase.file]: testCase.source });
          // CALLS resolution is complete before the graph phases run and nothing
          // here reads what they produce, so skipping them narrows each run to
          // the phase under test.
          results.set(
            testCase.language,
            await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true }),
          );
        } finally {
          // Not a bare `rmSync`: a pipeline run can still hold a handle open when
          // this fires, which surfaces as EBUSY/EPERM on Windows — `force` does
          // not suppress that — and this suite runs in the sharded Windows CI.
          cleanupTempDirSync(dir);
        }
      }
    }, 600000);

    /**
     * Distinct CALLS target ids emitted by one exact caller, sorted.
     *
     * Deduplicated on purpose: Swift emits the same edge more than once for one
     * call site, and edge MULTIPLICITY is a different question from whether the
     * receiver typed at all. Deduplicating keeps this file measuring the one
     * thing it claims to measure; a multiplicity regression belongs in a test
     * that says so.
     */
    function callTargets(language: string, callerId: string): string[] {
      const result = results.get(language);
      if (result === undefined) throw new Error(`no pipeline result for ${language}`);
      return [
        ...new Set(
          getRelationships(result, 'CALLS')
            .filter((edge) => edge.rel.sourceId === callerId)
            .map((edge) => edge.rel.targetId),
        ),
      ].sort();
    }

    function callerExists(language: string, callerId: string): boolean {
      const result = results.get(language);
      if (result === undefined) throw new Error(`no pipeline result for ${language}`);
      return result.graph.getNode(callerId) !== undefined;
    }

    for (const testCase of CASES) {
      describe(testCase.language, () => {
        // Every row's caller node must exist before any target assertion means
        // anything: an id-scheme change or fixture drift would otherwise turn
        // every row into a silently vacuous empty-vs-empty comparison — which is
        // exactly how a "known gap" row rots into a passing lie.
        register({
          title: 'every row has a live caller node',
          run() {
            const found = Object.fromEntries(
              testCase.rows.map((row) => [row.name, callerExists(testCase.language, row.callerId)]),
            );
            expect(found).toEqual(Object.fromEntries(testCase.rows.map((row) => [row.name, true])));
          },
        });

        for (const row of testCase.rows.filter((r) => r.status === 'resolves')) {
          register({
            title: `${row.name}: resolves`,
            run() {
              expect(callTargets(testCase.language, row.callerId)).toEqual(
                [...row.targets].sort(compareCodeUnits),
              );
            },
          });
        }

        const gaps = testCase.rows.filter((r) => r.status === 'known-gap');
        if (gaps.length > 0) {
          register({
            title: `KNOWN GAP: inference-typed field receivers emit no CALLS edges`,
            run() {
              const observed = Object.fromEntries(
                gaps.map((row) => [row.name, callTargets(testCase.language, row.callerId)]),
              );
              expect(observed).toEqual(Object.fromEntries(gaps.map((row) => [row.name, []])));
            },
          });
        }
      });
    }

    // A whole-matrix guard: the per-language blocks above would all still pass if
    // a language were quietly deleted from CASES, or if a row lost its control.
    // Every language must keep at least one control row that resolves — that is
    // what makes its gap rows mean "broken" rather than "fixture never worked".
    register({
      title: 'every language keeps a resolving control row',
      run() {
        const controls = Object.fromEntries(
          CASES.map((testCase) => [
            testCase.language,
            testCase.rows.some(
              (row) => row.name.startsWith('control') && row.status === 'resolves',
            ),
          ]),
        );
        expect(controls).toEqual(Object.fromEntries(CASES.map((c) => [c.language, true])));
      },
    });
  });
}
