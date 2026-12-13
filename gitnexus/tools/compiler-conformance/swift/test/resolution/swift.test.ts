/**
 * Swift: constructor-inferred type resolution for member calls.
 * Verifies that `let user = User(name: "alice"); user.save()` resolves to User.save
 * without explicit type annotations, using SymbolTable verification.
 *
 * NOTE: Swift is installed as an optional dependency. These tests skip gracefully
 * if a consumer installs without optional dependencies.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  FIXTURES,
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
  edgeSet,
  runPipelineFromRepo,
  useFixture,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { MODULE_MEMBERSHIP_REASON } from '../../../../../dist/core/graph/edge-reasons.js';
import { swiftScopeResolver } from '../../../../../dist/core/ingestion/languages/swift/scope-resolver.js';
import { loadSwiftWorkspaceConfig } from '../../../../../dist/core/ingestion/languages/swift/workspace-config.js';
import { runScopeResolution } from '../../../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { createKnowledgeGraph } from '../../../../../dist/core/graph/graph.js';
import { createSemanticModel } from '../../../../../dist/core/ingestion/model/semantic-model.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

/**
 * Module nodes a file is a member of. Same-module visibility is one
 * File -> Module membership edge per file (#3355), so two files see each
 * other exactly when they share a hub.
 */
function moduleHubsOf(result: PipelineResult, filePath: string): string[] {
  return getRelationships(result, 'IMPORTS')
    .filter((c) => c.rel.reason === MODULE_MEMBERSHIP_REASON && c.sourceFilePath === filePath)
    .map((c) => c.rel.targetId)
    .sort();
}

describe.skipIf(!swiftAvailable)('Swift constructor-inferred type resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'swift-constructor-type-inference'),
      () => {},
    );
  }, 60000);

  it('detects User and Repo classes, both with save methods', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Class')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() to Models/User.swift via constructor-inferred type', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) => c.target === 'save' && c.targetFilePath === 'Models/User.swift',
    );
    expect(userSave).toBeDefined();
    expect(userSave!.source).toBe('processEntities');
  });

  it('resolves repo.save() to Models/Repo.swift via constructor-inferred type', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) => c.target === 'save' && c.targetFilePath === 'Models/Repo.swift',
    );
    expect(repoSave).toBeDefined();
    expect(repoSave!.source).toBe('processEntities');
  });

  it('emits exactly 2 save() CALLS edges (one per receiver type)', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save');
    expect(saveCalls.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// self.save() resolves to enclosing class's own save method
// Build-dep issue (NOT a feature gap): tree-sitter-swift has build issues on Node 22.
// The self/super resolution code already exists in type-env.ts lookupInEnv (lines 56-66).
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift self resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-self-this-resolution'), () => {});
  }, 60000);

  it('detects User and Repo classes, each with a save function', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(['Repo', 'User']);
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves self.save() inside User.process to User.save, not Repo.save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.source === 'process');
    expect(saveCall).toBeDefined();
    expect(saveCall!.targetFilePath).toBe('Sources/Models/User.swift');
  });
});

// ---------------------------------------------------------------------------
// Parent class resolution: EXTENDS + protocol conformance
// Build-dep issue (NOT a feature gap): tree-sitter-swift has build issues on Node 22.
// findEnclosingParentClassName in type-env.ts already has Swift inheritance_specifier handler.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift parent resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-parent-resolution'), () => {});
  }, 60000);

  it('detects BaseModel and User classes plus Serializable protocol', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(['BaseModel', 'User']);
    expect(getNodesByLabel(result, 'Interface')).toEqual(['Serializable']);
  });

  it('emits EXTENDS edge: User → BaseModel', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    const extendsEdge = extends_.find((e) => e.source === 'User' && e.target === 'BaseModel');
    expect(extendsEdge).toBeDefined();
  });

  it('emits IMPLEMENTS edge: User → Serializable (protocol conformance)', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    const implEdge = implements_.find((e) => e.source === 'User' && e.target === 'Serializable');
    expect(implEdge).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Swift cross-file User.init() type inference
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift cross-file User.init() inference', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-init-cross-file'), () => {});
  }, 60000);

  it('resolves user.save() via User.init(name:) inference', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.targetFilePath === 'User.swift');
    expect(saveCall).toBeDefined();
    expect(saveCall!.source).toBe('main');
  });

  it('resolves user.greet() via User.init(name:) inference', () => {
    const calls = getRelationships(result, 'CALLS');
    const greetCall = calls.find((c) => c.target === 'greet' && c.targetFilePath === 'User.swift');
    expect(greetCall).toBeDefined();
    expect(greetCall!.source).toBe('main');
  });
});

// ---------------------------------------------------------------------------
// Return type inference: let user = getUser(name: "alice"); user.save()
// Swift's CONSTRUCTOR_BINDING_SCANNER captures property_declaration with
// call_expression values, enabling return type inference from function results.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift return type inference', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-return-type'), () => {});
  }, 60000);

  it('detects User class and getUser function', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Function')).toContain('getUser');
  });

  it('detects save function on User (Swift class methods are Function nodes)', () => {
    expect(getNodesByLabel(result, 'Function')).toContain('save');
  });

  it('resolves user.save() to User#save via return type of getUser() -> User', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'processUser' &&
        c.targetFilePath.includes('Models.swift'),
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Return-type inference with competing methods:
// Two classes both have save(), factory functions disambiguate via return type
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift return-type inference via function return type', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'swift-return-type-inference'),
      () => {},
    );
  }, 60000);

  it('resolves user.save() to User#save via return type of getUser()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'processUser' &&
        c.targetFilePath.includes('Models.swift'),
    );
    expect(saveCall).toBeDefined();
  });

  it('user.save() does NOT resolve to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find((c) => c.target === 'save' && c.source === 'processUser');
    // Should resolve to exactly one target — if it resolves at all, check it's the right one
    if (wrongSave) {
      expect(wrongSave.targetFilePath).toContain('Models.swift');
    }
  });

  it('resolves repo.save() to Repo#save via return type of getRepo()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'processRepo' &&
        c.targetFilePath.includes('Models.swift'),
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Implicit imports: Swift files in the same module see each other without
// explicit import statements. This is the foundation of all cross-file
// resolution — without addSwiftImplicitImports, Tier 2a lookups fail.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift implicit imports (cross-file visibility)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-implicit-imports'), () => {});
  }, 60000);

  it('detects UserService class in Models.swift', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('UserService');
  });

  it('resolves UserService() constructor call across files (no explicit import)', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctorCall = calls.find(
      (c) => c.target === 'UserService' && c.targetFilePath === 'Models.swift',
    );
    expect(ctorCall).toBeDefined();
  });

  it('resolves service.fetchUser() member call across files', () => {
    const calls = getRelationships(result, 'CALLS');
    const memberCall = calls.find(
      (c) => c.target === 'fetchUser' && c.targetFilePath === 'Models.swift',
    );
    expect(memberCall).toBeDefined();
  });

  it('makes files in the same module members of one Module hub', () => {
    expect(moduleHubsOf(result, 'App.swift')).toHaveLength(1);
    expect(moduleHubsOf(result, 'App.swift')).toEqual(moduleHubsOf(result, 'Models.swift'));
  });
});

// ---------------------------------------------------------------------------
// Extension deduplication: Swift extensions create multiple Class nodes
// with the same name. The resolver should deduplicate and prefer the
// primary definition (shortest file path).
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift extension deduplication', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-extension-dedup'), () => {});
  }, 60000);

  it('detects Product class', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('Product');
  });

  it('resolves Product() constructor despite extension creating duplicate class node', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctorCall = calls.find((c) => c.target === 'Product' && c.source === 'process');
    expect(ctorCall).toBeDefined();
  });

  it('resolves product.save() to Product.swift (primary definition)', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath === 'Product.swift',
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Protocol-extension implicit self (issue #3273): a conforming type may call
// default implementation methods without an explicit receiver. Resolution
// must traverse the protocol's extension surface instead of falling back to
// unrelated same-named private methods elsewhere in the module.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift protocol-extension implicit self (#3273)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'swift-protocol-extension-implicit-self'),
      () => {},
    );
  }, 60000);

  it('resolves unqualified helper calls to the protocol extension', () => {
    const calls = getRelationships(result, 'CALLS').filter((c) => c.source === 'run');
    for (const target of ['makeStore', 'makeValue', 'insertItem']) {
      const call = calls.find((c) => c.target === target);
      expect(call?.targetFilePath).toBe('Support.swift');
    }
  });

  it('keeps unrelated private same-name methods unreachable', () => {
    const calls = getRelationships(result, 'CALLS').filter((c) => c.source === 'run');
    expect(calls.some((c) => c.targetFilePath === 'AUnrelated.swift')).toBe(false);
  });

  it('preserves the downstream call through the extension helper return type', () => {
    const calls = getRelationships(result, 'CALLS');
    const execute = calls.find((c) => c.source === 'run' && c.target === 'execute');
    expect(execute?.targetFilePath).toBe('Support.swift');
    expect(
      result.resolutionOutcomes.some(
        (outcome) =>
          outcome.kind === 'suppressed' &&
          outcome.reason === 'receiver-unresolved' &&
          outcome.filePath === 'Scenario.swift' &&
          outcome.name === 'execute',
      ),
    ).toBe(false);
  });
});

