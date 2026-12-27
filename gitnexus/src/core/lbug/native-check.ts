import fs from 'fs';
import path from 'path';
import { createRequire } from 'node:module';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { escapeCypherString } from 'gitnexus-shared';
import { resolveVendoredFtsPath, resolveVendoredVectorPath } from './vendored-extension-path.js';

/** Cap the out-of-process native load probe so a hung filesystem cannot wedge a
 *  CLI startup gate (same bounding rationale as the extension probe below). */
const NATIVE_LOAD_PROBE_TIMEOUT_MS = 15_000;

// The empty probe only loads an extension. Bound both the buffer pool and the
// database mapping. Their native defaults use 80% of host RAM and up to 8 TiB.
// Keep this local so doctor can start when the native addon is missing.
const PROBE_ALLOCATION_BYTES = 64 * 1024 * 1024;

/**
 * Why the native check failed. A failed check is NOT necessarily a missing
 * binary — the package may be absent, the binary may be absent, a binary that is
 * right there may fail to load (host glibc too old, truncated download), or the
 * prebuilt may be present and merely unwritable into place.
 * Callers that render a status line must tell those apart: reporting all of them
 * as "missing" sends users to reinstall a file they already have (#2672).
 */
export type NativeCheckFailureKind =
  | 'package_missing'
  | 'binary_missing'
  | 'binary_unwritable'
  | 'load_failed';

export interface NativeCheckResult {
  ok: boolean;
  binaryPath?: string;
  message?: string;
  /** Set only when `ok` is false. */
  kind?: NativeCheckFailureKind;
}

/**
 * Outcome of the prebuilt-binary restore below. Not a boolean, because the two
 * failure modes need OPPOSITE remedies: `no-prebuilt` means nothing was there to
 * copy (a genuinely skipped/absent install — the lifecycle-script advice
 * applies), while `copy-failed` means the binary IS on disk and only writing it
 * into place failed, which is a filesystem permission problem that allowing
 * build scripts cannot fix. Collapsing them sent read-only-`node_modules` users
 * (a baked container layer mounted read-only, a common CI pattern) around the
 * `trustedDependencies` / `--allow-build` loop forever.
 */
type RestoreOutcome = 'restored' | 'no-prebuilt' | 'copy-failed';

/**
 * Packages whose install lifecycle script must run for gitnexus to work. Every
 * repair line below renders from this one list rather than spelling it out, so a
 * fourth native package cannot land in `package.json` while the advice keeps
 * naming three — a partial list leaves that package unbuilt and the "repair"
 * only half works. `lbug-native-check.test.ts` pins the list to
 * gitnexus/package.json's own `trustedDependencies`, which is the same set.
 * (Deliberately a local const, not an import of the hook cjs's
 * PNPM_ALLOW_BUILD_BASE: this module is the dependency-light startup gate.)
 */
const NATIVE_BUILD_PACKAGES = ['@ladybugdb/core', 'gitnexus', 'tree-sitter'] as const;
const ALLOW_BUILD_FLAGS = NATIVE_BUILD_PACKAGES.map((p) => `--allow-build=${p}`).join(' ');

/**
 * bun repair advice, shared by both failure messages so they cannot drift.
 *
 * `trustedDependencies` in a package.json is NOT what makes `bunx gitnexus@latest`
 * work — see the note on restorePrebuiltNativeBinary — so a one-shot user, who
 * has no package.json to edit, gets an actionable alternative instead of advice
 * they cannot follow.
 */
const BUN_REPAIR_LINES = [
  '  - bun: inside a project, add to package.json and reinstall:',
  `      "trustedDependencies": [${NATIVE_BUILD_PACKAGES.map((p) => `"${p}"`).join(', ')}]`,
  '    A one-shot `bunx gitnexus@latest …` has no package.json to put that in —',
  '    install once instead:  bun install -g gitnexus',
];

