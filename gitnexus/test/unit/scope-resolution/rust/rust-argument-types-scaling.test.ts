/**
 * Argument typing reads the bindings in scope at each call. Collecting them by
 * rescanning every statement of every enclosing block made a block of n calls
 * cost n² (2,000 calls took seconds); the `let` facts are now collected once
 * per block, a call reads only the names its arguments use, and a `let`'s type
 * is resolved once, so a chain of `let x = x;` shadows is not re-walked by
 * every call after it.
 */
import { describe, it, expect } from 'vitest';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/index.js';
import { MAX_RATIO, measureScaling } from '../../../helpers/r-argument-scaling.js';

const SHAPES = {
  'no bindings': () => `    f(x, x);`,
  'independent lets': (i: number) =>
    `    let v${i}: Unit = Unit;\n    let w${i} = v${i}.clone();\n    f(w${i}, x);`,
  'a dependent shadow chain': () => `    let x = x;\n    f(x, x);`,
} as const;

function block(calls: number, statement: (i: number) => string): string {
  const body = Array.from({ length: calls }, (_, i) => statement(i)).join('\n');
  return `pub struct Unit;\nfn f(_a: Unit, _b: Unit) {}\npub fn big(x: Unit) {\n${body}\n}\n`;
}

function argumentTypes(source: string): string[] {
  return emitRustScopeCaptures(source, 'src/lib.rs')
    .map((match) => match['@reference.parameter-types']?.text)
    .filter((types): types is string => types !== undefined);
}

describe('Rust argument typing at scale', () => {
  it.each(Object.entries(SHAPES))('types each argument at its call (%s)', (_name, statement) => {
    expect(argumentTypes(block(3, statement))).toEqual(Array(3).fill('["Unit","Unit"]'));
  });

  it.each(Object.entries(SHAPES))(
    'grows linearly with the calls in one block (%s)',
    (_name, statement) => {
      const { small, large, ratio, smallN, largeN } = measureScaling(
        (source) => () => argumentTypes(source),
        (n) => block(n, statement),
      );
      // The answer at both sizes, so an early return cannot pass as fast.
      expect(small).toEqual(Array(smallN).fill('["Unit","Unit"]'));
      expect(large).toEqual(Array(largeN).fill('["Unit","Unit"]'));
      // Four times the calls: about 4x when linear, 16x when quadratic.
      expect(ratio).toBeLessThan(MAX_RATIO);
    },
    120_000,
  );
});
