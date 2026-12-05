import { describe, expect, it } from 'vitest';
import { pythonUnionMembers } from '../../src/core/ingestion/languages/python/interpret.js';

describe('pythonUnionMembers', () => {
  it.each([
    ['AsyncServer | SyncServer', ['AsyncServer', 'SyncServer']],
    ['AsyncServer|SyncServer', ['AsyncServer', 'SyncServer']],
    ['Union[AsyncServer, SyncServer]', ['AsyncServer', 'SyncServer']],
    ['typing.Union[AsyncServer, SyncServer]', ['AsyncServer', 'SyncServer']],
    ['"AsyncServer | SyncServer"', ['AsyncServer', 'SyncServer']],
    ['Union["AsyncServer", "SyncServer"]', ['AsyncServer', 'SyncServer']],
    ['models.User | models.Admin', ['models.User', 'models.Admin']],
    ['"AsyncServer" | "SyncServer"', ['AsyncServer', 'SyncServer']],
    ["'AsyncServer' | 'SyncServer'", ['AsyncServer', 'SyncServer']],
    // What `interpretPythonTypeBinding` hands over after stripping one outer pair.
    ['AsyncServer" | "SyncServer', ['AsyncServer', 'SyncServer']],
    ['"models.User" | "models.Admin"', ['models.User', 'models.Admin']],
    ['t.Union[models.User, models.Admin]', ['models.User', 'models.Admin']],
    ['Optional[Union[AsyncServer, SyncServer]]', ['AsyncServer', 'SyncServer']],
    ['typing.Optional[AsyncServer | SyncServer]', ['AsyncServer', 'SyncServer']],
    ['Сервер | caféServer', ['Сервер', 'caféServer']],
  ])('splits %s into its arms', (spelling, arms) => {
    expect(pythonUnionMembers(spelling)).toEqual(arms);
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

  it('lists a repeated arm once', () => {
    expect(pythonUnionMembers('User | User | Admin')).toEqual(['User', 'Admin']);
  });

  it.each([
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
    '',
  ])('declines %s', (spelling) => {
    expect(pythonUnionMembers(spelling)).toBeUndefined();
  });

  it.each([
    ['Union[User, Admin]', 'Union'],
    ['shapes.Union[User, Admin]', 'shapes.Union'],
    ['Optional[User | Admin]', 'Optional'],
  ])('declines %s when the program has a class named %s', (spelling, className) => {
    expect(pythonUnionMembers(spelling, (name) => name === className)).toBeUndefined();
  });
});
