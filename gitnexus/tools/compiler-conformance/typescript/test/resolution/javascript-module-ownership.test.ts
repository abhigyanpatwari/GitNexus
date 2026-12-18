import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
describe('package ESM without static exports', () => {
  const result = useFixture('wrapper-format-without-esm-exports', {
    'package.json': '{"type":"module"}',
    'tsconfig.json': '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}',
    'mixed.ts':
      'var module = {}; module.exports = function privateTs() {}; export default function genuineTs() {} export function namedTs() {}',
    'typed.mts': `
      import chosenTs, { namedTs } from './mixed.js';
      import * as mixed from './mixed.js';
      export function typedUse(){ chosenTs(); namedTs(); mixed.privateTs(); }
    `,
  });
  it('keeps the ESM publications of a NodeNext TypeScript file with a local module variable', () => {
    const targets = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === 'Function:typed.mts:typedUse')
      .map(({ rel }) => rel.targetId)
      .sort();
    expect(targets).toEqual(['Function:mixed.ts:genuineTs', 'Function:mixed.ts:namedTs']);
  });
});
