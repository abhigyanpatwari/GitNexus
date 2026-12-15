import { assert, describe, expect, it } from 'vitest';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../src/core/ingestion/languages/typescript.js';
import { lookupLexicalName } from 'gitnexus-shared';
import { finalizeScopeModel } from '../../../../src/core/ingestion/finalize-orchestrator.js';
import { bindsTypeParameter } from '../../../../src/core/ingestion/scope-resolution/scope/walkers.js';

describe('lexical type fact ownership', () => {
  it.each([
    'class Service { [key]<Item>(item: Item): Item { return item; } }',
    'interface Service { [key]<Item>(item: Item): Item }',
    'abstract class Service { abstract [key]<Item>(item: Item): Item }',
  ])('binds the generic parameter inside the computed method only: %s', (declaration) => {
    const parsed = extractParsedFile(
      typescriptProvider,
      'declare const key: unique symbol; interface Item {}\n' + declaration + '\nlet outer: Item;',
      'app.ts',
    )!;
    const indexes = finalizeScopeModel([parsed]);
    const sites = parsed.referenceSites.filter(
      (site) => site.kind === 'type-reference' && site.name === 'Item',
    );
    expect(sites.map((site) => bindsTypeParameter(site.inScope, 'Item', indexes))).toEqual([
      true,
      true,
      false,
    ]);
  });

  describe.each([
    { provider: typescriptProvider, extension: 'ts' },
    { provider: javascriptProvider, extension: 'js' },
  ])('$extension inferred writes', ({ provider, extension }) => {
    it.each([
      ['own receiver guard', 'while (box?.run()) { var box = {}; box.run = handler; }', true],
      [
        'another entry path',
        'while (again || box?.run()) { var box = {}; box.run = handler; }',
        false,
      ],
      [
        'literal allocation',
        'while (again) { /* fresh */ var box = { marker: 1 }; box.run = handler; }',
        true,
      ],
      [
        'initializer call',
        'while (again) { var box = { marker: box?.run() }; box.run = handler; }',
        false,
      ],
      [
        'a call before allocation',
        'while (again) { box?.run(); var box = {}; box.run = handler; }',
        false,
      ],
      [
        'independently initialized guard',
        'while (box?.run()) { var box = {}; box.run = handler; }',
        false,
        'box = {};',
      ],
    ] as const)(
      'records the loop range of a receiver with %s',
      (_case, loop, perIteration, setup = '') => {
        const source = ['function f(again, handler) {', setup, loop, '}'].join('\n');
        const parsed = extractParsedFile(provider, source, `app.${extension}`);
        assert.isDefined(parsed);
        const loopRange = { startLine: 3, startCol: 0, endLine: 3, endCol: loop.length };
        const definitions = parsed.localDefs.filter((def) => def.qualifiedName === 'box');
        expect(definitions.map((def) => [def.freshObject, def.freshObjectLoop])).toEqual([
          [true, perIteration ? loopRange : undefined],
        ]);
        const writes = parsed.referenceSites.filter((site) => site.propertyKey === 'run');
        expect(writes.map((site) => site.propertyOwner?.loop)).toEqual([loopRange]);
      },
    );

    it.each([
      {
        shape: 'an unresolved assignment',
        source: 'function f(a) { const swap = () => { a = evil; a.m(); }; }',
        inferred: undefined,
      },
      {
        shape: 'a chained constructor assignment',
        source:
          'const evil = new Map(); function f(a) { const swap = () => { a = evil; a.m(); }; }',
        inferred: 'Map',
      },
      {
        shape: 'a direct constructor assignment',
        source: 'function f(a) { const swap = () => { a = new Foo(); a.m(); }; }',
        inferred: 'Foo',
      },
      {
        shape: 'a module binding assignment',
        source: 'let a; const swap = () => { a = new Map(); a.m(); };',
        inferred: 'Map',
      },
    ])('resolves $shape to its declaration', ({ source, inferred }) => {
      const parsed = extractParsedFile(provider, source, `app.${extension}`)!;
      const site = parsed.referenceSites.find((entry) => entry.name === 'm')!;
      const owner = parsed.scopes.find((entry) =>
        entry.nameClaims?.some((claim) => claim.name === 'a'),
      )!;
      const selected = lookupLexicalName(
        site.inScope,
        'a',
        { scopes: { getScope: (id) => parsed.scopes.find((entry) => entry.id === id) } },
        { position: site.atRange, purpose: 'value' },
      );
      expect(selected.scope).toBe(owner);
      expect(selected.typeBinding?.rawName).toBe(inferred);
    });

    it('does not promote a closure write into an outer receiver fact', () => {
      const parsed = extractParsedFile(
        provider,
        'function f(a) { const swap = () => { a = new Foo(); }; a.m(); }',
        `app.${extension}`,
      )!;
      const site = parsed.referenceSites.find((entry) => entry.name === 'm')!;
      const selected = lookupLexicalName(
        site.inScope,
        'a',
        { scopes: { getScope: (id) => parsed.scopes.find((entry) => entry.id === id) } },
        { position: site.atRange, purpose: 'value' },
      );
      expect(selected.scope?.id).toBe(site.inScope);
      expect(selected.typeBinding).toBeUndefined();
    });
  });

  it.each([
    { provider: typescriptProvider, extension: 'ts', declaration: 'function f(a: Base)' },
    {
      provider: javascriptProvider,
      extension: 'js',
      declaration: '/** @param {Base} a */ function f(a)',
    },
  ])(
    'preserves the $extension declared receiver type across a closure write',
    ({ provider, extension, declaration }) => {
      const parsed = extractParsedFile(
        provider,
        `${declaration} { const swap = () => { a = new Foo(); a.inner(); }; a.outer(); }`,
        `app.${extension}`,
      )!;
      const owner = parsed.scopes.find((entry) =>
        entry.nameClaims?.some((claim) => claim.name === 'a'),
      )!;
      const declared = owner.typeBindings.get('a');
      expect(declared).toMatchObject({
        rawName: 'Base',
        source: 'parameter-annotation',
        lookupPurpose: 'type',
      });
      for (const name of ['inner', 'outer']) {
        const site = parsed.referenceSites.find((entry) => entry.name === name)!;
        const selected = lookupLexicalName(
          site.inScope,
          'a',
          { scopes: { getScope: (id) => parsed.scopes.find((entry) => entry.id === id) } },
          { position: site.atRange, purpose: 'value' },
        );
        expect(selected.scope).toBe(owner);
        expect(selected.typeBinding).toBe(declared);
      }
    },
  );

  it('keeps JSDoc parameter types in their declaring functions', () => {
    const parsed = extractParsedFile(
      javascriptProvider,
      `
/** @param {User} value */
function first(value) { value.save(); }
/** @param {Repo} value */
function second(value) { value.save(); }
`,
      'app.js',
    )!;
    const functions = parsed.scopes.filter((scope) => scope.kind === 'Function');
    expect(functions.map((scope) => scope.typeBindings.get('value')?.rawName)).toEqual([
      'User',
      'Repo',
    ]);
    expect(
      functions.every((scope) => scope.nameClaims?.some((claim) => claim.name === 'value')),
    ).toBe(true);
    expect(parsed.scopes.find((scope) => scope.kind === 'Module')!.typeBindings.has('value')).toBe(
      false,
    );
  });

  it.each([
    { provider: typescriptProvider, extension: 'ts', parameter: 'users: User[]' },
    { provider: javascriptProvider, extension: 'js', parameter: 'users' },
  ])(
    'keeps $extension loop element facts beside their lexical claims',
    ({ provider, extension, parameter }) => {
      const parsed = extractParsedFile(
        provider,
        `
function visit(${parameter}) {
  for (const user of users) { user.save(); }
}
`,
        `app.${extension}`,
      )!;
      const loop = parsed.scopes.find((scope) =>
        scope.nameClaims?.some((claim) => claim.name === 'user'),
      )!;
      expect(loop.kind).toBe('Block');
      expect(loop.typeBindings.has('user')).toBe(true);
      expect(
        parsed.scopes
          .filter((scope) => scope.id !== loop.id)
          .some((scope) => scope.typeBindings.has('user')),
      ).toBe(false);
    },
  );

  it.each([
    { provider: typescriptProvider, extension: 'ts', field: 'users: User[];' },
    { provider: javascriptProvider, extension: 'js', field: 'users = [];' },
  ])(
    'preserves $extension explicit member access in a loop element type',
    ({ provider, extension, field }) => {
      const parsed = extractParsedFile(
        provider,
        `
class Service {
  ${field}
  visit() { for (const user of this.users) { user.save(); } }
}
`,
        `app.${extension}`,
      )!;
      const loop = parsed.scopes.find((scope) =>
        scope.nameClaims?.some((claim) => claim.name === 'user'),
      )!;
      expect(loop.typeBindings.get('user')?.rawName).toBe('this.users');
    },
  );

  it.each([
    {
      provider: javascriptProvider,
      extension: 'js',
      declaration: 'local',
      source: 'const LIMIT = 3; function read() { return LIMIT; }',
    },
    {
      provider: javascriptProvider,
      extension: 'js',
      declaration: 'exported',
      source: 'export const LIMIT = 3; function read() { return LIMIT; }',
    },
    {
      provider: typescriptProvider,
      extension: 'ts',
      declaration: 'namespace',
      source:
        'export namespace Limits { export const LIMIT = 3; export function read() { return LIMIT; } }',
    },
  ])(
    'selects the exact $extension $declaration value declaration through its lexical claim',
    ({ provider, extension, source }) => {
      const parsed = extractParsedFile(provider, source, `app.${extension}`)!;
      const site = parsed.referenceSites.find(
        (site) => site.name === 'LIMIT' && site.kind === 'read',
      )!;
      const selected = lookupLexicalName(
        site.inScope,
        'LIMIT',
        {
          scopes: { getScope: (id) => parsed.scopes.find((scope) => scope.id === id) },
        },
        { position: site.atRange, purpose: 'value' },
      );
      expect(selected.status).toBe('resolved');
      expect(selected.bindings.some((binding) => binding.def.qualifiedName === 'LIMIT')).toBe(true);
    },
  );
});
