import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  probeWindowsOpenSsl3,
  probeWindowsOpenSsl3Bounded,
  windowsOpenSslCheckLine,
  windowsDllSearchDirs,
  windowsOpenSslDoctorLine,
} from '../../src/core/lbug/windows-openssl-probe.js';

/** An `exists` stub over a fixed set of Windows paths, compared case-insensitively. */
const fakeFs = (files: readonly string[]) => {
  const set = new Set(files.map((f) => path.win32.normalize(f).toLowerCase()));
  return (file: string) => set.has(path.win32.normalize(file).toLowerCase());
};

describe('windowsDllSearchDirs', () => {
  it('lists the Node folder, the system folders, the current folder, then PATH, without duplicates', () => {
    const dirs = windowsDllSearchDirs(
      {
        SystemRoot: 'C:\\Windows',
        Path: 'C:\\Tools;;"C:\\Program Files\\OpenSSL\\bin";c:\\windows\\system32;C:\\Tools\\;D:\\repo',
      },
      'C:\\Program Files\\nodejs\\node.exe',
      'D:\\repo',
    );
    expect(dirs).toEqual({
      skipped: [],
      dirs: [
        'C:\\Program Files\\nodejs',
        'C:\\Windows\\System32',
        'C:\\Windows\\System',
        'C:\\Windows',
        'D:\\repo',
        'C:\\Tools',
        'C:\\Program Files\\OpenSSL\\bin',
      ],
    });
  });

  it('falls back to C:\\Windows when no system root is set', () => {
    const dirs = windowsDllSearchDirs({}, 'D:\\node\\node.exe', 'D:\\repo');
    expect(dirs.dirs).toEqual([
      'D:\\node',
      'C:\\Windows\\System32',
      'C:\\Windows\\System',
      'C:\\Windows',
      'D:\\repo',
    ]);
  });

  it('moves UNC network paths to skipped, since they can block on an unreachable share', () => {
    const dirs = windowsDllSearchDirs(
      {
        SystemRoot: 'C:\\Windows',
        Path: '\\\\fileserver\\tools;\\\\?\\UNC\\fileserver\\bin;//fileserver/x;\\\\?\\C:\\Long\\bin;Z:\\mapped',
      },
      'C:\\node\\node.exe',
      '\\\\fileserver\\home\\repo',
    );
    expect(dirs).toEqual({
      dirs: [
        'C:\\node',
        'C:\\Windows\\System32',
        'C:\\Windows\\System',
        'C:\\Windows',
        '\\\\?\\C:\\Long\\bin',
        'Z:\\mapped',
      ],
      skipped: [
        '\\\\fileserver\\home\\repo',
        '\\\\fileserver\\tools',
        '\\\\?\\UNC\\fileserver\\bin',
        '//fileserver/x',
      ],
    });
  });
});

describe('probeWindowsOpenSsl3', () => {
  const dirs = ['C:\\nodejs', 'C:\\Windows\\System32', 'C:\\OpenSSL\\bin'];

  it('finds OpenSSL 3 in the current folder', () => {
    const searched = windowsDllSearchDirs(
      { SystemRoot: 'C:\\Windows', Path: '' },
      'C:\\nodejs\\node.exe',
      'D:\\app',
    );
    const exists = fakeFs(['D:\\app\\libssl-3-x64.dll', 'D:\\app\\libcrypto-3-x64.dll']);
    expect(probeWindowsOpenSsl3(searched.dirs, exists).missing).toEqual([]);
  });

  it('finds OpenSSL 3 in the 16-bit System folder, which the loader also searches', () => {
    const searched = windowsDllSearchDirs(
      { SystemRoot: 'C:\\Windows', Path: '' },
      'C:\\nodejs\\node.exe',
      'D:\\app',
    );
    const exists = fakeFs([
      'C:\\Windows\\System\\libssl-3-x64.dll',
      'C:\\Windows\\System\\libcrypto-3-x64.dll',
    ]);
    expect(probeWindowsOpenSsl3(searched.dirs, exists).missing).toEqual([]);
  });

  it('never touches a UNC PATH entry', () => {
    const searched = windowsDllSearchDirs(
      { SystemRoot: 'C:\\Windows', Path: '\\\\offline-share\\bin' },
      'C:\\nodejs\\node.exe',
      'D:\\app',
    );
    const touched: string[] = [];
    probeWindowsOpenSsl3(searched.dirs, (file) => {
      touched.push(file);
      return false;
    });
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.some((f) => f.startsWith('\\\\'))).toBe(false);
  });

  it('reports nothing missing when both OpenSSL 3 DLLs resolve', () => {
    const exists = fakeFs([
      'C:\\Windows\\System32\\libssl-3-x64.dll',
      'C:\\OpenSSL\\bin\\libcrypto-3-x64.dll',
    ]);
    expect(probeWindowsOpenSsl3(dirs, exists)).toEqual({ missing: [], otherMajors: [] });
  });

  it('names each missing OpenSSL 3 DLL', () => {
    const exists = fakeFs(['C:\\Windows\\System32\\libcrypto-3-x64.dll']);
    expect(probeWindowsOpenSsl3(dirs, exists).missing).toEqual(['libssl-3-x64.dll']);
  });

  it('notices an OpenSSL 4 install, which does not satisfy the import', () => {
    const exists = fakeFs([
      'C:\\OpenSSL\\bin\\libssl-4-x64.dll',
      'C:\\OpenSSL\\bin\\libcrypto-4-x64.dll',
    ]);
    expect(probeWindowsOpenSsl3(dirs, exists)).toEqual({
      missing: ['libssl-3-x64.dll', 'libcrypto-3-x64.dll'],
      otherMajors: [{ dll: 'libssl-4-x64.dll', version: 'OpenSSL 4', dir: 'C:\\OpenSSL\\bin' }],
    });
  });

  it('treats a throwing lookup as not found', () => {
    const exists = () => {
      throw new Error('EACCES');
    };
    expect(probeWindowsOpenSsl3(dirs, exists).missing).toHaveLength(2);
  });
});