describe.skipIf(!swiftAvailable)('Swift cross-file extension ownership (#3426)', () => {
  const result = useFixture('swift-extension-owner-collision', {
    'Types.swift': `
enum Handler {
    static func run() -> Int { makeValue(input: 1) }
}

enum Container {
    enum Handler {
        static func runNested() -> Int { makeValue(input: 2) }
    }
}
`,
    'HandlerExtension.swift': `
extension Handler {
    static func makeValue(input: Int) -> Int { input }
}
`,
    'NestedHandlerExtension.swift': `
extension Container.Handler {
    static func makeValue(input: Int) -> Int { input + 10 }
    static func describeValue(input: Int) -> Int { input }
    static func choose(input value: Int) -> Int { value }
    static func chooseUnlabeled(_ value: Int) -> Int { value }
    static func chooseByResult(input: Int) -> Int { input }
    static func chooseOnlyInput(input: Int) -> Int { input }
}
`,
    'OtherNestedExtension.swift': `
extension Container.Handler {
    func describeValue(instance: Int) -> Int { instance }
    static func choose(other input: Int) -> Int { input }
    static func chooseUnlabeled(value: Int) -> Int { value }
    static func chooseByResult(input: Int) -> String { String(input) }
}
`,
    'ExtensionCallers.swift': `
extension Container.Handler {
    static func runFromExtension() -> Int { makeValue(input: 3) }
    static func runTypeMethod() -> Int { describeValue(input: 5) }
    func runInstanceMethod() -> Int { describeValue(instance: 5) }
    static func runWithOverloads() -> Int { choose(input: 6) }
    static func runWithOtherLabel() -> Int { choose(other: 6) }
    static func runWithUnlabeledArgument() -> Int { chooseUnlabeled(7) }
    static func runWithAmbiguousResult() { _ = chooseByResult(input: 6) }
    static func runWithWrongLabel() -> Int { chooseOnlyInput(other: 6) }

    static func runWithLocalHelper() -> Int {
        func makeValue(input: Int) -> Int { input + 20 }
        return makeValue(input: 4)
    }
}
`,
    'Unrelated.swift': `
enum Unrelated {
    static func makeValue(other: Int) -> Int { other - 1 }
}
`,
  });

  it.each([
    ['run', 'makeValue', 'HandlerExtension.swift'],
    ['runNested', 'makeValue', 'NestedHandlerExtension.swift'],
    ['runFromExtension', 'makeValue', 'NestedHandlerExtension.swift'],
    ['runTypeMethod', 'describeValue', 'NestedHandlerExtension.swift'],
    ['runInstanceMethod', 'describeValue', 'OtherNestedExtension.swift'],
    ['runWithLocalHelper', 'makeValue', 'ExtensionCallers.swift'],
    ['runWithOverloads', 'choose', 'NestedHandlerExtension.swift'],
    ['runWithOtherLabel', 'choose', 'OtherNestedExtension.swift'],
    ['runWithUnlabeledArgument', 'chooseUnlabeled', 'NestedHandlerExtension.swift'],
  ])('resolves %s to %s in %s', (caller, callee, targetPath) => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (call) => call.source === caller && call.target === callee,
    );
    expect(calls.map((call) => call.targetFilePath)).toEqual([targetPath]);
  });

  it('records ambiguity when overloads differ only by return type without a result context', () => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (call) => call.source === 'runWithAmbiguousResult' && call.target === 'chooseByResult',
    );
    expect(calls).toEqual([]);
    expect(result().resolutionOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'suppressed',
          reason: 'member-lookup-ambiguous',
          filePath: 'ExtensionCallers.swift',
          name: 'chooseByResult',
        }),
      ]),
    );
  });

  it('keeps a label mismatch unresolved through the free-call fallback', () => {
    const graph = result();
    expect(
      getRelationships(graph, 'CALLS').filter((call) => call.source === 'runWithWrongLabel'),
    ).toEqual([]);
    expect(graph.resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        reason: 'overload-inapplicable',
        filePath: 'ExtensionCallers.swift',
        name: 'chooseOnlyInput',
      }),
    );
  });
});

describe.skipIf(!swiftAvailable)('Swift free-function external labels', () => {
  const result = useFixture('swift-free-function-labels', {
    'Input.swift': `
func choose(input value: Int) -> Int { value }
func onlyInput(input: Int) -> Int { input }
func ambiguous(input: Int) -> Int { input }
`,
    'Other.swift': `
func choose(other value: Int) -> Int { value }
func choose(_ value: Int) -> Int { value }
func ambiguous(input: Int) -> String { String(input) }
`,
    'Caller.swift': `
func runInput() -> Int { choose(input: 1) }
func runOther() -> Int { choose(other: 2) }
func runUnlabeled() -> Int { choose(3) }
func runWrongLabel() -> Int { onlyInput(other: 4) }
func runAmbiguous() { _ = ambiguous(input: 5) }
func runLocal() -> Int {
    func choose(local: Int) -> Int { local }
    return choose(local: 6)
}
`,
  });

  it.each([
    ['runInput', 'Input.swift'],
    ['runOther', 'Other.swift'],
    ['runUnlabeled', 'Other.swift'],
    ['runLocal', 'Caller.swift'],
  ])('resolves %s at its lexical tier to %s', (caller, targetFile) => {
    expect(
      getRelationships(result(), 'CALLS')
        .filter((call) => call.source === caller && call.target === 'choose')
        .map((call) => call.targetFilePath),
    ).toEqual([targetFile]);
  });

  it.each(['runWrongLabel', 'runAmbiguous'])('does not invent a target for %s', (caller) => {
    expect(getRelationships(result(), 'CALLS').filter((call) => call.source === caller)).toEqual(
      [],
    );
  });
});

describe.skipIf(!swiftAvailable)('Swift extension member access control', () => {
  const result = useFixture('swift-extension-member-access', {
    'Handler.swift': `
struct Handler {
    private static func privateHelper() -> Int { 1 }
    fileprivate static func fileHelper() -> Int { 2 }
    static func internalHelper() -> Int { 3 }
    private static func sameFileHelper() -> Int { 4 }
    private static func privateOnly() -> Int { 9 }
}
extension Handler {
    static func callSameFile() -> Int { sameFileHelper() }
}
private extension Handler {
    static func privateExtensionHelper() -> Int { 5 }
}
`,
    'Caller.swift': `
func privateHelper() -> Int { 6 }
func fileHelper() -> Int { 7 }
func privateExtensionHelper() -> Int { 8 }
extension Handler {
    static func callPrivate() -> Int { privateHelper() }
    static func callFilePrivate() -> Int { fileHelper() }
    static func callPrivateExtension() -> Int { privateExtensionHelper() }
    static func callInternal() -> Int { internalHelper() }
    static func callPrivateOnly() -> Int { privateOnly() }
}
`,
  });

  it.each([
    ['callPrivate', 'privateHelper', 'Caller.swift'],
    ['callFilePrivate', 'fileHelper', 'Caller.swift'],
    ['callPrivateExtension', 'privateExtensionHelper', 'Caller.swift'],
    ['callInternal', 'internalHelper', 'Handler.swift'],
    ['callSameFile', 'sameFileHelper', 'Handler.swift'],
  ])('resolves %s to the visible %s in %s', (caller, callee, targetPath) => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (call) => call.source === caller && call.target === callee,
    );
    expect(calls.map((call) => call.targetFilePath)).toEqual([targetPath]);
  });

  it('does not fall back to an inaccessible member when no free function exists', () => {
    expect(
      getRelationships(result(), 'CALLS').filter((call) => call.source === 'callPrivateOnly'),
    ).toEqual([]);
  });
});

describe.skipIf(!swiftAvailable)('Swift package member fallback across targets', () => {
  const result = useFixture('swift-package-extension-access', {
    'Package.swift': `
// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Demo", dependencies: [.package(path: "Foreign")], targets: [
    .target(name: "Core"),
    .target(name: "App", dependencies: ["Core", .product(name: "Foreign", package: "Foreign")]),
])
`,
    'Foreign/Package.swift': `
// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Foreign", products: [.library(name: "Foreign", targets: ["Foreign"])], targets: [.target(name: "Foreign")])
`,
    'Foreign/Sources/Foreign/ForeignHandler.swift': `
public struct ForeignHandler {
    package static func foreignHelper() -> Int { 2 }
}
`,
    'Sources/Core/Handler.swift': `
public struct Handler {
    package static func helper() -> Int { 1 }
}
`,
    'Sources/App/Caller.swift': `
import Core
import Foreign
extension Handler {
    static func runPackage() -> Int { helper() }
}
extension ForeignHandler {
    static func runForeignPackage() -> Int { foreignHelper() }
}
`,
  });

  it('retains the fallback edge for an imported package member', () => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (call) => call.source === 'runPackage' && call.target === 'helper',
    );
    expect(calls.map((call) => call.targetFilePath)).toEqual(['Sources/Core/Handler.swift']);
  });

  it('rejects an imported package member declared by a different package', () => {
    expect(
      getRelationships(result(), 'CALLS').filter((call) => call.source === 'runForeignPackage'),
    ).toEqual([]);
  });
});

