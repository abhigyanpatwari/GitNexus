import {
  createCallableFixtures,
  callableCallSiteLines,
  callsFrom,
  callableTargetIds,
} from '../../helpers/callable-value-flow.js';
import { runtimeParseIdentity } from '../../helpers/runtime-parse-identity.js';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { providers } from '../../../src/core/ingestion/languages/index.js';
import { getRelationships, runPipelineFromRepo } from '../../integration/resolvers/helpers.js';
import {
  loadParseCache,
  saveParseCache,
  type ParseCache,
} from '../../../src/storage/parse-cache.js';
import {
  getDurableParsedFileDir,
  pruneAndSaveDurableParsedFileStore,
} from '../../../src/storage/parsedfile-store.js';

const parseIdentity = await runtimeParseIdentity();

type CallableFlowCoverage = 'conformance' | 'matrix' | 'dedicated' | 'not-applicable';

const CALLABLE_FLOW_PROVIDER_COVERAGE = {
  [SupportedLanguages.JavaScript]: 'matrix',
  [SupportedLanguages.TypeScript]: 'dedicated',
  [SupportedLanguages.Python]: 'matrix',
  [SupportedLanguages.Java]: 'dedicated',
  [SupportedLanguages.C]: 'dedicated',
  [SupportedLanguages.CPlusPlus]: 'dedicated',
  [SupportedLanguages.CSharp]: 'conformance',
  [SupportedLanguages.Go]: 'conformance',
  [SupportedLanguages.Ruby]: 'matrix',
  [SupportedLanguages.Rust]: 'conformance',
  [SupportedLanguages.PHP]: 'matrix',
  [SupportedLanguages.Kotlin]: 'matrix',
  [SupportedLanguages.Swift]: 'conformance',
  [SupportedLanguages.Dart]: 'matrix',
  [SupportedLanguages.Lua]: 'matrix',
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
    language: SupportedLanguages.JavaScript,
    extension: 'js',
    caller: 'invoke',
    target: 'target',
    source: `
function target() {}
function invoke(callback) { callback(); }
const first = target;
const second = first;
invoke(second);
`,
  },
  {
    language: SupportedLanguages.Python,
    extension: 'py',
    caller: 'invoke',
    target: 'target',
    source: `
def target():
    pass
def invoke(callback):
    callback()
first = target
second = first
invoke(second)
`,
  },

  {
    language: SupportedLanguages.Kotlin,
    extension: 'kt',
    caller: 'invoke',
    target: 'target',
    source: `
fun target() {}
fun invoke(callback: () -> Unit) { callback() }
fun main() {
  val first = ::target
  val second = first
  invoke(second)
}
`,
  },
  {
    language: SupportedLanguages.PHP,
    extension: 'php',
    caller: 'invoke',
    target: 'target',
    source: `<?php
function target() {}
function invoke($callback) { $callback(); }
$first = target(...);
$second = $first;
invoke($second);
`,
  },
  {
    language: SupportedLanguages.Ruby,
    extension: 'rb',
    caller: 'invoke',
    target: 'target',
    source: `
def target; end
def invoke(callback); callback.call; end
first = method(:target)
second = first
invoke(second)
`,
  },
  {
    language: SupportedLanguages.Dart,
    extension: 'dart',
    caller: 'invoke',
    target: 'target',
    source: `
void target() {}
void invoke(void Function() callback) { callback(); }
void main() {
  final first = target;
  final second = first;
  invoke(second);
}
`,
  },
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
  {
    language: SupportedLanguages.Lua,
    extension: 'lua',
    caller: 'invoke',
    target: 'target',
    source: `
function target() end
function invoke(callback) callback() end
function entry()
  local first = target
  local second = first
  invoke(second)
end
`,
  },
] as const;

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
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

  it('keeps template-first Vue source coordinates unverified', async () => {
    const fixture = PROVIDER_FLOW_CASES.find(({ extension }) => extension === 'vue')!;
    const result = await runSource(
      'vue',
      '<template><div>Example</div></template>\n' + fixture.source,
    );
    expect(result.relationshipIntegrity?.unverifiedEdges).toBeGreaterThan(0);
    expect(result.relationshipIntegrity?.checkedSites).toBe(0);
  }, 90_000);

  it('verifies complete Python call spans in original source coordinates', async () => {
    const result = await runSource(
      'py',
      'class Service:\n    def ping(self):\n        pass\n\ndef caller(service: Service):\n    service.ping()\n',
    );
    expect(result.relationshipIntegrity?.checkedSites).toBeGreaterThan(0);
    expect(result.relationshipIntegrity?.unverifiedEdges).toBe(0);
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

  it('does not treat a bare Ruby identifier as a callable reference — it is a call (#2522 review)', async () => {
    const result = await runSource(
      'rb',
      `
def process
  'done'
end

def dispatch(cb)
  cb.call
end

action = process
dispatch(action)
`,
    );

    // `action` holds process's RETURN VALUE (a String); a CALLS edge from
    // dispatch to process here is over-linking.
    expect(callableCallSiteLines(result, 'dispatch', 'process')).toEqual([]);
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.rel.reason === 'callable-value-flow' && edge.target === 'process',
      ),
    ).toEqual([]);
  }, 60_000);

  it('keeps the declaration as a target when a function is reassigned through its own name and the RHS is unresolvable (#2522 review)', async () => {
    const result = await runSource(
      'js',
      `
import { fancyGreet } from 'external-pkg';
function greet() {}
function entry() {
  greet = fancyGreet;
  greet();
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'greet')).toEqual([6]);
  }, 60_000);

  it('unions the declaration with a resolvable reassignment target (inclusion semantics)', async () => {
    const result = await runSource(
      'js',
      `
function greet() {}
function fancy() {}
function entry() {
  greet = fancy;
  greet();
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'greet')).toEqual([6]);
    expect(callableCallSiteLines(result, 'entry', 'fancy')).toEqual([6]);
  }, 60_000);

  it.each([
    {
      language: 'Python',
      extension: 'py',
      source: `
def target():
    pass

def entry(enabled):
    if enabled:
        callback = target
    callback()
`,
    },
    {
      language: 'PHP',
      extension: 'php',
      source: `<?php
function target() {}
function entry($enabled) {
    if ($enabled) {
        $callback = target(...);
    }
    $callback();
}
`,
    },
    {
      language: 'Ruby',
      extension: 'rb',
      source: `
def target; end
def entry(enabled)
  if enabled
    callback = method(:target)
  end
  callback.call
end
`,
    },
    {
      language: 'Kotlin',
      extension: 'kt',
      caller: 'invoke',
      source: `
fun target() {}
fun other() {}
fun invoke(callback: () -> Unit) { callback() }
fun entry(enabled: Boolean) {
    var chosen = ::other
    if (enabled) {
        chosen = ::target
    }
    invoke(chosen)
}
`,
    },
    {
      language: 'Dart',
      extension: 'dart',
      source: `
void target() {}

void entry(bool enabled) {
  var callback = () {};
  if (enabled) {
    callback = target;
  }
  callback();
}
`,
    },
  ])(
    'keeps function-scoped callable assignments visible outside nested $language blocks',
    async ({ extension, source, caller = 'entry' }) => {
      const result = await runSource(extension, source);
      expect(callsFrom(result, caller)).toContainEqual({
        target: 'target',
        reason: 'callable-value-flow',
      });
    },
    60_000,
  );

  it('suppresses rather than partially emitting an over-cap candidate set', async () => {
    const targets = Array.from({ length: 33 }, (_, index) => `target${index}`);
    const result = await runSource(
      'js',
      [
        ...targets.map((name) => `function ${name}() {}`),
        `let callback = ${targets[0]};`,
        ...targets.slice(1).map((name) => `callback = ${name};`),
        'callback();',
      ].join('\n'),
    );

    expect(callableTargetIds(result, 'main.js')).toEqual([]);
  }, 60_000);

  it('replays closure-binding resolution from the durable warm parse cache (#2693)', async () => {
    // The #2693 captures are provider-synthesized (Dart's fieldless
    // `initialized_identifier` seed) and the function-local closure `Function`
    // node is minted at parse time — both are replayed VERBATIM from the parse
    // cache, so a serialization change would surface only on the SECOND
    // analyze. Every other test in this PR runs cold and would stay green.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-closure-warm-repo-'));
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-closure-warm-store-'));
    try {
      fs.writeFileSync(
        path.join(root, 'app.dart'),
        'var handler = (int x) => x;\n\nint caller() {\n  return handler(1);\n}\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(root, 'App.kt'),
        'val handler = { x: Int -> x }\n\nfun caller(): Int {\n    return handler(1)\n}\n',
        'utf8',
      );
      const coldCache: ParseCache = {
        identity: parseIdentity,
        entries: new Map(),
        usedKeys: new Set(),
        storagePath: storage,
        writeStoragePath: storage,
        onDiskKeys: new Set(),
      };
      const cold = await runPipelineFromRepo(root, () => {}, {
        skipGraphPhases: true,
        parseCache: coldCache,
      });
      const savedKeys = await saveParseCache(storage, coldCache);
      await pruneAndSaveDurableParsedFileStore(
        getDurableParsedFileDir(storage),
        parseIdentity.base,
        new Set(savedKeys),
      );
      const warmCache = await loadParseCache(storage, parseIdentity, storage);
      const warm = await runPipelineFromRepo(root, () => {}, {
        skipGraphPhases: true,
        parseCache: warmCache,
      });
      const project = (result: Awaited<ReturnType<typeof runSource>>) =>
        getRelationships(result, 'CALLS')
          .map(
            (edge) =>
              `${edge.sourceFilePath}:${edge.source}->${edge.targetFilePath}:${edge.target}`,
          )
          .sort();

      expect(project(warm)).toEqual(project(cold));
      expect(project(warm)).toEqual([
        'App.kt:caller->App.kt:handler',
        'app.dart:caller->app.dart:handler',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(storage, { recursive: true, force: true });
    }
  }, 120_000);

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
