import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  probeWindowsOpenSsl3,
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
    expect(dirs).toEqual([
      'C:\\Program Files\\nodejs',
      'C:\\Windows\\System32',
      'C:\\Windows',
      'D:\\repo',
      'C:\\Tools',
      'C:\\Program Files\\OpenSSL\\bin',
    ]);
  });

  it('falls back to C:\\Windows when no system root is set', () => {
    const dirs = windowsDllSearchDirs({}, 'D:\\node\\node.exe', 'D:\\repo');
    expect(dirs).toEqual(['D:\\node', 'C:\\Windows\\System32', 'C:\\Windows', 'D:\\repo']);
  });

  it('skips UNC network paths, which can block on an unreachable share', () => {
    const dirs = windowsDllSearchDirs(
      {
        SystemRoot: 'C:\\Windows',
        Path: '\\\\fileserver\\tools;\\\\?\\UNC\\fileserver\\bin;//fileserver/x;\\\\?\\C:\\Long\\bin;Z:\\mapped',
      },
      'C:\\node\\node.exe',
      '\\\\fileserver\\home\\repo',
    );
    expect(dirs).toEqual([
      'C:\\node',
      'C:\\Windows\\System32',
      'C:\\Windows',
      '\\\\?\\C:\\Long\\bin',
      'Z:\\mapped',
    ]);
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
    expect(probeWindowsOpenSsl3(searched, exists).missing).toEqual([]);
  });

  it('never touches a UNC PATH entry', () => {
    const searched = windowsDllSearchDirs(
      { SystemRoot: 'C:\\Windows', Path: '\\\\offline-share\\bin' },
      'C:\\nodejs\\node.exe',
      'D:\\app',
    );
    const touched: string[] = [];
    probeWindowsOpenSsl3(searched, (file) => {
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
