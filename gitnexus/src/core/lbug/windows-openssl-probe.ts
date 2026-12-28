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
 * every platform. Doctor runs the lookups in a child process with a time limit
 * (`probeWindowsOpenSsl3Bounded`), because a synchronous check of a file on an
 * unreachable network drive can block for the network timeout.
 */
import { spawnSync } from 'node:child_process';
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

const ALL_PROBED_DLLS: readonly string[] = [
  ...OPENSSL3_DLLS,
  ...OTHER_OPENSSL_MAJORS.map(({ dll }) => dll),
];

/** Default time limit for the bounded probe. */
export const OPENSSL_PROBE_TIMEOUT_MS = 3000;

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

export interface WindowsDllSearch {
  /** Local directories to check, in search order. */
  readonly dirs: readonly string[];
  /** UNC network directories the loader would search but the probe does not check. */
  readonly skipped: readonly string[];
}

/** The bounded probe's outcome: a result, a timeout, or a child that could not run. */
export type BoundedOpenSslProbe =
  | { readonly status: 'done'; readonly probe: WindowsOpenSslProbe }
  | { readonly status: 'timed-out'; readonly timeoutMs: number }
  | { readonly status: 'failed' };

/**
 * A UNC network path (`\\server\share`, `\\?\UNC\server\share`). Checking a
 * file on an unreachable share can block for the network timeout, so the probe
 * skips these. Local device paths such as `\\?\C:\...` are kept.
 */
const isUncPath = (dir: string): boolean =>
  /^[\\/]{2}/.test(dir) && !/^[\\/]{2}[?.][\\/][A-Za-z]:/.test(dir);

/** Drop trailing separators, but keep the one in a drive root such as `C:\`. */
const trimTrailingSeparators = (dir: string): string => {
  let end = dir.length;
  while (end > 0 && (dir[end - 1] === '\\' || dir[end - 1] === '/')) end--;
  const trimmed = dir.slice(0, end);
  return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
};

/**
 * The directories the Windows loader searches for an imported DLL, in the
 * standard order (safe DLL search mode): the folder of the Node executable,
 * the system directory (System32), the 16-bit system directory (System), the
 * Windows directory, the current directory, then each `PATH` entry. Duplicates and empty entries are dropped. UNC network
 * paths are returned in `skipped` instead of `dirs`, so the doctor line can
 * say they were not checked. A mapped drive letter cannot be told apart from
 * a local drive without a filesystem call, so it stays in `dirs`; the bounded
 * probe keeps it from blocking doctor.
 */
export function windowsDllSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  cwd: string = process.cwd(),
): WindowsDllSearch {
  const winPath = path.win32;
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? String.raw`C:\Windows`;
  const pathValue = env.Path ?? env.PATH ?? '';
  const candidates = [
    winPath.dirname(execPath),
    winPath.join(systemRoot, 'System32'),
    winPath.join(systemRoot, 'System'),
    systemRoot,
    cwd,
    ...pathValue.split(';'),
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  const skipped: string[] = [];
  for (const raw of candidates) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (dir.length === 0) continue;
    // `C:\Tools\` and `c:\tools` are the same folder.
    const key = trimTrailingSeparators(winPath.normalize(dir)).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    (isUncPath(dir) ? skipped : dirs).push(dir);
  }
  return { dirs, skipped };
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
 * Reads `{ files, stopAfter }` as JSON on stdin and prints, as a JSON array,
 * the files that exist. It checks them in order and stops once a file with
 * each name in `stopAfter` has been found, so a slow network folder later in
 * the list cannot turn a found result into a timeout. Kept tiny and
 * dependency-free so it runs with `node -e` in any install.
 */
const EXISTS_CHILD_SCRIPT =
  "const fs=require('fs');let s='';process.stdin.setEncoding('utf8');" +
  "process.stdin.on('data',(d)=>{s+=d;}).on('end',()=>{const{files,stopAfter}=JSON.parse(s);" +
  'const seen=new Set();const out=[];for(const f of files){let ok=false;' +
  'try{ok=fs.existsSync(f);}catch{}if(!ok)continue;out.push(f);' +
  "const name=require('path').win32.basename(f).toLowerCase();" +
  'if(stopAfter.includes(name))seen.add(name);if(seen.size===stopAfter.length)break;}' +
  'process.stdout.write(JSON.stringify(out));});';

type SpawnRunner = (
  command: string,
  args: readonly string[],
  options: {
    input: string;
    timeout: number;
    encoding: 'utf8';
    windowsHide: boolean;
    maxBuffer: number;
  },
) => { status: number | null; stdout: string; error?: Error };

/**
 * `probeWindowsOpenSsl3` with every file lookup in a child process that is
 * killed after `timeoutMs`, so an unreachable mapped network drive cannot
 * block doctor for the network timeout. The child stops once both OpenSSL 3
 * DLLs are found, so a slow folder after them does not cause a timeout.
 */
export function probeWindowsOpenSsl3Bounded(
  dirs: readonly string[],
  timeoutMs: number = OPENSSL_PROBE_TIMEOUT_MS,
  run: SpawnRunner = spawnSync as unknown as SpawnRunner,
): BoundedOpenSslProbe {
  const files = dirs.flatMap((dir) => ALL_PROBED_DLLS.map((dll) => path.win32.join(dir, dll)));
  const result = run(process.execPath, ['-e', EXISTS_CHILD_SCRIPT], {
    // Once both OpenSSL 3 DLLs are found, later folders cannot change the
    // doctor line (other majors are reported only when one is missing).
    input: JSON.stringify({ files, stopAfter: OPENSSL3_DLLS }),
    timeout: timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    return { status: 'timed-out', timeoutMs };
  }
  if (result.error || result.status !== 0) return { status: 'failed' };
  let present: Set<string>;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(parsed)) return { status: 'failed' };
    present = new Set(parsed.filter((f): f is string => typeof f === 'string'));
  } catch {
    return { status: 'failed' };
  }
  return { status: 'done', probe: probeWindowsOpenSsl3(dirs, (file) => present.has(file)) };
}