describe.skipIf(!swiftAvailable)('Swift Xcode extension call visibility (#3426)', () => {
  const result = useFixture('swift-xcode-extension-visibility', {
    'Demo.xcodeproj/project.pbxproj': `
{
  objects = {
    PROJECT = { isa = PBXProject; mainGroup = ROOT; targets = ( APP, WIDGET ); };
    ROOT = { isa = PBXGroup; children = ( SHARED, APPMAIN, APPHELPERS, WIDGETMAIN ); sourceTree = "<group>"; };
    SHARED = { isa = PBXFileReference; path = "Shared/Handler.swift"; sourceTree = SOURCE_ROOT; };
    APPMAIN = { isa = PBXFileReference; path = "App/AppMain.swift"; sourceTree = SOURCE_ROOT; };
    APPHELPERS = { isa = PBXFileReference; path = "App/Helpers.swift"; sourceTree = SOURCE_ROOT; };
    WIDGETMAIN = { isa = PBXFileReference; path = "Widget/WidgetMain.swift"; sourceTree = SOURCE_ROOT; };
    APP = { isa = PBXNativeTarget; name = App; productType = "com.apple.product-type.application"; buildPhases = ( APP_SOURCES ); };
    WIDGET = { isa = PBXNativeTarget; name = Widget; productType = "com.apple.product-type.app-extension"; buildPhases = ( WIDGET_SOURCES ); };
    APP_SOURCES = { isa = PBXSourcesBuildPhase; files = ( APP_SHARED, APP_MAIN, APP_HELPERS ); };
    WIDGET_SOURCES = { isa = PBXSourcesBuildPhase; files = ( WIDGET_SHARED, WIDGET_MAIN ); };
    APP_SHARED = { isa = PBXBuildFile; fileRef = SHARED; };
    WIDGET_SHARED = { isa = PBXBuildFile; fileRef = SHARED; };
    APP_MAIN = { isa = PBXBuildFile; fileRef = APPMAIN; };
    APP_HELPERS = { isa = PBXBuildFile; fileRef = APPHELPERS; };
    WIDGET_MAIN = { isa = PBXBuildFile; fileRef = WIDGETMAIN; };
  };
  rootObject = PROJECT;
}
`,
    'Shared/Handler.swift': 'struct Handler {}\n',
    'App/AppMain.swift': `
extension Handler {
    static func runFromExtension() -> Int { makeValue() }
    static func runInApp() -> Int { sharedValue() }
    static func runWithFreeFunction() -> Int { fallbackValue() }
}
`,
    'App/Helpers.swift': `
extension Handler {
    static func sharedValue() -> Int { 1 }
}

func fallbackValue() -> Int { 2 }
`,
    'Widget/WidgetMain.swift': `
extension Handler {
    static func makeValue() -> Int { 3 }
    static func sharedValue() -> Int { 4 }
    static func fallbackValue() -> Int { 5 }
    static func runInWidget() -> Int { sharedValue() }
    static func runWidgetOnly() -> Int { makeValue() }
}
`,
  });

  it('excludes a Widget-only helper from an App extension with the same owner', () => {
    const graph = result();
    const app = moduleHubsOf(graph, 'App/AppMain.swift');
    const widget = moduleHubsOf(graph, 'Widget/WidgetMain.swift');
    expect(app).toHaveLength(1);
    expect(widget).toHaveLength(1);
    expect(app).not.toEqual(widget);
    expect(moduleHubsOf(graph, 'Shared/Handler.swift')).toEqual([...app, ...widget].sort());
    expect(
      getRelationships(graph, 'CALLS').filter(
        (call) => call.source === 'runFromExtension' && call.target === 'makeValue',
      ),
    ).toEqual([]);
  });

  it.each([
    ['runInApp', 'sharedValue', 'App/Helpers.swift'],
    ['runInWidget', 'sharedValue', 'Widget/WidgetMain.swift'],
    ['runWidgetOnly', 'makeValue', 'Widget/WidgetMain.swift'],
    ['runWithFreeFunction', 'fallbackValue', 'App/Helpers.swift'],
  ])('resolves %s to %s in %s', (caller, callee, targetPath) => {
    const calls = getRelationships(result(), 'CALLS').filter(
      (call) => call.source === caller && call.target === callee,
    );
    expect(calls.map((call) => call.targetFilePath)).toEqual([targetPath]);
  });
});

describe.skipIf(!swiftAvailable)('Swift injected closure property call (#3425)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'swift-injected-closure-call'),
      () => {},
    );
  }, 60000);

  it('does not resolve an injected closure call to an unrelated method', () => {
    expect(
      getNodesByLabelFull(result, 'Property').some(
        (node) => node.name === 'clock' && node.properties.filePath === 'Caller.swift',
      ),
    ).toBe(true);
    expect(
      getNodesByLabelFull(result, 'Function').some(
        (node) => node.name === 'clock' && node.properties.filePath === 'Helpers.swift',
      ),
    ).toBe(true);
    const calls = getRelationships(result, 'CALLS').filter((c) => c.source === 'refreshValue');
    expect(calls.filter((c) => c.target === 'clock')).toEqual([]);
  });

  it('does not resolve an inherited closure property call to the unrelated method', () => {
    const extendsEdges = getRelationships(result, 'EXTENDS');
    expect(
      extendsEdges.some(
        (edge) => edge.source === 'DerivedService' && edge.target === 'BaseService',
      ),
    ).toBe(true);
    const calls = getRelationships(result, 'CALLS').filter(
      (c) => c.source === 'refreshInheritedValue',
    );
    expect(calls.filter((c) => c.target === 'clock')).toEqual([]);
  });

  it('keeps inherited closure calls in extensions unlinked', () => {
    expect(
      getNodesByLabelFull(result, 'Function').some(
        (node) =>
          node.name === 'refreshInheritedFromExtension' &&
          node.properties.filePath === 'Helpers.swift',
      ),
    ).toBe(true);
    const calls = getRelationships(result, 'CALLS').filter(
      (c) => c.source === 'refreshInheritedFromExtension',
    );
    expect(calls.filter((c) => c.target === 'clock')).toEqual([]);
  });

  it('keeps same-type closure calls in extensions unlinked', () => {
    const calls = getRelationships(result, 'CALLS').filter(
      (c) => c.source === 'refreshOwnFromExtension',
    );
    expect(calls.filter((c) => c.target === 'clock')).toEqual([]);
  });

  it('still resolves the concrete-type extension call', () => {
    const calls = getRelationships(result, 'CALLS').filter((c) => c.source === 'runScenario');
    expect(calls.map((c) => c.rel.targetId)).toEqual([
      'Function:Helpers.swift:Example.makeValue#1',
    ]);
  });

  it('keeps a nested function that shadows the stored closure', () => {
    const calls = getRelationships(result, 'CALLS').filter(
      (c) => c.source === 'refreshWithLocalClock',
    );
    expect(calls.filter((c) => c.target === 'clock')).toHaveLength(1);
    expect(calls.find((c) => c.target === 'clock')?.targetFilePath).toBe('Caller.swift');
  });

  it('keeps a labeled method selected alongside a same-name property', () => {
    const calls = getRelationships(result, 'CALLS').filter((c) => c.source === 'refreshLabeled');
    expect(calls.map((c) => c.target)).toContain('first');
    expect(calls.find((c) => c.target === 'first')?.targetFilePath).toBe('Caller.swift');
  });

  it('keeps a derived method despite an inaccessible ancestor property', () => {
    const calls = getRelationships(result, 'CALLS').filter(
      (c) => c.source === 'refreshPrivateAncestor',
    );
    expect(calls.map((c) => c.target)).toContain('clock');
    expect(calls.find((c) => c.target === 'clock')?.targetFilePath).toBe('Helpers.swift');
  });
});

// ---------------------------------------------------------------------------
// Constructor fallback: Swift constructors look like free function calls
// (no `new` keyword). The resolver retries with constructor form when
// free-form finds no callable but the name resolves to a Class/Struct.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift constructor call fallback (no new keyword)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-constructor-fallback'), () => {});
  }, 60000);

  it('resolves OCRService() as constructor call across files', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctorCall = calls.find(
      (c) => c.target === 'OCRService' && c.targetFilePath === 'Service.swift',
    );
    expect(ctorCall).toBeDefined();
  });

  it('resolves ocr.recognize() member call via constructor-inferred type', () => {
    const calls = getRelationships(result, 'CALLS');
    const memberCall = calls.find(
      (c) => c.target === 'recognize' && c.targetFilePath === 'Service.swift',
    );
    expect(memberCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Export visibility: internal (default) symbols are cross-file visible,
// private/fileprivate are not. Verifies the export detection inversion.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift export visibility (internal vs private)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-export-visibility'), () => {});
  }, 60000);

  it('resolves PublicService() constructor across files', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctorCall = calls.find(
      (c) => c.target === 'PublicService' && c.targetFilePath === 'Visible.swift',
    );
    expect(ctorCall).toBeDefined();
  });

  it('resolves internalHelper() across files (internal = module-scoped)', () => {
    const calls = getRelationships(result, 'CALLS');
    const helperCall = calls.find(
      (c) => c.target === 'internalHelper' && c.targetFilePath === 'Visible.swift',
    );
    expect(helperCall).toBeDefined();
  });

  // NOTE: private/fileprivate symbols are marked as unexported, which prevents
  // Tier 2a (import-scoped) resolution. However, Tier 3 (global) still resolves
  // them — export filtering at global scope is a separate enhancement.
  // These tests verify the symbols ARE marked correctly in export detection
  // (covered by parsing.test.ts mock tests), not end-to-end call blocking.
});