/**
 * Re-do the copy `@ladybugdb/core`'s install script performs, when a package
 * manager skipped that script but still downloaded the prebuilt binary.
 *
 * The binary is published in a per-platform optional sub-package
 * (`@ladybugdb/core-<platform>-<arch>`) and the install script only copies it up
 * into the main package. Every "install lifecycle script was skipped" case
 * therefore has the file sitting on disk one directory over, and this restores
 * it without a network fetch or a source build.
 *
 * Load-bearing for `bunx gitnexus@latest …`: bun skips lifecycle scripts for a
 * `bunx` fetch and has no per-invocation opt-in (its `--trust` flag writes
 * trustedDependencies into a project package.json, which a one-shot has none
 * of), AND bun re-extracts the package on every `bunx` run — so a manual repair
 * is wiped before the next invocation and in-process recovery is the only thing
 * that can work. Also covers `pnpm dlx` without `--allow-build` and
 * `npm --ignore-scripts`.
 *
 * This — not the `trustedDependencies` field in gitnexus/package.json — is what
 * makes the bunx lane work. That field only takes effect for someone running
 * `bun install` / `pnpm install` INSIDE this repo: a `bunx gitnexus@latest`
 * one-shot never reads it, and neither does `bun add gitnexus` in a consumer
 * project (trust is read from the consumer's own root manifest, not from a
 * dependency's). Do not delete this function as redundant with that field.
 *
 * Best-effort by construction: any failure (read-only node_modules, absent
 * sub-package, unsupported platform) returns a non-`'restored'` outcome and the
 * caller falls through to the existing diagnostics unchanged.
 */
function restorePrebuiltNativeBinary(pkgDir: string, binaryPath: string): RestoreOutcome {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8')) as {
      name?: unknown;
    };
    if (typeof manifest.name !== 'string' || manifest.name.length === 0) return 'no-prebuilt';

    const candidates: string[] = [];
    try {
      // require.resolve finds the sub-package regardless of hoisting depth,
      // matching how the install script locates it.
      const subPkg = createRequire(import.meta.url).resolve(
        `${manifest.name}-${process.platform}-${process.arch}/package.json`,
        { paths: [pkgDir] },
      );
      candidates.push(path.join(path.dirname(subPkg), 'lbugjs.node'));
    } catch {
      // Sub-package not installed (unsupported platform or missing optionalDep).
    }
    // Legacy prebuilt/ layout, for tarballs published before the per-platform
    // sub-package migration — the same fallback order the install script uses.
    candidates.push(
      path.join(pkgDir, 'prebuilt', `lbugjs-${process.platform}-${process.arch}.node`),
    );

    const prebuilt = candidates.find((candidate) => fs.existsSync(candidate));
    if (prebuilt === undefined) return 'no-prebuilt';

    // The copy gets its own catch: an EACCES/EROFS here is the one failure that
    // proves the binary exists and only the write was refused, and the outer
    // catch would flatten that back into "nothing to restore".
    try {
      fs.copyFileSync(prebuilt, binaryPath);
    } catch {
      return 'copy-failed';
    }
    return fs.existsSync(binaryPath) ? 'restored' : 'copy-failed';
  } catch {
    return 'no-prebuilt';
  }
}

/**
 * Render the failure for a binary that is absent and could not be restored.
 *
 * Split by outcome because the two need OPPOSITE remedies, and the split is
 * `Exclude`-typed so adding a RestoreOutcome forces a decision here rather than
 * silently inheriting the lifecycle-script advice. `copy-failed` also gets its
 * own `kind`: the message says the binary IS present, and doctor's status line
 * switches on `kind` — leaving it `binary_missing` would print "✗ lbugjs.node
 * missing" directly above text saying the opposite, which is exactly the
 * contradiction #2672 removed.
 */
