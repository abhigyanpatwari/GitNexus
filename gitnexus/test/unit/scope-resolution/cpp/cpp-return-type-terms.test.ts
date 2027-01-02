import { describe, expect, it } from 'vitest';
import type { SymbolDefinition } from 'gitnexus-shared';
import {
  cppReturnTypeIdentity,
  possiblySameReturnType,
} from '../../../../src/core/ingestion/languages/cpp/return-type-terms.js';

const owner: SymbolDefinition = {
  nodeId: 'def:main.cpp#1:0:Function:make',
  filePath: 'main.cpp',
  type: 'Function',
  qualifiedName: 'make',
  typeParameters: [{ name: 'T' }],
};

const identity = (type: string) =>
  cppReturnTypeIdentity(type, owner, () => false, {
    definitions: { defs: new Map() },
    resolve: () => undefined,
    facts: () => undefined,
  }).text;

const callWith = (text: string) => identity(`decltype(call<T>("${text}"))`);

describe('C++ return types of two declarations', () => {
  it('can be equal if one of them is an expression that is not evaluated', () => {
    const unread = identity('decltype(value())');
    expect(possiblySameReturnType(unread, identity('int'))).toBe(true);
    expect(possiblySameReturnType(identity('T'), unread)).toBe(true);
    expect(possiblySameReturnType(unread, identity('decltype(other())'))).toBe(true);
  });

  it('differ if both of them are known', () => {
    expect(possiblySameReturnType(identity('int'), identity('char'))).toBe(false);
  });

  it.each([
    ['::a', '::b'],
    ['typename', ''],
  ])('keep the text of the literals "%s" and "%s"', (left, right) => {
    expect(possiblySameReturnType(callWith(left), callWith(left))).toBe(true);
    expect(possiblySameReturnType(callWith(left), callWith(right))).toBe(false);
  });
});
