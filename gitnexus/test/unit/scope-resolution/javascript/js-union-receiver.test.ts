/**
 * Unit tests for JavaScript JSDoc multi-member union interpretation and
 * `ScopeResolver.selectReceiverTypeOwner` resolution (#1646).
 */

import { describe, it, expect } from 'vitest';
import { syntheticCapture } from '../../../../src/core/ingestion/utils/ast-helpers.js';
import { interpretJsTypeBinding } from '../../../../src/core/ingestion/languages/javascript/interpret.js';
import { javascriptScopeResolver } from '../../../../src/core/ingestion/languages/javascript/scope-resolver.js';
import {
  parseJsUnionArms,
  stripOuterBalancedParens,
} from '../../../../src/core/ingestion/languages/javascript/union-receiver.js';

function fakeNode(text: string) {
  return {
    text,
    startPosition: { row: 0, column: 0 },
    endPosition: { row: 0, column: text.length },
  } as unknown as Parameters<typeof syntheticCapture>[1];
}

function interpretType(rawType: string, name = 'actor') {
  const nameNode = fakeNode(name);
  const typeNode = fakeNode(rawType);
  return interpretJsTypeBinding({
    '@type-binding.name': syntheticCapture('@type-binding.name', nameNode, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', typeNode, rawType),
    '@type-binding.parameter': syntheticCapture('@type-binding.parameter', nameNode, '1'),
  });
}

describe('jsdoc union receivers — interpretJsTypeBinding', () => {
  it('preserves multi-member union spellings while dropping nullish arms', () => {
    expect(interpretType('User | Admin')?.rawTypeName).toBe('User|Admin');
    expect(interpretType('User | Admin | null')?.rawTypeName).toBe('User|Admin');
    expect(interpretType('undefined | User | Admin')?.rawTypeName).toBe('User|Admin');
  });

  it('unwraps parenthesized unions and reduces parenthesized nullables', () => {
    expect(interpretType('(User | Admin)')?.rawTypeName).toBe('User|Admin');
    expect(interpretType('(User) | (Admin)')?.rawTypeName).toBe('User|Admin');
    expect(interpretType('(User | null)')?.rawTypeName).toBe('User');
    expect(interpretType('(User)')?.rawTypeName).toBe('User');
    expect(interpretType('User')?.rawTypeName).toBe('User');
    expect(interpretType('null | undefined')?.rawTypeName).toBe('null | undefined');
  });

  it('strips qualifiers per arm without truncating earlier arms', () => {
    expect(interpretType('ns.User | ns.Admin')?.rawTypeName).toBe('User|Admin');
    expect(interpretType('ns.User | ns.Admin')?.declaredSpelling).toBe('ns.User | ns.Admin');
    expect(interpretType('ns.User | Admin')?.rawTypeName).toBe('User|Admin');
    expect(interpretType('ns.User | Admin')?.declaredSpelling).toBe('ns.User | Admin');
    expect(interpretType('(ns.User | other.Admin | null)')?.rawTypeName).toBe('User|Admin');
    expect(interpretType('(ns.User | other.Admin | null)')?.declaredSpelling).toBe(
      '(ns.User | other.Admin | null)',
    );
    expect(interpretType('User\u200CModel | Admin\u200DUser')?.rawTypeName).toBe(
      'User\u200CModel|Admin\u200DUser',
    );
  });

  it('keeps a union of array elements distinct from a union of receivers', () => {
    expect(interpretType('(User | Admin)[]')?.rawTypeName).toBe('User | Admin');
  });

  it.each([
    "import('./a').User | Admin",
    "Admin | import('./a').User",
    `import('./${'x'.repeat(260)}').User | Admin`,
    'User | | Admin',
    '|User|Admin',
    'User|Admin|',
    'User | () | Admin',
  ])('keeps %s ineligible even when the scope omits declaredSpelling', (type) => {
    const binding = interpretType(type);
    if (!binding) throw new Error('Missing JSDoc union binding');
    expect(binding.rawTypeName).toBe(type);
    expect(parseJsUnionArms(binding.rawTypeName)).toBeNull();
  });

  it.each(['Array<User | Admin>', '(User | Admin)[]'])(
    'keeps %s ineligible for dispatch after reducing its type name',
    (type) => {
      const binding = interpretType(type);
      if (!binding) throw new Error('Missing JSDoc union binding');
      expect(binding.declaredSpelling).toBe(type);
      expect(parseJsUnionArms(binding.declaredSpelling ?? binding.rawTypeName)).toBeNull();
    },
  );
});

describe('jsdoc union receivers — parseJsUnionArms & paren unwrapping', () => {
  it('parses valid multi-arm unions and deduplicates repeated arms', () => {
    expect(parseJsUnionArms('User')).toBeUndefined();
    expect(parseJsUnionArms('User | User')).toEqual(['User']);
    expect(parseJsUnionArms('(User) | (Admin) | null')).toEqual(['User', 'Admin']);
    expect(parseJsUnionArms('ns.User | Admin')).toEqual(['ns.User', 'Admin']);
    expect(parseJsUnionArms('User\u200CModel | Admin\u200DUser')).toEqual([
      'User\u200CModel',
      'Admin\u200DUser',
    ]);
  });

  it('suppresses malformed, oversized, all-nullish, and non-reference unions', () => {
    expect(parseJsUnionArms(`${'A'.repeat(201)}|B`)).toBeNull();
    expect(parseJsUnionArms('User | ')).toBeNull();
    expect(parseJsUnionArms('null | undefined')).toBeNull();
    expect(parseJsUnionArms('User[] | Admin')).toBeNull();
    expect(stripOuterBalancedParens('(User | Admin')).toBe('(User | Admin');
    expect(stripOuterBalancedParens('(User) | (Admin)')).toBe('(User) | (Admin)');
  });
});

describe('jsdoc union receivers — scope resolver hook', () => {
  it('wires selectReceiverTypeOwner on javascriptScopeResolver', () => {
    expect(javascriptScopeResolver.selectReceiverTypeOwner).toBeTypeOf('function');
  });
});
