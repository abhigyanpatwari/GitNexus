/**
 * An out-of-line C++ member inside an unnamed namespace finds its owner through a
 * per-parent index of the sibling unnamed blocks, built once per parent. The
 * child-list scans must therefore stay constant as the number of members (or of
 * unrelated declarations) grows, and rise only with the number of sibling blocks.
 */
import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Cpp from 'tree-sitter-cpp';
import { resolveCppDetachedOwnerName } from '../../src/core/ingestion/languages/cpp/detached-member-owner.js';

const parser = new Parser();
parser.setLanguage(Cpp);

function measure(members: number, unrelated: number, blocks: number) {
  let source = 'namespace {\n';
  for (let i = 0; i < members; i++) source += `  struct T${i} { void go(); };\n`;
  for (let i = 0; i < unrelated; i++) source += `  int u${i};\n`;
  source += '}\n';
  for (let b = 0; b < blocks; b++) source += `namespace { int pad${b}; }\n`;
  source += 'namespace {\n';
  for (let i = 0; i < members; i++) source += `  void T${i}::go() {}\n`;
  source += '}\n';
  const tree = parser.parse(source, undefined, { bufferSize: 1 << 24 });
  const definitions = tree.rootNode.descendantsOfType('function_definition');

  let proto = Object.getPrototypeOf(tree.rootNode);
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
    const owners = definitions.map((d) => resolveCppDetachedOwnerName(d));
    return { scans, owners };
  } finally {
    Object.defineProperty(proto, 'namedChildren', original);
  }
}

describe('C++ out-of-line owners in unnamed namespaces', () => {
  it('scan a constant number of child lists as members and unrelated declarations grow', () => {
    const base = measure(250, 0, 0).scans;
    expect(base).toBeGreaterThan(0);
    for (const [members, unrelated] of [
      [500, 0],
      [2000, 0],
      [500, 4000],
    ]) {
      const { scans, owners } = measure(members, unrelated, 0);
      expect(scans).toBe(base);
      expect(owners).toEqual(Array.from({ length: members }, (_, i) => `@anon1.T${i}`));
    }
  });

  it('add one scan per unrelated sibling block', () => {
    const without = measure(500, 0, 0).scans;
    expect(measure(500, 0, 100).scans - without).toBe(100);
    expect(measure(500, 0, 400).scans - without).toBe(400);
  });
});
