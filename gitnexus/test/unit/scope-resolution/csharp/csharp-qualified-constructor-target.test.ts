import { describe, expect, it } from 'vitest';
import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { csharpProvider } from '../../../../src/core/ingestion/languages/csharp.js';
import { populateClassOwnedMembers } from '../../../../src/core/ingestion/scope-resolution/scope/walkers.js';
import {
  createCsharpInvocationTypeNames,
  resolveCsharpQualifiedConstructor,
  populateCsharpNamespacePrefixes,
} from '../../../../src/core/ingestion/languages/csharp/qualified-type-names.js';

function parse(src: string, filePath: string): ParsedFile {
  const parsed = extractParsedFile(csharpProvider, src, filePath);
  if (parsed === undefined) throw new Error(`extractParsedFile returned undefined for ${filePath}`);
  populateClassOwnedMembers(parsed);
  populateCsharpNamespacePrefixes(parsed);
  return parsed;
}

function classDef(parsed: ParsedFile, name: string, namespace?: string): SymbolDefinition {
  const def = parsed.localDefs.find(
    (candidate) =>
      candidate.type === 'Class' &&
      candidate.qualifiedName === name &&
      candidate.namespacePrefix === namespace,
  );
  if (def === undefined) {
    throw new Error(`class ${namespace === undefined ? '' : `${namespace}.`}${name} not found`);
  }
  return def;
}

function classScope(parsed: ParsedFile, name: string): ScopeId {
  const scope = parsed.scopes.find(
    (candidate) =>
      candidate.kind === 'Class' &&
      candidate.ownedDefs.some((def) => def.type === 'Class' && def.qualifiedName === name),
  );
  if (scope === undefined) throw new Error(`class scope ${name} not found`);
  return scope.id;
}

const LIB = parse(
  `
namespace TrackerPro { public class Rect { public Rect(int x) { } public class Inner { } } }
namespace Gen { public class Bag<T> { } }
namespace A.B { public class Type { } public class Outer { public class Type { } } }
namespace A { public class Helper { } }
namespace N { public class Sub { public class Type { } } }
namespace N.B { public class Alias { public class Type { } } }
`,
  'Lib.cs',
);
const GLOBAL_LIB = parse(`public class GlobalThing { }`, 'GlobalThing.cs');
const WRONG_LIB = parse(`namespace MyGame.TrackerPro { public class Rect { } }`, 'Wrong.cs');

const RECT = classDef(LIB, 'Rect', 'TrackerPro');
const RECT_INNER = classDef(LIB, 'Rect.Inner', 'TrackerPro');
const BAG = classDef(LIB, 'Bag', 'Gen');
const TYPE = classDef(LIB, 'Type', 'A.B');
const OUTER_TYPE = classDef(LIB, 'Outer.Type', 'A.B');
const NESTED_ALIAS_TYPE = classDef(LIB, 'Alias.Type', 'N.B');
const GLOBAL = classDef(GLOBAL_LIB, 'GlobalThing');
const WRONG_RECT = classDef(WRONG_LIB, 'Rect', 'MyGame.TrackerPro');

function verdict(
  source: string | ParsedFile,
  rawQualifiedName: string,
  candidate: SymbolDefinition,
  ...additionalFiles: ParsedFile[]
): boolean {
  const caller = typeof source === 'string' ? parse(source, 'Caller.cs') : source;
  const targets = resolveCsharpQualifiedConstructor({
    callerParsed: caller,
    callerScope: classScope(caller, 'C'),
    workspaceParsedFiles: [LIB, GLOBAL_LIB, caller, ...additionalFiles],
    rawQualifiedName,
  });
  if (!targets) throw new Error(`constructor lookup unexpectedly deferred for ${rawQualifiedName}`);
  return !('resolution' in targets) && targets.flat().includes(candidate);
}

