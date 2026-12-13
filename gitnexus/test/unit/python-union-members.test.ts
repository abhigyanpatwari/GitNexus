import { describe, expect, it } from 'vitest';
import { pythonUnionMembers } from '../../src/core/ingestion/languages/python/interpret.js';

describe('pythonUnionMembers', () => {
  const typingImports = new Map<string, 'Union' | 'Optional'>([
    ['Union', 'Union'],
    ['typing.Union', 'Union'],
    ['t.Union', 'Union'],
    ['Optional', 'Optional'],
    ['typing.Optional', 'Optional'],
  ]);

  it.each([
    ['AsyncServer | SyncServer', ['AsyncServer', 'SyncServer']],
    ['AsyncServer|SyncServer', ['AsyncServer', 'SyncServer']],
    ['Union[AsyncServer, SyncServer]', ['AsyncServer', 'SyncServer']],
    ['typing.Union[AsyncServer, SyncServer]', ['AsyncServer', 'SyncServer']],
    ['"AsyncServer | SyncServer"', ['AsyncServer', 'SyncServer']],
    ['Union["AsyncServer", "SyncServer"]', ['AsyncServer', 'SyncServer']],
    ['models.User | models.Admin', ['models.User', 'models.Admin']],
    ['t.Union[models.User, models.Admin]', ['models.User', 'models.Admin']],
    ['Optional[Union[AsyncServer, SyncServer]]', ['AsyncServer', 'SyncServer']],
    ['typing.Optional[AsyncServer | SyncServer]', ['AsyncServer', 'SyncServer']],
    ['Сервер | caféServer', ['Сервер', 'caféServer']],
    // A combining mark after the letter (decomposed é) and a digit are identifier parts.
    ['Cafe\u0301 | Server2', ['Cafe\u0301', 'Server2']],
    ['typing.Union[_Private, Cafe\u0301]', ['_Private', 'Cafe\u0301']],
  ])('splits %s into its arms', (spelling, arms) => {
    expect(pythonUnionMembers(spelling, (name) => typingImports.get(name))).toEqual(arms);
  });

  // python3.13 evaluates each of these to `typing.Union[A, B]` (a string annotation is compiled
  // as one line). The line breaks are valid in an annotation because it sits inside the parentheses of a `def`.
  it.each([
    'Union [A, B]',
    'typing.Union  [A, B]',
    'Union\t[A, B]',
    'typing . Union [A, B]',
    'Union\n    [A, B]',
    'Union\r\n[A, B]',
    'typing.\n  Union[A, B]',
    'Union \\\n [A, B]',
    'Union # a comment\n [A, B]',
    'Optional [Union [A, B]]',
    '"Union [A, B]"',
    "'typing . Union  [A, B]'",
    '"Optional [Union [A, B]]"',
  ])('reads the subscription of %j through the whitespace Python allows', (spelling) => {
    expect(pythonUnionMembers(spelling, (name) => typingImports.get(name))).toEqual(['A', 'B']);
  });

  // python3.13: a string annotation with a bare line break or a comment before `[` is a SyntaxError.
  it.each([
    '"Union\n[A, B]"',
    '"Union # a comment\n[A, B]"',
    'Optional["Union\n[A, B]"]',
    'a.b.Union [A, B]',
    'Union [A, B] [C]',
    'Union\n',
    'Union .',
  ])('declines %j', (spelling) => {
    expect(pythonUnionMembers(spelling, (name) => typingImports.get(name))).toBeUndefined();
  });

  it('drops None arms and keeps the union when two classes remain', () => {
    expect(pythonUnionMembers('AsyncServer | SyncServer | None')).toEqual([
      'AsyncServer',
      'SyncServer',
    ]);
    expect(pythonUnionMembers('Union[AsyncServer, None, SyncServer]')).toEqual([
      'AsyncServer',
      'SyncServer',
    ]);
  });

  it('recognizes the module and named aliases supplied by lexical lookup', () => {
    const forms = new Map<string, 'Union' | 'Optional'>([
      ['t.Union', 'Union'],
      ['Maybe', 'Optional'],
    ]);
    expect(
      pythonUnionMembers('Maybe[t.Union[models.User, models.Admin]]', (name) => forms.get(name)),
    ).toEqual(['models.User', 'models.Admin']);
  });

  it('keeps first-seen order across a wide union with repeated arms', () => {
    const names = Array.from({ length: 256 }, (_, i) => 'Arm' + i);
    const arms = [...names, ...names];
    const spelling = arms.join(' | ');
    const armNames = new Set<unknown>(names);
    const includes = Array.prototype.includes;
    let comparisons = 0;
    let result: ReturnType<typeof pythonUnionMembers>;
    try {
      Array.prototype.includes = function (needle, fromIndex) {
        if (!armNames.has(needle) || !armNames.has(this[0])) {
          return includes.call(this, needle, fromIndex);
        }
        // Native includes reads the length, then each element it compares.
        const counted = new Proxy(this, {
          get(array, key) {
            if (key !== 'length') comparisons++;
            return Reflect.get(array, key);
          },
        });
        return includes.call(counted, needle, fromIndex);
      };
      result = pythonUnionMembers(spelling);
    } finally {
      Array.prototype.includes = includes;
    }
    expect(result).toEqual(names);
    expect(comparisons).toBeLessThanOrEqual(arms.length);
  });

  it('lists a repeated arm once', () => {
    expect(pythonUnionMembers('User | User | Admin')).toEqual(['User', 'Admin']);
  });

  it.each([
    '"AsyncServer" | "SyncServer"',
    "'AsyncServer' | 'SyncServer'",
    'AsyncServer" | "SyncServer',
    '"models.User" | "models.Admin"',
    'User',
    'User | None',
    'Union[User, None]',
    'Union[User]',
    'list[User]',
    'dict[str, User]',
    'list[User | Admin]',
    'dict[str, User | Admin]',
    'User | list[Admin]',
    'Union[User, list[Admin]]',
    'Callable[[int], User]',
    // A mark or a digit cannot start an identifier.
    '\u0301Cafe | Server',
    '2Server | Other',
    '',
  ])('declines %s', (spelling) => {
    expect(pythonUnionMembers(spelling)).toBeUndefined();
  });

  it.each([
    ['Union[User, Admin]', 'Union'],
    ['shapes.Union[User, Admin]', 'shapes.Union'],
    ['Optional[User | Admin]', 'Optional'],
  ])('declines %s when the program has a class named %s', (spelling, className) => {
    const arms = pythonUnionMembers(spelling, (name) => (name === className ? undefined : 'Union'));
    expect(arms).toBeUndefined();
  });
});
