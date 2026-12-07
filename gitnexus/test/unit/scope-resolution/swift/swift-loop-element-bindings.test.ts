/**
 * A `for` loop variable is bound to what iterating its collection yields, the
 * element of the collection's written type, never to an alias of the
 * collection (#4483). An alias types the variable as whatever the collection's
 * own binding is, which is the element only while a parameter's binding strips
 * array sugar; a parameter that keeps its written `[User]` would type the loop
 * variable as the array.
 */
import { describe, expect, it } from 'vitest';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/captures.js';
import { interpretSwiftTypeBinding } from '../../../../src/core/ingestion/languages/swift/interpret.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

/** The loop variable `u`'s binding tag, written type and interpreted type, or `null`. */
function loopBinding(parameterType: string, loop = 'for u in xs { u.save() }') {
  const match = emitSwiftScopeCaptures(
    `func f(_ xs: ${parameterType}) {\n  ${loop}\n}\n`,
    'loop.swift',
  ).find(
    (capture) =>
      capture['@type-binding.name']?.text === 'u' &&
      capture['@type-binding.extent']?.text.startsWith('for ') === true,
  );
  if (match === undefined) return null;
  const tag = Object.keys(match).find((key) =>
    ['@type-binding.annotation', '@type-binding.alias'].includes(key),
  );
  return [tag, match['@type-binding.type'].text, interpretSwiftTypeBinding(match)?.rawTypeName];
}

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift loop element bindings',
  () => {
    it.each([
      ['[User]', 'User', 'User'],
      ['inout [User]', 'User', 'User'],
      ['Array<User>', 'User', 'User'],
      ['[User?]', 'User?', 'User'],
      ['[Models.User]', 'Models.User', 'User'],
      // The element of a nested array is an array, kept as one.
      ['[[User]]', '[User]', '[User]'],
      ['[Array<User>]', '[User]', '[User]'],
      // A Set, ContiguousArray or ArraySlice yields its element.
      ['Set<User>', 'User', 'User'],
      ['Swift.ArraySlice<User>', 'User', 'User'],
      // A dictionary yields its (key, value) pairs.
      ['[String: User]', '(String, User)', '(String, User)'],
    ])('binds the element of %s', (parameterType, written, interpreted) => {
      expect(loopBinding(parameterType)).toEqual([
        '@type-binding.annotation',
        written,
        interpreted,
      ]);
    });

    it.each([['[String: User]?'], ['[User]?'], ['[Set<User>]'], ['[() -> User]']])(
      'declines %s',
      (parameterType) => {
        expect(loopBinding(parameterType)).toBeNull();
      },
    );

    it('binds the inner variable of a loop over a nested array loop variable', () => {
      expect(loopBinding('[[User]]', 'for row in xs { for u in row { u.save() } }')).toEqual([
        '@type-binding.annotation',
        'User',
        'User',
      ]);
    });

    // An optional binding of an optional array parameter unwraps it, so a loop
    // over the bound name iterates the array.
    it.each([
      ['if let xs { for u in xs { u.save() } }'],
      ['if let xs = xs { for u in xs { u.save() } }'],
      ['if let ys = xs { for u in ys { u.save() } }'],
      ['if let xs, true { for u in xs { u.save() } }'],
      ['guard let xs else { return }\n  for u in xs { u.save() }'],
      ['guard let ys = xs else { return }\n  for u in ys { u.save() }'],
    ])('binds the element of an unwrapped optional array: %s', (loop) => {
      expect(loopBinding('[User]?', loop)).toEqual(['@type-binding.annotation', 'User', 'User']);
    });

    it.each([
      // The else branch does not see the binding; the parameter is still optional.
      ['if let xs { } else { for u in xs { u.save() } }'],
      // A clause whose value is not a plain name is not followed.
      ['if let xs = xs.first { for u in xs { u.save() } }'],
    ])('declines a loop not over an unwrapped optional array: %s', (loop) => {
      expect(loopBinding('[User]?', loop)).toBeNull();
    });

    // A typed local that hides the parameter yields its own element.
    it.each([
      ['let xs: [Admin] = []\n  for u in xs { u.save() }'],
      ['var a = 1, xs: Array<Admin> = []\n  for u in xs { u.save() }'],
      ['let xs: [Admin]? = nil\n  guard let xs else { return }\n  for u in xs { u.save() }'],
    ])('binds the element of a typed local array: %s', (loop) => {
      expect(loopBinding('[User]', loop)).toEqual(['@type-binding.annotation', 'Admin', 'Admin']);
    });

    it('declines a loop over an untyped local that hides the parameter', () => {
      expect(loopBinding('[User]', 'let xs = make()\n  for u in xs { u.save() }')).toBeNull();
    });

    it('binds a loop variable that reuses the collection name to its element', () => {
      const match = emitSwiftScopeCaptures(
        'func f(_ xs: [User]) {\n  for xs in xs { xs.save() }\n}\n',
        'loop.swift',
      ).find((capture) => capture['@type-binding.extent']?.text.startsWith('for ') === true);
      expect(match?.['@type-binding.type'].text).toBe('User');
      // Bound after the collection, which still reads the parameter.
      expect(match?.['@type-binding.annotation'].text).toBe('for xs in xs');
    });
  },
);
