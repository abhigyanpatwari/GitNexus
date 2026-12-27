import { parseAndExtractMethods } from '../../../../../test/helpers/has-method.js';
import { describe, it, expect, beforeAll, useFixture } from '../../../support/fixtures.js';
import Parser from 'tree-sitter';
import { loadParser, loadLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

let parser: Parser;

beforeAll(async () => {
  parser = await loadParser();
});

describe('HAS_METHOD integration — Rust: impl + trait', () => {
  beforeAll(async () => {
    await loadLanguage(SupportedLanguages.Rust);
  });

  it('methods link to impl vs trait nodes', () => {
    const code = `
trait Drawable {
    fn draw(&self);
    fn resize(&self, w: u32, h: u32);
}

struct Circle {
    radius: f64,
}

impl Circle {
    fn new(radius: f64) -> Circle {
        Circle { radius }
    }

    fn area(&self) -> f64 {
        3.14 * self.radius * self.radius
    }
}
`;
    const results = parseAndExtractMethods(parser, code, SupportedLanguages.Rust, 'src/shapes.rs');

    // Trait methods should be enclosed by the trait
    const traitDraw = results.find((r) => r.name === 'draw');
    if (traitDraw) {
      expect(traitDraw.enclosingClassId).toBe('Trait:src/shapes.rs:Drawable');
    }

    const traitResize = results.find((r) => r.name === 'resize');
    if (traitResize) {
      expect(traitResize.enclosingClassId).toBe('Trait:src/shapes.rs:Drawable');
    }

    // Impl methods should be enclosed by the impl block
    const implNew = results.find((r) => r.name === 'new');
    if (implNew) {
      expect(implNew.enclosingClassId).toBe('Impl:src/shapes.rs:Circle');
    }

    const implArea = results.find((r) => r.name === 'area');
    if (implArea) {
      expect(implArea.enclosingClassId).toBe('Impl:src/shapes.rs:Circle');
    }
  });

  it('standalone functions do not get HAS_METHOD', () => {
    const code = `
fn helper() -> bool {
    true
}

struct Foo;

impl Foo {
    fn bar(&self) {}
}
`;
    const results = parseAndExtractMethods(parser, code, SupportedLanguages.Rust, 'src/lib.rs');

    const helper = results.find((r) => r.name === 'helper');
    expect(helper).toBeDefined();
    expect(helper!.enclosingClassId).toBeNull();

    const bar = results.find((r) => r.name === 'bar');
    if (bar) {
      expect(bar.enclosingClassId).toBe('Impl:src/lib.rs:Foo');
    }
  });
});

describe('Rust trait implementation ownership (#4810)', () => {
  const result = useFixture('rust-trait-owners', {
    'src/other.rs': 'pub struct Remote;',
    'src/lib.rs': `
mod other;
use other::Remote;
trait Speak { fn speak(&self); }
struct Plain;
enum Choice { A }
struct Wrap<T>(T);
impl Speak for Plain { fn speak(&self) {} }
impl Speak for Choice { fn speak(&self) {} }
impl Speak for Remote { fn speak(&self) {} }
impl<T> Speak for Wrap<T> { fn speak(&self) {} }
impl Speak for &Plain { fn speak(&self) {} }
impl Speak for u64 { fn speak(&self) {} }
impl Speak for Vec<u8> { fn speak(&self) {} }
impl Choice { fn own(&self) {} }
mod a {
    struct S<T>(T);
    impl<T> super::Speak for S<T> { fn speak(&self) {} }
}
mod b {
    struct S<T>(T);
    impl<T> super::Speak for S<T> { fn speak(&self) {} }
}
struct Local;
use self::Local as Alias;
impl Speak for Alias { fn speak(&self) {} }
mod refs {
    struct T;
    struct mutT;
    impl super::Speak for &mut T { fn speak(&self) {} }
    impl super::Speak for &mutT { fn speak(&self) {} }
}
trait Announce { fn speak(&self); }
impl Announce for Vec<u8> { fn speak(&self) {} }
`,
  });

  it('connects every implementation to a real owner', () => {
    const { graph } = result();
    const edges = Array.from(graph.iterRelationshipsByType('HAS_METHOD'));
    const owners = edges.map(({ sourceId, targetId }) => {
      expect(graph.getNode(sourceId)).toBeDefined();
      const target = graph.getNode(targetId);
      return [sourceId, target?.properties.name, target?.properties.startLine];
    });
    expect(owners).toHaveLength(16);
    expect(owners, 'Each receiver must own the method at its source line').toEqual(
      expect.arrayContaining([
        ['Trait:src/lib.rs:Speak', 'speak', 3],
        ['Struct:src/lib.rs:Plain', 'speak', 7],
        ['Enum:src/lib.rs:Choice', 'speak', 8],
        ['Struct:src/other.rs:Remote', 'speak', 9],
        ['Impl:src/lib.rs:<Wrap<T> as Speak>', 'speak', 10],
        ['Impl:src/lib.rs:<&Plain as Speak>', 'speak', 11],
        ['Impl:src/lib.rs:<u64 as Speak>', 'speak', 12],
        ['Impl:src/lib.rs:<Vec<u8> as Speak>', 'speak', 13],
        ['Trait:src/lib.rs:Announce', 'speak', 32],
        ['Impl:src/lib.rs:<Vec<u8> as Announce>', 'speak', 33],
        ['Impl:src/lib.rs:Choice', 'own', 14],
        ['Impl:src/lib.rs:a.<S<T> as super::Speak>', 'speak', 17],
        ['Impl:src/lib.rs:b.<S<T> as super::Speak>', 'speak', 21],
        ['Struct:src/lib.rs:Local', 'speak', 25],
        ['Impl:src/lib.rs:refs.<&mut T as super::Speak>', 'speak', 29],
        ['Impl:src/lib.rs:refs.<&mutT as super::Speak>', 'speak', 30],
      ]),
    );
  });
});

describe('Rust block-local trait implementations', () => {
  const result = useFixture('rust-local-trait-owners', {
    'src/lib.rs': `
trait Run { fn run(&self); }
fn first() {
    struct Local;
    impl Run for Vec<Local> { fn run(&self) {} }
}
fn second() {
    struct Local;
    impl Run for Vec<Local> { fn run(&self) {} }
}
`,
  });

  it('keeps each method on the impl in its own block', () => {
    const { graph } = result();
    const owners = Array.from(graph.iterRelationshipsByType('HAS_METHOD'))
      .filter(({ sourceId }) => graph.getNode(sourceId)?.label === 'Impl')
      .map(({ sourceId, targetId }) => [
        graph.getNode(sourceId)?.properties.startLine,
        graph.getNode(targetId)?.properties.startLine,
      ]);
    expect(owners).toHaveLength(2);
    expect(owners).toEqual(
      expect.arrayContaining([
        [4, 4],
        [8, 8],
      ]),
    );
  });
});

describe('Rust qualified trait receivers', () => {
  const result = useFixture('rust-qualified-trait-owners', {
    'src/lib.rs': `
trait Run { fn run(&self); }
struct T;
mod other { pub struct T; pub struct Unique; }
impl Run for other::T { fn run(&self) {} }
impl Run for other::Unique { fn run(&self) {} }
struct S; mod nested { pub struct S; }
impl Run for nested::S { fn run(&self) {} }
mod first { pub struct Item; }
struct Item;
impl Run for first::Item { fn run(&self) {} }
`,
  });

  it('does not attach a qualified method to an unrelated short name', () => {
    const { graph } = result();
    const owners = Array.from(graph.iterRelationshipsByType('HAS_METHOD'))
      .filter(({ sourceId }) => graph.getNode(sourceId)?.label === 'Struct')
      .map(({ sourceId, targetId }) => [graph.getNode(sourceId)?.properties.startLine, targetId]);
    // Only the unambiguous receiver can be linked, regardless of declaration order.
    expect(owners).toEqual([[3, 'Function:src/lib.rs:other::Unique.run#0']]);
  });
});
