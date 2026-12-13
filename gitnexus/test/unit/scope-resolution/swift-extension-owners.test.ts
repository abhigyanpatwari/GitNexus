/**
 * `populateWorkspaceOwners` for Swift must stamp extension members onto a
 * unique owner in the same SPM target, skip nested locals, and fail closed
 * when `Bar` and `Foo.Bar` both exist.
 */
import { describe, it, expect } from 'vitest';
import { finalizeScopeModel } from '../../../src/core/ingestion/finalize-orchestrator.js';
import { createSemanticModel } from '../../../src/core/ingestion/model/semantic-model.js';
import { collectSwiftCaptureSideChannel } from '../../../src/core/ingestion/languages/swift/name-facts.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { swiftScopeResolver } from '../../../src/core/ingestion/languages/swift/scope-resolver.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

function parseSwift(source: string, filePath: string) {
  const parsed = extractParsedFile(swiftScopeResolver.languageProvider, source, filePath, () => {});
  if (parsed === undefined) throw new Error('scope extraction failed');
  swiftScopeResolver.populateOwners(parsed);
  return parsed;
}

function stamp(
  files: Parameters<NonNullable<typeof swiftScopeResolver.populateWorkspaceOwners>>[0],
  resolutionConfig?: unknown,
) {
  swiftScopeResolver.populateWorkspaceOwners?.(files, {
    fileContents: new Map(),
    resolutionConfig,
  });
}

