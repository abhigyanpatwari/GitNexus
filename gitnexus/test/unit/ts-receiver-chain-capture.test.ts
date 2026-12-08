/**
 * U5 — TypeScript emits `@reference.receiver-chain` for a receiver that is
 * itself an expression, for calls and field reads/writes.
 *
 * Pins the chain data consumed by compound receiver resolution.
 */

import { describe, it, expect, vi } from 'vitest';
import { emitTsScopeCaptures } from '../../src/core/ingestion/languages/typescript/index.js';
import { getTsParser } from '../../src/core/ingestion/languages/typescript/query.js';

/** The chain captures produced for a source, keyed by the member being called. */
function chainsFor(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of emitTsScopeCaptures(src, 'main.ts')) {
    const chain = match['@reference.receiver-chain'];
    const name = match['@reference.name'];
    if (chain === undefined || name === undefined) continue;
    out[name.text] = chain.text;
  }
  return out;
}

const MODELS = `class Address { save(): void {} }
class User { name = ''; address = new Address(); save(): void {} }
class Service {
  getUser(): User { return new User(); }
  getTyped<T>(): User { return new User(); }
}
declare const svc: Service;
declare const repos: User[];
`;

describe('TypeScript receiver-chain capture', () => {
  it.each([8, 64])('walks a linear number of preceding statements for %i index uses', (count) => {
    const source =
      'class User { save() {} }\nfunction keys(v: User[], k: number) {\n' +
      'v[k].save();\n'.repeat(count) +
      '}\n';
    const tree = getTsParser().parse(source);
    let prototype = Object.getPrototypeOf(tree.rootNode);
    while (prototype && !Object.hasOwn(prototype, 'previousNamedSibling')) {
      prototype = Object.getPrototypeOf(prototype);
    }
    const reads = vi.spyOn(prototype, 'previousNamedSibling', 'get');
    try {
      const captures = emitTsScopeCaptures(source, 'probe.ts', tree);
      const chains = captures
        .filter((match) => match['@reference.name']?.text === 'save')
        .map((match) => match['@reference.receiver-chain']?.text);
      expect(chains).toEqual(Array(count).fill('3|v|ibk'));
      // Allow several passes over the block, while detecting a full prefix scan per use.
      expect(reads.mock.calls.length).toBeLessThanOrEqual(4 * count);
    } finally {
      reads.mockRestore();
    }
  });

  it('emits a chain for a plain call-chain receiver', () => {
    expect(chainsFor(`${MODELS}\nsvc.getUser().save();\n`)).toMatchObject({
      save: '2|svc|cgetUser',
    });
  });

  it('emits a mixed call/field chain base-first', () => {
    expect(chainsFor(`${MODELS}\nsvc.getUser().address.save();\n`)).toMatchObject({
      save: '2|svc|cgetUser|faddress',
    });
  });

  it('emits a chain for an optional-chained receiver — one of the shapes that resolves to nothing today', () => {
    expect(chainsFor(`${MODELS}\nsvc?.getUser().save();\n`)).toMatchObject({
      save: '2|svc|cgetUser',
    });
  });

  it('emits a chain for an explicit-type-argument receiver', () => {
    expect(chainsFor(`${MODELS}\nsvc.getTyped<User>().save();\n`)).toMatchObject({
      save: '2|svc|cgetTyped',
    });
  });

  it.each(['0', '"0"', '0x0'])('keeps the numeric property key of %s in the index step', (key) => {
    expect(chainsFor(`${MODELS}\nrepos[${key}].save();\n`)).toMatchObject({
      save: '3|repos|iln:p:0',
    });
  });

  it('emits one index step per subscript, so a nested container is not flattened', () => {
    // `User[][]` reduces to the same `User` a single `User[]` does, so the STEP
    // COUNT is the only thing that distinguishes `nested[0]` (still a container)
    // from `nested[0][1]` (an element).
    const src = `${MODELS}\ndeclare const nested: User[][];\nnested[0][1].save();\n`;
    expect(chainsFor(src)).toMatchObject({ save: '3|nested|iln:p:0|iln:p:1' });
  });

  it('emits no chain for a bare-name receiver — there is nothing to fold', () => {
    expect(chainsFor(`${MODELS}\nconst u = new User();\nu.save();\n`)).toEqual({});
  });

  it('emits a chain for property reads and writes', () => {
    const matches = emitTsScopeCaptures(
      `${MODELS}\nsvc.getUser().name = 'x';\nconst n = svc.getUser().name;\n`,
      'main.ts',
    );
    for (const kind of ['@reference.read.member', '@reference.write.member']) {
      const members = matches.filter(
        (match) => match[kind] !== undefined && match['@reference.name']?.text === 'name',
      );
      expect(members).not.toHaveLength(0);
      for (const member of members)
        expect(member['@reference.receiver-chain']?.text).toBe('2|svc|cgetUser');
    }
  });

  it('does not encode field receivers without a named base or beyond the depth limit', () => {
    const chains = chainsFor(
      `${MODELS}\nnew User().address.name = 'x';\nconst n = svc.getUser().address.address.address.name;\n`,
    );
    expect(chains).not.toHaveProperty('name');
  });

  it('emits a plain string payload, so the capture stays structured-clone safe', () => {
    const chains = chainsFor(`${MODELS}\nsvc.getUser().save();\n`);
    expect(typeof chains.save).toBe('string');
  });

  it('emits NO chain past MAX_CHAIN_DEPTH rather than a truncated one', () => {
    // `extractMixedChain` reports no base receiver when it stops early, and a
    // partial chain is missing exactly the head that decides the final type —
    // encoding it would turn an untypeable receiver into a wrongly-typed one.
    const deep = `${MODELS}
class C5 { e(): C5 { return this; } f(): void {} }
declare const a: C5;
a.e().e().e().e().f();
`;
    expect(chainsFor(deep)).not.toHaveProperty('f');
  });
});
