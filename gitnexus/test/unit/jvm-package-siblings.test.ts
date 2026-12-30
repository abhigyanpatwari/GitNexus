import type { ScopeResolutionIndexes } from '../../src/core/ingestion/model/scope-resolution-indexes.js';
import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { describe, expect, it } from 'vitest';
import {
  applyKotlinCaptureSideChannel,
  collectKotlinCaptureSideChannel,
  kotlinPackageFunctionVisibility,
} from '../../src/core/ingestion/languages/kotlin/capture-side-channel.js';
import { emitKotlinScopeCaptures } from '../../src/core/ingestion/languages/kotlin/captures.js';
import {
  isKotlinPackageSiblingVisibilityIncomplete,
  populateKotlinPackageSiblings,
} from '../../src/core/ingestion/languages/kotlin/package-siblings.js';
import { setKotlinPackageFact } from '../../src/core/ingestion/languages/kotlin/package-facts.js';
import type { JvmPackageFact } from '../../src/core/ingestion/languages/jvm/package-facts.js';
import { createJvmPackageSiblingVisibility } from '../../src/core/ingestion/languages/jvm/package-siblings.js';
import {
  isJvmSourceVisible,
  jvmWorkspaceVisibility,
} from '../../src/core/ingestion/languages/jvm/source-visibility.js';

it('uses the nearest available JVM build marker without sharing state between workspaces', () => {
  const visible = jvmWorkspaceVisibility([
    'build.gradle.kts',
    'app\\settings.gradle.kts',
    'app/lib/build.gradle',
    'app/other/pom.xml',
  ]);
  expect(visible('Root.kt', 'app\\App.kt', 'internal')).toBe(false);
  expect(visible('app/App.kt', 'app/lib/Custom.kt', 'internal')).toBe(false);
  expect(visible('app/other/API.kt', 'app/App.kt', 'internal')).toBe(false);
  expect(visible('app/App.kt', 'app/lib/Custom.kt', 'public')).toBe(true);
  expect(visible('app/App.kt', 'app/sub/File.kt', 'internal')).toBe(true);
  expect(jvmWorkspaceVisibility([])('Root.kt', 'app/App.kt', 'internal')).toBe(true);
});

it('limits uncertain project layouts to the same folder and retains known roots', () => {
  const settings = new Map([['app/settings.gradle.kts', ['lib', null]]]);
  const visible = jvmWorkspaceVisibility(settings.keys(), settings);
  expect(visible('app/a/F.kt', 'app/b/G.kt', 'internal')).toBe(false);
  expect(visible('app/srcs/a/F.kt', 'app/srcs/b/G.kt', 'internal')).toBe(false);
  expect(visible('app/src/custom/F.kt', 'app/src/other/G.kt', 'internal')).toBe(false);
  expect(visible('app/src/custom/F.kt', 'app/src/custom/G.kt', 'internal')).toBe(true);
  expect(visible('app/src/main/kotlin/F.kt', 'app/src/other/G.kt', 'internal')).toBe(false);
  expect(visible('app/src/custom/F.kt', 'app/src/other/G.kt', 'public')).toBe(true);
  expect(visible('app/src/main/kotlin/F.kt', 'app/src/main/kotlin/sub/G.kt', 'internal')).toBe(
    true,
  );
  expect(visible('app/src/main/kotlin/F.kt', 'app/src/test/kotlin/G.kt', 'internal')).toBe(false);
  expect(visible('app/F.kt', 'app/b/G.kt', 'internal')).toBe(false);
  expect(visible('app/a/F.kt', 'app\\a\\G.kt', 'internal')).toBe(true);
  expect(visible('app/a/F.kt', 'app/b/G.kt', 'public')).toBe(true);
  expect(visible('app/F.kt', 'app/lib/G.kt', 'internal')).toBe(false);
  expect(visible('app/lib/F.kt', 'app/lib/sub/G.kt', 'internal')).toBe(true);
});

