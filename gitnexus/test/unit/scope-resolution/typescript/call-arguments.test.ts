import { describe, expect, it } from 'vitest';
import { buildScopeModel } from '../../../helpers/scope-model.js';
import { expandedSpreadArity } from '../../../../src/core/ingestion/languages/typescript/call-arguments.js';
import { typescriptScopeResolver } from '../../../../src/core/ingestion/languages/typescript/scope-resolver.js';

describe('indexed spread arity without argument types', () => {
  const model = buildScopeModel(
    typescriptScopeResolver,
    `function invoke(pair: readonly [number, string], empty: [], maybe: [number?], rest: number[]) {
      use(...pair, true, ...empty);
    }`,
    'input.ts',
  );
  const call = model.sites.find((site) => site.kind === 'call' && site.name === 'use');
  if (!call) throw new Error('Expected an extracted call site');
  const { argumentTypes: _types, ...site } = call;

  it('counts fixed tuples and ordinary arguments from call evidence alone', () => {
    expect(
      expandedSpreadArity(site, model.scopes, [{ spread: 'pair' }, 'true', { spread: 'empty' }]),
    ).toBe(3);
    expect(expandedSpreadArity(site, model.scopes, [{ spread: 'empty' }])).toBe(0);
  });

  it('leaves the length open for optional, unbounded or missing spreads', () => {
    for (const spread of ['maybe', 'rest', 'missing', null]) {
      expect(
        expandedSpreadArity(site, model.scopes, [{ spread: 'pair' }, { spread }]),
      ).toBeUndefined();
    }
  });
});
