import { describe, expect, it } from 'vitest';
import {
  extractBalancedBraces,
  jsDocImportBindings,
  jsDocImportNames,
  jsDocTagText,
  joinJsDocLines,
  splitCommaList,
} from '../../../../src/core/ingestion/languages/javascript/jsdoc-arrays.js';

/**
 * These helpers replace three regular expressions that backtracked on long
 * runs of whitespace. Each row is what the expression they replace returned.
 */
describe('JSDoc text helpers', () => {
  it('stops broken constraints at the next tag and skips quoted tag characters', () => {
    expect(extractBalancedBraces('{Item @template T}', 0)).toBeNull();
    const type = `import('./@scope/model.js').List<'@template'>`;
    expect(extractBalancedBraces('{' + type + '} T', 0)).toEqual({
      content: type,
      end: type.length + 2,
    });
  });

  it('declines a quoted constraint opened by an invalid escape and keeps Unicode names', () => {
    const malformed = String.raw`{ \'a' } T`;
    expect(extractBalancedBraces(malformed, 0)).toBeNull();
    const name = String.raw`{\u0041} T`;
    expect(extractBalancedBraces(name, 0)?.content).toBe(String.raw`\u0041`);
  });

  it('skips import-like text inside a braced type and retains the following tag', () => {
    const text = String.raw`/** @param {{label: 'it\'s } @import { Wrong } from "./other" '}} opts
 * @import { Item as Local } from "./model"
 */`;
    expect([...jsDocImportBindings(text)]).toEqual(['{ Item as Local }']);
    expect([...jsDocImportNames(text)]).toEqual(['Local']);
  });

  it('keeps real import names after inline and fenced examples', () => {
    const text = [
      '/** Example `@import { Wrong } from "x"`',
      ' * ```js',
      ' * @import { Wrong as Other } from "x"',
      ' * ```',
      ' * @import { Item as Local, User } from "x"',
      ' */',
    ].join('\n');
    expect([...jsDocImportNames(text)]).toEqual(['Local', 'User']);
  });

  it.each([
    "@param options.kind {'TAG'}",
    "@arg [kind] {'TAG'}",
    "@param {string} [kind='TAG']",
    "@typedef {Object} Options @property {'TAG'} kind",
    "@type {'TAG'",
    "@type ['TAG']",
    "@satisfies Box<'TAG'>",
    "@type (value: 'TAG') => string",
    "@extends {Base<'TAG'>}",
    "@implements ns.Base<'TAG'>",
  ])('keeps quoted imports out of %s', (tag) => {
    const type = tag.replace('TAG', ' @import { Wrong } from "./other" ');
    const text = '/** ' + type + ' @import { Right } from "./model" */';
    expect([...jsDocImportNames(text)]).toEqual(['Right']);
  });

  it.each(['@public', "@example {'", "@type {string} '", '@type {broken'])(
    'keeps a separate import after %s',
    (prefix) => {
      const text = '/** ' + prefix + ' @import { Right } from "./model" */';
      expect([...jsDocImportNames(text)]).toEqual(['Right']);
    },
  );

  it.each<[string, boolean]>([
    ['```` ````', false],
    ['```` ```', true],
    ['````\n * ```\n *', true],
    ['```\n * `` ```', true],
    ['`code\u2028', false],
    ['`code\u2029', false],
    ['`code\r\n *', true],
  ])('matches TypeScript tag visibility after %j', (prefix, visible) => {
    const text = '/** ' + prefix + ' @import { Item } from "x" */';
    expect(jsDocTagText(text)).toBe(visible ? text : text.replace('@', ' '));
    expect([...jsDocImportNames(text)]).toEqual(visible ? ['Item'] : []);
  });

  it('requires a tag boundary while retaining compact documentation markers', () => {
    const text = [
      '/**@import { First } from "one"',
      ' * A name@import { Wrong } from "x"',
      ' * ``@import { StillWrong } from "x"``',
      ' *@import { Last } from "two"',
      ' */',
    ].join('\n');
    expect([...jsDocImportNames(text)]).toEqual(['First', 'Last']);
  });
  it.each([
    ["@import { Array } from 'x'", ['{ Array }']],
    ['@import {X as Array}   from "y"', ['{X as Array}']],
    // The capture ends at the first `from` that a quote follows.
    ["@import a from b from 'x'", ['a from b']],
    // With one space the word after the tag is the binding list itself.
    ["@import from 'x'", []],
    ["@import  from 'x'", ['']],
    // A tag ends at the next `@`.
    ["@import { A } @see from 'x'", []],
    ["@import { A } from 'a' @import { B } from 'b'", ['{ A }', '{ B }']],
    ["@import\n * { Array }\n * from 'm'", ['* { Array }\n *']],
    ['no tag here', []],
  ])('reads the bindings of %j', (text, bindings) => {
    expect([...jsDocImportBindings(text)]).toEqual(bindings);
  });

  it.each([
    ['/**\n * @template T, U\n */', '/** @template T, U /'],
    // Several blank lines before the star collapse with it.
    ['a\n\n   * b', 'a b'],
    // Whitespace before the line break stays; a line without a star stays.
    ['x \n * y', 'x  y'],
    ['a\n  b', 'a\n  b'],
    // The star takes one following whitespace character, also a line break.
    ['\n *\n * x', '  * x'],
    ['a * b', 'a * b'],
  ])('joins the continuation lines of %j', (text, joined) => {
    expect(joinJsDocLines(text)).toBe(joined);
  });

  it.each([
    ['T, U', ['T', 'U']],
    ['T ,U', ['T', 'U']],
    // Only the whitespace around a comma goes; the outer ends stay.
    [' T,U ', [' T', 'U ']],
    ['T,  ,U', ['T', '', 'U']],
    [',', ['', '']],
    ['T', ['T']],
  ])('splits %j at its commas', (list, names) => {
    expect(splitCommaList(list)).toEqual(names);
  });

  it('stays fast on long runs of whitespace', () => {
    const started = performance.now();
    expect([...jsDocImportBindings(`@import ${' '.repeat(200_000)}x`)]).toEqual([]);
    expect(joinJsDocLines(`${'\n'.repeat(200_000)}x`)).toHaveLength(200_001);
    expect(splitCommaList(`${' '.repeat(200_000)}x`)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