function unrestorableBinaryFailure(
  outcome: Exclude<RestoreOutcome, 'restored'>,
  pkgDir: string,
  binaryPath: string,
): NativeCheckResult {
  const lines =
    outcome === 'copy-failed'
      ? [
          'LadybugDB native binary (lbugjs.node) could not be put into place.',
          '',
          'The prebuilt binary IS present in the platform sub-package — only copying it into',
          `  ${pkgDir}`,
          'was refused, which is a filesystem permission problem (read-only or non-writable',
          'node_modules), not a skipped install script.',
          '',
          'To repair, make that directory writable, or reinstall gitnexus somewhere writable:',
          '  npm i -g gitnexus@latest   # or: bun install -g gitnexus',
          '',
          'Allowing build scripts (trustedDependencies, --allow-build, ignore-scripts) will',
          'NOT help here — the install script fails on the same write.',
        ]
      : [
          'LadybugDB native binary (lbugjs.node) is missing.',
          '',
          'This usually happens when the install lifecycle script was skipped.',
          '',
          'To repair:',
          `  node ${path.join(pkgDir, 'install.js')}`,
          '',
          'Common causes:',
          '  - pnpm dlx / pnpx skip build scripts by default (security model). Options:',
          '      # Keep pnpm dlx — explicitly allow the required builds:',
          `      pnpm ${ALLOW_BUILD_FLAGS} \\`,
          '        dlx gitnexus@latest serve',
          '      # Or install globally with build scripts allowed (pnpm 10.2+):',
          `      pnpm add -g ${ALLOW_BUILD_FLAGS} gitnexus`,
          '      # Or npm i -g gitnexus@latest (bare npx on npm 11 may crash before gitnexus runs).',
          ...BUN_REPAIR_LINES,
          '  - npm configured with ignore-scripts=true',
          '    (in .npmrc or via --ignore-scripts).',
        ];
  return {
    ok: false,
    binaryPath,
    kind: outcome === 'copy-failed' ? 'binary_unwritable' : 'binary_missing',
    message: lines.join('\n'),
  };
}

/**
 * Materialize a skipped install-script copy before recording analyzer identity.
 * This only copies the already-installed prebuilt; it never loads native code.
 * checkLbugNative still owns load probing and diagnostics after identity capture.
 */
export function prepareLbugNativeBinary(overridePkgDir?: string): void {
  try {
    const pkgDir =
      overridePkgDir ?? path.dirname(createRequire(import.meta.url).resolve('@ladybugdb/core'));
    const binaryPath = path.join(pkgDir, 'lbugjs.node');
    if (!fs.existsSync(binaryPath)) restorePrebuiltNativeBinary(pkgDir, binaryPath);
  } catch {
    // The normal check reports missing packages and failed recovery unchanged.
  }
}