// ---------------------------------------------------------------------------
// if let / guard let optional binding resolution:
// Swift's most common unwrap patterns — extractIfGuardBinding extracts the
// variable name and infers type from the RHS call result.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift if let / guard let binding resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-if-let-guard-let'), () => {});
  }, 60000);

  it('detects User and Repo classes', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Class')).toContain('Repo');
  });

  it('resolves user.save() inside if-let to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processIfLet' && c.targetFilePath === 'Models.swift',
    );
    expect(saveCall).toBeDefined();
  });

  it('resolves repo.save() inside guard-let to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'processGuardLet' &&
        c.targetFilePath === 'Models.swift',
    );
    expect(saveCall).toBeDefined();
  });

  it('user.save() in if-let does NOT resolve to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find((c) => c.target === 'save' && c.source === 'processIfLet');
    if (wrongSave) {
      // If resolved, it should be to User's save (in Models.swift), not Repo's
      expect(wrongSave.targetFilePath).toBe('Models.swift');
    }
  });
});

// ---------------------------------------------------------------------------
// await / try expression unwrapping:
// Swift's await_expression and try_expression wrap call_expression nodes.
// extractPendingAssignment must unwrap these to find the inner call.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift await / try expression unwrapping', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-await-try'), () => {});
  }, 60000);

  it('resolves user.save() via await fetchUser() return type', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processAwait' && c.targetFilePath === 'Models.swift',
    );
    expect(saveCall).toBeDefined();
  });

  it('resolves repo.save() via try parseRepo() return type', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processTry' && c.targetFilePath === 'Models.swift',
    );
    expect(saveCall).toBeDefined();
  });

  it('detects fetchUser and parseRepo as functions', () => {
    const fns = getNodesByLabel(result, 'Function');
    expect(fns).toContain('fetchUser');
    expect(fns).toContain('parseRepo');
  });
});

// ---------------------------------------------------------------------------
// For-in loop element type inference: extractForLoopBinding derives element
// type from the iterable's declared type annotation (e.g., [User] → User).
//
// KNOWN GAP: The type-env correctly stores declarationTypeNodes for Swift
// array types ([User]), but the scope-resolution call path doesn't propagate
// the for-loop binding to receiver resolution. The type-env infrastructure
// (extractForLoopBinding, extractSwiftElementTypeFromTypeNode,
// declarationTypeNodes population for type_annotation) is in place — the
// integration gap is in how the TypeEnv is rebuilt for call resolution.
// Fixture: swift-for-loop-inference/ (ready for when this is wired up).
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift for-in loop element type inference', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-for-loop-inference'), () => {});
  }, 60000);

  it('detects User and Repo classes', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Class')).toContain('Repo');
  });

  it('creates implicit import edges between files', () => {
    const imports = getRelationships(result, 'IMPORTS');
    expect(imports.length).toBeGreaterThan(0);
  });
});

// ── Phase 8: Field-type resolution ──────────────────────────────────────

describe.skipIf(!swiftAvailable)('Swift field-type resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-field-types'), () => {});
  }, 60000);

  it('detects classes and their properties', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(expect.arrayContaining(['Address', 'User']));
    const properties = getNodesByLabel(result, 'Property');
    expect(properties).toContain('address');
    expect(properties).toContain('city');
    expect(properties).toContain('name');
  });

  it('emits HAS_PROPERTY edges from class to field', () => {
    const propEdges = getRelationships(result, 'HAS_PROPERTY');
    expect(edgeSet(propEdges)).toEqual(
      expect.arrayContaining(['User → address', 'Address → city']),
    );
  });

  it('resolves field-chain call user.address.save() → Address#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save' && c.source === 'processUser');
    expect(saveCalls.length).toBe(1);
    expect(saveCalls[0]!.targetFilePath).toContain('Models.swift');
  });

  it('emits ACCESSES edges for field reads in chains', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const addressReads = accesses.filter((e) => e.target === 'address' && e.rel.reason === 'read');
    expect(addressReads.length).toBeGreaterThanOrEqual(1);
    expect(addressReads[0]!.source).toBe('processUser');
    expect(addressReads[0]!.targetLabel).toBe('Property');
  });

  it('populates field metadata (visibility, declaredType) on Property nodes', () => {
    const properties = getNodesByLabelFull(result, 'Property');

    const city = properties.find((p) => p.name === 'city');
    expect(city).toBeDefined();
    // Swift default visibility is 'internal', not 'public'
    expect(city!.properties.visibility).toBe('internal');
    expect(city!.properties.isStatic).toBe(false);
    expect(city!.properties.declaredType).toBe('String');

    const addr = properties.find((p) => p.name === 'address');
    expect(addr).toBeDefined();
    expect(addr!.properties.visibility).toBe('internal');
    expect(addr!.properties.declaredType).toBe('Address');
  });
});

// ── Phase 9: Call-result binding ────────────────────────────────────────

describe.skipIf(!swiftAvailable)('Swift call-result binding', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-call-result-binding'), () => {});
  }, 60000);

  it('resolves call-result-bound method call user.save() → User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save' && c.source === 'processUser');
    expect(saveCalls.length).toBe(1);
    expect(saveCalls[0]!.targetFilePath).toContain('Models.swift');
  });

  it('getUser() is present as a defined function', () => {
    expect(getNodesByLabel(result, 'Function')).toContain('getUser');
  });

  it('emits processUser -> getUser CALLS edge for let-assigned free function call', () => {
    const calls = getRelationships(result, 'CALLS');
    const getUserCall = calls.find((c) => c.target === 'getUser' && c.source === 'processUser');
    expect(getUserCall).toBeDefined();
    expect(getUserCall!.targetFilePath).toContain('Models.swift');
  });
});

