/**
 * JavaScript indexed elements (JAVASCRIPT-01), in-process so the capture code
 * that otherwise runs in parse workers counts toward coverage.
 *
 * `elementTypeOf` answers only the index route, and only for an array spelling.
 * A subscript proves it selects one element only through a numeric-literal key;
 * every other subscript still mints its chain, marked untypeable (`|~`), so the
 * call stays a recorded unresolved receiver instead of vanishing.
 */
import { describe, it, expect } from 'vitest';
import { emitJsScopeCaptures } from '../../../../src/core/ingestion/languages/javascript/captures.js';
import { interpretJsTypeBinding } from '../../../../src/core/ingestion/languages/javascript/interpret.js';
import { decodeReceiverChain } from '../../../../src/core/ingestion/utils/receiver-chain-codec.js';
import { SCOPE_RESOLVERS } from '../../../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

const elementTypeOf = SCOPE_RESOLVERS.get(SupportedLanguages.JavaScript)?.elementTypeOf;

describe('JavaScript elementTypeOf', () => {
  it.each([
    ['User[]', 'User'],
    ['Array<User>', 'User'],
    ['ReadonlyArray<User>', 'User'],
    ['Array< User >', 'User'],
    ['User[][]', 'User[]'],
    ['[]', undefined],
    ['Map<string, User>', undefined],
    ['Promise<User>', undefined],
    ['User', undefined],
  ])('index route on %s reads %s', (type, element) => {
    expect(elementTypeOf?.(type, { kind: 'index' })).toBe(element);
  });

  it('declines the non-index routes', () => {
    expect(elementTypeOf?.('User[]', { kind: 'await' })).toBeUndefined();
    expect(elementTypeOf?.('User[]', { kind: 'accessor', name: 'length' })).toBeUndefined();
  });
});

describe('JavaScript subscript receiver chains', () => {
  const chainOf = (statement: string): string | undefined =>
    emitJsScopeCaptures(`function f(repos, k) {\n  ${statement}\n}\n`, 'chain.js').find(
      (capture) => capture['@reference.name']?.text === 'save',
    )?.['@reference.receiver-chain']?.text;

  it.each<[string, boolean]>([
    ['repos[0].save();', false],
    ['repos[0x1].save();', false],
    ['repos[1.0].save();', false],
    ['repos[1e0].save();', false],
    ['repos[4_294_967_294].save();', false],
    ['repos[1.5].save();', true],
    ['repos[-1].save();', true],
    ['repos[4294967295].save();', true],
    ['repos[4294967296].save();', true],
    ['repos[1e309].save();', true],
    ['repos[0n].save();', true],
    ["repos['extra'].save();", true],
    ['repos[k].save();', true],
    ['repos[k + 1].save();', true],
  ])('%s captures one index step with truncated=%s', (statement, truncated) => {
    expect(decodeReceiverChain(chainOf(statement))).toEqual({
      baseReceiverName: 'repos',
      steps: [{ kind: 'index' }],
      truncated,
    });
  });
});

