import { describe, expect, it } from 'vitest';
import {
  isLbugLockContentionError,
  ladybugUnavailableError,
} from '../../src/core/lbug/pool-adapter.js';

describe('ladybugUnavailableError', () => {
  it('keeps the rebuild wording for real engine lock errors and preserves inner message', () => {
    for (const msg of [
      'IO exception: Could not set lock on file',
      'Could not acquire lock on file C:\\Program Files\\busy tools\\repo\\.gitnexus\\lbug',
      'Only one write transaction at a time is allowed in the system.',
      'Database is locked',
    ]) {
      const err = ladybugUnavailableError(
        'my-repo',
        new Error(msg),
        'C:\\Users\\alice\\repo\\.gitnexus\\lbug',
        'win32',
      );
      expect(err.message).toContain('Another process may be rebuilding the index');
      expect(err.message).toContain(msg);
    }
  });

  it('reports the real cause without rebuild speculation for generic non-lock errors', () => {
    const inner = 'Permission denied opening database';
    const err = ladybugUnavailableError(
      'my-repo',
      new Error(inner),
      '/home/alice/repo/.gitnexus/lbug',
      'linux',
    );
    expect(err.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
    expect(err.message).not.toContain('Another process may be rebuilding');
  });

  it('handles undefined error with unknown error fallback and no rebuild speculation', () => {
    const err = ladybugUnavailableError(
      'my-repo',
      undefined,
      '/home/alice/repo/.gitnexus/lbug',
      'linux',
    );
    expect(err.message).toBe('LadybugDB unavailable for my-repo: unknown error');
    expect(err.message).not.toContain('Another process may be rebuilding');
  });

  it('adds an actionable non-ASCII hint on win32 with non-ASCII effective path and explicit code-page error', () => {
    const nonAsciiPath = 'C:\\Users\\한글사용자\\repo\\.gitnexus\\lbug';
    for (const inner of [
      'No mapping for the Unicode character exists in the target multi-byte code page.',
      'ERROR_NO_UNICODE_TRANSLATION',
    ]) {
      const err = ladybugUnavailableError('my-repo', new Error(inner), nonAsciiPath, 'win32');
      expect(err.message).toContain(`LadybugDB unavailable for my-repo: ${inner}`);
      expect(err.message).toContain(
        'may be caused by a non-ASCII path under the Windows ANSI code page',
      );
      expect(err.message).toContain('move the repo to an ASCII path or use an ASCII junction');
      expect(err.message).not.toContain('fsutil');
      expect(err.message).not.toContain('Another process may be rebuilding');
    }
  });

  it('omits the Windows code-page hint for generic open errors even on a non-ASCII effective path, and when effective path is ASCII', () => {
    const nonAsciiPath = 'C:\\Users\\한글사용자\\repo\\.gitnexus\\lbug';
    const genericOpenErr = ladybugUnavailableError(
      'my-repo',
      new Error('IO exception: Cannot open file'),
      nonAsciiPath,
      'win32',
    );
    expect(genericOpenErr.message).toBe(
      'LadybugDB unavailable for my-repo: IO exception: Cannot open file',
    );
    expect(genericOpenErr.message).not.toContain('Windows ANSI code page');

    const convertedAsciiErr = ladybugUnavailableError(
      'my-repo',
      new Error('IO exception: Cannot open file'),
      'C:\\Users\\JAGADE~1\\repo\\.gitnexus\\lbug',
      'win32',
    );
    expect(convertedAsciiErr.message).toBe(
      'LadybugDB unavailable for my-repo: IO exception: Cannot open file',
    );
    expect(convertedAsciiErr.message).not.toContain('Windows ANSI code page');
  });

  it('omits the Windows code-page hint on POSIX or when the win32 path is ASCII', () => {
    const inner = 'No mapping for the Unicode character exists in the target multi-byte code page.';
    const posixErr = ladybugUnavailableError(
      'my-repo',
      new Error(inner),
      '/home/한글사용자/repo/.gitnexus/lbug',
      'linux',
    );
    expect(posixErr.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
    expect(posixErr.message).not.toContain('Windows ANSI code page');

    const asciiWinErr = ladybugUnavailableError(
      'my-repo',
      new Error(inner),
      'C:\\Users\\alice\\repo\\.gitnexus\\lbug',
      'win32',
    );
    expect(asciiWinErr.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
    expect(asciiWinErr.message).not.toContain('Windows ANSI code page');
  });

  it('does not trigger rebuild wording when dbPath contains busy-repo or lock-like segments on unrelated errors', () => {
    for (const dirName of ['busy-repo', 'lock', 'locked', 'block', 'clock', 'busy']) {
      const dbPath = `C:\\work\\${dirName}\\.gitnexus\\lbug`;
      const inner = `Permission denied: cannot open ${dbPath}`;
      const err = ladybugUnavailableError('my-repo', new Error(inner), dbPath, 'win32');
      expect(err.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
      expect(err.message).not.toContain('Another process may be rebuilding');
    }
  });

  it('preserves the Windows non-ASCII code-page hint when dbPath also contains busy-repo', () => {
    const dbPath = 'C:\\work\\busy-repo\\한글\\.gitnexus\\lbug';
    const inner = `No mapping for the Unicode character exists in the target multi-byte code page: ${dbPath}`;
    const err = ladybugUnavailableError('my-repo', new Error(inner), dbPath, 'win32');
    expect(err.message).toContain(`LadybugDB unavailable for my-repo: ${inner}`);
    expect(err.message).toContain(
      'may be caused by a non-ASCII path under the Windows ANSI code page',
    );
    expect(err.message).not.toContain('Another process may be rebuilding');
  });

  it('strips dbPath variants (forward slashes, doubled backslashes, quoted, repeated, case-insensitive on win32)', () => {
    const dbPath = 'C:\\Work\\Busy-Repo\\.gitnexus\\lbug';
    const fwd = 'c:/work/busy-repo/.gitnexus/lbug';
    const dbl = 'C:\\\\Work\\\\Busy-Repo\\\\.gitnexus\\\\lbug';
    const inner = `Permission denied opening "${fwd}" and '${dbl}' and ${dbPath.toLowerCase()}`;
    const err = ladybugUnavailableError('my-repo', new Error(inner), dbPath, 'win32');
    expect(err.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
    expect(err.message).not.toContain('Another process may be rebuilding');
  });

  it('still uses rebuild wording for real engine lock messages even when dbPath contains busy/lock or spaces', () => {
    const dbPath = 'C:\\work\\busy-repo\\locked\\.gitnexus\\lbug';
    for (const msg of [
      `IO exception: Could not set lock on file : ${dbPath}`,
      `Only one write transaction at a time is allowed in the system (${dbPath}).`,
      `Error opening ${dbPath}: database is locked`,
      'IO exception: Could not set lock on file : C:\\Program Files\\busy tools\\repo\\.gitnexus\\lbug',
    ]) {
      const err = ladybugUnavailableError('my-repo', new Error(msg), dbPath, 'win32');
      expect(err.message).toContain('Another process may be rebuilding the index');
      expect(err.message).toContain(msg);
    }
  });

  it('does not trigger rebuild wording for sibling, UNC, or POSIX paths containing busy/locked', () => {
    const dbPath = 'C:\\work\\busy-repo\\.gitnexus\\lbug';
    for (const [inner, pathArg, plat] of [
      ['Permission denied: cannot open C:\\work\\busy-repo\\.gitnexus\\lbug.wal', dbPath, 'win32'],
      ['Permission denied: cannot open C:/work/busy-repo/other/file', dbPath, 'win32'],
      [
        'Permission denied: cannot open \\\\server\\busy-share\\repo\\.gitnexus\\lbug',
        dbPath,
        'win32',
      ],
      [
        'Permission denied: cannot open /home/locked/repo/.gitnexus/lbug',
        '/other/repo/lbug',
        'linux',
      ],
    ] as const) {
      const err = ladybugUnavailableError('my-repo', new Error(inner), pathArg, plat);
      expect(err.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
      expect(err.message).not.toContain('Another process may be rebuilding');
    }
  });

  it('still matches real lock messages that include an absolute path', () => {
    for (const [msg, pathArg, plat] of [
      [
        'Could not set lock on file : /home/locked/repo/.gitnexus/lbug',
        '/home/locked/repo/.gitnexus/lbug',
        'linux',
      ],
      [
        'Could not set lock on file C:\\work\\busy-repo\\.gitnexus\\lbug',
        'C:\\work\\busy-repo\\.gitnexus\\lbug',
        'win32',
      ],
    ] as const) {
      const err = ladybugUnavailableError('my-repo', new Error(msg), pathArg, plat);
      expect(err.message).toContain('Another process may be rebuilding the index');
      expect(err.message).toContain(msg);
    }
  });

  it('does not trigger rebuild wording when unrelated paths with spaces contain busy/locked/deadlock/already in use', () => {
    const dbPath = 'C:\\work\\repo\\.gitnexus\\lbug';
    for (const [inner, plat] of [
      ['Permission denied: cannot open C:\\Program Files\\busy tools\\x.db', 'win32'],
      ['Permission denied: cannot open /home/my locked dir/file', 'linux'],
      ['C:\\Users\\A B\\locked\\file', 'win32'],
      ['Permission denied: cannot open C:\\Users\\A B\\deadlock\\file', 'win32'],
      ['Permission denied: cannot open C:\\Users\\A B\\already in use\\file', 'win32'],
    ] as const) {
      const err = ladybugUnavailableError('my-repo', new Error(inner), dbPath, plat);
      expect(err.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
      expect(err.message).not.toContain('Another process may be rebuilding');
    }
  });

  it('does not trigger rebuild wording when a lock phrase is a parenthesized path segment', () => {
    const dbPath = String.raw`C:\work\repo\.gitnexus\lbug`;
    for (const [inner, plat] of [
      [
        String.raw`IO exception: Cannot open file C:\Users\A B\(lock contention)\x.db: No such file or directory`,
        'win32',
      ],
      ['Permission denied: cannot open C:/Users/A B/(database is locked)/x.db', 'win32'],
      [
        'IO exception: Cannot open file /home/a b/(database is locked)/x.db: No such file or directory',
        'linux',
      ],
      // A spaced group before a separator, as in `Program Files (x86)/`, stays path text.
      [
        'Permission denied: cannot open C:/Program Files (x86)/my lock contention dir/x.db',
        'win32',
      ],
      ['Permission denied: cannot open /opt/My App (beta)/my database is locked dir/x.db', 'linux'],
    ] as const) {
      const err = new Error(inner);
      expect(isLbugLockContentionError(err, dbPath, plat)).toBe(false);
      expect(ladybugUnavailableError('my-repo', err, dbPath, plat).message).toBe(
        `LadybugDB unavailable for my-repo: ${inner}`,
      );
    }
    // Prose parentheses beside a path still delimit the lock phrase.
    const prose = new Error('Error copying /src/x.db (database is locked) to /dst/y.db');
    expect(isLbugLockContentionError(prose, dbPath, 'linux')).toBe(true);
  });

  it('classifies every evidence-backed lock contention phrase identically for retry and formatting', () => {
    const retryAndFormatMessages = [
      'IO exception: Could not set lock on file',
      'Could not acquire lock on file',
      'Only one write transaction at a time is allowed in the system.',
      'Database is locked',
      'lock timeout',
      'file is locked',
      'EBUSY: resource busy or locked, open C:\\work\\repo\\.gitnexus\\lbug',
      'EBUSY: resource busy, open C:\\work\\repo\\.gitnexus\\lbug',
      'Cannot open file - Error 32: The process cannot access the file because it is being used by another process.',
      'The process cannot access the file because another process has locked a portion of the file.',
      'Cannot open file - Error 33: The process cannot access the file because another process has locked a portion of the file. (C:\\Users\\A B\\repo\\.gitnexus\\lbug)',
      'Error opening C:\\other\\path\\lbug: database is locked',
      'Error opening C:\\x\\lbug: Could not set lock (see https://docs.ladybugdb.com/concurrency)',
      'Error copying C:\\src\\x.db (database is locked) to C:\\dst\\y.db',
      'IO exception: Could not set lock on file : C:\\Users\\A B\\repo\\.gitnexus\\lbug (Error: 33)\nSee the docs: https://docs.ladybugdb.com/concurrency for more information.',
      'IO exception: Could not set lock on file : C:\\work\\repo\\.gitnexus\\lbug (Error: 33)\nSee the docs: https://docs.ladybugdb.com/concurrency for more information.',
      'The process cannot access the file because another process has locked a portion of the file.\nSee the docs: https://docs.ladybugdb.com/concurrency',
      'Cannot open file C:\\Users\\A B\\repo\\.gitnexus\\lbug: The process cannot access the file because another process has locked a portion of the file.\nSee the docs: https://docs.ladybugdb.com/concurrency',
      'The process cannot access the file because it is being used by another process.\nSee the docs: https://docs.ladybugdb.com/concurrency',
      'Cannot open file C:\\Users\\A B\\repo\\.gitnexus\\lbug: The process cannot access the file because it is being used by another process.\nSee the docs: https://docs.ladybugdb.com/concurrency',
      'C:\\Users\\A B\\repo\\.gitnexus\\lbug: Lock contention',
      'C:\\Users\\A B\\repo\\.gitnexus\\lbug\nlock conflict',
      'IO exception: Could not set lock on file : C:\\Users\\A B\\repo\\.gitnexus\\lbug',
      'WAL checkpoint failed: lock is held by another process',
      'Lock contention',
      'lock conflict',
      'database is busy',
      'file already in use by another process',
      'deadlock detected',
    ];
    for (const msg of retryAndFormatMessages) {
      const err = new Error(msg);
      expect(isLbugLockContentionError(err)).toBe(true);
      const formatted = ladybugUnavailableError('my-repo', err);
      expect(formatted.message).toContain('Another process may be rebuilding the index');
      expect(formatted.message).toContain('Retry later.');
    }

    for (const msg of [
      'Permission denied',
      'C:\\Users\\A B\\locked\\file',
      'Permission denied: cannot open /home/my locked dir/file',
      'Permission denied: cannot open C:\\Users\\A B\\Shared Cache\\lock contention\\x.db',
      'Permission denied: cannot open C:/Users/A B/Shared Cache/lock contention/x.db',
      'Permission denied: cannot open /Users/A B/Shared Cache/lock contention/x.db',
      'C:\\Program Files\\busy tools\\x.db',
      'C:\\Users\\A B\\database is locked\\x.db',
      'Permission denied: cannot open C:\\Users\\A B\\database is locked\\x.db',
      'Permission denied: cannot open C:\\Users\\A B\\database is locked\\x.db\nSee the docs: https://example.com/a/b',
      'Permission denied: cannot open "C:\\Users\\A B\\Shared Cache\\lock contention\\x.db"',
      "Permission denied: cannot open 'C:\\Users\\A B\\Shared Cache\\lock contention\\x.db'",
      'Permission denied: cannot open "C:\\Users\\A B\\database is locked\\x.db"\nSee the docs: https://example.com/a/b',
      'Permission denied: cannot open C:\\Users\\A B\\being used by another process\\x.db',
      'Permission denied: cannot open C:\\Users\\A B\\lock timeout\\x.db',
      'Permission denied: cannot open C:\\Users\\A B\\file is locked\\x.db',
      'Permission denied: cannot open C:\\Users\\A B\\resource busy\\x.db',
      'Permission denied: cannot open C:\\My Project. Final\\lock contention\\x.db',
      'Permission denied: cannot open C:\\Notes: 2024\\database is locked\\x.db',
      'Permission denied: cannot open /home/My Project. Final/lock contention/x.db',
      'Permission denied: cannot open /home/Notes: 2024/database is locked/x.db',
    ]) {
      const dbPath = 'C:\\work\\repo\\.gitnexus\\lbug';
      const plat: NodeJS.Platform = msg.includes(' /') ? 'linux' : 'win32';
      const err = new Error(msg);
      expect(isLbugLockContentionError(err, dbPath, plat)).toBe(false);
      expect(ladybugUnavailableError('my-repo', err, dbPath, plat).message).not.toContain(
        'Another process may be rebuilding',
      );
    }
  });

  it('does not trigger rebuild wording when engine lock phrases appear inside quoted paths', () => {
    const dbPath = 'C:\\work\\repo\\.gitnexus\\lbug';
    for (const phrase of [
      'database is locked',
      'could not set lock',
      'could not acquire lock',
      'only one write transaction at a time',
    ]) {
      for (const quote of ['"', "'"]) {
        const inner = `Permission denied: cannot open ${quote}C:\\Users\\A B\\${phrase}\\x.db${quote}`;
        const err = ladybugUnavailableError('my-repo', new Error(inner), dbPath, 'win32');
        expect(err.message).toBe(`LadybugDB unavailable for my-repo: ${inner}`);
        expect(err.message).not.toContain('Another process may be rebuilding');
      }
    }
  });

  it('still matches real lock messages when the path is quoted and contains spaces', () => {
    for (const msg of [
      'IO exception: Could not set lock on file : "C:\\Users\\A B\\repo\\.gitnexus\\lbug"',
      "IO exception: Could not set lock on file : 'C:\\Users\\A B\\repo\\.gitnexus\\lbug'",
      'Lock contention on "C:\\Users\\A B\\repo\\.gitnexus\\lbug"',
      'lock conflict on "C:\\Users\\A B\\repo\\.gitnexus\\lbug"',
      'database is busy: "C:\\Users\\A B\\repo\\.gitnexus\\lbug"',
      'file already in use by another process: "C:\\Users\\A B\\repo\\.gitnexus\\lbug"',
    ]) {
      const dbPath = 'C:\\Users\\A B\\repo\\.gitnexus\\lbug';
      const err = new Error(msg);
      expect(isLbugLockContentionError(err, dbPath, 'win32')).toBe(true);
      const formatted = ladybugUnavailableError('my-repo', err, dbPath, 'win32');
      expect(formatted.message).toContain('Another process may be rebuilding the index');
      expect(formatted.message).toContain(msg);
    }
  });

  it('still matches lock phrases inside quotes when the quoted text is not a path', () => {
    for (const msg of [
      'IO exception: "Could not set lock on file"',
      "Error: 'database is locked'",
    ]) {
      const err = ladybugUnavailableError('my-repo', new Error(msg), undefined, 'win32');
      expect(err.message).toContain('Another process may be rebuilding the index');
      expect(err.message).toContain(msg);
    }
  });

  it('strips URLs in linear time on a long run of scheme characters', () => {
    // An unbounded scheme scan restarted at every letter: 120k letters took ~14s.
    const started = performance.now();
    const err = new Error(`${'a'.repeat(120_000)} see https://docs.ladybugdb.com/lock-contention`);
    expect(isLbugLockContentionError(err, undefined, 'linux')).toBe(false);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
