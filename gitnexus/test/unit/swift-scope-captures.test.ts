import { describe, expect, it } from 'vitest';
import { emitSwiftScopeCaptures } from '../../src/core/ingestion/languages/swift/captures.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { swiftScopeResolver } from '../../src/core/ingestion/languages/swift/scope-resolver.js';
import { isClassLike } from '../../src/core/ingestion/scope-resolution/scope/walkers.js';
import { interpretSwiftTypeBinding } from '../../src/core/ingestion/languages/swift/interpret.js';

describe('Swift additive call captures', () => {
  it('captures each free call and its own arity in an additive expression', () => {
    const captures = emitSwiftScopeCaptures(
      'func run() -> String { return first() + second(value: 7) }',
      'calls.swift',
    );
    expect(
      captures
        .filter((capture) => capture['@reference.call.free'])
        .map((capture) => [capture['@reference.name'].text, capture['@reference.arity'].text])
        .sort(),
    ).toEqual([
      ['first', '0'],
      ['second', '1'],
    ]);
    const calls = captures.filter((capture) => capture['@reference.call.free']);
    expect(calls.map((capture) => capture['@reference.call.free'].text)).toEqual([
      'first()',
      'second(value: 7)',
    ]);
    for (const capture of calls) {
      expect(capture['@reference.call.free'].range.startCol).toBe(
        capture['@reference.name'].range.startCol,
      );
    }
  });

  it('does not reinterpret a parenthesized callable expression as a RHS call', () => {
    const captures = emitSwiftScopeCaptures(
      'func run() -> String { return (first() + second)(value: 7) }',
      'calls.swift',
    );
    expect(
      captures
        .filter((capture) => capture['@reference.call.free'])
        .map((capture) => capture['@reference.name'].text),
    ).toEqual(['first']);
  });
});

describe('Swift subscript receiver chains', () => {
  // Only one unlabeled integer literal proves a subscript selects one element.
  // Every other subscript still mints its chain, marked untypeable (`|~`), so
  // the call stays a recorded unresolved receiver instead of vanishing.
  const chainOf = (statement: string): string | undefined =>
    emitSwiftScopeCaptures(
      `func f(repos: [User], i: Int, byName: [String: User]) {\n    ${statement}\n}`,
      'chain.swift',
    ).find((capture) => capture['@reference.name']?.text === 'save')?.['@reference.receiver-chain']
      ?.text;

  it.each([
    ['repos[0].save()', '2|repos|i'],
    ['repos[0x1].save()', '2|repos|i'],
    ['repos?[0].save()', '2|repos|i'],
    ['repos[i].save()', '2|repos|i|~'],
    ['repos[keyPath: 0].save()', '2|repos|i|~'],
    ['repos[0, 1].save()', '2|repos|i|~'],
    ['repos[-1].save()', '2|repos|i|~'],
    ['byName["a"]?.save()', '2|byName|i|~'],
    ['repos[0..<2].first?.save()', '2|repos|i|ffirst|~'],
  ])('%s mints %s', (statement, chain) => {
    expect(chainOf(statement)).toBe(chain);
  });
});