export function checkLbugNative(overridePkgDir?: string): NativeCheckResult {
  let pkgDir: string;

  if (overridePkgDir) {
    pkgDir = overridePkgDir;
  } else {
    try {
      const _require = createRequire(import.meta.url);
      const mainEntry = _require.resolve('@ladybugdb/core');
      pkgDir = path.dirname(mainEntry);
    } catch {
      return {
        ok: false,
        kind: 'package_missing',
        message: [
          'LadybugDB package (@ladybugdb/core) is not installed.',
          '',
          'Run:  npm install',
        ].join('\n'),
      };
    }
  }

  const binaryPath = path.join(pkgDir, 'lbugjs.node');
  // A missing binary is recoverable whenever the prebuilt sub-package is present
  // — the install script's copy is all that was skipped. Try that before
  // reporting failure, so runners that cannot opt into lifecycle scripts (bunx)
  // work instead of dead-ending on instructions they have no way to follow.
  const restore = fs.existsSync(binaryPath)
    ? 'restored'
    : restorePrebuiltNativeBinary(pkgDir, binaryPath);
  if (restore !== 'restored') return unrestorableBinaryFailure(restore, pkgDir, binaryPath);

  // Validate loadability in a THROWAWAY CHILD PROCESS, not in-process. A merely
  // truncated or corrupted .node (valid header, missing pages) does not throw a
  // catchable error — it SIGBUSes the dynamic loader mid-dlopen, which would take
  // the whole CLI down with a raw exit 135 and no guidance (#2441). Loading it in
  // a child lets us observe that crash (a non-zero exit or a kill signal) and turn
  // it into the same actionable failure as a clean load error. The child requires
  // the binary by absolute path, exactly as the former in-process load did.
  const probe = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', binaryPath], {
    encoding: 'utf8',
    timeout: NATIVE_LOAD_PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'ignore', 'pipe'],
    // Run as Node even if process.execPath is an Electron/embedder binary.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });

  // Only a child that actually RAN and failed proves the binary is bad. If the
  // probe could not run at all — a spawn error or a timeout, e.g. a sandbox that
  // forbids subprocesses or a non-Node execPath — we could not test the binary,
  // so we stay out of the way and let the command's own load be the authority
  // rather than condemn a healthy binary. (#2441 still holds: a genuinely broken
  // binary loaded in-process later still exits non-zero.)
  if (probe.error || probe.status === 0) {
    return { ok: true, binaryPath };
  }

  // A reinstall delivers the same prebuilt binary. Diagnose host prerequisites
  // before offering the generic binary repair instructions (#2672, #4280).
  const stderr = probe.stderr ?? '';
  const hostExplanation = glibcTooOldMessage(stderr) ?? missingSharedLibraryMessage(stderr);
  if (hostExplanation !== null) {
    return {
      ok: false,
      binaryPath,
      kind: 'load_failed',
      message: [
        'LadybugDB native binary (lbugjs.node) exists but failed to load:',
        `  ${describeNativeLoadFailure(probe)}`,
        '',
        hostExplanation,
      ].join('\n'),
    };
  }

  // Same for a Windows install reached from Linux under WSL: that install has no
  // Linux prebuilt, so its install.js would fall back to a from-source build.
  const shadowExplanation = windowsInstallShadowMessage(binaryPath);
  if (shadowExplanation !== null) {
    return {
      ok: false,
      binaryPath,
      kind: 'load_failed',
      message: [
        'LadybugDB native binary (lbugjs.node) exists but failed to load:',
        `  ${describeNativeLoadFailure(probe)}`,
        '',
        shadowExplanation,
      ].join('\n'),
    };
  }

  return {
    ok: false,
    binaryPath,
    kind: 'load_failed',
    message: [
      'LadybugDB native binary (lbugjs.node) exists but failed to load:',
      `  ${describeNativeLoadFailure(probe)}`,
      '',
      'This can happen with a truncated file, ABI mismatch, or wrong-platform binary.',
      '',
      'To repair:',
      `  node ${path.join(pkgDir, 'install.js')}`,
      '',
      'If install scripts were skipped (pnpm dlx / pnpx / ignore-scripts):',
      `  pnpm ${ALLOW_BUILD_FLAGS} \\`,
      '    dlx gitnexus@latest serve',
      `  pnpm add -g ${ALLOW_BUILD_FLAGS} gitnexus`,
      ...BUN_REPAIR_LINES,
    ].join('\n'),
  };
}

/**
 * Describe a child-observed native load failure. Reached only after a probe that
 * actually ran and failed: a fatal signal (SIGBUS/SIGSEGV ⇒ truncated/corrupt
 * binary), otherwise the child's own load error lifted from its stderr.
 */
