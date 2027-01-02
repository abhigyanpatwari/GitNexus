import { describe, expect, it } from 'vitest';
import { cppTemplateSignature } from '../../../../src/core/ingestion/languages/cpp/template-signature.js';

/** A template with one type parameter and a guard that could not be read. */
const signature = (name: string, guard: readonly string[], defaultType?: string) =>
  cppTemplateSignature(
    {
      typeParameters: [{ name, ...(defaultType && { defaultType }) }],
      templateConstraints: {
        templateParams: [name],
        expr: { kind: 'unknown' },
        leadingClauseTokens: guard,
      },
    },
    [name],
  );

describe('C++ templates that name their parameters differently', () => {
  it('have one signature', () => {
    expect(signature('T', ['Fits', '<', 'T', '>'])).toEqual(
      signature('U', ['Fits', '<', 'U', '>']),
    );
  });

  it.each([
    ['"T"', '"U"'],
    ["'T'", "'U'"],
    ['L"T"', 'L"U"'],
  ])('differ if their guards contain the literals %s and %s', (left, right) => {
    const guard = (literal: string) => ['named', '(', literal, ')'];
    expect(signature('T', guard(left))).not.toEqual(signature('U', guard(right)));
    expect(signature('T', guard(left))).toEqual(signature('U', guard(left)));
  });

  it('keep a literal prefix that is also the name of a parameter', () => {
    expect(signature('L', ["L'a'"])).toEqual(signature('T', ["L'a'"]));
  });

  it('have one signature if only one of them supplies the default', () => {
    expect(signature('T', [], 'int')).toEqual(signature('U', []));
  });
});