describe.skipIf(!swiftAvailable)('populateSwiftExtensionOwners', () => {
  it('stamps protocol-extension methods onto the unique protocol', () => {
    const parsed = parseSwift(
      `
protocol ScenarioSupport {}
struct Store {}
extension ScenarioSupport {
    func makeStore() -> Store { Store() }
}
`,
      'Support.swift',
    );
    const protocol = parsed.localDefs.find((d) => d.qualifiedName === 'ScenarioSupport');
    const method = parsed.localDefs.find(
      (d) => d.qualifiedName?.split('.').at(-1) === 'makeStore' && d.type === 'Method',
    );
    expect(protocol).toBeDefined();
    expect(method?.ownerId).toBeUndefined();
    stamp([parsed]);
    expect(method?.ownerId).toBe(protocol?.nodeId);
  });

  it('stamps an extension subscript onto the extended type, but no other def on the extension scope', () => {
    // #4461: a subscript is not a function scope; its def sits on the
    // extension's Class scope. It must reach the type so an index on the type
    // sees every subscript overload, not only those in the type body.
    const parsed = parseSwift(
      `
class Mixed {
    subscript(s: String) -> Cell { Cell() }
}
extension Mixed {
    subscript(i: Int) -> Address { Address() }
    var computed: Int { 0 }
    struct Inner {}
}
`,
      'Mixed.swift',
    );
    const owner = parsed.localDefs.find((d) => d.qualifiedName === 'Mixed' && d.type === 'Class');
    // The other defs on the extension's Class scope keep whatever owner they had.
    const others = parsed.localDefs.filter(
      (d) => d.qualifiedName !== 'Mixed' && d.qualifiedName !== 'Mixed.subscript',
    );
    expect(others.map((d) => d.qualifiedName)).toEqual(['computed', 'Inner']);
    const ownersBefore = others.map((d) => d.ownerId);
    stamp([parsed]);
    const subscripts = parsed.localDefs.filter((d) => d.qualifiedName === 'Mixed.subscript');
    expect(subscripts).toHaveLength(2);
    expect(subscripts.map((d) => d.ownerId)).toEqual([owner?.nodeId, owner?.nodeId]);
    expect(others.map((d) => d.ownerId)).toEqual(ownersBefore);
  });

  it('leaves an extension subscript ownerless when the extended type is not declared', () => {
    const parsed = parseSwift(
      'extension Array {\n    subscript(i: Int) -> Int { 0 }\n}\n',
      'Ext.swift',
    );
    stamp([parsed]);
    const subscript = parsed.localDefs.find((d) => d.qualifiedName === 'Array.subscript');
    expect(subscript).toBeDefined();
    expect(subscript?.ownerId).toBeUndefined();
  });

  describe('extension subscript in another target', () => {
    // #4461: the owner is the unique type of that name the extension's file can
    // see through its own module and its imports, never a workspace-wide name.
    const targets = {
      targets: new Map([
        ['Coll', 'Sources/Coll'],
        ['Coll2', 'Sources/Coll2'],
        ['Facade', 'Sources/Facade'],
        ['App', 'Sources/App'],
      ]),
    };
    const declareArray = (target: string) =>
      parseSwift('public class Array<T> {}\n', `Sources/${target}/Array.swift`);
    const extendArray = (imports: string) =>
      parseSwift(
        `${imports}\nextension Array {\n    subscript(_ i: Int) -> Int { 0 }\n}\n`,
        'Sources/App/Ext.swift',
      );
    const ownerOf = (files: ReturnType<typeof parseSwift>[]) => {
      stamp(files, targets);
      const subscript = files
        .flatMap((parsed) => parsed.localDefs)
        .find((d) => d.qualifiedName === 'Array.subscript');
      expect(subscript).toBeDefined();
      return subscript?.ownerId;
    };
    const arrayIn = (parsed: ReturnType<typeof parseSwift>) =>
      parsed.localDefs.find((d) => d.qualifiedName === 'Array')?.nodeId;

    it('stamps the imported type, not a namesake in a module the file does not import', () => {
      const coll = declareArray('Coll');
      expect(ownerOf([coll, declareArray('Coll2'), extendArray('import Coll')])).toBe(
        arrayIn(coll),
      );
    });

    it('declines when two imported modules declare the type', () => {
      const files = [
        declareArray('Coll'),
        declareArray('Coll2'),
        extendArray('import Coll\nimport Coll2'),
      ];
      expect(ownerOf(files)).toBeUndefined();
    });

    it('leaves the subscript ownerless when the file imports no module that declares the type', () => {
      expect(ownerOf([declareArray('Coll'), extendArray('import Foundation')])).toBeUndefined();
    });

    const withSource = (text: string, filePath: string) => ({
      parsed: parseSwift(text, filePath),
      entry: [filePath, text] as [string, string],
    });
    const stampWithSource = (files: ReturnType<typeof withSource>[]) => {
      swiftScopeResolver.populateWorkspaceOwners?.(
        files.map((f) => f.parsed),
        { fileContents: new Map(files.map((f) => f.entry)), resolutionConfig: targets },
      );
      return files
        .flatMap((f) => f.parsed.localDefs)
        .find((d) => d.qualifiedName === 'Array.subscript')?.ownerId;
    };
    const qualifiedExtension = (
      lib: string,
      coll = withSource('public class Array<T> {}\n', 'Sources/Coll/Array.swift'),
    ) => [
      coll,
      withSource(lib, 'Sources/Facade/Lib.swift'),
      withSource(
        'import Coll\nimport Facade\nextension Coll.Array {\n    subscript(_ i: Int) -> Int { 0 }\n}\n',
        'Sources/App/Ext.swift',
      ),
    ];

    it('reads `Coll.Array` as module Coll unless a top-level type named Coll shadows it', () => {
      const coll = withSource('public class Array<T> {}\n', 'Sources/Coll/Array.swift');
      const nestedColl = qualifiedExtension(
        'public struct X {}\nextension X { public struct Coll {} }\n',
        coll,
      );
      expect(stampWithSource(nestedColl)).toBe(
        coll.parsed.localDefs.find((d) => d.qualifiedName === 'Array')?.nodeId,
      );
      expect(stampWithSource(qualifiedExtension('public struct Coll {}\n'))).toBeUndefined();
    });

    it('sees a type its own module re-exports', () => {
      const coll = declareArray('Coll');
      const reexport = parseSwift('@_exported import Coll\n', 'Sources/App/Exports.swift');
      expect(ownerOf([coll, declareArray('Coll2'), reexport, extendArray('')])).toBe(arrayIn(coll));
    });

    it.each([
      ['import Coll\nimport Coll2', 'Coll.Array', true],
      ['import Coll2', 'Coll.Array', false],
      ['import Coll\nimport Coll2', 'Array', false],
    ])('selects the visible owner of a method in %s extension %s', (imports, owner, visible) => {
      const coll = withSource('public class Array<T> {}', 'Sources/Coll/Array.swift');
      const ext = withSource(
        `${imports}\nextension ${owner} { func added() {} }`,
        'Sources/App/Ext.swift',
      );
      stampWithSource([
        coll,
        withSource('public class Array<T> {}', 'Sources/Coll2/Array.swift'),
        ext,
      ]);
      const method = ext.parsed.localDefs.find((d) => d.qualifiedName?.endsWith('.added'));
      expect(method).toBeDefined();
      expect(arrayIn(coll.parsed)).toBeDefined();
      expect(method?.ownerId).toBe(visible ? arrayIn(coll.parsed) : undefined);
    });

    it('preserves the declaration scope of a re-exported Array when a binding is rehydrated', () => {
      const sources = new Map([
        ['Sources/Coll/Array.swift', 'public class Array<T> {}'],
        ['Sources/Coll2/Other.swift', 'public class Array<T> {}'],
        ['Sources/Facade/Exports.swift', '@_exported import Coll'],
        [
          'Sources/App/Independent.swift',
          'struct Scalar {}\nfunc independent(_ xs: Array<Scalar>) {}',
        ],
        ['Sources/App/Use.swift', 'import Facade\nstruct Item {}\nfunc use(_ xs: Array<Item>) {}'],
      ]);
      const files = Array.from(sources, ([path, source]) => ({
        ...parseSwift(source, path),
        captureSideChannel: collectSwiftCaptureSideChannel(path),
      }));
      const ctx = { fileContents: sources, resolutionConfig: targets };
      swiftScopeResolver.populateWorkspaceReferences?.(files, ctx);
      const indexes = finalizeScopeModel(files);
      swiftScopeResolver.populateNamespaceSiblings?.(files, indexes, ctx);
      const ref = files
        .at(-1)
        ?.scopes.flatMap((scope) => [...scope.typeBindings])
        .find(([name]) => name === 'xs')?.[1];
      if (!ref?.lookupPosition) throw new Error('parameter binding lost its source position');
      const position = { ...ref.lookupPosition };
      const lookup = (binding: typeof ref) =>
        swiftScopeResolver.qualifiedTypeLookupSpelling?.(binding, indexes);
      expect(lookup({ ...ref, lookupPosition: position })).toEqual({
        spelling: 'Array',
        scope: files[0].moduleScope,
      });
      expect(
        lookup({ ...ref, lookupPosition: { ...position, startCol: position.startCol + 1 } }),
      ).toBeUndefined();
      expect(lookup({ ...ref, declaredSpelling: '[Item]' })).toBeUndefined();
      const standard = files
        .find((file) => file.filePath.endsWith('/Independent.swift'))
        ?.scopes.flatMap((scope) => [...scope.typeBindings])
        .find(([name]) => name === 'xs')?.[1];
      if (!standard) throw new Error('missing independent parameter binding');
      expect(standard.declaredSpelling).toBe('Array<Scalar>');
      expect(lookup(standard)).toBe('Swift.Array');
    });

    it('counts a type in a module no import can name as visible', () => {
      // A one-file module may be a target discovery missed; counting it keeps
      // the owner from being decided without it.
      const config = { ...targets, moduleNamesComplete: true };
      const loose = parseSwift('public class Array<T> {}\n', 'Scripts/Array.swift');
      const files = [declareArray('Coll'), loose, extendArray('import Coll')];
      swiftScopeResolver.populateWorkspaceOwners?.(files, {
        fileContents: new Map(),
        resolutionConfig: config,
      });
      const subscript = files
        .flatMap((parsed) => parsed.localDefs)
        .find((d) => d.qualifiedName === 'Array.subscript');
      expect(subscript?.ownerId).toBeUndefined();
    });

    it('sees a type an imported module re-exports', () => {
      const coll = declareArray('Coll');
      const facade = parseSwift('@_exported import Coll\n', 'Sources/Facade/Facade.swift');
      const files = [coll, declareArray('Coll2'), facade, extendArray('import Facade')];
      expect(ownerOf(files)).toBe(arrayIn(coll));
    });
  });

  describe('extension subscript beside a nested type of the same name', () => {
    // #4461: members keep only the trailing owner (`Bar.subscript` for both
    // `extension Bar` and `extension Foo.Bar`); the written header decides.
    const source = (header: string) => `struct Bar {}
enum Foo { struct Bar {} }
${header} { subscript(_ i: Int) -> Int { 0 } }
`;
    const subscriptOwner = (header: string, withSource: boolean) => {
      const text = source(header);
      const parsed = parseSwift(text, 'Bar.swift');
      swiftScopeResolver.populateWorkspaceOwners?.([parsed], {
        fileContents: new Map(withSource ? [['Bar.swift', text]] : []),
      });
      const owner = parsed.localDefs.find((d) => d.qualifiedName === 'Bar.subscript')?.ownerId;
      return parsed.localDefs.find((d) => d.nodeId === owner)?.qualifiedName ?? 'none';
    };

    it('stamps `extension Bar` onto the top-level Bar', () => {
      expect(subscriptOwner('extension Bar', true)).toBe('Bar');
    });

    it('stamps `extension Foo.Bar` onto the nested Foo.Bar', () => {
      expect(subscriptOwner('extension Foo.Bar', true)).toBe('Foo.Bar');
    });

    it('uses the full owner of an extension with escaped segments', () => {
      expect(subscriptOwner('extension `Foo`.`Bar`', true)).toBe('Foo.Bar');
    });

    it('stamps `extension Foo.Inner.Deep` onto a type nested in an extension-nested type', () => {
      // `Deep` is declared under an extension, so its qualified name is
      // `Inner.Deep`, without the extended type's path.
      const text = `struct Foo {}
extension Foo { struct Inner { struct Deep {} } }
extension Foo.Inner.Deep { subscript(_ i: Int) -> Int { 0 } }
`;
      const parsed = parseSwift(text, 'Deep.swift');
      swiftScopeResolver.populateWorkspaceOwners?.([parsed], {
        fileContents: new Map([['Deep.swift', text]]),
      });
      const deep = parsed.localDefs.find((d) => d.type !== 'Method' && d.nodeId.endsWith(':Deep'));
      const subscript = parsed.localDefs.find((d) => d.qualifiedName === 'Deep.subscript');
      expect(deep?.qualifiedName).toBe('Inner.Deep');
      expect(subscript?.ownerId).toBe(deep?.nodeId);
    });

    it('declines without the source text, as before', () => {
      expect(subscriptOwner('extension Bar', false)).toBe('none');
      expect(subscriptOwner('extension Foo.Bar', false)).toBe('none');
    });
  });

  it('does not stamp a nested local onto the enclosing type', () => {
    const parsed = parseSwift(
      `
class Host {
    func helper(_ a: Int) -> Int { a }
    func run(_ x: Int) -> Int {
        func helper(_ v: Int, _ w: Int) -> Int { v + w }
        return helper(x, x)
    }
}
`,
      'Host.swift',
    );
    stamp([parsed]);
    const twoArg = parsed.localDefs.filter(
      (d) => d.type === 'Method' && d.qualifiedName?.endsWith('helper') && d.parameterCount === 2,
    );
    expect(twoArg).toHaveLength(1);
    expect(twoArg[0]?.ownerId).toBeUndefined();
  });

  it('stamps extension Foo.Bar members onto Foo.Bar when no top-level Bar exists', () => {
    const parsed = parseSwift(
      `
enum Foo {
    struct Bar {}
}
extension Foo.Bar {
    func added() {}
}
`,
      'Nested.swift',
    );
    stamp([parsed]);
    const added = parsed.localDefs.find((d) => d.qualifiedName?.split('.').at(-1) === 'added');
    const bar = parsed.localDefs.find(
      (d) => d.qualifiedName === 'Foo.Bar' || d.qualifiedName === 'Bar',
    );
    expect(added?.ownerId).toBeDefined();
    expect(added?.ownerId).toBe(bar?.nodeId);
  });

  it('fails closed when top-level Bar and nested Foo.Bar both exist', () => {
    const parsed = parseSwift(
      `
struct Bar {}
enum Foo {
    struct Bar {}
}
extension Foo.Bar {
    func added() {}
}
`,
      'Collide.swift',
    );
    stamp([parsed]);
    const added = parsed.localDefs.find((d) => d.qualifiedName?.split('.').at(-1) === 'added');
    expect(added).toBeDefined();
    expect(added?.ownerId).toBeUndefined();
  });

  it('stamps extension members when the extension also declares a nested type', () => {
    const parsed = parseSwift(
      `
struct Foo {}
extension Foo {
    struct Helper {}
    func added() {}
}
`,
      'NestedInExt.swift',
    );
    stamp([parsed]);
    const added = parsed.localDefs.find((d) => d.qualifiedName?.split('.').at(-1) === 'added');
    const foo = parsed.localDefs.find(
      (d) => d.qualifiedName === 'Foo' && (d.type === 'Struct' || d.type === 'Class'),
    );
    expect(added).toBeDefined();
    expect(foo).toBeDefined();
    expect(added?.ownerId).toBe(foo?.nodeId);
  });

  it('does not let one target’s Foo own another target’s extension', () => {
    const app = parseSwift(
      `
protocol Foo {}
extension Foo {
    func added() {}
}
`,
      'Sources/App/A.swift',
    );
    const lib = parseSwift(
      `
protocol Foo {}
`,
      'Sources/Lib/B.swift',
    );
    stamp([app, lib], {
      targets: new Map([
        ['App', 'Sources/App'],
        ['Lib', 'Sources/Lib'],
      ]),
    });
    const added = app.localDefs.find((d) => d.qualifiedName?.split('.').at(-1) === 'added');
    const appFoo = app.localDefs.find((d) => d.qualifiedName === 'Foo');
    expect(added).toBeDefined();
    expect(appFoo).toBeDefined();
    expect(added?.ownerId).toBe(appFoo?.nodeId);
    const libFoo = lib.localDefs.find((d) => d.qualifiedName === 'Foo');
    expect(added?.ownerId).not.toBe(libFoo?.nodeId);
  });

  it('stamps a one-line extension whose synthetic class shares the Class start line', () => {
    const parsed = parseSwift(
      `
struct Foo {}
extension Foo { func added() {} }
`,
      'OneLine.swift',
    );
    const added = parsed.localDefs.find((d) => d.qualifiedName?.split('.').at(-1) === 'added');
    const foo = parsed.localDefs.find(
      (d) => d.qualifiedName === 'Foo' && (d.type === 'Struct' || d.type === 'Class'),
    );
    expect(added).toBeDefined();
    expect(foo).toBeDefined();
    expect(added?.ownerId).toBeUndefined();
    stamp([parsed]);
    expect(added?.ownerId).toBe(foo?.nodeId);
  });

  it('stamps a cross-file extension onto the real type, not the synthetic class', () => {
    const typeFile = parseSwift('struct Foo {}', 'Foo.swift');
    const extFile = parseSwift('extension Foo { func added() {} }', 'Foo+Added.swift');
    const added = extFile.localDefs.find((d) => d.qualifiedName?.split('.').at(-1) === 'added');
    const foo = typeFile.localDefs.find(
      (d) => d.qualifiedName === 'Foo' && (d.type === 'Struct' || d.type === 'Class'),
    );
    expect(added).toBeDefined();
    expect(foo).toBeDefined();
    expect(added?.ownerId).toBeUndefined();
    stamp([typeFile, extFile]);
    expect(added?.ownerId).toBe(foo?.nodeId);
  });
});