function describeNativeLoadFailure(probe: SpawnSyncReturns<string>): string {
  if (probe.signal) {
    return `crashed while loading (signal ${probe.signal}) — the binary is likely truncated or corrupted`;
  }
  const lines = (probe.stderr ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = lines.find((line) => /^\w*Error: /.test(line));
  return (
    errorLine?.replace(/^\w*Error:\s*/, '') ??
    lines.at(-1) ??
    `exited with code ${probe.status ?? 'unknown'}`
  );
}

/**
 * A `GLIBC_<version>` token. The dynamic loader names the first unresolved
 * versioned symbol as ``version `GLIBC_2.34' not found (required by …)``, but we
 * key on the token plus a "not found" line rather than on glibc's exact
 * backtick/apostrophe quoting: if that wording ever changes, this degrades to
 * the generic failure message instead of misfiring.
 */
const GLIBC_VERSION_TOKEN = /GLIBC_(\d+(?:\.\d+)+)/g;

/** Numeric dotted-segment order — glibc 2.9 is OLDER than 2.34, not newer. */
function compareDottedVersions(a: string, b: string): number {
  const left = a.split('.').map((part) => Number.parseInt(part, 10));
  const right = b.split('.').map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * This host's runtime glibc, or null when Node cannot report it (musl builds,
 * embedders without `process.report`). Read locally rather than through
 * analyzer-identity's `detectLibcVariant`: that module is deliberately reached
 * via dynamic import from the CLI lazy actions, and this file is the
 * dependency-light startup gate that must not pull it in.
 */
export function hostGlibcVersion(): string | null {
  try {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: unknown } }
      | undefined;
    const runtime = report?.header?.glibcVersionRuntime;
    return typeof runtime === 'string' && runtime.length > 0 ? runtime : null;
  } catch {
    // Report generation is optional on some embedded Node builds; an unknown
    // host version still leaves the required version worth printing.
    return null;
  }
}

/**
 * Explain a glibc-too-old native load failure, or null when the probe's stderr
 * describes something else.
 *
 * Reinstalling cannot fix this class — the package ships one prebuilt binary per
 * platform — so the caller must NOT fall through to the reinstall instructions
 * (#2672). Exported for direct unit testing: a real `GLIBC_2.34' not found`
 * cannot be provoked on a host whose glibc is new enough to run the tests.
 */
export function glibcTooOldMessage(stderr: string): string | null {
  const required = stderr
    .split('\n')
    .filter((line) => /not found/i.test(line))
    .flatMap((line) => [...line.matchAll(GLIBC_VERSION_TOKEN)].map((match) => match[1]))
    .sort(compareDottedVersions)
    .at(-1);
  if (required === undefined) return null;

  const host = hostGlibcVersion();
  return [
    "This host's C library (glibc) is older than the prebuilt binary requires.",
    `  required:  glibc ${required} or newer`,
    `  this host: ${host === null ? 'glibc version could not be determined' : `glibc ${host}`}`,
    '',
    'Reinstalling will NOT help — every download ships the same prebuilt binary.',
    '',
    'Options:',
    `  - Run GitNexus on a distribution with glibc ${required} or newer`,
    '    (Ubuntu 22.04+, RHEL/Rocky/Alma 9+, Debian 12+, Fedora 35+).',
    '  - Or use the GitNexus container image, which bundles a current glibc.',
  ].join('\n');
}

/**
 * Explain a load failure caused by a Windows build of lbugjs.node on Linux, or null.
 *
 * Under WSL, a non-interactive `wsl.exe bash -lc …` inherits the Windows PATH,
 * so a Windows `npm i -g gitnexus` shim (under `/mnt/c/…`) can win over the
 * Linux install and Linux node then loads the Windows prebuilt. Keyed on the
 * binary itself (a PE file starts with `MZ` and carries a `PE\0\0` header) rather
 * than on the `/mnt/<drive>/` path, so a Linux build that merely lives on a
 * Windows drive, or a custom WSL automount root, is not misreported.
 */
