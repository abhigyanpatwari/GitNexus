/**
 * An fn declared in an impl or trait method's body is an item of its own: it
 * cannot name the outer `Self` (E0401), so it gets no receiver binding and is
 * no method.
 */
import { describe, it, expect } from 'vitest';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/index.js';
import { extract } from '../../../../src/core/ingestion/scope-extractor.js';
import { rustProvider } from '../../../../src/core/ingestion/languages/rust.js';

const SOURCE = `pub struct Widget;
impl Widget {
    pub fn outer(&self) -> u32 {
        fn helper() -> u32 { 5 }
        helper()
    }
    pub fn make() -> Self {
        fn build() -> u32 { 6 }
        let _ = build();
        Widget
    }
}
pub trait Shape {
    fn area(&self) -> u32 {
        fn unit() -> u32 { 1 }
        unit()
    }
}
`;

describe('Rust fns nested in associated fns', () => {
  const parsed = extract(emitRustScopeCaptures(SOURCE, 'src/lib.rs'), 'src/lib.rs', rustProvider);

  it('binds a receiver only in associated fns of an impl', () => {
    const bound = parsed.scopes
      .filter((scope) => [...scope.typeBindings.values()].some((tb) => tb.source === 'self'))
      .flatMap((scope) => scope.ownedDefs.map((def) => def.qualifiedName))
      .sort();
    expect(bound).toEqual(['make', 'outer']);
  });

  it('keeps the nested fns plain functions', () => {
    const typeOf = (name: string) => parsed.localDefs.find((d) => d.qualifiedName === name)?.type;
    expect(['helper', 'build', 'unit'].map(typeOf)).toEqual(['Function', 'Function', 'Function']);
  });
});