it('resolves included project paths relative to the settings file', () => {
  const included = new Map([
    ['settings.gradle.kts', ['app']],
    ['app/settings.gradle.kts', ['libs/core']],
  ]);
  const visible = jvmWorkspaceVisibility(included.keys(), included);
  expect(visible('Root.kt', 'app/App.kt', 'internal')).toBe(false);
  expect(visible('app/App.kt', 'app/libs/core/Api.kt', 'internal')).toBe(false);
  expect(visible('app/App.kt', 'app/libs/misc/Local.kt', 'internal')).toBe(true);
  expect(visible('Root.kt', 'other/File.kt', 'internal')).toBe(true);
  expect(visible('first/A.kt', 'second/B.kt', 'internal')).toBe(true);
  expect(visible('first/A.kt', 'app/B.kt', 'internal')).toBe(false);
  expect(visible('first/src/main/kotlin/A.kt', 'second/src/main/kotlin/B.kt', 'internal')).toBe(
    false,
  );
  expect(visible('Root.kt', 'app/App.kt', 'public')).toBe(true);
});

it('keeps the folder boundary when Gradle settings cannot identify included projects', () => {
  for (const root of ['', 'nested/']) {
    const visible = jvmWorkspaceVisibility([root + 'settings.gradle', root + 'build.gradle']);
    const caller = root + 'app/A.kt';
    expect(visible(caller, root + 'lib/B.kt', 'internal')).toBe(false);
    expect(visible(caller, root + 'app/sub/B.kt', 'internal')).toBe(true);
    expect(visible(caller, root + 'lib/B.kt', 'public')).toBe(true);
  }
});

it('does not infer a shared root from an unrelated build marker', () => {
  const visible = jvmWorkspaceVisibility(['other/build.gradle.kts']);
  expect(visible('first/A.kt', 'second/B.kt', 'internal')).toBe(false);
});

it('retains two-argument JVM visibility for nonstandard and multiplatform production roots', () => {
  const tests = 'src/test/java/a/B.java';
  expect(isJvmSourceVisible('src/customMain/java/a/A.java', tests)).toBe(true);
  expect(isJvmSourceVisible('src/commonMain/java/a/A.java', tests)).toBe(true);
  expect(isJvmSourceVisible('src/main/java/a/A.java', tests)).toBe(false);
  expect(isJvmSourceVisible('src/customMain/kotlin/A.kt', tests, 'public')).toBe(false);
});

describe('Kotlin Multiplatform source-set visibility', () => {
  it.each([
    ['androidUnitTest', 'iosMain', false],
    ['androidInstrumentedTest', 'iosMain', false],
    ['androidUnitTest', 'androidMain', true],
    ['androidHostTest', 'commonTest', true],
    ['androidDeviceTest', 'commonTest', false],
    ['androidInstrumentedTest', 'commonMain', true],
    ['androidUnitTest', 'androidInstrumentedTest', false],
    ['test', 'androidTest', false],
    ['androidTest', 'test', false],
    ['test', 'main', true],
    ['androidTest', 'main', true],
    ['androidDebug', 'androidMain', true],
    ['androidDebug', 'main', true],
    ['androidRelease', 'main', true],
    ['main', 'androidRelease', false],
    ['androidMain', 'androidDebug', false],
    ['androidDebug', 'androidRelease', false],
    ['androidRelease', 'androidUnitTest', false],
    ['androidDebug', 'iosMain', false],
    ['iosMain', 'androidDebug', false],
    ['jsMain', 'webMain', true],
    ['wasmJsMain', 'webMain', true],
    ['jvmMain', 'webMain', false],
    ['jvmMain', 'iosMain', false],
    ['iosMain', 'jvmMain', false],
    ['iosMain', 'iosArm64Main', false],
    ['iosArm64Main', 'iosSimulatorArm64Main', false],
    ['iosArm64Main', 'iosMain', true],
    ['iosArm64Main', 'appleMain', true],
    ['iosArm64Main', 'nativeMain', true],
    ['iosArm64Main', 'commonMain', true],
    ['jvmTest', 'jvmMain', true],
    ['jvmMain', 'jvmTest', false],
    ['commonTest', 'jvmMain', false],
    ['sharedToolsMain', 'jvmMain', true],
  ] as const)('checks %s against %s', (from, candidate, expected) => {
    const file = (sourceSet: string) => `lib/src/${sourceSet}/kotlin/api/Bindings.kt`;
    expect(isJvmSourceVisible(file(from), file(candidate), 'public')).toBe(expected);
    expect(isJvmSourceVisible(file(from), file(candidate), 'internal')).toBe(expected);
  });
});

