import { describe, expect, it } from 'vitest';
import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { csharpProvider } from '../../../../src/core/ingestion/languages/csharp.js';
import { populateClassOwnedMembers } from '../../../../src/core/ingestion/scope-resolution/scope/walkers.js';
import {
  isCsharpQualifiedConstructorTarget,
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
// A global type is parsed on its own: a block namespace earlier in the same
// file makes populateCsharpNamespacePrefixes treat later top-level types as
// part of that namespace, which would hide the case this test is about.
const GLOBAL_LIB = parse(`public class GlobalThing { }`, 'Global.cs');
const WRONG_LIB = parse(`namespace MyGame.TrackerPro { public class Rect { } }`, 'Wrong.cs');

const RECT = classDef(LIB, 'Rect', 'TrackerPro');
const RECT_INNER = classDef(LIB, 'Rect.Inner', 'TrackerPro');
const BAG = classDef(LIB, 'Bag', 'Gen');
const TYPE = classDef(LIB, 'Type', 'A.B');
const OUTER_TYPE = classDef(LIB, 'Outer.Type', 'A.B');
const NESTED_ALIAS_TYPE = classDef(LIB, 'Alias.Type', 'N.B');
const GLOBAL = classDef(GLOBAL_LIB, 'GlobalThing');
const WRONG_RECT = classDef(WRONG_LIB, 'Rect', 'MyGame.TrackerPro');

function verdict(src: string, rawQualifiedName: string, candidate: SymbolDefinition): boolean {
  const caller = parse(src, 'Caller.cs');
  return isCsharpQualifiedConstructorTarget({
    callerParsed: caller,
    callerScope: classScope(caller, 'C'),
    rawQualifiedName,
    candidate,
  });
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
    const staticImport = parse(`global /* comment */ using static N.B;`, 'GlobalStatic.cs');
    expect(staticImport.parsedImports[0]?.global).toBe(true);
    expect(staticImport.parsedImports[0]?.importedName).toBe('N.B');
  });

  it('uses a global namespace using from another file', () => {
    const globals = parse(`global using N.B;`, 'Global.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var t = new Alias.Type(); } } }`,
      'Caller.cs',
    );
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed: caller,
        callerScope: classScope(caller, 'C'),
        workspaceParsedFiles: [globals, caller],
        rawQualifiedName: 'Alias.Type',
        candidate: NESTED_ALIAS_TYPE,
      }),
    ).toBe(true);
  });

  it('does not use a file-level namespace using from another file', () => {
    const other = parse(`using N.B;`, 'Other.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var t = new Alias.Type(); } } }`,
      'Caller.cs',
    );
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed: caller,
        callerScope: classScope(caller, 'C'),
        workspaceParsedFiles: [other, caller],
        rawQualifiedName: 'Alias.Type',
        candidate: NESTED_ALIAS_TYPE,
      }),
    ).toBe(false);
  });

  it('resolves a global using alias declared in another file', () => {
    const globals = parse(`global using TP = TrackerPro;`, 'Global.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var r = new TP.Rect(); } } }`,
      'Caller.cs',
    );
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed: caller,
        callerScope: classScope(caller, 'C'),
        workspaceParsedFiles: [globals, caller],
        rawQualifiedName: 'TP.Rect',
        candidate: RECT,
      }),
    ).toBe(true);
  });

  it('does not make a global alias target relative to the caller namespace', () => {
    const globals = parse(`global using G = TrackerPro;`, 'Global.cs');
    const caller = parse(
      `namespace MyGame { class C { void M() { var r = new G.Rect(); } } }`,
      'Caller.cs',
    );
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed: caller,
        callerScope: classScope(caller, 'C'),
        workspaceParsedFiles: [globals, caller],
        rawQualifiedName: 'G.Rect',
        candidate: WRONG_RECT,
      }),
    ).toBe(false);
  });

  it('resolves a namespace import inside a namespace relative to that namespace', () => {
    const caller = `namespace N { using B; class C { void M() { var t = new Alias.Type(); } } }`;
    expect(verdict(caller, 'Alias.Type', NESTED_ALIAS_TYPE)).toBe(true);
  });

  it('resolves a nested type when the alias names a type imported by a using', () => {
    const caller = `using TrackerPro;\nusing R = Rect;\nnamespace MyGame { class C { void M() { var r = new R.Inner(); } } }`;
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
    const callerParsed = parse(caller, 'Caller.cs');
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed,
        callerScope: classScope(callerParsed, 'C'),
        rawQualifiedName: 'T.Type',
        candidate: nested,
      }),
    ).toBe(true);
  });

  it('does not use an alias declared in another namespace of the caller', () => {
    const caller = `
namespace N1 { using T = A.B; class Hidden { } }
namespace N2 { class C { void M() { var t = new T.Type(); } } }
`;
    const callerParsed = parse(caller, 'Caller.cs');
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed,
        callerScope: classScope(callerParsed, 'C'),
        workspaceParsedFiles: [callerParsed],
        rawQualifiedName: 'T.Type',
        candidate: TYPE,
      }),
    ).toBe(false);
  });

  it('does not use an ordinary file-level alias from another file as a global alias', () => {
    const other = parse(`using T = A.B;`, 'Other.cs');
    const caller = parse(
      `namespace N2 { class C { void M() { var t = new T.Type(); } } }`,
      'Caller.cs',
    );
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed: caller,
        callerScope: classScope(caller, 'C'),
        workspaceParsedFiles: [other, caller],
        rawQualifiedName: 'T.Type',
        candidate: TYPE,
      }),
    ).toBe(false);
  });

  it('does not use a namespace-scoped alias from another file as a global alias', () => {
    const other = parse(`namespace N1 { using T = A.B; class Hidden { } }`, 'Other.cs');
    const caller = parse(
      `namespace N2 { class C { void M() { var t = new T.Type(); } } }`,
      'Caller.cs',
    );
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed: caller,
        callerScope: classScope(caller, 'C'),
        workspaceParsedFiles: [other, caller],
        rawQualifiedName: 'T.Type',
        candidate: TYPE,
      }),
    ).toBe(false);
  });

  it('keeps an extern-alias path undecidable instead of refusing it', () => {
    expect(verdict(`namespace MyGame { class C { } }`, 'X::Y.Type', TYPE)).toBe(true);
  });

  it('fails open when the call site has no established namespace', () => {
    const caller = parse(`class C { void M() { var r = new UnityEngine.Rect(1); } }`, 'Caller.cs');
    expect(
      isCsharpQualifiedConstructorTarget({
        callerParsed: caller,
        rawQualifiedName: 'UnityEngine.Rect',
        candidate: RECT,
      }),
    ).toBe(true);
  });
});
