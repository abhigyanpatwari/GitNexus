import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  createCallableFixtures,
  callableCallSiteLines,
  callsFrom,
} from '../../helpers/callable-value-flow.js';
import { assert, describe, expect, it } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import { providers } from '../../../src/core/ingestion/languages/index.js';
import { getRelationships, runPipelineFromRepo } from '../../integration/resolvers/helpers.js';

type CallableFlowCoverage = 'conformance' | 'matrix' | 'not-applicable';

const CALLABLE_FLOW_PROVIDER_COVERAGE = {
  [SupportedLanguages.JavaScript]: 'conformance',
  [SupportedLanguages.TypeScript]: 'conformance',
  [SupportedLanguages.Python]: 'conformance',
  [SupportedLanguages.Java]: 'conformance',
  [SupportedLanguages.C]: 'conformance',
  [SupportedLanguages.CPlusPlus]: 'conformance',
  [SupportedLanguages.CSharp]: 'conformance',
  [SupportedLanguages.Go]: 'conformance',
  [SupportedLanguages.Ruby]: 'conformance',
  [SupportedLanguages.Rust]: 'conformance',
  [SupportedLanguages.PHP]: 'conformance',
  [SupportedLanguages.Kotlin]: 'conformance',
  [SupportedLanguages.Swift]: 'conformance',
  [SupportedLanguages.Dart]: 'conformance',
  [SupportedLanguages.Vue]: 'matrix',
  [SupportedLanguages.Cobol]: 'matrix',
  [SupportedLanguages.Zig]: 'matrix',
  // Objective-C message sends are resolved by its ScopeResolver. The provider
  // does not emit callable-value-flow captures in this MVP.
  [SupportedLanguages.ObjectiveC]: 'not-applicable',
  // R calls are resolved by its ScopeResolver. The provider does not emit
  // callable-value-flow captures (no synthesizeCallableFlowCaptures use).
  [SupportedLanguages.R]: 'not-applicable',
} as const satisfies Record<SupportedLanguages, CallableFlowCoverage>;

