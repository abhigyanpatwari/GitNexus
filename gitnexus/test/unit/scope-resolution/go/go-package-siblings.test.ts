import { describe, expect, it } from 'vitest';
import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { populateGoPackageSiblings } from '../../../../src/core/ingestion/languages/go/index.js';
import { createEagerImportVisibility } from 'gitnexus-shared';
import { goProvider } from '../../../../src/core/ingestion/languages/go.js';
import { goScopeResolver } from '../../../../src/core/ingestion/languages/go/scope-resolver.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

describe('Go package siblings', () => {
  it('augments bindings only for files in the same package directory', () => {
    const fooDef = def('foo', 'cmd/foo/a.go', 'OnlyFoo');
    const fooHelperDef = def('foo-helper', 'cmd/foo/b.go', 'OnlyFooHelper');
    const barDef = def('bar', 'cmd/bar/a.go', 'OnlyBar');

    const parsedFiles: ParsedFile[] = [
      parsed('cmd/foo/a.go', 'module:foo-a', fooDef),
      parsed('cmd/foo/b.go', 'module:foo-b', fooHelperDef),
      parsed('cmd/bar/a.go', 'module:bar-a', barDef),
    ];
    const indexes = {
      moduleScopes: {
        byFilePath: new Map([
          ['cmd/foo/a.go', 'module:foo-a'],
          ['cmd/foo/b.go', 'module:foo-b'],
          ['cmd/bar/a.go', 'module:bar-a'],
        ]),
      },
      imports: createEagerImportVisibility(new Map()),
      bindings: new Map(),
      bindingAugmentations: new Map(),
    } as unknown as ScopeResolutionIndexes;
    const fileContents = new Map([
      ['cmd/foo/a.go', 'package main\n'],
      ['cmd/foo/b.go', 'package main\n'],
      ['cmd/bar/a.go', 'package main\n'],
    ]);

    populateGoPackageSiblings(parsedFiles, indexes, { fileContents });

    const augmentations = indexes.bindingAugmentations;
    expect(augmentations.get('module:foo-a')?.get('OnlyFooHelper')?.[0]?.def.nodeId).toBe(
      'foo-helper',
    );
    expect(augmentations.get('module:foo-a')?.get('OnlyBar')).toBeUndefined();
    expect(augmentations.get('module:bar-a')?.get('OnlyFoo')).toBeUndefined();
  });

  it("publishes same-name sibling defs in file order and never includes a file's own defs", () => {
    const aFoo = def('a-foo', 'pkg/a/a.go', 'Foo');
    const bFoo = def('b-foo', 'pkg/a/b.go', 'Foo');
    const bBar = def('b-bar', 'pkg/a/b.go', 'Bar');
    const cBaz = def('c-baz', 'pkg/a/c.go', 'Baz');

    const parsedFiles: ParsedFile[] = [
      parsed('pkg/a/a.go', 'module:a', aFoo),
      parsed('pkg/a/b.go', 'module:b', bFoo, bBar),
      parsed('pkg/a/c.go', 'module:c', cBaz),
    ];
    const indexes = {
      moduleScopes: {
        byFilePath: new Map([
          ['pkg/a/a.go', 'module:a'],
          ['pkg/a/b.go', 'module:b'],
          ['pkg/a/c.go', 'module:c'],
        ]),
      },
      imports: createEagerImportVisibility(new Map()),
      bindings: new Map(),
      bindingAugmentations: new Map(),
    } as unknown as ScopeResolutionIndexes;
    const fileContents = new Map([
      ['pkg/a/a.go', 'package a\n'],
      ['pkg/a/b.go', 'package a\n'],
      ['pkg/a/c.go', 'package a\n'],
    ]);

    populateGoPackageSiblings(parsedFiles, indexes, { fileContents });

    const augmentations = indexes.bindingAugmentations;
    expect(
      augmentations
        .get('module:c')
        ?.get('Foo')
        ?.map((b) => b.def.nodeId),
    ).toEqual(['a-foo', 'b-foo']);
    expect(
      augmentations
        .get('module:a')
        ?.get('Foo')
        ?.map((b) => b.def.nodeId),
    ).toEqual(['b-foo']);
    expect(
      augmentations
        .get('module:a')
        ?.get('Bar')
        ?.map((b) => b.def.nodeId),
    ).toEqual(['b-bar']);
    expect(
      augmentations
        .get('module:a')
        ?.get('Baz')
        ?.map((b) => b.def.nodeId),
    ).toEqual(['c-baz']);
    expect(
      augmentations
        .get('module:b')
        ?.get('Foo')
        ?.map((b) => b.def.nodeId),
    ).toEqual(['a-foo']);
  });

  it('imports package declarations even when a receiver method has the same name', () => {
    const source = `package pkg
type Box struct { Size int }
type Opener interface { CanOpen() }
func (Box) Open() {}
func (*Box) Shared() {}
func Shared() {}
`;
    const target = extractParsedFile(goProvider, source, 'pkg/a.go');
    if (!target) throw new Error('pkg/a.go did not parse');
    const expected = ['Box', 'Opener', 'Shared'];
    const exported = goScopeResolver.moduleExports?.(target);
    expect([...(exported?.keys() ?? [])].sort()).toEqual(expected);
    expect(exported?.get('Shared')?.type).toBe('Function');
    expect(
      [...(goScopeResolver.expandsWildcardTo?.(target.moduleScope, [target]) ?? [])].sort(),
    ).toEqual(expected);

    const caller = parsed('app/use.go', 'module:app');
    const bindings = target.scopes.find((scope) => scope.id === target.moduleScope)?.bindings;
    const indexes = {
      moduleScopes: { byFilePath: new Map([[target.filePath, target.moduleScope]]) },
      imports: createEagerImportVisibility(
        new Map([
          [
            caller.moduleScope,
            [
              {
                kind: 'wildcard-expanded',
                targetFile: target.filePath,
                localName: 'Shared',
                targetExportedName: 'Shared',
              },
            ],
          ],
        ]),
      ),
      bindings: new Map([[target.moduleScope, bindings]]),
      bindingAugmentations: new Map(),
    } as unknown as ScopeResolutionIndexes;
    populateGoPackageSiblings([caller, target], indexes, {
      fileContents: new Map([
        [target.filePath, source],
        [caller.filePath, 'package app\nimport . "pkg"\n'],
      ]),
    });
    const imported = indexes.bindingAugmentations.get(caller.moduleScope);
    expect([...(imported?.keys() ?? [])].sort()).toEqual(expected);
    expect(imported?.get('Shared')?.map(({ def }) => def.type)).toEqual(['Function']);
  });
});

