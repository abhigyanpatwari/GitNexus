import { expect, it } from 'vitest';
import { getCsharpParser } from '../../../../src/core/ingestion/languages/csharp/query.js';
import { constantIntegerValue } from '../../../../src/core/ingestion/languages/csharp/argument-evidence.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

it.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp)).each([
  ['4_294_967_295U', '4294967295'],
  ['1U', '1'],
  ['(uint)4_294_967_295U', '4294967295'],
  ['checked((uint)0)', '0'],
  ['((uint)3)', '3'],
  ['(1U)', '1'],
  ['+1U', '1'],
  ['-0U', '0'],
  ['-1U', '-1'],
  ['-4_294_967_295u', '-4294967295'],
  ['-0xFFFF_FFFFU', '-4294967295'],
  ['-0b1010U', '-10'],
  ['-4_294_967_296U', undefined],
  ['-1UL', undefined],
  ['-9_223_372_036_854_775_808L', '-9223372036854775808'],
  ['(ulong)1', undefined],
  ['(1UL)', undefined],
  ['4_294_967_296U', undefined],
  ['0x1_0000_0000u', undefined],
  ['1UL', undefined],
  ['4_294_967_296L', '4294967296'],
])('checks the implicit conversion of %s to long', (written, expected) => {
  const tree = getCsharpParser().parse(`class C { const long Limit = ${written}; }`);
  const initializer = tree.rootNode.descendantsOfType('variable_declarator')[0]?.lastNamedChild;
  expect(initializer).toBeDefined();
  expect(constantIntegerValue('long', initializer)).toBe(expected);
});
