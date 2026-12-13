/**
 * Cross-language matrix for #2833: can a class field whose declared type carries
 * a TYPE ARGUMENT (`repo: Repo<User>`) act as a call receiver?
 *
 * ── HOW TO READ A ROW ─────────────────────────────────────────────────────────
 *
 * Every language runs the same two statements — one call through a field whose
 * type is generic, one through a field whose type is not — and the question is
 * never "did edges appear" but **does the generic field behave like that
 * language's own control field**. Languages differ in how many edges one call
 * site produces (an interface receiver fans out to its implementations since
 * #2829/#2842; a concrete receiver does not), so an absolute count would accuse
 * and clear the wrong languages. The control row is the yardstick.
 *
 * ── WHY THE LANGUAGES SPLIT ───────────────────────────────────────────────────
 *
 * A field receiver is spelled `this.repo` — dotted — so it types through the
 * receiver-chain fold and the text cascade, both of which reach
 * `findClassBindingInScope`, which has no notion of type arguments. A local or a
 * parameter of the IDENTICAL type is a bare name, so it types through Case 4 and
 * `resolveClassBindingForName`, which strips them. That asymmetry is #2833, and
 * it is the same shape as #2813/#2829 (Case 0 lacked Case 4's fan-out) and
 * #2832/#2842 (Case 3b lacked it too): a property of how the receiver is
 * SPELLED rather than of what it resolves to.
 *
 * Six languages never reach that asymmetry because they erase type arguments at
 * INTERPRET time — `java/interpret.ts` runs `stripGeneric` over the annotation
 * (F41, #1928) and Swift does the same — so their `rawName` is already `Repo`.
 * TypeScript, C# and Python do not: their `stripGeneric` is a container
 * ALLOW-LIST (`Promise<X>`, `Array<X>`, `list[X]`…) that returns the type
 * ARGUMENT, and a user-defined `Repo<User>` matches nothing in it, so the
 * literal spelling survives into a lookup that binds nothing.
 *
 * Python was affected twice over: it spells type application with SQUARE
 * brackets (`Repo[User]`), and the generic branch of the shared lookup is gated
 * on `.includes('<')`. That is why Python lost its local and parameter rows too,
 * where TypeScript and C# kept theirs, and why the shared lookup change alone
 * did not lift it. Its interpreter now reduces a subscripted type its container
 * allow-lists do not claim to the base name — the same rule Java and Swift
 * already applied to `<…>`.
 *
 * C++ failed for a third reason entirely, and it was a CAPTURE gap rather than a
 * resolution one: all three `field_declaration` type-binding rules required
 * `type: (type_identifier)`, so `Repo<User> repo;` — a `template_type` — matched
 * none of them and the member got no type binding at all. Both spellings failed
 * while a LOCAL of the same type resolved, because the local declaration rules
 * had gained their `template_type` variant long ago. Three mirrored rules close
 * the bare spelling. The QUALIFIED spelling (`std::vector<Item>`, `ns::Address`)
 * is a `qualified_identifier` WRAPPING either node, so it matched none of the
 * six — GENERIC OR NOT, which is why `std::string name;` bound nothing either —
 * and three further rules match that outer node directly. Matching the outer
 * node rather than enumerating the inner one is what makes them depth-agnostic:
 * there is no longer a qualifier depth at which a member field stops being
 * captured, and `cppQualifiedTail` in `interpret.ts` reduces `a::b::c::Deeper<T>`
 * to `Deeper<T>` the way the bare spelling already resolved.
 *
 * ── MEASURED STATE (all rows below are measured, none predicted) ─────────────
 *
 *   language     generic field   why
 *   -----------  --------------  ------------------------------------------
 *   TypeScript   fixed           shared lookup now generic-aware
 *   C#           fixed           same
 *   C++          fixed           + new template_type/qualified field captures
 *   Python       fixed           + base-name erasure for `Name[...]`
 *   Java         already ok      erases generics at interpret time
 *   Kotlin       already ok      same
 *   Go           fixed           + generic-interface instantiation fan-out
 *   Rust         already ok      erases generics at interpret time
 *   Swift        already ok      same
 *   Dart         already ok      same
 *   JavaScript   fixed           + `@type {Repo<User>}` docblock field capture
 *   PHP          fixed           + `@var Repo<User>` docblock property capture;
 *                                its native typed property has no generic syntax
 *   Ruby, C,     n/a             no generics in the language
 *   COBOL
 *
 * ── BASE-NAME ERASURE IS THE WIDEST STEP HERE, AND IT IS GROUNDED ────────────
 *
 * Reaching a declaration by NAME ALONE binds whatever the workspace happens to
 * declare under that name, so a third-party `Mapped[User]` beside an unrelated
 * workspace `class Mapped` would become a confident WRONG edge — strictly worse
 * than the missing one it replaced. `resolveClassBindingForName` therefore
 * admits an erased base name only on grounds that connect the SITE to the
 * declaration (the scope chain binds the name; the declaration is in the same
 * file; the index proves the name is a template family; the file has no
 * cross-file class channel to be absent from). `py-erased-grounding` pins the
 * refusal, including a compound receiver head: an unresolved import of `Mapped`
 * blocks the unrelated workspace class throughout `m.inner.ping()` as well.
 * `py-generic-grounding-mirrors` and the `-crossfile` rows pin visible declarations.
 * `cpp-csharp-index-channel` checks a textual include and C# namespace visibility.
 *
 * ── GAPS THIS FILE ONCE PINNED, NOW CLOSED ───────────────────────────────────
 *
 * Every one of these was a measured empty row here, each with a CONTROL that
 * failed identically — which is what classified it as a gap in some other
 * mechanism rather than in generic typing. The mechanism named is what closed
 * it, and every row below is now asserted non-empty:
 *
 *   - C++ `this->field.m()` emitted nothing even for a NON-generic field: a
 *     `this`-head seed gap. The compound fold now seeds the head from the
 *     enclosing class for a language that sets `resolveThisViaEnclosingClass`
 *     (`cpp-this-head-field`).
 *   - JavaScript `@type {…}` and PHP `@var …` docblock field types bound nothing
 *     at all — the only way either language can spell a field's type at all in
 *     the generic case. Both now synthesize the same annotation-strength binding
 *     the native syntax emits (`js-docblock-field`, `php-docblock-property`).
 *   - A STATIC/class-level member receiver (`Holder.repo.save(u)`) emitted
 *     nothing, and so did `Holder.plain.save(u)`. Case 6 types the receiver off
 *     the static field DEF, which is the thing a per-scope `typeBindings` map
 *     cannot hold for a class declaring both a static and an instance member of
 *     one name (`ts-reach-shapes`, `kotlin-companion-static-member`).
 *   - A C++ generic field qualified THREE deep was not captured; that was the
 *     cost of one query pattern per qualifier depth, and the depth-agnostic
 *     rules removed the boundary rather than raising it
 *     (`cpp-qualified-generic-field`, now pinned at depth 3 AND 4).
 *   - A C++ PRIMARY template did not bind cross-file when the instantiating file
 *     named it nowhere lexically. The base-name route now re-decides over the
 *     declarations that pin no template arguments of their own, and exactly one
 *     of the two `Vec` declarations does (`cpp-spec-cross-file`).
 *   - A workspace `class T` shadowed a type PARAMETER named `T` and answered for
 *     it. Declarations now carry their declared `typeParameters`, and a name a
 *     lexically enclosing declaration binds as a parameter is refused
 *     (`neg-type-parameter`).
 *
 * ── DELIBERATE LIMITS STILL PINNED HERE ──────────────────────────────────────
 *
 * These rows are NOT gaps waiting to be closed. Each states a decision, and
 * changing one is a semantics change to argue for, not a bug to fix quietly:
 *
 *   - C++ partial-specialization SELECTION resolves to the PRIMARY template.
 *     Selecting `Vec<T*>` for `Vec<int*>` needs template-argument DEDUCTION,
 *     ruled out of scope; what IS pinned is that the answer does not depend on
 *     declaration order (`cpp-partial-spec-*`).
 *   - `std::unique_ptr<Payload>` types to `unique_ptr`, NOT to the pointee.
 *     Smart-pointer transparency is not applied on this path.
 *   - Qualified C++ member IDs now carry their enclosing namespace path (#2874);
 *     `cpp-spec-lexical-shadowing` keeps its two `Box<bool>` declarations in
 *     two files (`global.cpp` and `ns.cpp`) matching its cross-file setup.
 *
 * ── THE NEGATIVE CONTROLS ─────────────────────────────────────────────────────
 *
 * Erasing `Repo<User>` to `Repo` is right for finding a DECLARATION — one
 * declaration serves every instantiation in each language here. Four shapes must
 * not be swept up with it, and each gets a row:
 *
 *   - A bare TYPE PARAMETER (`class Box<TItem> { t: TItem }`) denotes no
 *     declaration at all. Inventing one is a false edge, which is strictly worse
 *     than the missing edge #2833 is about. `Box2<T>` beside a workspace class
 *     literally named `T` is the hard case, because `T` carries no type
 *     arguments and so never enters the generic path at all — visibility was
 *     never the defect, and no grounding rule could have declined it. Only the
 *     enclosing declaration's own parameter list records that the name means
 *     something else here.
 *   - A C++ explicit specialization (`template<> struct Vec<bool>`) genuinely IS
 *     a different class from the primary template. Erasing to `Vec` before
 *     trying an exact argument match would silently retarget it, which is why
 *     `resolveClassBindingForName` matches `templateArguments` FIRST and only
 *     then falls back to the base name — and why, when the base-name walk lands
 *     on a declaration that pinned arguments the caller did NOT write, it
 *     re-decides over the parameterized declarations instead of keeping it.
 *     Without that last step the answer depended on SOURCE ORDER: `Vec<int> vi`
 *     bound `Vec<bool>` when the specialization happened to be written above the
 *     primary. `cpp-spec-order-*` pins both arrangements.
 *   - A workspace class whose name collides with a CONTAINER
 *     (`class Map` beside `m: Map<string, User>`) now binds where it did not
 *     before, because base-name erasure reaches it. `container-name-collision`
 *     makes that policy visible instead of accidental, and the C++ qualified
 *     rows state the same policy for `std::string name;` when the workspace
 *     really does declare a `string`.
 *   - Go interface satisfaction against a generic interface is SUBSTITUTION, not
 *     erasure: `Repo[Order]` instantiates to `Save(x Order)`, which an
 *     implementor of `Save(x User)` does not satisfy and must not fan out to
 *     (`go-instantiation-mismatch`).
 *
 * A BOUNDED type parameter (`T extends Repo`) now resolves through its bound,
 * because the parameter list that declines the unbounded case carries the bound
 * with it. The row asserts the fan-out that the bound's own field produces,
 * beside that sibling in the same fixture, so neither can be the sound of a
 * fixture that stopped parsing.
 *
 * ── WHY THIS IS STILL ONE FILE ────────────────────────────────────────────────
 *
 * Five assertions at the bottom read the whole matrix rather than one case: the
 * pairing-completeness gate, the control/generic pairing sweep, the
 * control-non-emptiness sweep, the duplicate-edge sweep, and the C++
 * source-order property (which is only meaningful as an equality between two
 * separately-built fixtures). Splitting out, say, a `-cpp` sibling would either
 * duplicate those sweeps or drop the cases they cover, and a matrix whose sweeps
 * do not see every row is the thing this file exists to prevent. The cost is
 * linear in cases — one pipeline run each, in one vitest worker — not quadratic,
 * so the file grows in wall time the way a list does, not the way a matrix does.
 *
 * The pairing sweep is DERIVED from `Row.pairsWith` rather than restated in a
 * list of its own, and the gate makes every case declare either a pair or an
 * `unpaired` reason. A second hand-maintained list of caller names is exactly
 * the way a case gets quietly left out of a sweep this file says nothing may be
 * left out of — measured, 19 of the 41 cases were.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ResolutionTests } from './resolution-matrix.js';
import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';
import { getRelationships, writeFixtureRepo } from './resolution-graph.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
import { cleanupTempDirSync } from './test-db.js';

/** One measured call site: the method the call is written in, and every distinct
 *  CALLS target it emits, by node id. */