const formatSkipped = (skipped: readonly string[]): string =>
  `${skipped.length} network folder${skipped.length === 1 ? ' was' : 's were'} not checked ` +
  `(${skipped.join(', ')})`;

/**
 * One doctor line describing the probe. When both OpenSSL 3 DLLs resolve, it
 * reports only that, unless the loader error is recognized as Windows error
 * 126 (a missing module): then the missing library is more likely the Visual C++ runtime. Other
 * failures, such as access denied or a missing procedure, are not evidence of
 * a missing library, so the line does not name one. When network folders were
 * skipped, a missing DLL is reported as missing from the folders checked, not
 * as absent.
 */
export function windowsOpenSslDoctorLine(
  probe: WindowsOpenSslProbe,
  loaderReportsMissingModule: boolean,
  skipped: readonly string[] = [],
): string {
  if (probe.missing.length === 0) {
    const found = 'OpenSSL 3 check: libssl-3-x64.dll and libcrypto-3-x64.dll were found';
    return loaderReportsMissingModule
      ? `${found}, so the missing module is more likely the Visual C++ 2015-2022 ` +
          'Redistributable (x64).'
      : `${found}.`;
  }
  const missing = probe.missing.join(' and ');
  const install =
    'install OpenSSL 3.x (x64) as a system runtime; OpenSSL 4.x does not provide these files.';
  let line =
    skipped.length === 0
      ? `OpenSSL 3 check: ${missing} not found next to Node, in the Windows folders, in the ` +
        `current folder or on PATH. ${install.charAt(0).toUpperCase()}${install.slice(1)}`
      : `OpenSSL 3 check: ${missing} not found in the local folders checked; ` +
        `${formatSkipped(skipped)}. Unless OpenSSL 3 is in one of those, ${install}`;
  for (const other of probe.otherMajors) {
    line +=
      ` Found ${other.dll} (${other.version}) in ${other.dir}; that version does not satisfy ` +
      'the extension, so OpenSSL 3.x is needed as well.';
  }
  return line;
}

/** The doctor line for any bounded-probe outcome. */
export function windowsOpenSslCheckLine(
  result: BoundedOpenSslProbe,
  loaderReportsMissingModule: boolean,
  skipped: readonly string[] = [],
): string {
  if (result.status === 'timed-out') {
    return (
      `OpenSSL 3 check: stopped after ${result.timeoutMs / 1000}s while looking for ` +
      'libssl-3-x64.dll and libcrypto-3-x64.dll; a folder it checks may be on an unreachable ' +
      'network drive.'
    );
  }
  if (result.status === 'failed') {
    return 'OpenSSL 3 check: could not run the DLL lookup.';
  }
  return windowsOpenSslDoctorLine(result.probe, loaderReportsMissingModule, skipped);
}
