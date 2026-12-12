/**
 * The owner path an out-of-line C++ member definition writes (`void N::Box::save()`),
 * resolved against the namespaces and unnamed namespace blocks that enclose it.
 */
import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Cpp from 'tree-sitter-cpp';
import {
  findCppFunctionDeclarator,
  resolveCppDetachedOwnerName,
  unwrapCppQualifiedNameNode,
} from '../../src/core/ingestion/languages/cpp/detached-member-owner.js';
import type { SyntaxNode } from '../../src/core/ingestion/utils/ast-helpers.js';

const parser = new Parser();
parser.setLanguage(Cpp);

/** The owner of the last function definition in `source`. */
const ownerOf = (source: string): string | undefined => {
  const definitions = parser.parse(source).rootNode.descendantsOfType('function_definition');
  return resolveCppDetachedOwnerName(definitions[definitions.length - 1]);
};

/** A stand-in node: only the members the resolver reads. */
const stub = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}): SyntaxNode =>
  ({
    childForFieldName: (name: string) => fields[name] ?? null,
    childCount: 0,
    child: () => null,
    ...extra,
  }) as unknown as SyntaxNode;

/** A stand-in `void Item::go() {}` under `parent`, optionally without the name's leaf. */
const stubDefinition = (parent: SyntaxNode, withLeaf = true): SyntaxNode => {
  const leaf = stub({}, { type: 'identifier', text: 'go' });
  const qualified = stub(
    { scope: { text: 'Item' }, ...(withLeaf ? { name: leaf } : {}) },
    { type: 'qualified_identifier', text: 'Item::go' },
  );
  const declarator = stub({ declarator: qualified }, { type: 'function_declarator' });
  return stub({ declarator }, { type: 'function_definition', parent });
};

describe('resolveCppDetachedOwnerName', () => {
  it.each([
    ['void Box::save() {}', 'Box'],
    ['namespace N { void Box::save() {} }', 'N.Box'],
    ['namespace N { void N::Box::save() {} }', 'N.Box'],
    ['namespace A { namespace B { void B::Box::save() {} } }', 'A.B.Box'],
    ['namespace A { namespace B { void A::Box::save() {} } }', 'A.B.A.Box'],
    ['namespace A::B { void A::B::Box::save() {} }', 'A.B.Box'],
    ['namespace N { void ::Box::save() {} }', 'Box'],
    ['void N::Box<int>::save() {}', 'N.Box<int>'],
    ['void Box<N::T>::save() {}', 'Box<N::T>'],
    ['void Wrap<(1 > 2)>::f() {}', 'Wrap<(1 > 2)>'],
    ['void Outer<int, bool>::Inner::m() {}', 'Outer<int,bool>.Inner'],
    ['void ::Outer<int, bool>::Inner::m() {}', 'Outer<int,bool>.Inner'],
    ['void N::Outer<int, bool>::Inner<char, long>::m() {}', 'N.Outer<int,bool>.Inner<char, long>'],
    ['void Box<N::T>::Inner::m() {}', 'Box<N.T>.Inner'],
    ['void Outer::Inner::~Inner() {}', 'Outer.Inner'],
    ['int* Box::get() { return 0; }', 'Box'],
    ['int** Box::get() { return 0; }', 'Box'],
    ['int& Box::get() { return x; }', 'Box'],
    ['int (*Box::get()) { return 0; }', 'Box'],
    ['int (Box::get)() { return 0; }', 'Box'],
    ['Box Box::operator+(const Box&) { return *this; }', 'Box'],
    ['namespace { namespace N { void Box::f() {} } }', '@anon1.N.Box'],
    ['namespace { namespace { void Box::f() {} } }', '@anon1.@anon1.Box'],
  ])('%s -> %s', (source, owner) => {
    expect(ownerOf(source)).toBe(owner);
  });

  it.each([
    'void free() {}',
    'int* free() { return 0; }',
    'int& free() { return x; }',
    'int (&Box::get())[4] { return a; }',
    'void ::free() {}',
  ])('has no owner for %s', (source) => {
    expect(ownerOf(source)).toBeUndefined();
  });

  it('only resolves function definitions', () => {
    const root = parser.parse('struct Box { void save(); };').rootNode;
    const struct = root.descendantsOfType('struct_specifier')[0];
    expect(resolveCppDetachedOwnerName(struct)).toBeUndefined();
  });

  describe('in unnamed namespaces', () => {
    it.each([
      ['namespace { struct Item {}; }\nnamespace { void Item::go() {} }', '@anon1.Item'],
      [
        'namespace { int x; }\nnamespace { struct Item {}; }\nnamespace { void Item::go() {} }',
        '@anon2.Item',
      ],
      [
        'namespace { struct Item; }\nnamespace { struct Item {}; }\nnamespace { void Item::go() {} }',
        '@anon2.Item',
      ],
      ['namespace { int x; }\nnamespace { void Item::go() {} }', '@anon2.Item'],
      ['int x;\nnamespace { struct Item {}; }\nnamespace { void Item::go() {} }', '@anon1.Item'],
      [
        'namespace { struct { int a; }; struct Item {}; }\nnamespace { void Item::go() {} }',
        '@anon1.Item',
      ],
      [
        'namespace { template <class T> struct Box { void go(); }; }\n' +
          'namespace { template <class T> void Box<T>::go() {} }',
        '@anon1.Box<T>',
      ],
      [
        'namespace { struct Item {}; struct Item {}; }\nnamespace { struct Item {}; }\n' +
          'namespace { void Item::go() {} }',
        '@anon1.Item',
      ],
    ])('%s -> %s', (source, owner) => {
      expect(ownerOf(source)).toBe(owner);
    });

    it('answers from the block alone when it has no parent or tree', () => {
      const block = stub({}, { type: 'namespace_definition', parent: null, startIndex: 0 });
      expect(resolveCppDetachedOwnerName(stubDefinition(block))).toBe('@anon1.Item');
    });
  });

  it('skips an enclosing type without a name', () => {
    const unnamed = stub({}, { type: 'struct_specifier', parent: null });
    expect(resolveCppDetachedOwnerName(stubDefinition(unnamed))).toBe('Item');
  });

  it('stops at a qualified name without a leaf', () => {
    const root = stub({}, { type: 'translation_unit', parent: null });
    expect(resolveCppDetachedOwnerName(stubDefinition(root, false))).toBe('Item');
  });
});

describe('declarator lookups without fields', () => {
  it('finds the function declarator among the children', () => {
    const real = parser
      .parse('void Box::save() {}')
      .rootNode.descendantsOfType('function_declarator')[0];
    const children = [stub({}, { type: 'primitive_type' }), real];
    const definition = stub({}, { childCount: 2, child: (i: number) => children[i] });
    expect(findCppFunctionDeclarator(definition)).toBe(real);
    expect(findCppFunctionDeclarator(stub({}))).toBeNull();
  });

  it('finds the qualified leaf among the children', () => {
    const leaf = stub({}, { type: 'identifier', text: 'go' });
    const qualified = stub({}, { type: 'qualified_identifier', childCount: 1, child: () => leaf });
    expect(unwrapCppQualifiedNameNode(qualified)).toBe(leaf);
    expect(unwrapCppQualifiedNameNode(stub({}, { type: 'qualified_identifier' }))).toBeNull();
  });
});
