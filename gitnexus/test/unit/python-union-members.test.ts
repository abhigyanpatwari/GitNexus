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
    'User | list[Admin]',
    'Union[User, list[Admin]]',
    'Callable[[int], User]',
    '',
  ])('declines %s', (spelling) => {
    expect(pythonUnionMembers(spelling)).toBeUndefined();
  });
});
