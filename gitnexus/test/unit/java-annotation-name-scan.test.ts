import { describe, expect, it } from 'vitest';
import { writtenJavaAnnotationNames } from '../../src/core/ingestion/languages/java/lombok-workspace-proof.js';
import { fastestWithin, timeWork } from '../helpers/timing-attempts.js';

const names = (source: string) => [...writtenJavaAnnotationNames(source)].map((a) => a.name);

describe('writtenJavaAnnotationNames', () => {
  it.each([
    { shape: 'a plain annotation', source: '@Data\nclass A {}', expected: ['Data'] },
    { shape: 'a block comment after @', source: '@/*c*/Value class A {}', expected: ['Value'] },
    {
      shape: 'block comments around the dots',
      source: '@lombok/*a*/./* b ** c */Data class A {}',
      expected: ['lombok.Data'],
    },
    {
      shape: 'line comments between the parts',
      source: '@lombok // why\n  .experimental // more\n  .SuperBuilder\nclass A {}',
      expected: ['lombok.experimental.SuperBuilder'],
    },
    {
      shape: 'CRLF line endings',
      source: '@lombok // why\r\n.Data\r\nclass A {}',
      expected: ['lombok.Data'],
    },
    {
      shape: 'a lone CR after a line comment',
      source: '@ // note\rData class Model {}',
      expected: ['Data'],
    },
    {
      shape: 'CRLF after a line comment',
      source: '@ // note\r\nData class Model {}',
      expected: ['Data'],
    },
    {
      shape: 'a URL in the trailing comment',
      source: '@Slf4j // see https://a.b/c//d\nclass A {}',
      expected: ['Slf4j'],
    },
    // A comment runs to the end of its line, so no name is read out of it.
    { shape: 'a name only inside a comment', source: '@ // x Data\n(', expected: [] },
  ])('reads $shape', ({ source, expected }) => {
    expect(names(source)).toEqual(expected);
  });

  // #4447: each extra `/` or block comment doubled the ways a failed match could split the
  // comments, so a 70-slash separator line after an annotation never finished. These sizes
  // take seconds per attempt with the old pattern and microseconds with the fixed one.
  it.each([
    {
      shape: 'a separator line of slashes',
      source: `@Slf4j\n${'/'.repeat(46)}\npublic class Hang {}\n`,
      expected: ['Slf4j'],
    },
    {
      shape: 'a run of block comments',
      source: `@Data ${'/* x */ '.repeat(26)}\npublic class Hang {}\n`,
      expected: ['Data'],
    },
  ])('scans an annotation followed by $shape in linear time', ({ source, expected }) => {
    const { ms, value } = fastestWithin(1_000, () => timeWork(() => () => names(source)));
    expect(ms).toBeLessThan(1_000);
    expect(value).toEqual(expected);
  });
});