describe.skipIf(!swiftAvailable)('Swift indexed member selection', () => {
  function selectedResults(source: string): (string | undefined)[] {
    const path = 'Table.swift';
    const file = parseSwift(source, path);
    const parsed = { ...file, captureSideChannel: collectSwiftCaptureSideChannel(path) };
    const indexes = finalizeScopeModel([parsed]);
    swiftScopeResolver.populateNamespaceSiblings?.([parsed], indexes, {
      fileContents: new Map([[path, source]]),
    });
    const model = createSemanticModel();
    for (const member of parsed.localDefs) {
      if (member.ownerId && member.qualifiedName?.endsWith('.subscript')) {
        model.methods.register(member.ownerId, 'subscript', member);
      }
    }
    const owner = parsed.localDefs.find((def) => def.qualifiedName === 'Table');
    if (!owner) throw new Error('missing Table declaration');
    return parsed.referenceSites
      .filter((site) => site.name === 'save')
      .map((site) => {
        const result = swiftScopeResolver.resolveReceiverMember?.(
          owner,
          'subscript',
          {
            ...site,
            name: 'subscript',
            callForm: 'index',
            arity: 1,
          },
          indexes,
          model,
        );
        return result?.kind === 'resolved' ? result.definition.returnType : result?.kind;
      });
  }

  it('checks decimal, binary, octal and hexadecimal literals against the unsigned range', () => {
    const actual = selectedResults(`struct Payload { func save() {} }
struct Table { subscript(_ value: UInt8) -> Payload { Payload() } }
func use(_ t: Table) {
    t[255].save()
    t[0b1111_1111].save()
    t[0o377].save()
    t[0xff].save()
    t[256].save()
}`);
    expect(actual).toEqual(['Payload', 'Payload', 'Payload', 'Payload', 'unknown']);
  });

  it('reads private access in the use scope when a fileprivate overload also fits', () => {
    const actual = selectedResults(`struct Hidden { func save() {} }
struct Visible { func save() {} }
struct Table {
    private subscript(_ value: Int) -> Hidden { Hidden() }
    fileprivate subscript(_ value: Int8) -> Visible { Visible() }
    func inside(_ t: Table) { t[0].save() }
}
func outside(_ t: Table) { t[0].save() }`);
    expect(actual).toEqual(['Hidden', 'Visible']);
  });
});