interface LanguagePackageHarness {
  readonly label: string;
  readonly extension: string;
  readonly namedSource: string;
  readonly defaultSource: string;
  readonly malformedSource: string;
  readonly brokenBodySource: string;
  readonly emit: (source: string, filePath: string) => unknown;
  readonly collect: (filePath: string) => { packageFact: JvmPackageFact } | undefined;
  readonly setFact: (filePath: string, fact: JvmPackageFact) => void;
  readonly populate: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    context: { fileContents: ReadonlyMap<string, string> },
  ) => void;
  readonly isIncomplete: (filePath: string) => boolean;
}

const harnesses: readonly LanguagePackageHarness[] = [
  {
    label: 'Kotlin',
    extension: '.kt',
    namedSource: 'package com.example\nclass Named',
    defaultSource: 'class Default',
    malformedSource: 'package ;\nclass Malformed',
    brokenBodySource: 'package com.valid\nclass Broken { fun f( }',
    emit: emitKotlinScopeCaptures,
    collect: collectKotlinCaptureSideChannel,
    setFact: setKotlinPackageFact,
    populate: populateKotlinPackageSiblings,
    isIncomplete: isKotlinPackageSiblingVisibilityIncomplete,
  },
];

/** A file with only a module scope — `moduleWithClass` without the class half. */
function parsedFile(filePath: string, index: number): ParsedFile {
  return moduleWithClass(filePath, index);
}

function emptyIndexes(): ScopeResolutionIndexes {
  return {
    bindings: new Map(),
    bindingAugmentations: new Map(),
  } as unknown as ScopeResolutionIndexes;
}

for (const harness of harnesses) {
  describe(`${harness.label} JVM package facts`, () => {
    it('captures named/default packages and isolates package-header errors', () => {
      const namedPath = `src/Named${harness.extension}`;
      harness.emit(harness.namedSource, namedPath);
      expect(harness.collect(namedPath)?.packageFact).toEqual({
        status: 'known',
        packageName: 'com.example',
      });

      const defaultPath = `src/Default${harness.extension}`;
      harness.emit(harness.defaultSource, defaultPath);
      expect(harness.collect(defaultPath)?.packageFact).toEqual({
        status: 'known',
        packageName: '',
      });

      const malformedPath = `src/Malformed${harness.extension}`;
      harness.emit(harness.malformedSource, malformedPath);
      expect(harness.collect(malformedPath)?.packageFact).toEqual({ status: 'unknown' });

      const brokenBodyPath = `src/BrokenBody${harness.extension}`;
      harness.emit(harness.brokenBodySource, brokenBodyPath);
      expect(harness.collect(brokenBodyPath)?.packageFact).toEqual({
        status: 'known',
        packageName: 'com.valid',
      });
    });

    it('marks a capped package incomplete without affecting other package names', () => {
      const source = harness.namedSource;
      const parsedFiles = Array.from({ length: 501 }, (_, index) => {
        const filePath = `src/com/capped/Type${index}${harness.extension}`;
        harness.setFact(filePath, { status: 'known', packageName: 'com.capped' });
        return parsedFile(filePath, index);
      });
      const fileContents = new Map(parsedFiles.map((parsed) => [parsed.filePath, source]));

      harness.populate(parsedFiles, emptyIndexes(), { fileContents });

      expect(harness.isIncomplete(parsedFiles[0].filePath)).toBe(true);
      expect(harness.isIncomplete(`src/other/Complete${harness.extension}`)).toBe(false);
    });

    it('fails wildcard visibility closed when a source file produced no ParsedFile', () => {
      const first = parsedFile(`src/A${harness.extension}`, 1);
      const second = parsedFile(`src/B${harness.extension}`, 2);
      harness.setFact(first.filePath, { status: 'known', packageName: 'com.example' });
      harness.setFact(second.filePath, { status: 'known', packageName: 'com.example' });
      const skippedPath = `src/Skipped${harness.extension}`;
      const fileContents = new Map([
        [first.filePath, harness.namedSource],
        [second.filePath, harness.namedSource],
        [skippedPath, harness.malformedSource],
      ]);

      harness.populate([first, second], emptyIndexes(), { fileContents });

      expect(harness.isIncomplete(first.filePath)).toBe(true);
      expect(harness.isIncomplete(second.filePath)).toBe(true);
    });
  });
}