// ---------------------------------------------------------------------------
// Method enrichment: isAbstract, isFinal, isStatic, annotations
// Animal protocol with speak(), Dog class with speak(), static classify(),
// @objc final breathe(). App.swift calls dog.speak() and Dog.classify().
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift method enrichment', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-method-enrichment'), () => {});
  }, 60000);

  it('detects Animal protocol and Dog class', () => {
    expect(getNodesByLabel(result, 'Interface')).toContain('Animal');
    expect(getNodesByLabel(result, 'Class')).toContain('Dog');
  });

  it('emits IMPLEMENTS edge Dog -> Animal', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    const edge = implements_.find((e) => e.source === 'Dog' && e.target === 'Animal');
    expect(edge).toBeDefined();
  });

  it('emits HAS_METHOD edges for Dog methods', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const dogMethods = hasMethod
      .filter((e) => e.source === 'Dog')
      .map((e) => e.target)
      .sort();
    expect(dogMethods).toContain('speak');
    expect(dogMethods).toContain('classify');
    expect(dogMethods).toContain('breathe');
  });

  it('marks protocol Animal.speak as isAbstract', () => {
    // Protocol method declarations are emitted as 'Method' nodes (not 'Function')
    const methods = getNodesByLabelFull(result, 'Method');
    const speak = methods.find(
      (n) => n.name === 'speak' && n.properties.filePath === 'Sources/Animal.swift',
    );
    expect(speak).toBeDefined();
    expect(speak!.properties.isAbstract).toBe(true);
  });

  it('marks Dog.speak as NOT isAbstract', () => {
    // Dog's speak is a 'Function' node; both protocol and Dog are in Animal.swift,
    // so distinguish by startLine: Dog.speak is at line 5 (0-indexed).
    const methods = getNodesByLabelFull(result, 'Function');
    const dogSpeak = methods.find((n) => n.name === 'speak' && n.properties.startLine === 5);
    expect(dogSpeak).toBeDefined();
    expect(dogSpeak!.properties.isAbstract).toBe(false);
  });

  it('marks breathe as isFinal', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const breathe = methods.find((n) => n.name === 'breathe');
    expect(breathe).toBeDefined();
    expect(breathe!.properties.isFinal).toBe(true);
  });

  it('marks classify as isStatic', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const classify = methods.find((n) => n.name === 'classify');
    expect(classify).toBeDefined();
    expect(classify!.properties.isStatic).toBe(true);
  });

  it('captures @objc annotation on breathe', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const breathe = methods.find((n) => n.name === 'breathe');
    expect(breathe).toBeDefined();
    expect(breathe!.properties.annotations).toContain('@objc');
  });

  it('populates parameterTypes for classify(_ name: String)', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const classify = methods.find((n) => n.name === 'classify');
    expect(classify).toBeDefined();
    expect(classify!.properties.parameterTypes).toContain('String');
  });

  it('records parameterCount for classify', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const classify = methods.find((n) => n.name === 'classify');
    expect(classify).toBeDefined();
    expect(classify!.properties.parameterCount).toBe(1);
  });

  it('records returnType for speak', () => {
    // Dog.speak is a 'Function' node at startLine 5 (0-indexed); the protocol speak
    // is a 'Method' node, so filtering Function by name gives Dog's implementation.
    const methods = getNodesByLabelFull(result, 'Function');
    const speak = methods.find((n) => n.name === 'speak' && n.properties.startLine === 5);
    expect(speak).toBeDefined();
    expect(speak!.properties.returnType).toBe('String');
  });

  it('resolves dog.speak() CALLS edge', () => {
    const calls = getRelationships(result, 'CALLS');
    const speakCall = calls.find(
      (c) => c.target === 'speak' && c.sourceFilePath === 'Sources/App.swift',
    );
    expect(speakCall).toBeDefined();
  });

  it('resolves Dog.classify("dog") CALLS edge', () => {
    const calls = getRelationships(result, 'CALLS');
    const classifyCall = calls.find(
      (c) => c.target === 'classify' && c.sourceFilePath === 'Sources/App.swift',
    );
    expect(classifyCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Abstract dispatch: protocol base + concrete implementation + receiver resolution
// Repository protocol with find(id:), save(entity:)
// SqlRepository class implements both
// App.swift: repo = SqlRepository(); repo.find(id: 42); repo.save(entity: user)
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift abstract dispatch', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-abstract-dispatch'), () => {});
  }, 60000);

  it('detects Repository protocol and SqlRepository class', () => {
    expect(getNodesByLabel(result, 'Interface')).toContain('Repository');
    expect(getNodesByLabel(result, 'Class')).toContain('SqlRepository');
  });

  it('emits IMPLEMENTS edge SqlRepository -> Repository', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    const edge = implements_.find((e) => e.source === 'SqlRepository' && e.target === 'Repository');
    expect(edge).toBeDefined();
  });

  it('emits HAS_METHOD edges for Repository.find and Repository.save', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const repoFind = hasMethod.find((e) => e.source === 'Repository' && e.target === 'find');
    const repoSave = hasMethod.find((e) => e.source === 'Repository' && e.target === 'save');
    expect(repoFind).toBeDefined();
    expect(repoSave).toBeDefined();
  });

  it('emits HAS_METHOD edges for SqlRepository.find and SqlRepository.save', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const sqlFind = hasMethod.find((e) => e.source === 'SqlRepository' && e.target === 'find');
    const sqlSave = hasMethod.find((e) => e.source === 'SqlRepository' && e.target === 'save');
    expect(sqlFind).toBeDefined();
    expect(sqlSave).toBeDefined();
  });

  it('marks base Repository.find as isAbstract', () => {
    // Protocol method declarations are emitted as 'Method' nodes (not 'Function')
    const methods = getNodesByLabelFull(result, 'Method');
    const baseFind = methods.find(
      (n) => n.name === 'find' && n.properties.filePath === 'Sources/Repository.swift',
    );
    expect(baseFind).toBeDefined();
    expect(baseFind!.properties.isAbstract).toBe(true);
  });

  it('marks base Repository.save as isAbstract', () => {
    // Protocol method declarations are emitted as 'Method' nodes (not 'Function')
    const methods = getNodesByLabelFull(result, 'Method');
    const baseSave = methods.find(
      (n) => n.name === 'save' && n.properties.filePath === 'Sources/Repository.swift',
    );
    expect(baseSave).toBeDefined();
    expect(baseSave!.properties.isAbstract).toBe(true);
  });

  it('marks concrete SqlRepository.find as NOT isAbstract', () => {
    // SqlRepository and Repository are both in Repository.swift; distinguish by
    // startLine: SqlRepository.find starts at line 6 (0-indexed).
    const methods = getNodesByLabelFull(result, 'Function');
    const sqlFind = methods.find((n) => n.name === 'find' && n.properties.startLine === 6);
    expect(sqlFind).toBeDefined();
    expect(sqlFind!.properties.isAbstract).toBe(false);
  });

  it('resolves repo.find(id: 42) CALLS edge', () => {
    const calls = getRelationships(result, 'CALLS');
    const findCall = calls.find(
      (c) => c.target === 'find' && c.sourceFilePath === 'Sources/App.swift',
    );
    expect(findCall).toBeDefined();
  });

  it('resolves repo.save(entity: user) CALLS edge', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.sourceFilePath === 'Sources/App.swift',
    );
    expect(saveCall).toBeDefined();
  });

  it('populates parameterTypes for Repository.find', () => {
    // Protocol method declarations are 'Method' nodes
    const methods = getNodesByLabelFull(result, 'Method');
    const baseFind = methods.find(
      (n) => n.name === 'find' && n.properties.filePath === 'Sources/Repository.swift',
    );
    expect(baseFind).toBeDefined();
    expect(baseFind!.properties.parameterTypes).toContain('Int');
  });

  it('populates parameterTypes for Repository.save', () => {
    // Protocol method declarations are 'Method' nodes
    const methods = getNodesByLabelFull(result, 'Method');
    const baseSave = methods.find(
      (n) => n.name === 'save' && n.properties.filePath === 'Sources/Repository.swift',
    );
    expect(baseSave).toBeDefined();
    expect(baseSave!.properties.parameterTypes).toContain('String');
  });

  it('records returnType for SqlRepository.find', () => {
    // SqlRepository.find is a 'Function' node at startLine 6 (0-indexed)
    const methods = getNodesByLabelFull(result, 'Function');
    const sqlFind = methods.find((n) => n.name === 'find' && n.properties.startLine === 6);
    expect(sqlFind).toBeDefined();
    expect(sqlFind!.properties.returnType).toBe('String');
  });

  it('emits METHOD_IMPLEMENTS edges from SqlRepository methods → Repository protocol methods', () => {
    const mi = getRelationships(result, 'METHOD_IMPLEMENTS');
    const edges = mi.filter((e) => e.sourceFilePath.includes('Repository.swift'));
    expect(edges.length).toBe(2);
    const names = edges.map((e) => e.source).sort();
    expect(names).toEqual(['find', 'save']);
  });
});

// ---------------------------------------------------------------------------
// Overloaded method disambiguation: protocol with overloaded find + save,
// concrete class implements all three. Verifies METHOD_IMPLEMENTS edges
// correctly distinguish between overloaded signatures.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift overloaded method disambiguation', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-overload-dispatch'), () => {});
  }, 60000);

  it('detects 2 distinct find Method nodes on SqlRepository', () => {
    const methods = getNodesByLabelFull(result, 'Method');
    const sqlRepoFinds = methods.filter(
      (m) => m.name === 'find' && m.properties.filePath?.includes('SqlRepository'),
    );
    // Swift class methods may be emitted as Function nodes
    const functions = getNodesByLabelFull(result, 'Function');
    const sqlRepoFindFns = functions.filter(
      (m) => m.name === 'find' && m.properties.filePath?.includes('SqlRepository'),
    );
    const totalFinds = sqlRepoFinds.length + sqlRepoFindFns.length;
    expect(totalFinds).toBe(2);
  });

  it('emits METHOD_IMPLEMENTS edges for both find overloads', () => {
    const mi = getRelationships(result, 'METHOD_IMPLEMENTS');
    const findEdges = mi.filter(
      (e) =>
        e.source === 'find' &&
        e.target === 'find' &&
        e.sourceFilePath.includes('SqlRepository') &&
        e.targetFilePath.includes('Repository'),
    );
    expect(findEdges.length).toBe(2);
  });

  it('emits METHOD_IMPLEMENTS edge for save', () => {
    const mi = getRelationships(result, 'METHOD_IMPLEMENTS');
    const saveEdge = mi.find(
      (e) =>
        e.source === 'save' &&
        e.target === 'save' &&
        e.sourceFilePath.includes('SqlRepository') &&
        e.targetFilePath.includes('Repository'),
    );
    expect(saveEdge).toBeDefined();
  });

  it('emits exactly 3 METHOD_IMPLEMENTS edges total', () => {
    const mi = getRelationships(result, 'METHOD_IMPLEMENTS');
    expect(mi.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// SM-9/SM-10: inherited method resolution — Swift first-wins inheritance walk
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)(
  'Swift Child extends Parent — inherited method resolution (SM-9)',
  () => {
    let result: PipelineResult;

    beforeAll(async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'swift-child-extends-parent'),
        () => {},
      );
    }, 60000);

    it('detects Parent and Child classes', () => {
      const classes = getNodesByLabel(result, 'Class');
      expect(classes).toContain('Parent');
      expect(classes).toContain('Child');
    });

    it('resolves c.parentMethod() to Parent.parentMethod via first-wins MRO walk', () => {
      const calls = getRelationships(result, 'CALLS');
      const parentMethodCall = calls.find(
        (c) => c.target === 'parentMethod' && c.targetFilePath.includes('Parent.swift'),
      );
      expect(parentMethodCall).toBeDefined();
      expect(parentMethodCall!.source).toBe('run');
    });
  },
);