describe('C#: a qualified constructor only binds a type its written path names', () => {
  it('refuses a same-simple-name type from a namespace the path does not name', () => {
    const caller = `using TrackerPro;\nnamespace MyGame { class C { void M() { var r = new UnityEngine.Rect(1); } } }`;
    expect(verdict(caller, 'UnityEngine.Rect', RECT)).toBe(false);
  });

  it('refuses a generic type from a namespace the path does not name', () => {
    const caller = `using Gen;\nnamespace MyGame { class C { void M() { var b = new System.Collections.Generic.Bag<int>(); } } }`;
    expect(verdict(caller, 'System.Collections.Generic.Bag<int>', BAG)).toBe(false);
  });

  it('accepts the fully qualified, aliased, and imported paths to the type', () => {
    const caller = `using TrackerPro;\nnamespace MyGame { class C { } }`;
    expect(verdict(caller, 'TrackerPro.Rect', RECT)).toBe(true);
    // A bare `Rect` is a simple-name site, not a qualified constructor; the
    // hook is not consulted and the import binds it as before.
    const aliased = `using TP = TrackerPro;\nnamespace MyGame { class C { } }`;
    expect(verdict(aliased, 'TP.Rect', RECT)).toBe(true);
    expect(verdict(caller, 'global::TrackerPro.Rect', RECT)).toBe(true);
  });

  it('refuses a bare global path to a type declared in a namespace', () => {
    const caller = `using TrackerPro;\nnamespace MyGame { class C { void M() { var r = new global::Rect(1); } } }`;
    expect(verdict(caller, 'global::Rect', RECT)).toBe(false);
  });

  it('does not resolve a global:: path through an alias', () => {
    const caller = `using TP = TrackerPro;\nnamespace MyGame { class C { void M() { var r = new global::TP.Rect(); } } }`;
    expect(verdict(caller, 'global::TP.Rect', RECT)).toBe(false);
  });

  it('accepts a global path to a type declared in the global namespace', () => {
    const caller = `namespace MyGame { class C { void M() { var g = new global::GlobalThing(); } } }`;
    expect(verdict(caller, 'global::GlobalThing', GLOBAL)).toBe(true);
  });

  it('refuses a fully qualified namespace alias whose target does not name the candidate', () => {
    const caller = `using G = System.Gen;\nnamespace MyGame { class C { void M() { var t = new G.Type(); } } }`;
    expect(verdict(caller, 'G.Type', TYPE)).toBe(false);
  });

  it('marks a global using with comment trivia', () => {
    const block = parse(`global /* comment */ using G = TrackerPro;`, 'GlobalBlock.cs');
    expect(block.parsedImports[0]?.global).toBe(true);
    const line = parse(`global // comment\nusing G = TrackerPro;`, 'GlobalLine.cs');
    expect(line.parsedImports[0]?.global).toBe(true);
    const staticImport = parse(
      'global /* comment */ using static N.B; namespace N { public static class B {} }',
      'GlobalStatic.cs',
    );
    expect(staticImport.parsedImports[0]).toMatchObject({
      kind: 'namespace',
      importedName: 'N.B',
      global: true,
    });
  });

  it('uses a global namespace using from another file', () => {
    const globals = parse(`global using N.B;`, 'Global.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var t = new Alias.Type(); } } }`,
      'Caller.cs',
    );
    expect(verdict(caller, 'Alias.Type', NESTED_ALIAS_TYPE, globals)).toBe(true);
  });

  it('does not use a file-level namespace using from another file', () => {
    const other = parse(`using N.B;`, 'Other.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var t = new Alias.Type(); } } }`,
      'Caller.cs',
    );
    expect(verdict(caller, 'Alias.Type', NESTED_ALIAS_TYPE, other)).toBe(false);
  });

  it('resolves a global using alias declared in another file', () => {
    const globals = parse(`global using TP = TrackerPro;`, 'Global.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var r = new TP.Rect(); } } }`,
      'Caller.cs',
    );
    expect(verdict(caller, 'TP.Rect', RECT, globals)).toBe(true);
  });

  it('does not make a global alias target relative to the caller namespace', () => {
    const globals = parse(`global using G = TrackerPro;`, 'Global.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var r = new G.Rect(); } } }`,
      'Caller.cs',
    );
    expect(verdict(caller, 'G.Rect', WRONG_RECT, globals, WRONG_LIB)).toBe(false);
  });

  it('resolves a namespace import inside a namespace relative to that namespace', () => {
    const caller = `namespace N { using B; class C { void M() { var t = new Alias.Type(); } } }`;
    expect(verdict(caller, 'Alias.Type', NESTED_ALIAS_TYPE)).toBe(true);
  });

  it('resolves a nested type when the alias names a type imported by a using', () => {
    const caller = `using TrackerPro;\nnamespace MyGame { using R = Rect; class C { void M() { var r = new R.Inner(); } } }`;
    expect(verdict(caller, 'R.Inner', RECT_INNER)).toBe(true);
  });

  it('resolves a nested type through an imported namespace type', () => {
    const caller = `using A.B;\nnamespace MyGame { class C { void M() { var t = new Outer.Type(); } } }`;
    expect(verdict(caller, 'Outer.Type', OUTER_TYPE)).toBe(true);
  });

  it('does not treat a using of the parent namespace as importing the child namespace', () => {
    const caller = `using A;\nnamespace MyGame { class C { void M() { var t = new Outer.Type(); } } }`;
    expect(verdict(caller, 'Outer.Type', OUTER_TYPE)).toBe(false);
  });

  it('does not treat a namespace import as binding the namespace name itself', () => {
    // `using A.B;` imports the types of A.B, not the name `B`.
    const caller = `using A.B;\nnamespace MyGame { class C { void M() { var t = new B.Type(); } } }`;
    expect(verdict(caller, 'B.Type', TYPE)).toBe(false);
  });

  it('accepts the same relative path from inside an enclosing namespace', () => {
    const inA = `using A.B;\nnamespace A { class C { void M() { var t = new B.Type(); } } }`;
    expect(verdict(inA, 'B.Type', TYPE)).toBe(true);
    const inAC = `using A.B;\nnamespace A.C { class C { void M() { var t = new B.Type(); } } }`;
    expect(verdict(inAC, 'B.Type', TYPE)).toBe(true);
  });

  it('refuses the relative path from a namespace that is not an enclosing one', () => {
    const caller = `using A.B;\nnamespace X.A { class C { void M() { var t = new B.Type(); } } }`;
    expect(verdict(caller, 'B.Type', TYPE)).toBe(false);
  });

  it('resolves a nested type through its namespace alias', () => {
    const nested = classDef(LIB, 'Sub.Type', 'N');
    const caller = `namespace N { using T = N.Sub; class C { void M() { var t = new T.Type(); } } }`;
    expect(verdict(caller, 'T.Type', nested)).toBe(true);
  });

  it('does not use an alias declared in another namespace of the caller', () => {
    const caller = `
namespace N1 { using T = A.B; class Hidden { } }
namespace N2 { class C { void M() { var t = new T.Type(); } } }
`;
    expect(verdict(caller, 'T.Type', TYPE)).toBe(false);
  });

  it('does not use an ordinary file-level alias from another file as a global alias', () => {
    const other = parse(`using T = A.B;`, 'Other.cs');
    const caller = parse(
      `namespace N2 { class C { void M() { var t = new T.Type(); } } }`,
      'Caller.cs',
    );
    expect(verdict(caller, 'T.Type', TYPE, other)).toBe(false);
  });

  it('does not use a namespace-scoped alias from another file as a global alias', () => {
    const other = parse(`namespace N1 { using T = A.B; class Hidden { } }`, 'Other.cs');
    const caller = parse(
      `namespace N2 { class C { void M() { var t = new T.Type(); } } }`,
      'Caller.cs',
    );
    expect(verdict(caller, 'T.Type', TYPE, other)).toBe(false);
  });

  it('keeps a type supplied by the declared extern alias', () => {
    const caller = parse('extern alias X; namespace MyGame { class C {} }', 'Caller.cs');
    const targets = resolveCsharpQualifiedConstructor({
      callerParsed: caller,
      callerScope: classScope(caller, 'C'),
      rawQualifiedName: 'X::A.B.Type',
      workspaceParsedFiles: [caller, LIB, WRONG_LIB],
      resolutionConfig: {
        constructorProjects: {
          owners: (file: string) => [file],
          references: (_owner: string, alias: string) => new Set(alias === 'X' ? ['Lib.cs'] : []),
          inputsUnknown: () => false,
        },
      },
    });
    expect(targets).toEqual([[TYPE]]);
  });

  it('defers when the call site has no established namespace', () => {
    const caller = parse('class C {}', 'Caller.cs');
    expect(
      resolveCsharpQualifiedConstructor({
        callerParsed: caller,
        workspaceParsedFiles: [caller, LIB],
        rawQualifiedName: 'UnityEngine.Rect',
      }),
    ).toBeUndefined();
  });
});