// ─── sibling injection cap (#2732) ───────────────────────────────────
//
// Driven through the shared JVM factory rather than a language facade: the
// cap is language-agnostic, and a synthetic fixture can place candidates at
// chosen path distances without hand-writing hundreds of real sources.

function moduleWithClass(
  filePath: string,
  index: number,
  def?: SymbolDefinition,
  moduleTypeBindings?: ReadonlyMap<string, unknown>,
): ParsedFile {
  const moduleId = `module:${index}`;
  const scopes: Record<string, unknown>[] = [
    {
      id: moduleId,
      kind: 'Module',
      bindings: new Map(),
      typeBindings: new Map(moduleTypeBindings ?? []),
      ownedDefs: [],
    },
  ];
  if (def !== undefined) {
    scopes.push({
      id: `class:${index}`,
      kind: 'Class',
      parent: moduleId,
      bindings: new Map(),
      typeBindings: new Map(),
      ownedDefs: [def],
    });
  }
  return { filePath, scopes } as unknown as ParsedFile;
}

// ─── top-level functions offered to sibling files ────────────────────

describe('JVM package sibling functions', () => {
  const fact: JvmPackageFact = { status: 'known', packageName: 'com.cap' };

  const classDef = (filePath: string, name: string): SymbolDefinition =>
    ({
      nodeId: `Class:${filePath}:${name}`,
      filePath,
      type: 'Class',
      qualifiedName: name,
    }) as SymbolDefinition;

  const functionDef = (filePath: string, name: string, overload: number): SymbolDefinition =>
    ({
      nodeId: `Function:${filePath}:${name}#${overload}`,
      filePath,
      type: 'Function',
      qualifiedName: name,
    }) as SymbolDefinition;

  /** A file declaring `overloads` top-level functions named `name`. */
  const functionFile = (filePath: string, index: number, name: string, overloads: number) => {
    const parsed = moduleWithClass(filePath, index);
    (parsed.scopes[0].bindings as Map<string, unknown>).set(
      name,
      Array.from({ length: overloads }, (_, overload) => ({
        def: functionDef(filePath, name, overload),
        origin: 'local',
      })),
    );
    return parsed;
  };

  /** Names injected into `target`'s module scope, each with its def ids. */
  const injectedInto = (
    files: readonly ParsedFile[],
    target: ParsedFile,
    cap: string | undefined,
    withFunctions = true,
  ): { names: Record<string, string[]>; incomplete: boolean } => {
    const previous = process.env.GITNEXUS_MAX_INJECTED_SIBLINGS;
    if (cap === undefined) delete process.env.GITNEXUS_MAX_INJECTED_SIBLINGS;
    else process.env.GITNEXUS_MAX_INJECTED_SIBLINGS = cap;
    try {
      const visibility = createJvmPackageSiblingVisibility({
        languageLabel: 'test',
        getPackageFact: () => fact,
        mergeSiblingTypeBindings: false,
        ...(withFunctions ? { topLevelFunctionVisibility: () => 'public' as const } : {}),
      });
      const indexes = emptyIndexes();
      visibility.populateNamespaceSiblings(files, indexes, {
        fileContents: new Map(files.map((parsed) => [parsed.filePath, ''])),
      });
      const scopeAug = indexes.bindingAugmentations.get(target.scopes[0].id) ?? new Map();
      const names: Record<string, string[]> = {};
      for (const [name, refs] of scopeAug) names[name] = refs.map((ref) => ref.def.nodeId).sort();
      return { names, incomplete: visibility.isVisibilityIncomplete(target.filePath) };
    } finally {
      if (previous === undefined) delete process.env.GITNEXUS_MAX_INJECTED_SIBLINGS;
      else process.env.GITNEXUS_MAX_INJECTED_SIBLINGS = previous;
    }
  };

  // The overloads sort first, so a shared budget would spend it on them.
  const pickPath = 'src/main/kotlin/com/cap/A0Pick.kt';
  const caller = moduleWithClass('src/main/kotlin/com/cap/Caller.kt', 3);
  const files = [
    functionFile(pickPath, 0, 'pick', 2),
    moduleWithClass(
      'src/main/kotlin/com/cap/Alpha.kt',
      1,
      classDef('src/main/kotlin/com/cap/Alpha.kt', 'Alpha'),
    ),
    moduleWithClass(
      'src/main/kotlin/com/cap/Beta.kt',
      2,
      classDef('src/main/kotlin/com/cap/Beta.kt', 'Beta'),
    ),
    caller,
  ];

  it('offers functions on a budget of their own, after the classes', () => {
    const classesOnly = injectedInto(files, caller, '2', false);
    const { names } = injectedInto(files, caller, '2');
    expect(Object.keys(classesOnly.names).sort()).toEqual(['Alpha', 'Beta']);
    expect(names.Alpha).toEqual(classesOnly.names.Alpha);
    expect(names.Beta).toEqual(classesOnly.names.Beta);
    expect(names.pick).toEqual([`Function:${pickPath}:pick#0`, `Function:${pickPath}:pick#1`]);
  });

  it('injects an overload group whole or not at all', () => {
    const { names, incomplete } = injectedInto(files, caller, '1');
    expect(names.pick).toBeUndefined();
    expect(incomplete).toBe(true);
  });

  it('restores Kotlin function visibility and treats older positions as module-local', () => {
    const filePath = 'lib/src/main/kotlin/Carrier.kt';
    const parsed = moduleWithClass(filePath, 0);
    const def = {
      ...functionDef(filePath, 'work', 0),
      nameRange: { startLine: 2, startCol: 4, endLine: 2, endCol: 8 },
    };
    const restore = (packageFunctions: unknown[]) =>
      applyKotlinCaptureSideChannel({
        ...parsed,
        captureSideChannel: {
          kind: 'kotlin',
          companionScopes: [],
          classAnnotations: [],
          packageFunctions,
        },
      });

    restore([['2:4', 'public']]);
    expect(kotlinPackageFunctionVisibility(def)).toBe('public');
    restore(['2:4']);
    expect(kotlinPackageFunctionVisibility(def)).toBe('internal');
    restore([null, ['2:4', 'invalid']]);
    expect(kotlinPackageFunctionVisibility(def)).toBeUndefined();
    restore([]);
    expect(kotlinPackageFunctionVisibility(def)).toBeUndefined();
  });

  it('allows platform production code to use commonMain while excluding platform tests', () => {
    const platform = moduleWithClass('lib/src/jvmMain/kotlin/api/Use.kt', 0);
    const common = functionFile('lib/src/commonMain/kotlin/api/Shared.kt', 1, 'shared', 1);
    const tests = functionFile('lib/src/jvmTest/kotlin/api/Test.kt', 2, 'testOnly', 1);
    const candidates = [platform, common, tests];
    expect(injectedInto(candidates, platform, undefined).names).toEqual({
      shared: [`Function:${common.filePath}:shared#0`],
    });
  });

  it('does not offer a test source set function to production code', () => {
    const samples = functionFile('src/test/kotlin/com/cap/Samples.kt', 4, 'sample', 1);
    const withTest = [...files, samples];
    expect(injectedInto(withTest, caller, undefined).names.sample).toBeUndefined();
    expect(injectedInto(withTest, samples, undefined).names.pick).toHaveLength(2);
  });
});
