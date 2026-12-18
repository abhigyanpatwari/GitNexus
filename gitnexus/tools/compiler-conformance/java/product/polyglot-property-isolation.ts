/**
 * RV-5 — unique-name property inference must not cross a language boundary.
 *
 * The pass indexed `Property` nodes from the whole shared graph. Per-language
 * gating (`fieldFallbackOnMethodLookup`) decides whether the pass RUNS for a
 * language; it never restricted which nodes could be TARGETS. So the only
 * carrier of a name might be in another language entirely, and a read here
 * resolved to it on name uniqueness alone — no owner, no file, no call path.
 *
 * Confidence does not mitigate it: `minConfidence` defaults to 0, so a consumer
 * gets the edge unless it opts out explicitly.
 *
 * Every other fixture is single-language, so this could not be caught by
 * construction anywhere in the suite.
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import path from 'node:path';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';

const FIXTURES = path.resolve(import.meta.dirname, '../../../../test/fixtures/lang-resolution');

describe('cross-language property inference (RV-5)', () => {
  let result: PipelineResult;

  before(
    async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'polyglot-property-isolation'),
        () => {},
      );
    },
    { timeout: 60000 },
  );

  const readersOf = (field: string): string[] =>
    getRelationships(result, 'ACCESSES')
      .filter((e) => e.target === field)
      .map((e) => e.source);

  it('does not link a JS read to a Java field of the same name', () => {
    assert.ok(!readersOf('loyaltyPointsBalance').includes('renderLoyalty'));
  });

  // The SAME boundary, reached through the other pass. `renderLoyalty` above has
  // an untyped receiver, so it routes through unique-name inference — the pass
  // this fixture was written to police. Typing the receiver by construction
  // routes an identical read through `return-shape-members.ts` instead, which
  // consumed the same whole-graph index with no language restriction and emitted
  // at 0.9 rather than 0.5 — the PRECISE tier, where a `minConfidence` floor
  // cannot filter the result out.
  //
  // Note WHY a same-file check was not enough here. `new Loyalty()` types the
  // receiver through the shared class registry, which is polyglot, so the
  // producer resolves into `Loyalty.java` and its member genuinely lives in that
  // same file. File equality is satisfied; only the language restriction stops
  // the edge.
  describe('the bound-receiver path (review finding 2)', () => {
    const targetsOf = (source: string): string[] =>
      getRelationships(result, 'ACCESSES')
        .filter((e) => e.source === source)
        .map((e) => e.targetFilePath ?? '');

    it('never reaches the Java field through the bound path', () => {
      // Asserted on TARGET FILE, not on absence of the name: the leak this
      // catches is an edge that exists and points into another language, which
      // a name-only assertion would not distinguish from a correct local edge.
      assert.equal(
        targetsOf('readsBoundLoyalty').some((f) => f.includes('Loyalty.java')),
        false,
      );
    });
  });

  // The other half: restricting by language must not disable the pass.
  it('still resolves a same-language unique name', () => {
    assert.ok(readersOf('jsOnlyThreshold').includes('readsJsOnly'));
  });

  // R3-1. Declining is correct; being SILENT about declining is not. An empty
  // result here is byte-identical to "this field is unused", and the difference
  // matters enormously — one says look elsewhere, the other says delete it.
  // Reported out-of-sample: six fields in the reporting repo whose only
  // definitions are TypeScript answered 0 for every backend read.
  describe('reports the cross-language anchor (R3-1)', () => {
    // NO `if (undefined) return` escape here. An earlier version of these
    // assertions read the fact off a `scopeResolution` field that does not
    // exist on PipelineResult, so every one of them bailed at that guard and
    // passed with the production code deleted. The field is now published, and
    // asserting it is present is the first thing these check.
    const inference = (): NonNullable<PipelineResult['propertyInference']> => {
      const v = result.propertyInference;
      assert.notEqual(v, undefined);
      return v!;
    };

    it('counts the sites it declined for language reasons', () => {
      assert.ok(inference().crossLanguage > 0);
    });

    it('names the field and the language its anchor actually lives in', () => {
      const hit = inference().crossLanguageNames.find((e) => e.name === 'loyaltyPointsBalance');
      assert.notEqual(hit, undefined);
      // The actionable half: not just "we declined" but "look in Java".
      assert.ok(hit?.languages?.includes('java'));
    });

    // Ambiguity and cross-language are different failures with different
    // remedies — better receiver typing versus an anchor in this language — so
    // collapsing them would tell a reader the wrong thing to do.
    it('does not count a cross-language decline as an ambiguity', () => {
      assert.ok(!inference().ambiguousNames.includes('loyaltyPointsBalance'));
    });

    // The MIRROR, found by asking what else shares this shape rather than
    // waiting for it to be reported. TypeScript opts out of name inference
    // (`fieldFallbackOnMethodLookup: false`) because a type system should
    // answer precisely — that stays. But skipping the pass wholesale also
    // skipped its reporting, so a TypeScript read anchored only in JavaScript
    // gave the identical silent empty this whole item is about.
    //
    // Detection is not inference: counting what could not be linked asserts
    // nothing about what it means, so the opt-out loses nothing.
    it('reports the same fact for a language that opts OUT of name inference', () => {
      const hit = inference().crossLanguageNames.find((e) => e.name === 'jsOnlyThreshold');
      assert.notEqual(hit, undefined);
      assert.ok(hit?.languages?.includes('javascript'));
    });

    // The assertion that makes `reportOnly` load-bearing. The cross-language
    // case cannot show it — the language filter blocks those edges anyway — so
    // this is a SAME-language TypeScript read that name inference could link,
    // and which `fieldFallbackOnMethodLookup: false` forbids linking. Running
    // the pass for reporting must not quietly re-enable inference.
    it('still emits no edge for the opted-out language', () => {
      assert.ok(!readersOf('tsOnlyBudget').includes('readsTsOnly'));
      assert.ok(!readersOf('jsOnlyThreshold').includes('renderJsOnly'));
    });
  });
});
