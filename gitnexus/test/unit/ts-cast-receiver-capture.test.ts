/**
 * TypeScript hands a cast receiver to the resolver as `(Type) operand`, with
 * stacked casts peeled to the value underneath — but only within the peeling
 * bound; past it the receiver is left as written, so no assertion decides it.
 */

import { describe, it, expect } from 'vitest';
import { emitTsScopeCaptures } from '../../src/core/ingestion/languages/typescript/index.js';

/** The receiver text of the `save` call in `src`. */
function saveReceiver(src: string): string | undefined {
  return emitTsScopeCaptures(src, 'main.ts').find(
    (match) => match['@reference.name']?.text === 'save',
  )?.['@reference.receiver']?.text;
}

const stacked = (count: number) =>
  `declare const u: object;\n(u${' as unknown'.repeat(count)} as Repo).save();\n`;

describe('TypeScript cast receiver capture', () => {
  it.each([
    ['declare const x: unknown;\n(x as User).save();\n', '(User) x'],
    ['declare const x: unknown;\n(<Repo>x).save();\n', '(Repo) x'],
    ['(new /* chosen */ Repo() as unknown as Other).save();\n', '(Other) new   Repo()'],
    ["declare const o: { owner: unknown };\n(o['owner'] as Repo).save();\n", '(Repo) o.owner'],
  ])('rewrites %j as %j', (src, receiver) => {
    expect(saveReceiver(src)).toBe(receiver);
  });

  it('peels stacked casts up to the bound', () => {
    expect(saveReceiver(stacked(8))).toBe('(Repo) u');
  });

  it('leaves the receiver as written past the bound', () => {
    expect(saveReceiver(stacked(9))).toBe(`u${' as unknown'.repeat(9)} as Repo`);
  });
});
