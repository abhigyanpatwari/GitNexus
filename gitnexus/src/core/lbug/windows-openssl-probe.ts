/**
 * Windows-only OpenSSL 3 probe for `gitnexus doctor` (#4812).
 *
 * The FTS and VECTOR extensions import `libssl-3-x64.dll` and
 * `libcrypto-3-x64.dll`. When they are missing, Windows reports error 126
 * without naming the module, and the generic remedy leads with the Visual C++
 * redistributable. The common package-manager install (OpenSSL Light via
 * winget) is now OpenSSL 4, whose DLLs carry a `-4-` suffix and do not satisfy
 * the import. This probe checks the directories Windows searches for those
 * DLLs, so doctor can name the missing file and notice a different major.
 *
 * It only reports what it finds. It never adds a directory to `PATH` or copies
 * a DLL. Filesystem access goes through an injectable `exists` so tests run on
 * every platform.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

/** Whether doctor should run this probe. A function so tests can enable it on any host. */
export const appliesToHost = (platform: NodeJS.Platform = process.platform): boolean =>
  platform === 'win32';

/** The DLLs the LadybugDB extensions import on Windows x64. */
export const OPENSSL3_DLLS = ['libssl-3-x64.dll', 'libcrypto-3-x64.dll'] as const;

/** Other OpenSSL majors whose presence explains a still-failing load. */
const OTHER_OPENSSL_MAJORS: readonly { readonly dll: string; readonly version: string }[] = [
  { dll: 'libssl-4-x64.dll', version: 'OpenSSL 4' },
  { dll: 'libssl-1_1-x64.dll', version: 'OpenSSL 1.1' },
];

export interface WindowsOpenSslProbe {
  /** OpenSSL 3 DLLs found in none of the searched directories. */
  readonly missing: readonly string[];
  /** Other-major OpenSSL DLLs found, with the directory each was found in. */
  readonly otherMajors: readonly {
    readonly dll: string;
    readonly version: string;
    readonly dir: string;
  }[];
}

/**
 * A UNC network path (`\\server\share`, `\\?\UNC\server\share`). Checking a
 * file on an unreachable share can block for the network timeout, so the probe
 * skips these. Local device paths such as `\\?\C:\...` are kept.
 */
const isUncPath = (dir: string): boolean =>
  /^[\\/]{2}/.test(dir) && !/^[\\/]{2}[?.][\\/][A-Za-z]:/.test(dir);

/**
 * The directories the Windows loader searches for an imported DLL, in the
 * standard order (safe DLL search mode): the folder of the Node executable,
 * the system directory, the Windows directory, the current directory, then
 * each `PATH` entry. Duplicates, empty entries and UNC network paths are
 * dropped. A mapped drive letter cannot be told apart from a local drive
 * without a filesystem call, so it is still checked.
 */
export function windowsDllSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  cwd: string = process.cwd(),
): string[] {
  const winPath = path.win32;
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? 'C:\\Windows';
  const pathValue = env.Path ?? env.PATH ?? '';
  const candidates = [
    winPath.dirname(execPath),
    winPath.join(systemRoot, 'System32'),
    systemRoot,
    cwd,
    ...pathValue.split(';'),
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const raw of candidates) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (dir.length === 0 || isUncPath(dir)) continue;
    // `C:\Tools\` and `c:\tools` are the same folder. Keep a drive root's slash.
    const key = winPath
      .normalize(dir)
      .replace(/(?<!^[A-Za-z]:)[\\/]+$/, '')
      .toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

/** Look for the OpenSSL 3 DLLs, and for other majors, in `dirs`. */
export function probeWindowsOpenSsl3(
  dirs: readonly string[],
  exists: (file: string) => boolean = existsSync,
): WindowsOpenSslProbe {
  const found = (dll: string): string | undefined =>
    dirs.find((dir) => {
      try {
        return exists(path.win32.join(dir, dll));
      } catch {
        return false;
      }
    });
  const missing = OPENSSL3_DLLS.filter((dll) => found(dll) === undefined);
  const otherMajors = OTHER_OPENSSL_MAJORS.flatMap(({ dll, version }) => {
    const dir = found(dll);
    return dir === undefined ? [] : [{ dll, version, dir }];
  });
  return { missing, otherMajors };
}

/**
 * One doctor line describing the probe. When both OpenSSL 3 DLLs resolve, it
 * reports only that, unless the loader said a module is missing (Windows error
 * 126): then the missing library is more likely the Visual C++ runtime. Other
 * failures, such as access denied or a missing procedure, are not evidence of
 * a missing library, so the line does not name one.
 */
export function windowsOpenSslDoctorLine(
  probe: WindowsOpenSslProbe,
  loaderReportsMissingModule: boolean,
): string {
  if (probe.missing.length === 0) {
    const found = 'OpenSSL 3 check: libssl-3-x64.dll and libcrypto-3-x64.dll were found';
    return loaderReportsMissingModule
      ? `${found}, so the missing module is more likely the Visual C++ 2015-2022 ` +
          'Redistributable (x64).'
      : `${found}.`;
  }
  let line =
    `OpenSSL 3 check: ${probe.missing.join(' and ')} not found next to Node, in the Windows ` +
    'folders, in the current folder or on a local PATH entry. Install OpenSSL 3.x (x64) as a system runtime; OpenSSL 4.x ' +
    'does not provide these files.';
  for (const other of probe.otherMajors) {
    line +=
      ` Found ${other.dll} (${other.version}) in ${other.dir}; that version does not satisfy ` +
      'the extension, so OpenSSL 3.x is needed as well.';
  }
  return line;
}
