import { describe, expect, it } from 'vitest';
import { isGraphReference } from '../../src/core/llm/graph-reference';

describe('isGraphReference', () => {
  it.each(['id', 'name', 'filePath', 'entryPointId'])(
    'accepts any value of the field %s',
    (field) => {
      expect(isGraphReference(field, 'docs and notes; old')).toBe(true);
    },
  );

  it.each([
    'Function:src/my documents/service.ts:save',
    'Route:GET /health',
    'src/app/(shop)/[id]/page.tsx',
    'src/my documents/service.ts',
    'src/core/group',
  ])('recognizes %s under any name', (value) => {
    expect(isGraphReference('caller', value)).toBe(true);
    expect(isGraphReference('0', value)).toBe(true);
  });

  it.each([
    'export function save() { return 1; }',
    'function(a){return a/2}',
    'x'.repeat(5_000),
    'Reads the settings and/or the defaults of a project.',
    'Function: saves the order.',
    "import { save } from './shop/service.ts",
    '',
  ])('does not take other text for a reference: %#', (value) => {
    expect(isGraphReference('content', value)).toBe(false);
  });
});
