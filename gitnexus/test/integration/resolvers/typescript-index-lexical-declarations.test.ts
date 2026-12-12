import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const source = `export class User { save() { return 'user'; } }
export class Address { save() { return 'address'; } }
export interface Bag<T> { [key: number]: Address }
export function accepted(xs: Bag<User>) { return xs[0].save(); }
export function rejected(xs: Bag<User>) { return xs['bad'].save(); }
export function local() {
  interface Bag<T> { [key: string]: User }
  function inside(xs: Bag<Address>) { return xs['word'].save(); }
  return inside;
}
{
  interface Bag<T> { [key: string]: User }
  function block(xs: Bag<Address>) { return xs['word'].save(); }
}
export function arrowIndex(xs: User[]) { return xs[() => 0].save(); }
export function objectIndex(xs: User[]) { return xs[{}].save(); }
export function functionIndex(xs: User[]) { return xs[function () { return 0; }].save(); }`;

describe('TypeScript index signatures in lexical scopes', () => {
  const result = useFixture(
    'typescript-index-lexical-declarations',
    { 'app.ts': source, 'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }) },
    { workerPoolSize: 1, skipGraphPhases: true },
  );
  it('uses the signature owned by each lexical declaration', () => {
    const calls = getRelationships(result(), 'CALLS').filter(({ target }) => target === 'save');
    expect(
      calls.map(({ source, rel }) => [source, rel.targetId]).sort(([a], [b]) => a.localeCompare(b)),
    ).toEqual([
      ['accepted', 'Method:app.ts:Address.save#0'],
      ['block', 'Method:app.ts:User.save#0'],
      ['inside', 'Method:app.ts:User.save#0'],
    ]);
    expect(result().resolutionOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'suppressed',
          reason: 'receiver-unresolved',
          name: 'save',
          range: expect.objectContaining({ startLine: 5 }),
        }),
      ]),
    );
  });
});

describe('TypeScript module augmentation ownership', () => {
  const result = useFixture(
    'ts-index-signature-augmentation',
    {
      'blue.ts': `export class User { save() { return 1; } }
export class Other { save() { return 2; } }
export interface Bag<T> { [k: number]: User }
export function accepted(xs: Bag<Other>) { return xs[0].save(); }
export function rejected(xs: Bag<Other>) { return xs['no'].save(); }
{ interface Bag<T> { [k: string]: Other } }`,
      'red.ts': 'export interface Bag<T> {}',
      'augment.ts': "import './red'; declare module './red' { interface Bag<T> { flag: boolean } }",
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );
  it('resolves an unrelated export even when another module augments its own namesake', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
    expect(calls.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
      ['accepted', 'Method:blue.ts:User.save#0'],
    ]);
    expect(
      result().resolutionOutcomes?.some(
        (outcome) =>
          outcome.kind === 'suppressed' && outcome.name === 'save' && outcome.range.startLine === 5,
      ),
    ).toBe(true);
  });
});
