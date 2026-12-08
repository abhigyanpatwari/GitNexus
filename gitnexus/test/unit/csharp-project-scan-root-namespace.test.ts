import { describe, it, expect } from 'vitest';
import { CSHARP_ROOT_NAMESPACE_RE } from '../../src/core/ingestion/languages/csharp/project-scan.js';

// The scanner trims the capture, so the observable result is `exec(...)?.[1]?.trim()`. The expected
// values below are what the previous, backtracking-prone pattern produced for the same inputs.
const observed = (re: RegExp, text: string) => re.exec(text)?.[1]?.trim();

const cases: [string, string, string | undefined][] = [
  ['plain value', '<RootNamespace>Acme.App</RootNamespace>', 'Acme.App'],
  [
    'value in a project',
    '<Project><PropertyGroup><RootNamespace>A.B</RootNamespace></PropertyGroup></Project>',
    'A.B',
  ],
  ['surrounding spaces', '<RootNamespace>  Acme.App  </RootNamespace>', 'Acme.App'],
  ['surrounding newlines and tabs', '<RootNamespace>\n\t Acme\r\n</RootNamespace>', 'Acme'],
  ['inner whitespace kept', '<RootNamespace> A B </RootNamespace>', 'A B'],
  ['whitespace only', '<RootNamespace>   </RootNamespace>', ''],
  ['single character', '<RootNamespace>X</RootNamespace>', 'X'],
  [
    'first of two tags',
    '<RootNamespace>One</RootNamespace><RootNamespace>Two</RootNamespace>',
    'One',
  ],
  ['empty element', '<RootNamespace></RootNamespace>', undefined],
  ['self-closing', '<RootNamespace />', undefined],
  ['unterminated', '<RootNamespace>Acme.App', undefined],
  ['nested markup in value', '<RootNamespace>A<b/>C</RootNamespace>', undefined],
  ['wrong closing tag', '<RootNamespace>A</Other>', undefined],
  ['case differs', '<rootnamespace>A</rootnamespace>', undefined],
  ['no tag', '<Project />', undefined],
  [
    'second tag valid after an invalid one',
    '<RootNamespace></RootNamespace><RootNamespace>B</RootNamespace>',
    'B',
  ],
];

describe('CSHARP_ROOT_NAMESPACE_RE', () => {
  it.each(cases)('%s', (_name, text, expected) => {
    expect(observed(CSHARP_ROOT_NAMESPACE_RE, text)).toBe(expected);
  });

  it.each([
    ['whitespace run after the opening tag', '<RootNamespace>' + ' '.repeat(50_000)],
    ['whitespace run then a stray tag', '<RootNamespace>' + ' '.repeat(50_000) + '<'],
    ['near-match with a long value', '<RootNamespace>' + 'a'.repeat(50_000) + '</RootNamespac>'],
    ['many opening tags', '<RootNamespace> '.repeat(5_000)],
  ])('rejects %s in linear time', (_name, text) => {
    const started = performance.now();
    expect(CSHARP_ROOT_NAMESPACE_RE.exec(text)).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });
});