interface Row {
  /** Simple name of the enclosing method — resolved to a node at run time so no
   *  id scheme is hard-coded on the CALLER side. */
  readonly caller: string;
  /** Sorted, deduplicated target node ids AS MEASURED TODAY. An EMPTY array is
   *  only ever written next to a `caller` the suite has separately proven
   *  exists, in a fixture some other row proves resolved, so an empty
   *  expectation can never pass vacuously. */
  readonly targets: readonly string[];
  readonly note: string;
  /** `caller` of the CONTROL row this one is measured against, when this row is
   *  a generic (or otherwise-decorated) receiver with a plain counterpart in the
   *  same fixture. The control/generic sweep near the bottom of this file is
   *  DERIVED from these, so a pairing lives beside the fixture it pairs and
   *  cannot be forgotten in a second list. */
  readonly pairsWith?: string;
  /** Set only where the pair is a PINNED NON-MATCH — the generic row must NOT
   *  emit as many targets as its control. States a decision; see the row note
   *  for the argument. Absent means "matches", which is what every other pair
   *  claims. */
  readonly matchesControl?: false;
}

export interface Case {
  readonly name: string;
  readonly file: string;
  readonly source: string;
  /** Further files in the same fixture repo, for the shapes a single file
   *  cannot express: a declaration split across files, a specialization
   *  declared away from its instantiation, or two languages whose answers are
   *  compared side by side. Written after `file`, in literal order. */
  readonly extraFiles?: Readonly<Record<string, string>>;
  readonly rows: readonly Row[];
  /** Why NO row of this case carries `pairsWith`, for the cases the
   *  control/generic sweep cannot measure. Required whenever the case has no
   *  paired row, and asserted below: an omission has to be a sentence someone
   *  wrote, not a case that quietly fell out of the sweep. */
  readonly unpaired?: string;
}

