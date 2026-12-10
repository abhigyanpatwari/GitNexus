import { describe, expect, it } from 'vitest';
import { getSwiftParser } from '../../../../src/core/ingestion/languages/swift/query.js';
import { swiftInitializerType } from '../../../../src/core/ingestion/languages/swift/binding-initializer.js';

function initializer(source: string, declaration: string): string | undefined {
  const root = getSwiftParser().parse(source).rootNode;
  const variable = root
    .descendantsOfType('property_declaration')
    .find((node) => node.childForFieldName('name')?.text === declaration);
  expect(variable).toBeDefined();
  return swiftInitializerType(variable!.childForFieldName('value'))?.text;
}

describe('Swift written initializer types', () => {
  it('keeps both layers of a conditional cast to an optional array', () => {
    expect(initializer('func probe(_ value: Any) { let cast = value as? [Int]? }', 'cast')).toBe(
      '[Int]??',
    );
  });

  it('uses the tuple component of the local declaration that shadows an array parameter', () => {
    expect(
      initializer(
        'func probe(_ xs: [Int], _ pair: ([String], Int)) { do { let (xs, _) = pair; let first = xs.first } }',
        'first',
      ),
    ).toBe('String?');
  });

  it('stops at a tuple local even when its initializer has no known type', () => {
    expect(
      initializer(
        'func probe(_ xs: [Int]) { do { let (xs, _) = makePair(); let first = xs.first } }',
        'first',
      ),
    ).toBeUndefined();
  });

  it('reads the unwrapped array through a shorthand optional binding', () => {
    expect(
      initializer('func probe(_ xs: [Int]?) { if let xs { let first = xs.first } }', 'first'),
    ).toBe('Int?');
  });
});
