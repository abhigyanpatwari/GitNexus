import { describe, expect, it } from 'vitest';
import { buildScopeModel } from '../../../helpers/scope-model.js';
import {
  expandedSpreadArity,
  indexTsCallArguments,
  tsReceiverCallSite,
} from '../../../../src/core/ingestion/languages/typescript/call-arguments.js';
import { typescriptScopeResolver } from '../../../../src/core/ingestion/languages/typescript/scope-resolver.js';
import { encodeReceiverChain } from '../../../../src/core/ingestion/utils/receiver-chain-codec.js';

it('keeps the overloaded producer only for a usable indexed receiver', () => {
  const { parsed, scopes, sites } = buildScopeModel(
    typescriptScopeResolver,
    `class User { save() {} }
     class Factory {
       make(flag: number): User[];
       make(flag: string): string[];
       make(flag: number | string): User[] | string[] { return []; }
     }
     function run(items: Factory[]) { items[0].make(1)[0].save(); }`,
    'app.ts',
  );
  const captureSideChannel =
    typescriptScopeResolver.languageProvider.collectCaptureSideChannel?.('app.ts');
  const outer = sites.find((site) => site.kind === 'call' && site.name === 'save');
  if (!outer) throw new Error('Expected an indexed call');
  const producer = (receiverChain: string | undefined) => {
    const copy = { ...outer, receiverChain };
    const referenceSites = sites.map((site) => (site === outer ? copy : site));
    indexTsCallArguments([{ ...parsed, captureSideChannel, referenceSites }], scopes);
    return tsReceiverCallSite?.(copy, scopes)?.name;
  };
  expect(producer(outer.receiverChain)).toBe('make');
  expect(producer(encodeReceiverChain('items', [{ kind: 'index' }]))).toBeUndefined();
  const rejected = encodeReceiverChain('items', [{ kind: 'index', operand: { kind: 'rejected' } }]);
  expect(rejected).toBeDefined();
  expect(producer(rejected)).toBeUndefined();
});

it('checks a fluent base signature only when no override hides it', () => {
  const { parsed, scopes, sites } = buildScopeModel(
    typescriptScopeResolver,
    `class Base { step(n: number) { return this; } finish() {} }
     class Override extends Base { step() { return new Base(); } }
     class Typed extends Base { step(): Base { return new Base(); } }
     class Inherited extends Base {}
     function overridden(value: Override) { value.step().finish(); }
     function typed(value: Typed) { value.step().finish(); }
     function inherited(value: Inherited) { value.step().finish(); }`,
    'fluent.ts',
  );
  const base = parsed.localDefs.find((def) => def.qualifiedName === 'Base');
  if (!base) throw new Error('Expected a base class');
  const indexes = {
    ...scopes,
    methodDispatch: {
      ...scopes.methodDispatch,
      mroFor: (id: typeof base.nodeId) => (id === base.nodeId ? [] : [base.nodeId]),
    },
  };
  const captureSideChannel =
    typescriptScopeResolver.languageProvider.collectCaptureSideChannel?.('fluent.ts');
  indexTsCallArguments([{ ...parsed, captureSideChannel }], indexes);
  const producers = sites
    .filter((site) => site.kind === 'call' && site.name === 'finish')
    .map((site) => tsReceiverCallSite?.(site, indexes)?.name);
  expect(producers).toEqual([undefined, undefined, 'step']);
});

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