describe('windowsOpenSslDoctorLine', () => {
  it('points at the Visual C++ runtime when OpenSSL 3 is present', () => {
    const line = windowsOpenSslDoctorLine({ missing: [], otherMajors: [] }, true);
    expect(line).toContain('were found');
    expect(line).toContain('Visual C++ 2015-2022 Redistributable');
  });

  it('only reports the found DLLs when the loader did not report a missing module', () => {
    // e.g. "Access is denied" or "The specified procedure could not be found":
    // no evidence that any library is missing, so no Visual C++ guess.
    const line = windowsOpenSslDoctorLine({ missing: [], otherMajors: [] }, false);
    expect(line).toBe('OpenSSL 3 check: libssl-3-x64.dll and libcrypto-3-x64.dll were found.');
  });

  it('names the missing DLLs and says OpenSSL 4 does not work', () => {
    const line = windowsOpenSslDoctorLine(
      {
        missing: ['libssl-3-x64.dll', 'libcrypto-3-x64.dll'],
        otherMajors: [],
      },
      true,
    );
    expect(line).toContain('libssl-3-x64.dll and libcrypto-3-x64.dll not found');
    expect(line).toContain('Install OpenSSL 3.x (x64)');
    expect(line).toContain('OpenSSL 4.x does not provide these files');
  });

  it('names an installed OpenSSL 4 and where it was found', () => {
    const line = windowsOpenSslDoctorLine(
      {
        missing: ['libssl-3-x64.dll'],
        otherMajors: [{ dll: 'libssl-4-x64.dll', version: 'OpenSSL 4', dir: 'C:\\OpenSSL\\bin' }],
      },
      true,
    );
    expect(line).toContain('Found libssl-4-x64.dll (OpenSSL 4) in C:\\OpenSSL\\bin');
  });
});

describe('windowsDllSearchDirs trailing separators', () => {
  it('treats trailing slashes as the same folder and keeps a drive root', () => {
    const { dirs } = windowsDllSearchDirs(
      { SystemRoot: 'C:\\Windows', Path: 'D:\\;D:\\\\;d:/;E:\\x\\\\\\;e:\\X' },
      'C:\\node\\node.exe',
      'C:\\node',
    );
    expect(dirs).toEqual([
      'C:\\node',
      'C:\\Windows\\System32',
      'C:\\Windows\\System',
      'C:\\Windows',
      'D:\\',
      'E:\\x\\\\\\',
    ]);
  });

  it('handles a path of many slashes quickly, inside a path or at its end', () => {
    for (const entry of [`C:\\x${'\\'.repeat(50_000)}a`, `C:\\x${'\\'.repeat(50_000)}`]) {
      const start = Date.now();
      windowsDllSearchDirs(
        { SystemRoot: 'C:\\Windows', Path: entry },
        'C:\\node\\node.exe',
        'C:\\node',
      );
      expect(Date.now() - start).toBeLessThan(1000);
    }
  });

  it('treats a folder with many trailing slashes as the same folder', () => {
    const { dirs } = windowsDllSearchDirs(
      { SystemRoot: 'C:\\Windows', Path: `C:\\x;C:\\x${'\\'.repeat(50_000)}` },
      'C:\\node\\node.exe',
      'C:\\node',
    );
    expect(dirs.filter((d) => d.toLowerCase().startsWith('c:\\x'))).toEqual(['C:\\x']);
  });
});