describe('names declared inside a Go function', () => {
  const siblingNames = (source: string, copy = (file: ParsedFile) => file) => {
    const files = [
      ['pkg/a.go', source],
      ['pkg/b.go', 'package pkg\n'],
    ] as const;
    const parsedFiles = files.map(([path, text]) => {
      const file = extractParsedFile(goProvider, text, path);
      if (file === undefined) throw new Error(`${path} did not parse`);
      return copy(file);
    });
    const indexes = {
      moduleScopes: {
        byFilePath: new Map(parsedFiles.map((file) => [file.filePath, file.moduleScope])),
      },
      imports: createEagerImportVisibility(new Map()),
      bindings: new Map(),
      bindingAugmentations: new Map(),
    } as unknown as ScopeResolutionIndexes;
    populateGoPackageSiblings(parsedFiles, indexes, { fileContents: new Map(files) });
    const seen = indexes.bindingAugmentations.get(parsedFiles[1].moduleScope);
    return [...(seen ?? [])]
      .flatMap(([name, refs]) => refs.map(({ def }) => `${def.type} ${name}`))
      .sort();
  };

  const LOCALS = `package pkg
func work(param int) {
	short := func() {}
	var long = func() {}
	const constant = 1
	for item := range []int{} { _ = item }
	if ok := true; ok { nested := func() {}; _ = nested }
	_ = func() { deep := func() {}; _ = deep }
	type record struct{ field int }
	type runner interface{ Run() }
	_, _, _ = short, long, constant
}`;

  it('are not published to sibling files', () => {
    expect(siblingNames(LOCALS)).toEqual(['Function work']);
  });

  it('are recognized when the parsed file does not share definition objects', () => {
    // A parsed file replayed from a cache can hold a separate copy of each record.
    const withCopiedDefs = (file: ParsedFile): ParsedFile => ({
      ...file,
      localDefs: file.localDefs.map((definition) => ({ ...definition })),
    });
    expect(siblingNames(LOCALS, withCopiedDefs)).toEqual(['Function work']);
  });

  it('are not published to a dot import', () => {
    const file = extractParsedFile(
      goProvider,
      `package pkg
func work() {
	Shared := func() {}
	Hidden := func() {}
	_, _ = Shared, Hidden
}
func Shared() {}
func Écho() {}
func private() {}
`,
      'pkg/a.go',
    );
    if (file === undefined) throw new Error('pkg/a.go did not parse');
    const exported = goScopeResolver.moduleExports?.(file);
    expect(new Set(exported?.keys())).toEqual(new Set(['Shared', 'Écho']));
    expect(exported?.has('work')).toBe(false);
    const shared = file.localDefs.filter((definition) => definition.qualifiedName === 'Shared');
    expect(exported?.get('Shared')).toBe(shared.at(-1));
    expect(new Set(goScopeResolver.expandsWildcardTo?.(file.moduleScope, [file]))).toEqual(
      new Set(['Shared', 'Écho']),
    );
  });

  it('do not hide a package-level declaration of the same name', () => {
    expect(
      siblingNames(`package pkg
func helper() { helper := func() {}; _ = helper }
var literal = func() { literal := func() {}; _ = literal }
func (box Box) Open() {}
type Box struct{ Size int }
type Opener interface{ OpenAll() }
var (
	first = func() {}
	second = func() {}
)
`),
    ).toEqual([
      'Function first',
      'Function helper',
      'Function literal',
      'Function second',
      'Interface Opener',
      'Method Open',
      'Method OpenAll',
      'Property Size',
      'Struct Box',
      'Variable first',
      'Variable literal',
      'Variable second',
    ]);
  });
});

function def(nodeId: string, filePath: string, name: string): SymbolDefinition {
  return { nodeId, filePath, type: 'Function', qualifiedName: name };
}

function parsed(
  filePath: string,
  moduleScope: string,
  ...localDefs: SymbolDefinition[]
): ParsedFile {
  return {
    filePath,
    moduleScope,
    scopes: [],
    parsedImports: [],
    localDefs,
    referenceSites: [],
  };
}
