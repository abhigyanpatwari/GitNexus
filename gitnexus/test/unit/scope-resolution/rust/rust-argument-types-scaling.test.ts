/**
 * Argument typing reads the bindings in scope at each call. Collecting them by
 * rescanning every statement of every enclosing block made a block of n calls
 * cost n² (2,000 calls took seconds); the `let` facts are now collected once
 * per block, and a call reads only the names its arguments use.
 */
import { describe, it, expect } from 'vitest';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/index.js';

function block(calls: number, withLets: boolean): string {
  const body = Array.from({ length: calls }, (_, i) =>
    withLets
      ? `    let v${i}: Unit = Unit;\n    let w${i} = v${i}.clone();\n    f(w${i}, x);`
      : `    f(x, x);`,
  ).join('\n');
  return `pub struct Unit;\nfn f(_a: Unit, _b: Unit) {}\npub fn big(x: Unit) {\n${body}\n}\n`;
}

function argumentTypes(source: string): string[] {
  return emitRustScopeCaptures(source, 'src/lib.rs')
    .map((match) => match['@reference.parameter-types']?.text)
    .filter((types): types is string => types !== undefined);
}

function fastest(source: string): number {
  let best = Infinity;
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    emitRustScopeCaptures(source, 'src/lib.rs');
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

describe('Rust argument typing at scale', () => {
  it('types each argument from the binding in scope at its call', () => {
    const types = argumentTypes(block(3, true));
    expect(types).toEqual(Array(3).fill('["Unit","Unit"]'));
  });

  it.each([false, true])('grows linearly with the calls in one block (lets: %s)', (withLets) => {
    const small = fastest(block(1000, withLets));
    const large = fastest(block(4000, withLets));
    // Four times the calls: about 4x when linear, 16x when quadratic.
    expect(large / small).toBeLessThan(9);
  });
});
