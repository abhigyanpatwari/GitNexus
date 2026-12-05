import { describe, expect, it } from 'vitest';
import { emitSwiftScopeCaptures } from '../../src/core/ingestion/languages/swift/captures.js';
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

describe('Swift parameter binding spellings', () => {
  // The bound type keeps only the generic's name; the written spelling rides
  // along so the index step can read the element of `Array<User>` (SWIFT-04).
  const bindingOf = (parameter: string) =>
    emitSwiftScopeCaptures(`func f(${parameter}) {\n    _ = 0\n}`, 'params.swift').find(
      (capture) =>
        capture['@type-binding.parameter'] !== undefined &&
        capture['@type-binding.name']?.text === 'repos',
    );

  it.each([
    ['repos: Array<User>', 'Array', 'Array<User>'],
    ['repos: Array<User>?', 'Array', 'Array<User>?'],
    ['repos: User', 'User', undefined],
  ])('%s binds %s with written spelling %s', (parameter, type, written) => {
    const binding = bindingOf(parameter);
    expect(binding?.['@type-binding.type']?.text).toBe(type);
    expect(binding?.['@type-binding.declared-spelling']?.text).toBe(written);
  });
});