export function registerGenericFields(
  { describe, register, expect, beforeAll, runPipelineFromRepo }: ResolutionTests,
  CASES: readonly Case[],
  checkSpecializations?: (callTargets: (name: string, caller: string) => string[]) => void,
) {
  describe('generic-typed field receivers across languages (#2833)', () => {
    const results = new Map<string, PipelineResult>();

    beforeAll(async () => {
      for (const testCase of CASES) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gn-2833-${testCase.name}-`));
        try {
          writeFixtureRepo(dir, {
            [testCase.file]: testCase.source,
            ...(testCase.extraFiles ?? {}),
          });
          // CALLS resolution is complete before the graph phases run and nothing
          // here reads what they produce, so skipping them narrows each run to the
          // phase under test.
          results.set(
            testCase.name,
            await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true }),
          );
        } finally {
          // Not a bare `rmSync`: a pipeline run can still hold a handle open when
          // this fires, which surfaces as EBUSY/EPERM on Windows — `force` does
          // not suppress that — and this suite runs in the sharded Windows CI.
          // One fixture repo (each with its own LadybugDB) per CASE, so without
          // this the suite leaks 41 of them per run.
          cleanupTempDirSync(dir);
        }
      }
    }, 1800000);

    function resultFor(name: string): PipelineResult {
      const result = results.get(name);
      if (result === undefined) throw new Error(`no pipeline result for ${name}`);
      return result;
    }

    /** Node ids of every function-like node whose simple name is `caller`.
     *  Returned as a list so the suite can assert there is exactly ONE — an id
     *  scheme change or fixture drift would otherwise turn a row into a
     *  vacuous empty-vs-empty comparison, which is how a pinned gap rots into a
     *  passing lie. */
    function callerIds(name: string, caller: string): string[] {
      const ids: string[] = [];
      resultFor(name).graph.forEachNode((node) => {
        if (node.properties.name === caller) ids.push(node.id);
      });
      return ids.sort();
    }

    /** Every CALLS target id emitted by the one node named `caller`, sorted and
     *  WITH multiplicity. Row assertions use the deduplicated view below; the
     *  duplicate sweep at the bottom of this file is the only reader of this one,
     *  and exists so that deduplicating cannot hide a double-emit regression. */
    function rawCallTargets(name: string, caller: string): string[] {
      const ids = new Set(callerIds(name, caller));
      return getRelationships(resultFor(name), 'CALLS')
        .filter((edge) => ids.has(edge.rel.sourceId))
        .map((edge) => edge.rel.targetId)
        .sort();
    }

    /** Distinct CALLS target ids emitted by the one node named `caller`, sorted.
     *  Edge MULTIPLICITY is a different question from whether the receiver typed
     *  at all, and every row here asks the second one. */
    function callTargets(name: string, caller: string): string[] {
      return [...new Set(rawCallTargets(name, caller))].sort();
    }

    for (const testCase of CASES) {
      describe(testCase.name, () => {
        register({
          title: 'every row names exactly one live caller node',
          run() {
            const found = Object.fromEntries(
              testCase.rows.map((row) => [row.caller, callerIds(testCase.name, row.caller).length]),
            );
            expect(found).toEqual(Object.fromEntries(testCase.rows.map((row) => [row.caller, 1])));
          },
        });

        for (const row of testCase.rows) {
          register({
            title: `${row.caller}: ${row.note}`,
            run() {
              expect(callTargets(testCase.name, row.caller)).toEqual(
                [...row.targets].sort(compareCodeUnits),
              );
            },
          });
        }
      });
    }

    // A generic-typed field must not merely emit SOMETHING — it must emit exactly
    // as many targets as the SAME language's non-generic control field. Asserted
    // across the whole matrix in one place so adding a language cannot quietly
    // skip it, and DERIVED from the rows rather than restated: a second
    // hand-maintained list of caller names is exactly how a case gets left out of
    // a sweep the file's own header says nothing may be left out of (measured:
    // 19 of 41 cases had no entry in that list). Keyed by case AND generic
    // caller, because one case can pin several pairs (the C++ pointer/reference
    // forms, and the two languages of a shared fixture); `matchesControl: false`
    // on a row is what makes a pinned NON-match visible in the expectation.
    const PAIRED: readonly {
      readonly name: string;
      readonly control: string;
      readonly generic: string;
      readonly matches: boolean;
    }[] = CASES.flatMap((testCase) =>
      testCase.rows.flatMap((row) =>
        row.pairsWith === undefined
          ? []
          : [
              {
                name: testCase.name,
                control: row.pairsWith,
                generic: row.caller,
                matches: row.matchesControl ?? true,
              },
            ],
      ),
    );

    // The derivation above can only sweep a case that CLAIMS a pair, so this is
    // the gate that keeps "no pair" a decision instead of an oversight: every
    // case must either carry a `pairsWith` row or state in `unpaired` why the
    // control/generic yardstick does not apply to it — and never both, which
    // would be a case arguing with itself. A count of 0 is the omission this
    // exists to catch; a count of 2 is a contradiction.
    register({
      title: 'every case is either swept as a control/generic pair or says why it is not',
      run() {
        const classified = Object.fromEntries(
          CASES.map((testCase) => [
            testCase.name,
            [
              testCase.rows.some((row) => row.pairsWith !== undefined),
              testCase.unpaired !== undefined,
            ].filter(Boolean).length,
          ]),
        );
        expect(classified).toEqual(Object.fromEntries(CASES.map((testCase) => [testCase.name, 1])));

        // A `pairsWith` naming a caller no row of the same case declares would sweep
        // a control that does not exist, which reads as an ordinary count mismatch
        // rather than as the typo it is.
        const danglingControls: string[] = [];
        for (const { name, rows } of CASES) {
          const callers = new Set(rows.map((row) => row.caller));
          for (const { caller, pairsWith } of rows) {
            if (pairsWith !== undefined && !callers.has(pairsWith))
              danglingControls.push(`${name}/${caller} -> ${pairsWith}`);
          }
        }
        expect(danglingControls).toEqual([]);
      },
    });

    const pairKey = (pair: { readonly name: string; readonly generic: string }): string =>
      `${pair.name}/${pair.generic}`;

    register({
      title:
        'each language generic field matches (or, where pinned, does not match) its own control row',
      run() {
        const observed = Object.fromEntries(
          PAIRED.map((p) => [
            pairKey(p),
            callTargets(p.name, p.generic).length === callTargets(p.name, p.control).length,
          ]),
        );
        expect(observed).toEqual(Object.fromEntries(PAIRED.map((p) => [pairKey(p), p.matches])));
      },
    });

    // Every control row must emit SOMETHING. Without this, a fixture that stopped
    // parsing would make the comparison above pass by emptying both sides — the
    // exact way a matrix rots into a green lie.
    register({
      title: 'every control row emits at least one edge',
      run() {
        const observed = Object.fromEntries(
          PAIRED.map((p) => [pairKey(p), callTargets(p.name, p.control).length > 0]),
        );
        expect(observed).toEqual(Object.fromEntries(PAIRED.map((p) => [pairKey(p), true])));
      },
    });

    checkSpecializations?.(callTargets);

    // `callTargets` deduplicates, which is right for the question every row asks
    // and wrong as a blanket policy: a language that started emitting each CALLS
    // edge twice would go unnoticed. This is the counterweight — the number of
    // SURPLUS edges (raw minus distinct) summed over a case's rows, pinned per
    // case. Anything not listed must be exactly zero, so a new duplicate anywhere
    // fails here even though the rows themselves stay green.
    //
    // MEASURED: the map is EMPTY. The dedup was originally justified by Swift
    // emitting the same edge twice for one call site — no fixture in this file
    // reproduces that, Swift's included, so every case is pinned at zero surplus
    // rather than the dedup being excused wholesale on one language's behalf. If
    // a Swift shape that really does double-emit is added here, pin it as a
    // number on that case and leave every other case at zero.
    const SURPLUS_EDGES: Readonly<Record<string, number>> = {};

    register({
      title: 'no case emits a CALLS edge more than once per call site, except where pinned',
      run() {
        const observed = Object.fromEntries(
          CASES.map((testCase) => [
            testCase.name,
            testCase.rows.reduce(
              (surplus, row) =>
                surplus +
                rawCallTargets(testCase.name, row.caller).length -
                callTargets(testCase.name, row.caller).length,
              0,
            ),
          ]),
        );
        expect(observed).toEqual(
          Object.fromEntries(
            CASES.map((testCase) => [testCase.name, SURPLUS_EDGES[testCase.name] ?? 0]),
          ),
        );
      },
    });
  });
}
