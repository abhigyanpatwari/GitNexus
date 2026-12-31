/**
 * Out-of-line and receiver methods find their class through one index per
 * tree. The index keeps the first class/struct in DFS order per name, skips
 * executable bodies, and is built once: further lookups cost no child scans,
 * and the one build grows linearly with the file.
 */
import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Cpp from 'tree-sitter-cpp';
import { SupportedLanguages } from 'gitnexus-shared';
import { classNodeIndex } from '../../src/core/ingestion/workers/class-node-index.js';
import { findClassNodeByQualifiedName } from '../../src/core/ingestion/workers/member-owner.js';
import { providers } from '../../src/core/ingestion/languages/index.js';
import { cppNamespaceFunctionSuffix } from '../../src/core/ingestion/languages/cpp/namespace-function.js';

const parser = new Parser();
parser.setLanguage(Cpp);
const cpp = providers[SupportedLanguages.CPlusPlus];

function countingScans<T>(root: Parser.SyntaxNode, run: () => T): { result: T; scans: number } {
  let proto = Object.getPrototypeOf(root);
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'namedChildren')) {
    proto = Object.getPrototypeOf(proto);
  }
  const original = Object.getOwnPropertyDescriptor(proto, 'namedChildren');
  const read = original?.get;
  if (original === undefined || read === undefined)
    throw new Error('namedChildren getter not found');
  let scans = 0;
  Object.defineProperty(proto, 'namedChildren', {
    ...original,
    get() {
      scans++;
      return read.call(this);
    },
  });
  try {
    return { result: run(), scans };
  } finally {
    Object.defineProperty(proto, 'namedChildren', original);
  }
}

const classes = (count: number) =>
  Array.from({ length: count }, (_, i) => `  struct C${i} { void m(); };`).join('\n');

describe('classNodeIndex', () => {
  it('keeps the first class in DFS order and skips function bodies', () => {
    const tree = parser.parse(`void f() { struct Box {}; }
namespace N { struct Box {}; }
struct Box {};
`);
    const index = classNodeIndex(tree.rootNode, cpp);
    expect(index.byName.get('Box')?.startPosition.row).toBe(1);
    expect(index.byQualified.get('N.Box')?.startPosition.row).toBe(1);
    expect(index.byQualified.get('Box')?.startPosition.row).toBe(2);
  });

  it('finds the union that owns a detached method in the correct namespace', () => {
    const tree = parser.parse(`
      namespace A { union U { int a; }; }
      namespace B { union U { int b; int read() const; }; }
      int B::U::read() const { return b; }
    `);
    const definition = tree.rootNode.lastNamedChild;
    if (!definition) throw new Error('Missing out-of-line method definition');
    const owner = findClassNodeByQualifiedName(definition, cpp);
    expect(owner?.type).toBe('union_specifier');
    expect(owner?.id).toBe(classNodeIndex(tree.rootNode, cpp).byQualified.get('B.U')?.id);
    expect(owner?.text).toContain('int b;');
  });

  it.each([true, false])(
    'separates the primary from a specialization (specialization first: %s)',
    (first) => {
      const primary = 'template<class T> struct Box { T value; void read(); };';
      const special = 'template<> struct Box<int> { int item; void read(); };';
      const tree = parser.parse(`
      namespace N {
        template<class T> struct Box;
        ${first ? special : primary}
        ${first ? primary : special}
        template<class T> void Box<T>::read() {}
        void Box<int>::read() {}
      }
    `);
      const [generic, concrete] = tree.rootNode.descendantsOfType('function_definition');
      const owner = (node: Parser.SyntaxNode) => findClassNodeByQualifiedName(node, cpp);
      expect(owner(generic)?.text).toContain('T value;');
      expect(owner(concrete)?.text).toContain('int item;');
    },
  );

  it('prefers a definition to an earlier declaration in both owner indexes', () => {
    const tree = parser.parse(`
      union U;
      struct S;
      class C;
      union U { int value; int read() const; };
      struct S {};
      class C {};
      union U;
      int U::read() const { return value; }
    `);
    const index = classNodeIndex(tree.rootNode, cpp);
    for (const name of ['U', 'S', 'C']) {
      const node = index.byName.get(name);
      expect(node?.childForFieldName('body')).toBeTruthy();
      expect(index.byQualified.get(name)?.id).toBe(node?.id);
    }
    const definition = tree.rootNode.lastNamedChild;
    if (!definition) throw new Error('Missing out-of-line method definition');
    expect(findClassNodeByQualifiedName(definition, cpp)?.text).toContain('int value;');
  });

  it('is built once per tree, so repeated lookups add no child scans', () => {
    const tree = parser.parse(`namespace N {\n${classes(200)}\n}\n`);
    const first = countingScans(tree.rootNode, () => classNodeIndex(tree.rootNode, cpp));
    const again = countingScans(tree.rootNode, () => {
      for (let i = 0; i < 1000; i++) classNodeIndex(tree.rootNode, cpp);
    });
    expect(first.result.byQualified.size).toBe(200);
    expect(first.scans).toBeGreaterThan(0);
    expect(again.scans).toBe(0);
  });

  it('builds in scans linear in the number of classes', () => {
    const scansFor = (count: number) => {
      const tree = parser.parse(`namespace N {\n${classes(count)}\n}\n`);
      return countingScans(tree.rootNode, () => classNodeIndex(tree.rootNode, cpp)).scans;
    };
    const [s100, s200, s400] = [scansFor(100), scansFor(200), scansFor(400)];
    expect(s400 - s200).toBe(2 * (s200 - s100));
  });
});

describe('namespace function identities', () => {
  const suffix = (node: Parser.SyntaxNode) =>
    cppNamespaceFunctionSuffix(node, cpp.classExtractor?.qualifyScopeName);

  it('separates equal signatures, preserving unrelated overloads and global functions', () => {
    const tree = parser.parse(`
      void read() {}
      namespace A { void read() {} void read(int) {} }
      namespace B::Inner {
        void read() {}
        void read(int) {}
        void read(double) {}
      }
      namespace A { void read(char) {} }
    `);
    const functions = tree.rootNode.descendantsOfType('function_definition');
    expect(functions.map(suffix)).toEqual([
      undefined,
      '#0~namespace:A',
      '#1~int~namespace:A',
      '#0~namespace:B.Inner',
      '#1~int~namespace:B.Inner',
      undefined,
      undefined,
    ]);
  });

  it('shares one namespace scan between callers without walking class or function bodies', () => {
    const tree = parser.parse(`
      #ifdef ENABLED
      namespace A { void run() { struct Local { void run() {} }; } }
      #endif
      namespace B { void run() {} struct C { void run() {} }; }
    `);
    const [a, local, b, member] = tree.rootNode.descendantsOfType('function_definition');
    const first = countingScans(tree.rootNode, () => suffix(a));
    expect(first.result).toBe('#0~namespace:A');
    expect(first.scans).toBeGreaterThan(0);
    const repeat = countingScans(tree.rootNode, () => [b, member, local].map(suffix));
    expect(repeat.result).toEqual(['#0~namespace:B', undefined, undefined]);
    expect(repeat.scans).toBe(0);
  });
});