export function windowsInstallShadowMessage(
  binaryPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'linux') return null;
  // Truncated headers keep the generic guidance. Read the PE signature and
  // 20-byte COFF header where e_lfanew points, even if the DOS stub exceeds 4 KB.
  const head = Buffer.alloc(0x40);
  const peHeader = Buffer.alloc(4 + 20);
  try {
    const fd = fs.openSync(binaryPath, 'r');
    try {
      if (fs.readSync(fd, head, 0, head.length, 0) < head.length) return null;
      if (head.toString('latin1', 0, 2) !== 'MZ') return null;
      const peOffset = head.readUInt32LE(0x3c);
      if (fs.readSync(fd, peHeader, 0, peHeader.length, peOffset) < peHeader.length) {
        return null;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  if (peHeader.toString('latin1', 0, 4) !== 'PE\0\0') return null;
  return [
    'This lbugjs.node is a Windows build, so Linux node cannot load it.',
    `  ${binaryPath}`,
    '',
    'Under WSL this usually means a Windows-installed gitnexus is shadowing the',
    'Linux one on PATH: WSL appends the Windows PATH, so a non-interactive',
    '`wsl.exe bash -lc …` launch can pick up the Windows npm shim.',
    'Reinstalling that copy will NOT help — Windows npm installs Windows binaries.',
    '',
    'Options:',
    '  - Install gitnexus inside WSL with the Linux npm (`which npm` must not be',
    '    a Windows path):  npm install -g gitnexus',
    '  - Put the Linux npm global bin directory first on PATH in the launch command.',
    '  - If you no longer use it on Windows, remove the Windows copy',
    '    (from Windows: npm uninstall -g gitnexus).',
    '  - Or set `appendWindowsPath = false` under [interop] in /etc/wsl.conf',
    '    (this hides every Windows command, such as code and explorer.exe, from WSL).',
    '    It takes effect after a restart: save your work, run `wsl --shutdown` from',
    '    Windows, then reopen the distribution.',
  ].join('\n');
}

/**
 * Explain a native load failure caused by a missing shared library the
 * prebuilt binary links against, or null when the probe's stderr describes
 * something else.
 *
 * The POSIX prebuilds of @ladybugdb/core link OpenSSL 3 dynamically (#4280).
 */
export function missingSharedLibraryMessage(stderr: string): string | null {
  const missing = extractMissingSharedLibrary(stderr);
  // When the loader names the addon itself, keep the existing binary diagnostic.
  if (missing === null || missing.library === 'lbugjs.node') return null;
  const { library, platform } = missing;

  const lines = [
    'A shared library the LadybugDB native binary links against is missing on this host.',
    `  missing library:  ${library}`,
    '',
    'Reinstalling will NOT help — every download ships the same prebuilt binary.',
    '',
  ];
  if (!isOpenSsl3Library(library)) {
    const searchPath = platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH';
    lines.push(
      `Install the package that provides ${library} on this host.`,
      `If it is already installed in a nonstandard directory, add that directory to ${searchPath}.`,
    );
  } else if (platform === 'darwin') {
    lines.push(
      'To fix, install OpenSSL 3 on this host:',
      '  - Homebrew:  brew install openssl@3 (openssl@4 does not provide this library)',
      '  - MacPorts:  sudo port install openssl3',
    );
  } else {
    lines.push(
      'To fix, install the OpenSSL 3 runtime package for your distribution:',
      '  - Debian 12, Ubuntu 22.04:  libssl3',
      '  - Ubuntu 24.04+:  libssl3t64',
      '  - RHEL/Rocky/Alma 9+, Fedora:  openssl-libs',
    );
  }
  return lines.join('\n');
}

/**
 * dyld gives the dependency path on its own line. ld.so gives the library
 * immediately before its error marker. Locate the marker first so long stderr
 * without it takes a single scan.
 */
function extractMissingSharedLibrary(
  stderr: string,
): { library: string; platform: 'darwin' | 'linux' } | null {
  const dylib = /Library not loaded:([^\r\n]*)/i.exec(stderr)?.[1].trim();
  if (dylib) {
    // dyld uses the same heading for a library it found but could not use.
    const reason = /\bReason:([^\r\n]*)/i.exec(stderr)?.[1];
    const unusable = /(?:incompatible|wrong) architecture|code signature|permission denied/i;
    if (reason && unusable.test(reason)) return null;
    return { library: path.posix.basename(dylib), platform: 'darwin' };
  }

  const marker = /: cannot open shared object file(?:$|[\r\n]|: no such file or directory\b)/i.exec(
    stderr,
  );
  if (!marker) return null;
  const token = stderr.slice(0, marker.index).split(/[\s:]/).at(-1);
  return token ? { library: path.posix.basename(token), platform: 'linux' } : null;
}

/** The OpenSSL 3 library names shipped by the macOS and Linux runtime packages. */
function isOpenSsl3Library(library: string): boolean {
  return /^lib(?:ssl|crypto)(?:\.so\.3|\.3\.dylib)$/i.test(library);
}

export interface FtsProbeResult {
  loaded: boolean;
  /** Collapsed LadybugDB error when `loaded` is false. */
  reason?: string;
  /** Policy `never` refused the probe — not a load failure. */
  suppressed?: boolean;
}

export type FtsAvailabilityLabel = 'available' | 'unavailable' | 'suppressed';

export const ftsAvailabilityLabel = (probe: FtsProbeResult): FtsAvailabilityLabel => {
  if (probe.loaded) return 'available';
  if (probe.suppressed) return 'suppressed';
  return 'unavailable';
};

/** Same shape for every optional extension; `FtsProbeResult` is the legacy name. */
export type ExtensionProbeResult = FtsProbeResult;

const DEFAULT_FTS_PROBE_TIMEOUT_MS = 10_000;

/** A LadybugDB query result exposes a synchronous `close()`. */
interface CloseableResult {
  close(): void;
}

/** Close each result, swallowing close-time errors so a successful LOAD is not
 *  misreported as a failure (native-check keeps no static lbug dependency, so it
 *  cannot reuse the adapter's closeQueryResults — that would eagerly load the
 *  module and defeat the dynamic import below). */
const closeProbeResults = (result: unknown): void => {
  for (const r of Array.isArray(result) ? result : [result]) {
    try {
      (r as CloseableResult)?.close?.();
    } catch {
      // ignore — a close failure must not flip a successful LOAD to failed
    }
  }
};

/**
 * Live-probe `LOAD EXTENSION fts` on a throwaway in-memory database.
 *
 * `doctor` used to print the static platform capability, which contradicted
 * analyze whenever the extension file was missing or unloadable (#2374).
 * LOAD never touches the network, so the probe is safe offline, and it
 * surfaces LadybugDB's real error — which distinguishes a missing extension
 * file from a present-but-broken one (wrong platform, truncated download).
 * Dynamic import so doctor still runs when the native module itself is broken.
 *
 * Bounded by `timeoutMs`: an unresponsive extension file (e.g. on a hung
 * network home dir) must never freeze `doctor` — the tool the degradation
 * warnings send users to. `Promise.race` lets doctor report and move on; it
 * cannot cancel an in-flight native call, so a future thread-blocking case
 * would need an out-of-process probe.
 */
/** Local copy of the env policy parse — must not import extension-loader
 *  (that module statically pulls lbug-config, which would break doctor when
 *  the native addon is missing). */
type ProbeInstallPolicy = 'auto' | 'load-only' | 'never';

const resolveProbeInstallPolicy = (): ProbeInstallPolicy => {
  const raw = process.env.GITNEXUS_LBUG_EXTENSION_INSTALL;
  if (raw === 'load-only' || raw === 'never' || raw === 'auto') return raw;
  return 'load-only';
};

export interface FtsProbeOptions {
  policy?: ProbeInstallPolicy;
  /** Injected vendored path. `null` skips path-LOAD; omit to resolve from disk. */
  vendoredPath?: string | null;
}

export async function probeFtsExtensionLoad(
  timeoutMs: number = DEFAULT_FTS_PROBE_TIMEOUT_MS,
  opts?: FtsProbeOptions,
): Promise<FtsProbeResult> {
  const policy = opts?.policy ?? resolveProbeInstallPolicy();
  if (policy === 'never') {
    return {
      loaded: false,
      suppressed: true,
      reason: 'suppressed by policy GITNEXUS_LBUG_EXTENSION_INSTALL=never',
    };
  }
  const vendoredPath =
    opts?.vendoredPath !== undefined ? opts.vendoredPath : resolveVendoredFtsPath();
  return await probeExtensionLoad('fts', timeoutMs, vendoredPath);
}

/**
 * Live-probe `LOAD EXTENSION vector`, the VECTOR counterpart of the FTS probe.
 *
 * Needed for the same reason #2374 needed the FTS one, and reported the same
 * way: #2623's reporter saw `doctor` print `VECTOR index: available` while
 * every incremental `analyze` was dying because the extension had not loaded.
 * `doctor` derived that line from a static platform capability, so it read
 * "available" no matter what the extension file was doing.
 *
 * Probes for real on every platform, Windows included: the extension server
 * ships win_amd64 VECTOR artifacts for every 0.18.x extension version (the
 * old blanket Windows refusal was stale, #1365-era). LOAD never touches the
 * network and never invokes the installer, so this probe is exactly as safe
 * as the FTS one above.
 */
export async function probeVectorExtensionLoad(
  timeoutMs: number = DEFAULT_FTS_PROBE_TIMEOUT_MS,
): Promise<ExtensionProbeResult> {
  return await probeExtensionLoad('vector', timeoutMs, resolveVendoredVectorPath());
}

/** LadybugDB's reply to a name-only LOAD when no copy was ever installed. */
const NOT_INSTALLED_REASON = /not been installed/i;
/**
 * LadybugDB's wrapper when a present extension file fails to load (the same
 * signal as LOAD_FAILURE_WRAPPER in extension-load-error.ts).
 */
const LOAD_FAILURE_REASON = /failed to load library/i;

/**
 * Choose which failed LOAD to report. The bundled-path LOAD runs first and the
 * name-only LOAD is a fallback. When the bundled file was found but failed to
 * load, and the fallback fails only because no installed copy exists, the
 * fallback's "has not been installed" says nothing about the real cause (for
 * example Windows error 126) and would send doctor to a download remedy, so
 * keep the bundled error then (#4812). Otherwise report the last error, as
 * before: a bundled file that is itself missing still reports "not installed".
 */
export const pickProbeFailureReason = (reasons: readonly string[]): string | undefined => {
  const first = reasons[0];
  const last = reasons[reasons.length - 1];
  if (
    reasons.length > 1 &&
    first !== undefined &&
    last !== undefined &&
    LOAD_FAILURE_REASON.test(first) &&
    NOT_INSTALLED_REASON.test(last)
  ) {
    return first;
  }
  return last;
};

/**
 * Shared LOAD probe. `extension` is a fixed internal literal, never user input.
 */
async function probeExtensionLoad(
  extension: 'fts' | 'vector',
  timeoutMs: number,
  vendoredPath?: string | null,
): Promise<ExtensionProbeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ExtensionProbeResult>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          loaded: false,
          reason: 'probe timed out — extension file or filesystem unresponsive',
        }),
      timeoutMs,
    );
  });

  const statements: string[] = [];
  if (vendoredPath) {
    statements.push(`LOAD EXTENSION '${escapeCypherString(path.resolve(vendoredPath))}'`);
  }
  statements.push(`LOAD EXTENSION ${extension}`);

  const probe = (async (): Promise<ExtensionProbeResult> => {
    try {
      const { default: lbug } = await import('@ladybugdb/core');
      const db = new lbug.Database(
        ':memory:',
        PROBE_ALLOCATION_BYTES,
        undefined,
        undefined,
        PROBE_ALLOCATION_BYTES,
      );
      // Nested finallys so `db` is closed even if the Connection ctor throws.
      try {
        const conn = new lbug.Connection(db);
        try {
          const reasons: string[] = [];
          for (const sql of statements) {
            try {
              const result = await conn.query(sql);
              closeProbeResults(result);
              return { loaded: true };
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              reasons.push(message.replace(/\s+/g, ' ').trim());
            }
          }
          return { loaded: false, reason: pickProbeFailureReason(reasons) };
        } finally {
          await conn.close().catch(() => {});
        }
      } finally {
        await db.close().catch(() => {});
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { loaded: false, reason: message.replace(/\s+/g, ' ').trim() };
    }
  })();

  return await Promise.race([probe, timeout]).finally(() => clearTimeout(timer));
}