describe('C#: a constructor path defers to the usual lookup when project ownership is unknown', () => {
  const caller = parse(
    'using TrackerPro;\nnamespace MyGame { class C { void M() { var r = new TrackerPro.Rect(1); } } }',
    'Caller.cs',
  );
  const lookup = (
    rawQualifiedName: string,
    owners: (file: string) => readonly string[] | undefined,
  ) =>
    resolveCsharpQualifiedConstructor({
      callerParsed: caller,
      callerScope: classScope(caller, 'C'),
      rawQualifiedName,
      workspaceParsedFiles: [LIB, WRONG_LIB, caller],
      resolutionConfig: {
        constructorProjects: {
          owners,
          references: () => new Set<string>(),
          inputsUnknown: () => false,
        },
      },
    });
  // Wrong.cs is a separate, unreferenced project, so its Rect is not in the caller's compilation.
  const known = (file = '') => (file === 'Wrong.cs' ? ['Other.csproj'] : ['App.csproj']);

  it('keeps the hit and the refusal while every file has a known project', () => {
    expect(lookup('TrackerPro.Rect', known)).toEqual([[RECT]]);
    expect(lookup('UnityEngine.Rect', known)).toEqual([]);
  });

  const askOpaque = (name: string, inputsUnknown: boolean) =>
    resolveCsharpQualifiedConstructor({
      callerParsed: caller,
      callerScope: classScope(caller, 'C'),
      rawQualifiedName: name,
      workspaceParsedFiles: [LIB, caller],
      resolutionConfig: {
        constructorProjects: {
          owners: known,
          references: () => new Set<string>(),
          opaque: true,
          inputsUnknown: (owner: string) => inputsUnknown && owner === 'App.csproj',
        },
      },
    });

  it('defers a miss while an opaque project may compile any file', () => {
    expect(askOpaque('UnityEngine.Rect', false)).toBeUndefined();
    expect(askOpaque('TrackerPro.Rect', false)).toEqual([[RECT]]);
  });

  it('defers a hit as well when the caller project has inputs the manifests do not show', () => {
    expect(askOpaque('TrackerPro.Rect', true)).toBeUndefined();
    expect(askOpaque('UnityEngine.Rect', true)).toBeUndefined();
  });

  it('defers when the caller file has an unknown or no project', () => {
    expect(
      lookup('UnityEngine.Rect', (file) => (file === 'Caller.cs' ? undefined : known())),
    ).toBeUndefined();
    expect(
      lookup('TrackerPro.Rect', (file) => (file === 'Caller.cs' ? [] : known())),
    ).toBeUndefined();
  });

  it('defers a miss, but not a hit, while another file has an unknown project', () => {
    const owners = (file: string) => (file === 'Wrong.cs' ? undefined : known());
    expect(lookup('UnityEngine.Rect', owners)).toBeUndefined();
    expect(lookup('TrackerPro.Rect', owners)).toEqual([[RECT]]);
  });

  it('selects one declaration list per type bound by the compilations of a shared file', () => {
    const left = parse('namespace Twin { public class Widget { } }', 'Left.cs');
    const right = parse('namespace Twin { public class Widget { } }', 'Right.cs');
    const shared = parse('namespace Twin { class C { void M() { } } }', 'Shared.cs');
    const widgets = [classDef(left, 'Widget', 'Twin'), classDef(right, 'Widget', 'Twin')];
    const bind = (owners: Record<string, string[]>, files: ParsedFile[]) =>
      resolveCsharpQualifiedConstructor({
        callerParsed: shared,
        callerScope: classScope(shared, 'C'),
        rawQualifiedName: 'Twin.Widget',
        workspaceParsedFiles: files,
        resolutionConfig: {
          constructorProjects: {
            owners: (file: string) => owners[file],
            references: () => new Set(),
            inputsUnknown: () => false,
          },
        },
      });
    const twice = { 'Left.cs': ['L'], 'Right.cs': ['R'], 'Shared.cs': ['L', 'R'] };
    expect(bind(twice, [left, right, shared])).toEqual([[widgets[0]], [widgets[1]]]);
    // Both compilations see the same declaration, so there is one type.
    const once = { 'Left.cs': ['L', 'R'], 'Right.cs': [], 'Shared.cs': ['L', 'R'] };
    expect(bind(once, [left, right, shared])).toEqual([[widgets[0]]]);
  });
});

it('withholds the contextual native keyword when a nonempty compilation source is missing', () => {
  const file = parse('public class C { }', 'C.cs');
  const owner = classDef(file, 'C');
  const lookup = (evidence: 'empty' | 'ordinary' | 'global') =>
    createCsharpInvocationTypeNames([file], {
      csharpConfigs: [],
      sources: new Map([['Extra.cs', evidence]]),
    }).predefinedKeyword(owner, 'nint');
  expect(lookup('empty')).toBe('nint');
  expect(lookup('ordinary')).toBeUndefined();
  expect(lookup('global')).toBeUndefined();
});
