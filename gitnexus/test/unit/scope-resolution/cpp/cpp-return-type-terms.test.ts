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
    ['A<T>*', 'B<T>&', false],
    ['A<T>*', 'B<T>*', true],
    ['A<T>*&', 'B<T>&', true],
  ])('compare the end of %s and %s', (left, right, expected) => {
    expect(possiblySameReturnType(identity(left), identity(right))).toBe(expected);
  });

  it.each([
    ['std::is_integral<T>::value', 'is_integral<T>::value', true],
    ['std::is_integral<T>::value', 'std::is_floating_point<T>::value', false],
  ])('compare the conditions %s and %s', (left, right, expected) => {
    const guarded = (condition: string) => identity(`std::enable_if_t<${condition}, int>`);
    expect(possiblySameReturnType(guarded(left), guarded(right))).toBe(expected);
  });

  it.each([
    ['::a', '::b'],
    ['typename', ''],
  ])('keep the text of the literals "%s" and "%s"', (left, right) => {
    expect(possiblySameReturnType(callWith(left), callWith(left))).toBe(true);
    expect(possiblySameReturnType(callWith(left), callWith(right))).toBe(false);
  });
});