describe('Swift subscript declarations', () => {
  // #4461: a subscript a plain `x[0]` can select becomes a `subscript` method
  // def, with its return type as the element only when that type is concrete.
  const subscripts = (source: string) =>
    emitSwiftScopeCaptures(source, 'subscripts.swift')
      .filter((capture) => capture['@declaration.name']?.text === 'subscript')
      .map((capture) => ({
        kind: capture['@declaration.method'] === undefined ? 'other' : 'method',
        qualifiedName: capture['@declaration.qualified_name']?.text,
        parameterCount: capture['@declaration.parameter-count']?.text,
        returnType: capture['@declaration.return-type']?.text,
      }));

  it('records an unlabeled one-parameter instance subscript with its element type', () => {
    expect(subscripts('class Array<T> { subscript(i: Int) -> Address { Address() } }')).toEqual([
      {
        kind: 'method',
        qualifiedName: 'Array.subscript',
        parameterCount: '1',
        returnType: 'Address',
      },
    ]);
    expect(
      subscripts('struct Table { subscript(_ i: Int) -> Cell? { nil } }').map((s) => s.returnType),
    ).toEqual(['Cell?']);
  });

  it('records subscripts in struct, enum and actor bodies, which the grammar parses as class declarations', () => {
    const recorded = subscripts(`struct Table { subscript(_ i: Int) -> Cell { Cell() } }
enum Rows { case only; subscript(_ i: Int) -> Cell { Cell() } }
actor Store { subscript(_ i: Int) -> Cell { Cell() } }
class Größe<T> { subscript(_ i: Int) -> Zähler { Zähler() } }`);
    expect(recorded.map((s) => [s.kind, s.qualifiedName, s.returnType])).toEqual([
      ['method', 'Table.subscript', 'Cell'],
      ['method', 'Rows.subscript', 'Cell'],
      ['method', 'Store.subscript', 'Cell'],
      ['method', 'Größe.subscript', 'Zähler'],
    ]);
  });

  it('skips subscripts a plain index cannot select', () => {
    expect(
      subscripts(`struct S {
    static subscript(i: Int) -> Cell { Cell() }
    class subscript(j: Int) -> Cell { Cell() }
    subscript(key k: Int) -> Cell { Cell() }
    subscript(r: Int, c: Int) -> Cell { Cell() }
}
protocol P { subscript(i: Int) -> Cell { get } }`),
    ).toEqual([]);
  });

  it('keeps static and class subscripts off the instance route, with any other modifiers', () => {
    // The grammar wraps both keywords in `modifiers > property_modifier`, also
    // after `public` or `final`; an instance subscript beside them still counts.
    const recorded = subscripts(`class C {
    public static subscript(i: Int) -> Cell { Cell() }
    final class subscript(j: Int) -> Cell { Cell() }
    static public subscript(k: Int) -> Cell { Cell() }
    public subscript(m: Int) -> Address { Address() }
}
extension C {
    static subscript(n: Int) -> Cell { Cell() }
}`);
    expect(recorded.map((s) => [s.qualifiedName, s.returnType])).toEqual([
      ['C.subscript', 'Address'],
    ]);
  });

  it('leaves out an element type that a use site or an extended type supplies', () => {
    const recorded = subscripts(`struct Box<Element> {
    subscript(i: Int) -> Element { fatalError() }
    subscript(i: Int) -> [Element] { [] }
    subscript<U>(i: U) -> U { fatalError() }
    subscript(i: Int) -> Self { self }
}
struct Plain {}
extension Plain {
    subscript(i: Int) -> Cell { Cell() }
}`);
    expect(recorded.map((s) => [s.qualifiedName, s.returnType])).toEqual([
      ['Box.subscript', undefined],
      ['Box.subscript', undefined],
      ['Box.subscript', undefined],
      ['Box.subscript', undefined],
      ['Plain.subscript', undefined],
    ]);
  });

  it('declares no type for an extension, so `extension Array` cannot shadow the standard Array', () => {
    const parsed = extractParsedFile(
      swiftScopeResolver.languageProvider,
      'extension Array {\n    subscript(keyPath i: Int) -> Int { 0 }\n    func extra() {}\n}\n',
      'Extension.swift',
      () => {},
    );
    expect(parsed).toBeDefined();
    expect(
      parsed?.localDefs.filter((def) => isClassLike(def.type)).map((def) => def.qualifiedName),
    ).toEqual([]);
    expect(parsed?.localDefs.map((def) => def.qualifiedName)).toEqual(['Array.extra']);
  });
});

describe('Swift array property bindings', () => {
  // A `[User]` property or local is a type binding with its written spelling,
  // which is what the index step reads for the element (SWIFT-05).
  const typeOf = (declaration: string) =>
    emitSwiftScopeCaptures(`class Holder {\n    ${declaration}\n}`, 'fields.swift').find(
      (capture) =>
        capture['@type-binding.annotation'] !== undefined &&
        capture['@type-binding.name']?.text === 'users',
    )?.['@type-binding.type']?.text;

  it.each([
    ['var users: [User] = []', '[User]'],
    ['var users: [User]', '[User]'],
    ['var users: [User]?', '[User]?'],
    ['let users: [[User]] = []', '[[User]]'],
    ['var users: [String: User] = [:]', undefined],
  ])('%s binds %s', (declaration, type) => {
    expect(typeOf(declaration)).toBe(type);
  });
});

describe('Swift array property type names', () => {
  // `users.append(u)` is `Array.append`: an array-typed property keeps its array
  // type, so only the index step reads the element and no `User` member matches.
  const rawTypeOf = (declaration: string) => {
    const capture = emitSwiftScopeCaptures(
      `class Holder {\n    ${declaration}\n}`,
      'fields.swift',
    ).find(
      (match) =>
        match['@type-binding.annotation'] !== undefined &&
        match['@type-binding.name']?.text === 'users',
    );
    return capture && interpretSwiftTypeBinding(capture)?.rawTypeName;
  };

  it.each([
    ['var users: [User] = []', '[User]'],
    ['var users: [User]?', '[User]'],
    ['var users: User', 'User'],
    ['var users: User?', 'User'],
  ])('%s is named %s', (declaration, rawTypeName) => {
    expect(rawTypeOf(declaration)).toBe(rawTypeName);
  });
});
