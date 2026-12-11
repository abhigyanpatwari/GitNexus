import { expect, it } from 'vitest';
import { differentGoSignatures } from '../../../../src/core/ingestion/languages/go/index-signatures.js';

it.each([
  ['...int', 'int', true],
  ['int', '...int', true],
  ['...int', '...int', false],
  ['int', 'int', false],
] as const)(
  'compares %s with %s when required parameter counts are unavailable',
  (left, right, expected) => {
    const declaration = (parameter: string) => ({
      signature: { parameterCount: 1, parameterTypes: [parameter] },
    });
    expect(
      differentGoSignatures(
        declaration(left),
        declaration(right),
        (a, b) => a.element !== b.element,
      ),
    ).toBe(expected);
  },
);
