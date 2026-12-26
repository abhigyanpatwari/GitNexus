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
import { providers } from '../../src/core/ingestion/languages/index.js';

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
    expect(index.byQualified.get('N.Box')?.node.startPosition.row).toBe(1);
    expect(index.byQualified.get('Box')?.node.startPosition.row).toBe(2);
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