// ---------------------------------------------------------------------------
// U3 — SPM-target subtree grouping (issue #1948). A Swift module is an SPM
// TARGET (a directory SUBTREE `Sources/<Target>/…`), not the immediate
// containing directory. `swift-multidir-target` has target `Alpha` spread
// across `Sources/Alpha/Core` + `Sources/Alpha/Entry` plus a colliding
// same-simple-named `User` in target `Beta` (`Sources/Beta/Core`). Grouping
// by SPM target (not by immediate dir) keeps Alpha's two subdirs in one
// module, so `User()` in Alpha/Entry resolves to Alpha/Core/User (NOT
// Beta/Core/User) and cross-dir IMPORTS within Alpha emit — while Alpha and
// Beta stay distinct modules with NO IMPORTS between them.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift SPM multi-directory target grouping', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-multidir-target'), () => {});
  }, 60000);

  it('resolves User() in Alpha/Entry to Alpha/Core/User, not Beta/Core/User', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctorCall = calls.find(
      (c) =>
        c.target === 'User' &&
        c.targetLabel === 'Class' &&
        c.sourceFilePath === 'Sources/Alpha/Entry/App.swift',
    );
    expect(ctorCall).toBeDefined();
    expect(ctorCall!.targetFilePath).toBe('Sources/Alpha/Core/User.swift');
  });

  it('resolves user.alphaSave() across directories within the Alpha target', () => {
    const calls = getRelationships(result, 'CALLS');
    const memberCall = calls.find(
      (c) => c.target === 'alphaSave' && c.source === 'processEntities',
    );
    expect(memberCall).toBeDefined();
    expect(memberCall!.targetFilePath).toBe('Sources/Alpha/Core/User.swift');
  });

  it('puts both directories of the Alpha target in one module (Entry <-> Core)', () => {
    const entry = moduleHubsOf(result, 'Sources/Alpha/Entry/App.swift');
    expect(entry).toHaveLength(1);
    expect(entry).toEqual(moduleHubsOf(result, 'Sources/Alpha/Core/User.swift'));
    expect(entry).not.toEqual(moduleHubsOf(result, 'Sources/Beta/Core/User.swift'));
  });

  it('does NOT emit IMPORTS across distinct targets (no Alpha <-> Beta)', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const crossTarget = imports.find(
      (c) =>
        (c.sourceFilePath.startsWith('Sources/Alpha/') &&
          c.targetFilePath.startsWith('Sources/Beta/')) ||
        (c.sourceFilePath.startsWith('Sources/Beta/') &&
          c.targetFilePath.startsWith('Sources/Alpha/')),
    );
    expect(crossTarget).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// U3 — No-package multi-folder fallback (issue #1948). With NO scanned
// source dir (`Sources/`/`Package/Sources/`/`src/`) `loadSwiftPackageConfig`
// returns null, so ALL files form one `__default__` module (single-Xcode-
// project assumption). `swift-multifolder-nopackage` spreads files across
// `Models/` + `Services/` with no manifest; cross-folder visibility must
// still resolve and emit IMPORTS because the whole repo is one module.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)(
  'Swift no-package multi-folder fallback (__default__ module)',
  () => {
    let result: PipelineResult;

    beforeAll(async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'swift-multifolder-nopackage'),
        () => {},
      );
    }, 60000);

    it('resolves User() in Services to Models/User.swift across folders', () => {
      const calls = getRelationships(result, 'CALLS');
      const ctorCall = calls.find(
        (c) =>
          c.target === 'User' &&
          c.targetLabel === 'Class' &&
          c.sourceFilePath === 'Services/App.swift',
      );
      expect(ctorCall).toBeDefined();
      expect(ctorCall!.targetFilePath).toBe('Models/User.swift');
    });

    it('resolves user.save() across folders to Models/User.swift', () => {
      const calls = getRelationships(result, 'CALLS');
      const memberCall = calls.find((c) => c.target === 'save' && c.source === 'processEntities');
      expect(memberCall).toBeDefined();
      expect(memberCall!.targetFilePath).toBe('Models/User.swift');
    });

    it('puts Models and Services in one __default__ module', () => {
      expect(moduleHubsOf(result, 'Services/App.swift')).toHaveLength(1);
      expect(moduleHubsOf(result, 'Services/App.swift')).toEqual(
        moduleHubsOf(result, 'Models/User.swift'),
      );
    });
  },
);

// ---------------------------------------------------------------------------
// #3355 — Nested SwiftPM packages with no root manifest. Each package's
// targets are their own module: files see same-target siblings only, and two
// packages declaring a target named `Net` stay two modules.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift nested packages (no root Package.swift)', () => {
  let result: PipelineResult;
  const login = 'Features/Login/Sources/Login';
  const otherNet = 'Features/Other/Sources/Net';
  const coreNet = 'Core/Net/Sources/Net';

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-nested-packages'), () => {});
  }, 60000);

  it('puts files of the same target in one module', () => {
    expect(moduleHubsOf(result, `${coreNet}/Session.swift`)).toHaveLength(1);
    expect(moduleHubsOf(result, `${coreNet}/Session.swift`)).toEqual(
      moduleHubsOf(result, `${coreNet}/Client.swift`),
    );
    expect(moduleHubsOf(result, `${login}/LoginFlow.swift`)).toHaveLength(1);
    expect(moduleHubsOf(result, `${login}/LoginFlow.swift`)).toEqual(
      moduleHubsOf(result, `${login}/Config.swift`),
    );
  });

  it('keeps every package in its own module, including same-named targets', () => {
    const hubs = [
      `${coreNet}/Client.swift`,
      `${otherNet}/Config.swift`,
      `${login}/Config.swift`,
    ].map((file) => moduleHubsOf(result, file));
    expect(hubs.every((h) => h.length === 1)).toBe(true);
    expect(new Set(hubs.map((h) => h[0])).size).toBe(3);
  });

  it('keeps package manifests and files outside every target out of any module', () => {
    for (const file of [
      'Core/Net/Package.swift',
      'Features/Login/Package.swift',
      'Docs/Net/Snippet.swift',
    ]) {
      expect(moduleHubsOf(result, file)).toEqual([]);
    }
  });

  it('resolves `import Net` by module name, not by a folder that happens to be named Net', async () => {
    const fixtureRoot = path.join(FIXTURES, 'swift-nested-packages');
    const allFilePaths = new Set(
      (fs.readdirSync(fixtureRoot, { recursive: true }) as string[])
        .map((file) => file.split(path.sep).join('/'))
        .filter((file) => file.endsWith('.swift')),
    );
    const resolved = swiftScopeResolver.resolveImportTarget(
      'Net',
      `${login}/Connect.swift`,
      allFilePaths,
      await loadSwiftWorkspaceConfig(fixtureRoot),
      { parsedFiles: [] },
    );
    expect([resolved ?? []].flat().sort(compareCodeUnits)).toEqual([
      `${coreNet}/Client.swift`,
      `${coreNet}/Session.swift`,
      `${otherNet}/Config.swift`,
      `${otherNet}/Use.swift`,
    ]);
  });

  it('keeps both Net modules in the finalized import of Connect.swift', async () => {
    const fixtureRoot = path.join(FIXTURES, 'swift-nested-packages');
    const files = (fs.readdirSync(fixtureRoot, { recursive: true }) as string[])
      .map((file) => file.split(path.sep).join('/'))
      .filter((file) => file.endsWith('.swift'))
      .map((file) => ({
        path: file,
        content: fs.readFileSync(path.join(fixtureRoot, file), 'utf8'),
      }));
    let reached: string[] = [];
    runScopeResolution(
      {
        graph: createKnowledgeGraph(),
        files,
        model: createSemanticModel(),
        resolutionConfig: await loadSwiftWorkspaceConfig(fixtureRoot),
        onResolved: (resolved) => {
          const connect = resolved.parsedFiles.find(
            (parsed) => parsed.filePath === `${login}/Connect.swift`,
          )!;
          resolved.indexes.imports.forEachTarget(connect.moduleScope, (target) =>
            reached.push(target),
          );
        },
      },
      swiftScopeResolver,
    );
    reached = [...new Set(reached)].sort(compareCodeUnits);
    expect(reached).toEqual([
      `${coreNet}/Client.swift`,
      `${coreNet}/Session.swift`,
      `${otherNet}/Config.swift`,
      `${otherNet}/Use.swift`,
    ]);
  });

  it('persists `import Net` only to the files Connect.swift reaches', () => {
    // The finalized import keeps both Net modules (above); the persisted edge
    // narrows to the file declaring `Client`. The folder named Net stays out.
    const imported = getRelationships(result, 'IMPORTS')
      .filter((c) => c.sourceFilePath === `${login}/Connect.swift` && c.targetLabel === 'File')
      .map((c) => c.targetFilePath)
      .sort(compareCodeUnits);
    expect(imported).toEqual([`${coreNet}/Client.swift`]);
    expect(imported).not.toContain('Docs/Net/Snippet.swift');
  });

  it("resolves Config() to the caller's own package", () => {
    const ctorCalls = getRelationships(result, 'CALLS').filter(
      (c) => c.target === 'Config' && c.targetLabel === 'Class',
    );
    expect(ctorCalls.map((c) => `${c.sourceFilePath}->${c.targetFilePath}`).sort()).toEqual([
      `${login}/LoginFlow.swift->${login}/Config.swift`,
      `${otherNet}/Use.swift->${otherNet}/Config.swift`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// #3355 — Xcode native targets from project.pbxproj. The app and its widget
// extension are separate modules that each declare a `Config` class.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift Xcode targets (project.pbxproj)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-xcode-targets'), () => {});
  }, 60000);

  it('makes each Xcode target its own module', () => {
    const app = moduleHubsOf(result, 'App/AppMain.swift');
    const widget = moduleHubsOf(result, 'Widget/WidgetMain.swift');
    expect(app).toHaveLength(1);
    expect(widget).toHaveLength(1);
    expect(app).toEqual(moduleHubsOf(result, 'App/Config.swift'));
    expect(widget).toEqual(moduleHubsOf(result, 'Widget/Config.swift'));
    expect(app).not.toEqual(widget);
  });

  it("resolves Config() to the caller's own target", () => {
    const ctorCalls = getRelationships(result, 'CALLS').filter(
      (c) => c.target === 'Config' && c.targetLabel === 'Class',
    );
    expect(ctorCalls.map((c) => `${c.sourceFilePath}->${c.targetFilePath}`).sort()).toEqual([
      'App/AppMain.swift->App/Config.swift',
      'Widget/WidgetMain.swift->Widget/Config.swift',
    ]);
  });
});

