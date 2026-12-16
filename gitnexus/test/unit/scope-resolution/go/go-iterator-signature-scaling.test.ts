import { expect, it, vi } from 'vitest';
import type { TypeRef } from 'gitnexus-shared';
import { getGoParser } from '../../../../src/core/ingestion/languages/go/query.js';
import { goIteratorSignatureAt } from '../../../../src/core/ingestion/languages/go/range-iterator.js';

it.each([32, 64])('indexes %i iterator parameter signatures once per declaration', (count) => {
  const types = Array.from({ length: count }, (_, n) => `func(func([${n}]Item) bool)`);
  const parameters = types.map((type, n) => `p${n} ${type}`).join(', ');
  const source = `package main\ntype Item struct{}\nfunc walk(${parameters}) {}\nfunc main(){println(${count})}\n`;
  const root = getGoParser().parse(source).rootNode;
  const ref: TypeRef = {
    rawName: 'func',
    source: 'parameter-annotation',
    declaredAtScope: 'walk',
    lookupPosition: { startLine: 3, startCol: 0 },
  };
  const read = vi.spyOn(String.prototype, 'charAt');
  let found: (string | undefined)[];
  let reads: number;
  try {
    found = types.map((type) => goIteratorSignatureAt(root, ref, type)?.text);
    reads = read.mock.calls.length;
  } finally {
    read.mockRestore();
  }
  expect(found).toEqual(types);
  expect(reads).toBeLessThanOrEqual(source.length * 8);
});
