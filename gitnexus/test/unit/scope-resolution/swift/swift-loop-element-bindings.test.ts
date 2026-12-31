import { describe, expect, it } from 'vitest';
import { emitSwiftScopeCaptures } from '../../../../src/core/ingestion/languages/swift/captures.js';
import { interpretSwiftTypeBinding } from '../../../../src/core/ingestion/languages/swift/interpret.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

function loopBinding(parameter: string, body = 'for u in xs { u.save() }', name = 'u') {
  const text = 'func f(_ xs: ' + parameter + ') {\n' + body + '\n}';
  const captures = emitSwiftScopeCaptures(text, 'loop.swift');
  const bindings = captures.filter(
    (m) => m['@type-binding.pattern'] && m['@type-binding.name']?.text === name,
  );
  if (bindings.length === 0) return undefined;
  expect(bindings).toHaveLength(1);
  const match = bindings[0];
  const anchor = match['@type-binding.pattern'].range;
  expect(
    captures.some((m) => {
      const range = m['@scope.block']?.range;
      return range?.startLine === anchor.startLine && range.startCol === anchor.startCol;
    }),
  ).toBe(true);
  const binding = interpretSwiftTypeBinding(match);
  return {
    type: binding?.rawTypeName,
    spelling: binding?.declaredSpelling ?? match['@type-binding.type'].text,
    start: anchor.startCol,
  };
}

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift loop element bindings (#4483)',
  () => {
    it.each([
      ['[User]', 'User', 'User'],
      ['inout [User]', 'User', 'User'],
      ['[User?]', 'User?', 'User'],
      ['[Models.User]', 'Models.User', 'User'],
      ['[[User]]', '[User]', '[User]'],
      ['[Array<User>]', 'Array<User>', 'Array'],
      ['[String: User]', '(String, User)', '(String, User)'],
    ])('retains the element of %s', (parameter, spelling, type) => {
      expect(loopBinding(parameter)).toMatchObject({ spelling, type });
    });

    // Named containers can refer to workspace declarations. Resolve the
    // nominal type in the workspace pass before projecting its element.
    it.each(['Array<User>', 'Set<User>', 'Swift.ArraySlice<User>', 'ContiguousArray<User>'])(
      'defers the element of %s to workspace lookup',
      (parameter) => {
        expect(loopBinding(parameter)).toMatchObject({
          type: '?',
          spelling: parameter + '.Element',
        });
      },
    );

    it.each(['[String: User]?', '[User]?', '[Set<User>]', '[() -> User]'])(
      'declines an unsupported direct iteration of %s',
      (parameter) => {
        expect(loopBinding(parameter)).toBeUndefined();
      },
    );

    it.each([
      'if let xs { for u in xs { u.save() } }',
      'if let xs = xs { for u in xs { u.save() } }',
      'if let ys = xs { for u in ys { u.save() } }',
      'if let xs, true { for u in xs { u.save() } }',
      'guard let xs else { return }\n for u in xs { u.save() }',
      'guard let ys = xs else { return }\n for u in ys { u.save() }',
    ])('reads the unwrapped element in %s', (body) => {
      expect(loopBinding('[User]?', body)?.type).toBe('User');
    });

    it.each([
      'if let xs { } else { for u in xs { u.save() } }',
      'if let xs = xs.first { for u in xs { u.save() } }',
      'let xs = make()\n for u in xs { u.save() }',
    ])('does not borrow the optional parameter in %s', (body) => {
      expect(loopBinding('[User]?', body)).toBeUndefined();
    });

    it('evaluates the sequence before introducing a same-name loop variable', () => {
      const loop = 'for xs in xs { xs.save() }';
      expect(loopBinding('[User]', loop, 'xs')).toMatchObject({
        type: 'User',
        start: loop.indexOf('{'),
      });
    });

    it('iterates each dimension separately', () => {
      const body = 'for row in xs { for u in row { u.save() } }';
      expect(loopBinding('[[User]]', body)?.type).toBe('User');
    });

    it('does not reuse the parameter after a guard-case payload shadows it', () => {
      const body =
        'guard case .some(let xs) = findRecords() else { return }\n for u in xs { u.save() }';
      expect(loopBinding('[User]', body)).toBeUndefined();
    });

    it('masks a local even when the loop element is unknown', () => {
      const body = 'let u = Admin()\n for u in makeUsers() { u.save() }';
      expect(loopBinding('[User]', body)).toMatchObject({ type: '?' });
    });

    it('binds both loops when their variables reuse a parameter name', () => {
      const source =
        'func f(_ xs: [User], _ ys: [Guest]) { for xs in xs { for xs in ys { xs.save() } } }';
      const captures = emitSwiftScopeCaptures(source, 'nested.swift');
      const values = captures.filter(
        (m) => m['@type-binding.pattern'] && m['@type-binding.name']?.text === 'xs',
      );
      expect(values.map((m) => m['@type-binding.type'].text)).toEqual(['User', 'Guest']);
    });

    it.each([
      ['let xs: [Admin] = []', 'Admin'],
      ['var a = 1, xs: Array<Admin> = []', 'Array<Admin>.Element'],
      ['let xs: [Admin]? = nil\n guard let xs else { return }', 'Admin'],
    ])('uses the preceding local in %s', (local, spelling) => {
      expect(loopBinding('[User]', local + '\n for u in xs { u.save() }')?.spelling).toBe(spelling);
    });
  },
);