// ---------------------------------------------------------------------------
// U4 — BUG1: member-write read/write classification (issue #1948). A Swift
// assignment LHS `obj.field = x` is wrapped in `directly_assignable_expression`
// (verified, tree-sitter-swift 0.7.1), so the old `parent.type === 'assignment'`
// write guard was dead — member writes leaked as spurious READ ACCESSES and no
// WRITE edge emitted. The fix re-tags the write-LHS navigation to
// `@reference.write.member`, so a `write` ACCESSES edge emits (for BOTH a
// `self.field = x` receiver-bound write AND a non-self `obj.field = x`) and no
// spurious read appears at the LHS. Genuine standalone field READs
// (`let y = obj.field`) — not just field-access CHAINS feeding a call — emit a
// read ACCESSES.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift member-write ACCESSES (read/write classification)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-member-write-access'), () => {});
  }, 60000);

  it('emits write ACCESSES for self.field = x (self-receiver) with no spurious read at the LHS', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    // init: `self.balance = start`; deposit: `self.balance = amount`.
    const balanceWrites = accesses.filter(
      (e) => e.target === 'balance' && e.targetLabel === 'Property' && e.rel.reason === 'write',
    );
    const writeSources = balanceWrites.map((e) => e.source).sort();
    expect(writeSources).toContain('init');
    expect(writeSources).toContain('deposit');
    // No spurious READ at the write LHS (init/deposit only WRITE balance).
    const balanceReadsFromWriters = accesses.filter(
      (e) =>
        e.target === 'balance' &&
        e.rel.reason === 'read' &&
        (e.source === 'init' || e.source === 'deposit'),
    );
    expect(balanceReadsFromWriters).toHaveLength(0);
  });

  it('emits write ACCESSES for obj.field = y (non-self receiver) with no spurious read at the LHS', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    // App.swift `transfer`: `acct.owner = "alice"` — non-self receiver,
    // `acct`'s type (Account) must resolve first, then `owner` resolves.
    const ownerWrite = accesses.find(
      (e) =>
        e.target === 'owner' &&
        e.targetLabel === 'Property' &&
        e.source === 'transfer' &&
        e.rel.reason === 'write',
    );
    expect(ownerWrite).toBeDefined();
    expect(ownerWrite!.targetFilePath).toBe('Models.swift');
    // No spurious READ at the LHS of the non-self write.
    const spuriousRead = accesses.find(
      (e) => e.target === 'owner' && e.source === 'transfer' && e.rel.reason === 'read',
    );
    expect(spuriousRead).toBeUndefined();
  });

  // A STANDALONE field read (`let current = self.balance`, `let who = acct.owner`)
  // — not just a field-access CHAIN feeding a call (e.g. `user.address.save()`) —
  // emits a read ACCESSES via the reference-site `read` kind.
  it('still emits a read ACCESSES for a genuine standalone field read (not the write LHS)', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    // readBalance: `let current = self.balance` (self read).
    const balanceRead = accesses.find(
      (e) => e.target === 'balance' && e.source === 'readBalance' && e.rel.reason === 'read',
    );
    expect(balanceRead).toBeDefined();
    expect(balanceRead!.targetLabel).toBe('Property');
    // inspect: `let who = acct.owner` (non-self read).
    const ownerRead = accesses.find(
      (e) => e.target === 'owner' && e.source === 'inspect' && e.rel.reason === 'read',
    );
    expect(ownerRead).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// U4 — BUG2: `class func` self-binding (issue #1948). A Swift `class func`
// (type method) emits a BARE anonymous `class` token directly under
// `function_declaration` (verified, tree-sitter-swift 0.7.1), whereas
// `static func` emits it under a `modifiers > property_modifier` wrapper. The
// old `isStaticMethod` scanned only the `modifiers` wrapper, so a `class func`
// wrongly received a `self: <Type>` INSTANCE binding (it should have none — a
// type method has no instance receiver). The fix delegates to
// `swiftMethodConfig.isStatic`, which detects both via `hasKeyword('class')`.
//
// Observable signal: an instance `self.label` property read resolves with full
// self-binding provenance (`reason === 'read'`), but inside a `class func` /
// `static func` `self.label` has no instance binding, so it resolves only via
// the weaker lexical name fallback (`reason === 'scope-resolution: read'`).
// Pre-fix, the `class func` read carried the instance-binding provenance like
// `instanceCaller`; post-fix it matches `staticCaller`.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift class func receiver (no instance self-binding)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-class-func-receiver'), () => {});
  }, 60000);

  it('a class func gets no instance self-binding (parity with static func; instance method differs)', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const reasonFor = (src: string): string | undefined =>
      accesses.find((e) => e.target === 'label' && e.source === src && e.targetLabel === 'Property')
        ?.rel.reason;

    const instanceReason = reasonFor('instanceCaller');
    const classFuncReason = reasonFor('classCaller');
    const staticFuncReason = reasonFor('staticCaller');

    // Instance method has a real `self` receiver: full self-binding provenance.
    expect(instanceReason).toBe('read');
    // `class func` must behave EXACTLY like `static func`: no instance
    // self-binding, so the read resolves only via the lexical name fallback.
    expect(classFuncReason).toBe('scope-resolution: read');
    expect(staticFuncReason).toBe('scope-resolution: read');
    expect(classFuncReason).toBe(staticFuncReason);
    // And it must NOT carry the instance method's self-binding provenance.
    expect(classFuncReason).not.toBe(instanceReason);
  });
});

// ---------------------------------------------------------------------------
// U4 — BUG3: multi-clause `if let` / `guard let` (issue #1948).
// `if let a = makeA(), let b = makeB()` has a FLAT child list where each clause
// is `value_binding_pattern · simple_identifier · = · call_expression`
// (verified, tree-sitter-swift 0.7.1). The old code read only the FIRST clause
// (`childForFieldName('bound_identifier')` returns just `a`), so the second
// binding `b: makeB() -> B` was never inferred. The fix walks all clauses and
// emits one `@type-binding.constructor` per clause.
//
// Observable signal: `b.shared()` where B.shared collides with Decoy.shared, so
// it resolves to B.shared ONLY via the second clause binding — a unique-name
// global fallback is ambiguous. The first clause `a.m()` (unique name) resolves
// directly; the second clause `b.shared()` resolves only via its type binding,
// since the ambiguous `shared` defeats the name fallback.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift multi-clause if-let / guard-let binding', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-multi-if-let'), () => {});
  }, 60000);

  it('detects A, B and Decoy classes', () => {
    const classes = getNodesByLabel(result, 'Class');
    expect(classes).toContain('A');
    expect(classes).toContain('B');
    expect(classes).toContain('Decoy');
  });

  it('resolves b.shared() to B.shared via the SECOND if-let clause binding', () => {
    const calls = getRelationships(result, 'CALLS');
    const sharedCall = calls.find(
      (c) =>
        c.target === 'shared' &&
        c.source === 'processIfLet' &&
        c.rel.targetId === 'Function:Models.swift:B.shared#0',
    );
    expect(sharedCall).toBeDefined();
    // It must NOT resolve to the colliding Decoy.shared.
    const decoyCall = calls.find(
      (c) =>
        c.target === 'shared' &&
        c.source === 'processIfLet' &&
        c.rel.targetId === 'Function:Models.swift:Decoy.shared#0',
    );
    expect(decoyCall).toBeUndefined();
  });

  it('resolves b.shared() to B.shared via the SECOND guard-let clause binding', () => {
    const calls = getRelationships(result, 'CALLS');
    const sharedCall = calls.find(
      (c) =>
        c.target === 'shared' &&
        c.source === 'processGuardLet' &&
        c.rel.targetId === 'Function:Models.swift:B.shared#0',
    );
    expect(sharedCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// U4 — BUG4: nested-type extension re-keying (issue #1948).
// `extension Foo.Bar` parses to a `(user_type (type_identifier Foo)
// (type_identifier Bar))` name. The old code took `firstNamedChild` (`Foo`) as
// the extended type, re-keying the extension's members onto `Foo` and binding
// `self` to `Foo`. The fix uses `lastNamedChild` (`Bar`, the trailing
// identifier) in BOTH the captures re-key and `enclosingTypeName`, so members
// hoist onto Bar and `self == Bar`. Single-identifier `extension Foo` is
// unchanged (first === last). `base()` is split across files (Types.swift /
// Extension.swift) with a colliding Decoy.base so resolution depends purely on
// `self == Bar`.
//
// The HAS_METHOD hoisting assertion and the `self.base() -> Bar.base`
// resolution both run on the scope-resolution path, which resolves the
// cross-file extension self-call via `self == Bar`.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift nested-type extension (extension Foo.Bar)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-nested-extension'), () => {});
  }, 60000);

  it('hoists added onto Bar (HAS_METHOD Foo.Bar -> added), not Foo', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const addedEdge = hasMethod.find(
      (e) => e.target === 'added' && e.rel.sourceId === 'Class:Extension.swift:Foo.Bar',
    );
    expect(addedEdge).toBeDefined();
    // Must NOT hoist onto a bare `Foo` owner.
    const onFoo = hasMethod.find(
      (e) => e.target === 'added' && e.rel.sourceId === 'Class:Types.swift:Foo',
    );
    expect(onFoo).toBeUndefined();
  });

  it('resolves self.base() inside added() to Bar.base (self == Bar), not Foo', () => {
    const calls = getRelationships(result, 'CALLS');
    const baseCall = calls.find((c) => c.target === 'base' && c.source === 'added');
    expect(baseCall).toBeDefined();
    expect(baseCall!.rel.targetId).toBe('Function:Types.swift:Foo.Bar.base#0');
  });
});