describe('skipped network folders in the doctor line (#4812 review)', () => {
  const missingBoth = { missing: ['libssl-3-x64.dll', 'libcrypto-3-x64.dll'], otherMajors: [] };

  it('does not claim folders it skipped were searched', () => {
    const line = windowsOpenSslDoctorLine(missingBoth, true, ['\\\\share\\node']);
    expect(line).toContain('not found in the local folders checked');
    expect(line).toContain('1 network folder was not checked (\\\\share\\node)');
    expect(line).toContain('Unless OpenSSL 3 is in one of those, install OpenSSL 3.x (x64)');
    expect(line).not.toContain('next to Node');
  });

  it('keeps the plain wording when nothing was skipped', () => {
    const line = windowsOpenSslDoctorLine(missingBoth, true, []);
    expect(line).toContain(
      'not found next to Node, in the Windows folders, in the current folder or on PATH.',
    );
    expect(line).toContain('Install OpenSSL 3.x (x64)');
  });

  it('still reports found DLLs plainly when folders were skipped', () => {
    const line = windowsOpenSslDoctorLine({ missing: [], otherMajors: [] }, false, ['\\\\s\\x']);
    expect(line).toBe('OpenSSL 3 check: libssl-3-x64.dll and libcrypto-3-x64.dll were found.');
  });
});

describe('probeWindowsOpenSsl3Bounded (#4812 review)', () => {
  it('runs the lookups in a child process and reports both DLLs missing for an empty folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-openssl-probe-'));
    try {
      const result = probeWindowsOpenSsl3Bounded([dir]);
      expect(result).toEqual({
        status: 'done',
        probe: { missing: ['libssl-3-x64.dll', 'libcrypto-3-x64.dll'], otherMajors: [] },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The probe joins paths with path.win32, so real files only resolve on Windows.
  it.runIf(process.platform === 'win32')(
    'finds DLLs in local folders through the child process and stops once OpenSSL 3 is found',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-openssl-probe-'));
      const [onlyV4, both, later] = ['a', 'b', 'c'].map((name) => path.join(root, name));
      const files: [string, string][] = [
        [onlyV4, 'libssl-4-x64.dll'],
        [both, 'libssl-3-x64.dll'],
        [both, 'libcrypto-3-x64.dll'],
        [later, 'libssl-1_1-x64.dll'],
      ];
      try {
        for (const [dir, dll] of files) {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, dll), '');
        }
        // OpenSSL 4 in the first folder is reported; the OpenSSL 1.1 folder comes
        // after both OpenSSL 3 DLLs were found, so it is never looked at.
        expect(probeWindowsOpenSsl3Bounded([onlyV4, both, later])).toEqual({
          status: 'done',
          probe: {
            missing: [],
            otherMajors: [{ dll: 'libssl-4-x64.dll', version: 'OpenSSL 4', dir: onlyV4 }],
          },
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('tells the child to stop once both OpenSSL 3 DLLs are found', () => {
    let input: unknown;
    const run = (_cmd: string, _args: readonly string[], opts: { input: string }) => {
      input = JSON.parse(opts.input);
      return { status: 0, stdout: '[]' };
    };
    probeWindowsOpenSsl3Bounded(['C:\\a', 'Z:\\slow'], 3000, run);
    expect(input).toEqual({
      files: [
        'C:\\a\\libssl-3-x64.dll',
        'C:\\a\\libcrypto-3-x64.dll',
        'C:\\a\\libssl-4-x64.dll',
        'C:\\a\\libssl-1_1-x64.dll',
        'Z:\\slow\\libssl-3-x64.dll',
        'Z:\\slow\\libcrypto-3-x64.dll',
        'Z:\\slow\\libssl-4-x64.dll',
        'Z:\\slow\\libssl-1_1-x64.dll',
      ],
      stopAfter: ['libssl-3-x64.dll', 'libcrypto-3-x64.dll'],
    });
  });

  it('maps the child output back to found DLLs', () => {
    const run = (_cmd: string, _args: readonly string[], opts: { input: string }) => {
      const { files } = JSON.parse(opts.input) as { files: string[] };
      return {
        status: 0,
        stdout: JSON.stringify(files.filter((f) => /libssl-3|libcrypto-3/.test(f))),
      };
    };
    expect(probeWindowsOpenSsl3Bounded(['C:\\OpenSSL\\bin'], 3000, run)).toEqual({
      status: 'done',
      probe: { missing: [], otherMajors: [] },
    });
  });

  it('reports a timeout instead of blocking when the lookups hang', () => {
    const start = Date.now();
    // A 1 ms limit is shorter than any Node child start-up, so the real spawn times out.
    const result = probeWindowsOpenSsl3Bounded(['C:\\Windows\\System32'], 1);
    expect(result).toEqual({ status: 'timed-out', timeoutMs: 1 });
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it('reports a failed child instead of guessing', () => {
    const run = () => ({ status: 1, stdout: '' });
    expect(probeWindowsOpenSsl3Bounded(['C:\\x'], 3000, run)).toEqual({ status: 'failed' });
    const garbage = () => ({ status: 0, stdout: 'not json' });
    expect(probeWindowsOpenSsl3Bounded(['C:\\x'], 3000, garbage)).toEqual({ status: 'failed' });
  });

  it('describes a timeout in the doctor line', () => {
    const line = windowsOpenSslCheckLine({ status: 'timed-out', timeoutMs: 3000 }, true);
    expect(line).toBe(
      'OpenSSL 3 check: stopped after 3s while looking for libssl-3-x64.dll and ' +
        'libcrypto-3-x64.dll; a folder it checks may be on an unreachable network drive.',
    );
  });
});
