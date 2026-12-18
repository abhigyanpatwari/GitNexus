/**
 * A pointer to member is spelled with one `*` inside the type identity of an
 * enclosing function-pointer parameter, and each spelling stays distinct.
 */
import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Cpp from 'tree-sitter-cpp';
import { classifyCppParameterDeclaration } from '../../src/core/ingestion/languages/cpp/arity-metadata.js';

const parser = new Parser();
parser.setLanguage(Cpp);

/** The type identity of the first parameter declared in `source`. */
function identityOf(source: string): string | undefined {
  const param = parser.parse(source).rootNode.descendantsOfType('parameter_declaration')[0];
  return classifyCppParameterDeclaration(param, param.childForFieldName('type')?.text ?? '')
    .typeIdentity;
}

describe('pointer-to-member spelling in a function-pointer parameter type', () => {
  it.each([
    ['one member pointer', 'int O::* p', 'void(int O::*)'],
    ['member pointer before another parameter', 'int O::* p, int x', 'void(int O::*,int)'],
    ['pointer to a member pointer', 'int O::** p', 'void(int O::**)'],
    ['const member pointer', 'int O::* const p', 'void(int O::*)'],
    ['const pointer to a member pointer', 'int O::** const p', 'void(int O::**)'],
    ['reference to a member pointer', 'int O::*& p', 'void(int O::*&)'],
    ['member of a qualified owner', 'int N::O::* p', 'void(int N::O::*)'],
    ['plain pointer', 'int* p', 'void(int*)'],
  ])('%s', (_label, parameters, expected) => {
    expect(identityOf(`void f(void (*cb)(${parameters}));`)).toBe(expected);
  });

  it('keeps a top-level member pointer parameter as one pointer layer', () => {
    expect(identityOf('void f(int O::* p);')).toBe('int O::*');
  });

  it('distinguishes a member pointer from a pointer to a member pointer', () => {
    expect(identityOf('void f(void (*cb)(int O::* p));')).not.toBe(
      identityOf('void f(void (*cb)(int O::** p));'),
    );
  });
});