const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.Vue,
    extension: 'vue',
    caller: 'invoke',
    target: 'target',
    source: `
<script setup lang="ts">
function target(): void {}
function invoke(callback: () => void): void { callback(); }
const first = target;
const second = first;
invoke(second);
</script>
`,
  },
  {
    language: SupportedLanguages.Cobol,
    extension: 'cbl',
    caller: 'INVOKE',
    target: 'TARGET',
    source: `
>>SOURCE FORMAT FREE
IDENTIFICATION DIVISION.
PROGRAM-ID. MAIN.
DATA DIVISION.
WORKING-STORAGE SECTION.
01 CALLBACK USAGE PROCEDURE-POINTER.
PROCEDURE DIVISION.
    SET CALLBACK TO ENTRY "TARGET".
    CALL "INVOKE" USING CALLBACK.
    STOP RUN.
END PROGRAM MAIN.

IDENTIFICATION DIVISION.
PROGRAM-ID. INVOKE.
DATA DIVISION.
LINKAGE SECTION.
01 CB USAGE PROCEDURE-POINTER.
PROCEDURE DIVISION USING CB.
    CALL CB.
    GOBACK.
END PROGRAM INVOKE.

IDENTIFICATION DIVISION.
PROGRAM-ID. TARGET.
PROCEDURE DIVISION.
    GOBACK.
END PROGRAM TARGET.
`,
  },
  {
    language: SupportedLanguages.Zig,
    extension: 'zig',
    caller: 'invoke',
    target: 'target',
    source: `
fn target() void {}
fn invoke(callback: *const fn () void) void { callback(); }
pub fn main() void {
    const first = target;
    const second = first;
    invoke(second);
}
`,
  },
] as const;

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  it('runs each applicable compiler provider in its conformance job', () => {
    const load = createRequire(import.meta.url);
    const registered = load('../../../../.github/scripts/conformance-providers.cjs') as {
      id: SupportedLanguages;
    }[];
    const languages = registered
      .map(({ id }) => id)
      .filter((id) => id !== SupportedLanguages.R && id !== SupportedLanguages.ObjectiveC);
    expect(
      Object.entries(CALLABLE_FLOW_PROVIDER_COVERAGE)
        .filter(([, coverage]) => coverage === 'conformance')
        .map(([language]) => language)
        .sort(),
    ).toEqual(languages.sort());

    // Java checks the copied method reference and its negative control in
    // the dispatch observations. Python checks its inline cases with CPython.
    const products: Partial<Record<SupportedLanguages, string>> = {
      [SupportedLanguages.Java]: 'product/dispatch.ts',
      [SupportedLanguages.Python]: 'product/callable-value-flow.ts',
    };
    for (const id of languages) {
      const suite = products[id] ?? 'test/resolution/callable-value-flow.test.ts';
      const file = new URL(`../../../tools/compiler-conformance/${id}/${suite}`, import.meta.url);
      expect(existsSync(file), `Missing ${id} callable value flow suite: ${suite}`).toBe(true);
    }

    // The Java dispatch file also runs unrelated cases. Require both a
    // positive observation and a negative control for this specific reason.
    const java = load('../../fixtures/java-products/observations.json') as Record<
      string,
      unknown[]
    >;
    const observations = Object.values(java).flat();
    for (const result of [{ includes: [expect.any(String)] }, { exact: [] }]) {
      expect(observations).toContainEqual(
        expect.objectContaining({ type: 'CALLS', reason: 'callable-value-flow', ...result }),
      );
    }
  });

  it('governs every registered language provider', () => {
    expect(Object.keys(CALLABLE_FLOW_PROVIDER_COVERAGE).sort()).toEqual(
      Object.keys(providers).sort(),
    );
    expect(PROVIDER_FLOW_CASES.map(({ language }) => language).sort()).toEqual(
      Object.entries(CALLABLE_FLOW_PROVIDER_COVERAGE)
        .filter(([, coverage]) => coverage === 'matrix')
        .map(([language]) => language)
        .sort(),
    );
  });

  it('does not overstate Objective-C callable-value-flow coverage', () => {
    expect(CALLABLE_FLOW_PROVIDER_COVERAGE[SupportedLanguages.ObjectiveC]).toBe('not-applicable');
    expect(
      PROVIDER_FLOW_CASES.some(
        ({ language }: { language: SupportedLanguages }) =>
          language === SupportedLanguages.ObjectiveC,
      ),
    ).toBe(false);
  });

  it.each(PROVIDER_FLOW_CASES)(
    'resolves assign → copy → argument → invoke for $language',
    async ({ extension, source, caller, target }) => {
      const result = await runSource(extension, source);
      expect(callsFrom(result, caller)).toContainEqual({
        target,
        reason: 'callable-value-flow',
      });
    },
    90_000,
  );

  it('propagates an argument when its indirect callee resolves later', async () => {
    const result = await runSource(
      'ts',
      `
function action(): void {}
function invoke(fn: () => void): void { fn(); }
function forward(run: (fn: () => void) => void, effect: () => void): void {
  run(effect);
}
function entry(): void { forward(invoke, action); }
`,
    );

    expect(callsFrom(result, 'forward')).toEqual([
      { target: 'invoke', reason: 'callable-value-flow' },
    ]);
    expect(callsFrom(result, 'invoke')).toEqual([
      { target: 'action', reason: 'callable-value-flow' },
    ]);
  });

  it('keeps template-first Vue source coordinates unverified', async () => {
    const fixture = PROVIDER_FLOW_CASES.find(({ extension }) => extension === 'vue');
    assert.isDefined(fixture);
    const result = await runSource(
      'vue',
      '<template><div>Example</div></template>\n' + fixture.source,
    );
    expect(result.relationshipIntegrity?.unverifiedEdges).toBeGreaterThan(0);
    expect(result.relationshipIntegrity?.checkedSites).toBe(0);
  }, 90_000);

  it('resolves COBOL procedure pointers in sequence-numbered fixed format (#2522 review)', async () => {
    const result = await runSource(
      'cbl',
      `
000100 IDENTIFICATION DIVISION.
000200 PROGRAM-ID. MAIN.
000300 DATA DIVISION.
000400 WORKING-STORAGE SECTION.
000500 01  CALLBACK USAGE IS PROCEDURE-POINTER.
000600 PROCEDURE DIVISION.
000700     SET CALLBACK TO ENTRY "TARGET".
000800     CALL "INVOKE" USING CALLBACK.
000900     STOP RUN.
001000 END PROGRAM MAIN.
001100 IDENTIFICATION DIVISION.
001200 PROGRAM-ID. INVOKE.
001300 DATA DIVISION.
001400 LINKAGE SECTION.
001500 01  CB USAGE IS PROCEDURE-POINTER.
001600 PROCEDURE DIVISION USING CB.
001700     CALL CB.
001800     GOBACK.
001900 END PROGRAM INVOKE.
002000 IDENTIFICATION DIVISION.
002100 PROGRAM-ID. TARGET.
002200 PROCEDURE DIVISION.
002300     GOBACK.
002400 END PROGRAM TARGET.
`,
    );

    expect(callableCallSiteLines(result, 'INVOKE', 'TARGET')).toEqual([18]);
  }, 60_000);

  it('propagates COBOL procedure pointers through SET x TO y copies (#2522 review)', async () => {
    const result = await runSource(
      'cbl',
      `
>>SOURCE FORMAT FREE
IDENTIFICATION DIVISION.
PROGRAM-ID. MAIN.
DATA DIVISION.
WORKING-STORAGE SECTION.
01 P1 USAGE PROCEDURE-POINTER.
01 P2 USAGE PROCEDURE-POINTER.
PROCEDURE DIVISION.
    SET P1 TO ENTRY "TARGET".
    SET P2 TO P1.
    CALL P2.
    STOP RUN.
END PROGRAM MAIN.

IDENTIFICATION DIVISION.
PROGRAM-ID. TARGET.
PROCEDURE DIVISION.
    GOBACK.
END PROGRAM TARGET.
`,
    );

    expect(callableCallSiteLines(result, 'MAIN', 'TARGET')).toEqual([12]);
  }, 60_000);

  it('ignores commented-out COBOL SET statements (#2522 review)', async () => {
    const result = await runSource(
      'cbl',
      `
000100 IDENTIFICATION DIVISION.
000200 PROGRAM-ID. MAIN.
000300 DATA DIVISION.
000400 WORKING-STORAGE SECTION.
000500 01  CALLBACK USAGE IS PROCEDURE-POINTER.
000600 PROCEDURE DIVISION.
000700     SET CALLBACK TO ENTRY "TARGET".
000750*    SET CALLBACK TO ENTRY "MAIN".
000800     CALL "INVOKE" USING CALLBACK.
000900     STOP RUN.
001000 END PROGRAM MAIN.
001100 IDENTIFICATION DIVISION.
001200 PROGRAM-ID. INVOKE.
001300 DATA DIVISION.
001400 LINKAGE SECTION.
001500 01  CB USAGE IS PROCEDURE-POINTER.
001600 PROCEDURE DIVISION USING CB.
001700     CALL CB.
001800     GOBACK.
001900 END PROGRAM INVOKE.
002000 IDENTIFICATION DIVISION.
002100 PROGRAM-ID. TARGET.
002200 PROCEDURE DIVISION.
002300     GOBACK.
002400 END PROGRAM TARGET.
`,
    );

    // The dead SET in the comment must not add MAIN to the callee set.
    expect(callableCallSiteLines(result, 'INVOKE', 'MAIN')).toEqual([]);
    expect(callableCallSiteLines(result, 'INVOKE', 'TARGET')).toEqual([19]);
  }, 60_000);

  it('does not read a Zig member call `x.f(arg)` as a direct call named `f` (Zig PR review, F2)', async () => {
    // tree-sitter-zig spells `field_expression` as `object:`/`member:`. Read as
    // a direct call, `self.slot.release()` next to the container alias
    // `pub const release = deinit;` minted a `deinit → deinit` self-loop, and
    // every `.init(...)` fanned its arguments out to all same-named callables
    // (4,761 cap warnings on Lightpanda). A receiver-typed member call must
    // still carry its actual into the formal AFTER the implicit `self`.
    const result = await runSource(
      'zig',
      `
pub const Slot = struct {
    n: u32 = 0,
    pub fn release(self: *Slot) void { self.n = 0; }
};
pub const Global = struct {
    slot: *Slot,
    pub fn deinit(self: Global) void {
        self.slot.release();
    }
    pub const release = deinit;
};
fn target(x: u32) void { _ = x; }
fn explicitTarget(x: u32) void { _ = x; }
fn namespaceTarget(x: u32) void { _ = x; }
pub const Runner = struct {
    pub fn run(self: *Runner, cb: *const fn (u32) void) void { _ = self; cb(2); }
    pub fn init(cb: *const fn (u32) void) Runner { cb(3); return .{}; }
};
pub const Decoy = struct {
    pub fn init(cb: *const fn (u32) void) Decoy { cb(4); return .{}; }
};
pub const helpers = struct {
    pub fn apply(cb: *const fn (u32) void) void { cb(5); }
};
pub fn main() void {
    var r: Runner = undefined;
    r.run(target);
    Runner.run(&r, explicitTarget);
    helpers.apply(namespaceTarget);
    const made: Runner = .init(target);
    _ = made;
}
`,
    );

    // (i) no self-loop through the alias: `self.slot.release()` is a call on
    // Slot, not an invoke through Global's `release` name-cell.
    expect(callsFrom(result, 'deinit')).not.toContainEqual({
      target: 'deinit',
      reason: 'callable-value-flow',
    });
    // (ii) both spellings of a method call reach formal `cb` (index 1, after
    // the explicit `self`): the implicit receiver of `r.run(target)` is
    // prepended as actual 0, the explicit `Runner.run(&r, explicitTarget)`
    // already carries it. Dropping `self` from the formals instead lined up
    // only the implicit form (PR #1432 review).
    expect(callsFrom(result, 'run')).toContainEqual({
      target: 'target',
      reason: 'callable-value-flow',
    });
    expect(callsFrom(result, 'run')).toContainEqual({
      target: 'explicitTarget',
      reason: 'callable-value-flow',
    });
    // A namespace receiver passes nothing implicitly: `helpers.apply(cb)` must
    // not shift its actual off formal `cb@0`.
    expect(callsFrom(result, 'apply')).toContainEqual({
      target: 'namespaceTarget',
      reason: 'callable-value-flow',
    });
    // (iii) decl literal `.init(target)` names no callee by simple name — the
    // unrelated `Decoy.init` must not gain a flow edge to `target`.
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) =>
          edge.rel.sourceId.includes('Decoy.init') &&
          edge.target === 'target' &&
          edge.rel.reason === 'callable-value-flow',
      ),
    ).toEqual([]);
  }, 60_000);
});