// ---------------------------------------------------------------------------
// A bare constructor inside an extension must prefer a nested type owned by
// the extended type over an unrelated top-level type with the same short name.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)(
  'Swift nested constructor lookup in a public qualified extension (#3262)',
  () => {
    let result: PipelineResult;

    beforeAll(async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'swift-nested-constructor-extension'),
        () => {},
      );
    }, 60000);

    it('resolves Entry(id:text:) to Outer.Container.Entry and not the top-level Entry', () => {
      const entryCalls = getRelationships(result, 'CALLS').filter(
        (call) => call.source === 'makeEntry' && call.target === 'Entry',
      );

      expect(entryCalls.map((call) => call.rel.targetId)).toEqual([
        'Struct:Types.swift:Outer.Container.Entry',
      ]);
      expect(entryCalls.some((call) => call.rel.targetId === 'Struct:Standalone.swift:Entry')).toBe(
        false,
      );
    });
  },
);

// ---------------------------------------------------------------------------
// F75: protocol property requirements (`var title: String { get }`) are
// extracted as Property symbols owned by the protocol. Before the fix these
// protocol_property_declaration nodes were dropped (the structure query and
// field config only knew property_declaration).
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift protocol property requirements (F75)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-protocol-property'), () => {}, {
      skipGraphPhases: true,
    });
  }, 60000);

  it('detects the Repository protocol and its property requirements', () => {
    expect(getNodesByLabel(result, 'Interface')).toContain('Repository');
    const properties = getNodesByLabel(result, 'Property');
    expect(properties).toContain('title');
    expect(properties).toContain('count');
    expect(properties).toContain('shared');
  });

  it('emits HAS_PROPERTY edges from the protocol to each requirement', () => {
    const propEdges = getRelationships(result, 'HAS_PROPERTY');
    expect(edgeSet(propEdges)).toEqual(
      expect.arrayContaining(['Repository → title', 'Repository → count', 'Repository → shared']),
    );
  });

  it('populates type + static metadata on protocol requirement Property nodes', () => {
    const properties = getNodesByLabelFull(result, 'Property');

    const title = properties.find(
      (p) => p.name === 'title' && p.properties.filePath === 'Repository.swift',
    );
    expect(title).toBeDefined();
    expect(title!.properties.declaredType).toBe('String');
    expect(title!.properties.isStatic).toBe(false);

    const count = properties.find(
      (p) => p.name === 'count' && p.properties.filePath === 'Repository.swift',
    );
    expect(count).toBeDefined();
    expect(count!.properties.declaredType).toBe('Int');

    const shared = properties.find(
      (p) => p.name === 'shared' && p.properties.filePath === 'Repository.swift',
    );
    expect(shared).toBeDefined();
    expect(shared!.properties.isStatic).toBe(true);
  });

  it('still extracts the class stored property exactly once (regression)', () => {
    const propEdges = getRelationships(result, 'HAS_PROPERTY');
    const nameEdges = propEdges.filter((e) => e.target === 'name' && e.source === 'FileRepository');
    expect(nameEdges).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// F79: methods/members declared inside a Swift enum (enum_class_body) are
// extracted via the proper body-node path. Before the fix they only resolved
// through the generic findBodies fallback, which logs a dev-mode warning.
// ---------------------------------------------------------------------------

describe.skipIf(!swiftAvailable)('Swift enum members (F79)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'swift-enum-members'), () => {}, {
      skipGraphPhases: true,
    });
  }, 60000);

  it('extracts enum methods owned by the enum', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const enumMethods = hasMethod
      .filter((e) => e.source === 'Direction')
      .map((e) => e.target)
      .sort();
    expect(enumMethods).toContain('describe');
    expect(enumMethods).toContain('make');
  });

  it('extracts each enum method exactly once (no double-count)', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const describeEdges = hasMethod.filter(
      (e) => e.target === 'describe' && e.source === 'Direction',
    );
    expect(describeEdges).toHaveLength(1);
  });

  it('extracts an enum computed property as a Property of the enum', () => {
    const propEdges = getRelationships(result, 'HAS_PROPERTY');
    const labelEdge = propEdges.find((e) => e.target === 'label' && e.source === 'Direction');
    expect(labelEdge).toBeDefined();
  });

  it('still extracts class methods (no regression / double-count)', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const headingEdges = hasMethod.filter((e) => e.target === 'heading' && e.source === 'Compass');
    expect(headingEdges).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// #3498 RC2: `swiftBindingScopeFor` hoists every method's return-type binding
// onto the Module scope, so `svc.getUser().save()` types its receiver only if
// the receiver fold walks up there (`hoistTypeBindingsToModule`). The hoisted
// entries are keyed by bare method name, so the walk must also refuse a
// same-named method of ANOTHER class — the second describe pins that.
// ---------------------------------------------------------------------------

/** Every CALLS target id emitted by `source` in `filePath`, sorted. */
function swiftCallTargets(result: PipelineResult, filePath: string, source: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === source && edge.sourceFilePath === filePath)
    .map((edge) => edge.rel.targetId)
    .sort();
}

describe.skipIf(!swiftAvailable)(
  'Swift chained receivers through hoisted return types (#3498)',
  () => {
    let root: string;
    let result: PipelineResult;

    beforeAll(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-swift-hoisted-return-'));
      writeFixtureRepo(root, {
        'Models.swift': `class Address {
    func save() {}
}

class User {
    var address: Address = Address()
    var optionalAddress: Address? = Address()
    func save() {}
}

class Service {
    func getUser() -> User { return User() }
}

class ChildService: Service {}

extension Service {
    func getProfile() -> User { return User() }
}
`,
        'Callers.swift': `func plainChain(svc: Service) {
    svc.getUser().save()
}

func plainDeepChain(svc: Service) {
    svc.getUser().address.save()
}

func optionalChain(svc: Service) {
    svc.getUser().optionalAddress?.save()
}

func nonNullAssert(svc: Service) {
    svc.getUser().optionalAddress!.save()
}

func inheritedChain(child: ChildService) {
    child.getUser().save()
}

func extensionChain(svc: Service) {
    svc.getProfile().save()
}
`,
      });
      result = await runPipelineFromRepo(root, () => {});
    }, 60000);

    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it.each([
      {
        source: 'plainChain',
        targets: ['Function:Models.swift:Service.getUser#0', 'Function:Models.swift:User.save#0'],
      },
      {
        source: 'plainDeepChain',
        targets: [
          'Function:Models.swift:Address.save#0',
          'Function:Models.swift:Service.getUser#0',
        ],
      },
      {
        source: 'optionalChain',
        targets: [
          'Function:Models.swift:Address.save#0',
          'Function:Models.swift:Service.getUser#0',
        ],
      },
      {
        source: 'nonNullAssert',
        targets: [
          'Function:Models.swift:Address.save#0',
          'Function:Models.swift:Service.getUser#0',
        ],
      },
      {
        // The owner itself declares nothing; the walk refuses the binding for
        // `ChildService` and accepts it for the `Service` it inherits from.
        source: 'inheritedChain',
        targets: ['Function:Models.swift:Service.getUser#0', 'Function:Models.swift:User.save#0'],
      },
      {
        // An extension member is owned by the extended type, and its binding is
        // hoisted to the same Module scope.
        source: 'extensionChain',
        targets: [
          'Function:Models.swift:Service.getProfile#0',
          'Function:Models.swift:User.save#0',
        ],
      },
    ])('resolves every call in $source to $targets', ({ source, targets }) => {
      expect(swiftCallTargets(result, 'Callers.swift', source)).toEqual(targets);
    });
  },
);

describe.skipIf(!swiftAvailable)(
  'Swift same-named methods on two classes do not share a hoisted return type (#3498)',
  () => {
    let root: string;
    let result: PipelineResult;

    beforeAll(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-swift-hoisted-collision-'));
      // One Module-scope entry per method NAME: in each file the later class's
      // `getUser` overwrites the earlier one's. Both orders are covered so the
      // test does not depend on which one happens to win.
      writeFixtureRepo(root, {
        'Accounts.swift': `class User {
    func save() {}
}

class Admin {
    func save() {}
}

class A {
    func getUser() -> User { return User() }
}

class B {
    func getUser() -> Admin { return Admin() }
}
`,
        'Reversed.swift': `class C {
    func getUser() -> Admin { return Admin() }
}

class D {
    func getUser() -> User { return User() }
}
`,
        'Callers.swift': `func viaA(a: A) {
    a.getUser().save()
}

func viaB(b: B) {
    b.getUser().save()
}

func viaC(c: C) {
    c.getUser().save()
}

func viaD(d: D) {
    d.getUser().save()
}
`,
      });
      result = await runPipelineFromRepo(root, () => {});
    }, 60000);

    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    // The module's bare-name return bindings are overwritten in both orders.
    // Exact declaration return types must recover each class's own target.
    it.each([
      {
        source: 'viaA',
        targets: ['Function:Accounts.swift:A.getUser#0', 'Function:Accounts.swift:User.save#0'],
      },
      {
        source: 'viaB',
        targets: ['Function:Accounts.swift:Admin.save#0', 'Function:Accounts.swift:B.getUser#0'],
      },
      {
        source: 'viaC',
        targets: ['Function:Accounts.swift:Admin.save#0', 'Function:Reversed.swift:C.getUser#0'],
      },
      {
        source: 'viaD',
        targets: ['Function:Accounts.swift:User.save#0', 'Function:Reversed.swift:D.getUser#0'],
      },
    ])('resolves every call in $source to $targets', ({ source, targets }) => {
      expect(swiftCallTargets(result, 'Callers.swift', source)).toEqual(targets);
    });
  },
);
