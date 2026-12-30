import { describe, expect, it } from 'vitest';
import { preprocessCsharpConditionalDirectives } from '../../src/core/ingestion/languages/csharp/conditional-directive-preprocess.js';

const lines = (...text: string[]) => text.join('\n');
const else_ = ' '.repeat('#else'.length);

describe('preprocessCsharpConditionalDirectives', () => {
  it.each([
    [
      'members',
      lines('class A {', '#if X', '  int a;', '#else', '  int b;', '#endif', '}'),
      lines('class A {', '#if X', '  int a;', else_, '  int b;', '#endif', '}'),
    ],
    [
      'statements, with Windows line endings',
      'class A { void M() {\r\n#if X\r\n  F();\r\n#else // old\r\n  G();\r\n#endif\r\n} }',
      `class A { void M() {\r\n#if X\r\n  F();\r\n${' '.repeat('#else // old'.length)}\r\n  G();\r\n#endif\r\n} }`,
    ],
    [
      'every arm of an #elif chain',
      lines('#if X', 'class A {}', '#elif Y', 'class B {}', '#else', 'class C {}', '#endif'),
      lines('#if X', 'class A {}', ' '.repeat(7), 'class B {}', else_, 'class C {}', '#endif'),
    ],
    [
      'a group nested in an #else arm',
      lines('#if X', '#else', '#if Y', 'class B {}', '#else', 'class C {}', '#endif', '#endif'),
      lines('#if X', else_, '#if Y', 'class B {}', else_, 'class C {}', '#endif', '#endif'),
    ],
    [
      'the last group of a file-scoped namespace, and one before it',
      lines('#if X', 'using P;', '#else', 'using Q;', '#endif', 'namespace N;', '#if X') +
        lines('', 'class A {}', '#else', 'class B {}', '#endif', ''),
      lines('#if X', 'using P;', else_, 'using Q;', '#endif', 'namespace N;', '#if X') +
        lines('', 'class A {}', else_, 'class B {}', '#endif', ''),
    ],
  ])('opens %s', (_, source, expected) => {
    expect(preprocessCsharpConditionalDirectives(source)).toBe(expected);
    expect(preprocessCsharpConditionalDirectives(expected)).toBe(expected);
  });

  // Both arms would leave an unmatched brace, a second base list or a missing comma.
  it.each([
    ['class headers', lines('#if X', 'class A : P {', '#else', 'class A : Q {', '#endif', '}')],
    ['base lists', lines('class A', '#if X', ' : P', '#else', ' : Q', '#endif', '{ }')],
    ['namespace headers', lines('#if X', 'namespace A;', '#else', 'namespace B;', '#endif')],
    [
      'statement headers',
      lines('class A { void M() {', '#if X', 'if (a) {', '#else', 'if (b) {', '#endif', '} } }'),
    ],
    ['arguments', lines('class A { int x = F(', '#if X', '1', '#else', '2', '#endif', ');', '}')],
  ])('leaves split %s to the grammar', (_, source) => {
    expect(preprocessCsharpConditionalDirectives(source)).toBe(source);
  });

  it('ignores directives in strings and comments', () => {
    const source = lines('class A {', '  string s = @"', '#else', '";', '/*', '#else', '*/', '}');
    expect(preprocessCsharpConditionalDirectives(source)).toBe(source);
  });
});