describe('JSDoc array binding scope', () => {
  it.each(['Array', 'ReadonlyArray'])(
    'does not treat a shadowed %s as its union of elements',
    (name) => {
      const source = `class ${name} {}
      /** @param {${name}<User | Admin>} xs */
      function call(xs) { xs.save(); xs[0].save(); }`;
      const match = emitJsScopeCaptures(source, 'shadow.js').find(
        (entry) => entry['@type-binding.name']?.text === 'xs',
      );
      if (!match?.['@jsdoc.shadowed-array']) throw new Error('Expected a shadowed array binding');
      const binding = interpretJsTypeBinding(match);
      if (!binding) throw new Error('Missing binding for the shadowed type');
      const spelling = binding.declaredSpelling ?? binding.rawTypeName;
      expect(spelling).toBe(name);
      expect(elementTypeOf?.(spelling, { kind: 'index' })).toBeUndefined();
    },
  );

  it('keeps the built-in array type beside a value parameter', () => {
    const captures = emitJsScopeCaptures(
      'function wrap(Array) { /** @param {Array<Item>} xs */ function call(xs) {} }',
      'scope.js',
    );
    const match = captures.find((entry) => entry['@type-binding.name']?.text === 'xs');
    expect(match?.['@type-binding.type']?.text).toBe('Array<Item>');
    expect(match?.['@jsdoc.shadowed-array']).toBeUndefined();
  });

  it('keeps an imported Array alias as the owner and never projects its argument by index', () => {
    const source = `/** @import { Container as Array } from './other.js' */
/** @param {Array<Item>} xs */
function call(xs) { xs[0].save(); }`;
    const match = emitJsScopeCaptures(source, 'scope.js').find(
      (entry) => entry['@type-binding.name']?.text === 'xs',
    );
    if (!match?.['@jsdoc.shadowed-array']) throw new Error('Expected a shadowed array binding');
    const binding = interpretJsTypeBinding(match);
    expect(binding?.rawTypeName).toBe('Array');
    expect(binding?.declaredSpelling ?? match['@type-binding.type']?.text).toBe('Array');
    expect(elementTypeOf?.('Array', { kind: 'index' })).toBeUndefined();
  });

  it.each([
    ['class Array {}', 'Array<Item>', '', true],
    ['class ReadonlyArray {}', 'ReadonlyArray<Item>', '', true],
    ['const Array = class {};', 'Array<Item>', '', false],
    ['/** @template U */ const Array = class {};', 'Array<Item>', '', true],
    ['/** Example `@template U` */ const Array = class {};', 'Array<Item>', '', false],
    ['/** Example x@template U */ const Array = class {};', 'Array<Item>', '', false],
    ['const Array = 42;', 'Array<Item>', '', false],
    ['const Array = undefined;', 'Array<Item>', '', false],
    ['const Array = void 0;', 'Array<Item>', '', false],
    ['const Array = `text`;', 'Array<Item>', '', false],
    ['const Array = /text/u;', 'Array<Item>', '', false],
    ['/** @template U @typedef {{0: Other, item: U}} Array */', 'Array<Item>', '', true],
    ["/** @import { Array as Items } from './other.js' */", 'Array<Item>', '', false],
    ['/** @typedef {Other} Item */', 'Item[]', '', true],
    ['function other() { /** @typedef {Other} Item */ }', 'Array<Item>', '', false],
    ['class Array {}', 'Item[]', '', false],
    ['function other() { class Array {} }', 'Array<Item>', '', false],
    ['', 'Item[]', '@template {{save(): string}} Item', true],
    ['', 'Array<Item>', '@template Other, Item', true],
    ['', 'Item[]', '@template Other', false],
  ])('checks %s / %s / %s in its declaration scope', (declaration, type, tag, blocked) => {
    const source = `${declaration}\n/** ${tag} @param {${type}} xs */\nfunction call(xs) { xs[0].save(); }`;
    const match = emitJsScopeCaptures(source, 'scope.js').find(
      (entry) => entry['@type-binding.name']?.text === 'xs',
    );
    if (!match) throw new Error('Missing JSDoc parameter binding');
    const binding = interpretJsTypeBinding(match);
    expect(binding?.rawTypeName).toBe('Item');
    expect(binding?.declaredSpelling ?? match['@type-binding.type']?.text).toBe(
      blocked ? 'Item' : type,
    );
  });
});

it('keeps the ordinary field binding when its JSDoc container is shadowed', () => {
  const captures = emitJsScopeCaptures(
    `class Array {}
class Holder {
  constructor() {
    /** @type {Array<Item>} */
    this.entries = new Array();
  }
}`,
    'field.js',
  );
  const field = captures.find(
    (match) =>
      match['@type-binding.class-field'] && match['@type-binding.type']?.text === 'Array<Item>',
  );
  if (!field) throw new Error('Missing JSDoc field binding');
  expect(interpretJsTypeBinding(field)).toMatchObject({
    rawTypeName: 'Item',
    declaredSpelling: 'Item',
    source: 'annotation',
  });
});
