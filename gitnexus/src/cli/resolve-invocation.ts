/**
 * npm 11.x npx-install-crash nudge for the `analyze` command (#1939).
 *
 * The gitnexus/pnpm/bun/npx selection itself lives in the canonical hook helper
 * (hooks/claude/resolve-analyze-cmd.cjs) — self-contained CJS because the copied
 * hook runtime cannot import from the package. We reuse it here via createRequire
 * instead of re-implementing it, so there is one source of truth for the
 * invocation decision. This module adds only the npm-version probe and the
 * warning, which are CLI-only. The relative path resolves identically from
 * src/cli/ (tsx, vitest) and dist/cli/ (shipped), since both sit one level under
 * the package root and `hooks/` is published.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

type InvocationMode = 'gitnexus' | 'pnpm' | 'npx' | 'bun';

interface InvocationResolver {
  resolveOnPath: (command: string) => string | null;
  // `probe` is injectable in the cjs (defaults to the real PATH probe) so the
  // preference order is unit-testable without spawning; the CLI calls it with
  // no argument.
  resolveInvocationMode: (
    probe?: (command: string, gitnexusWrapper?: boolean) => string | null,
    deps?: { readonly npmMajor?: number | null },
  ) => InvocationMode;
  formatDocumentationDlxCommand: (
    gitnexusArgs: string,
    options?: { embeddings?: boolean },
  ) => string;
  NPX_REF: string;
}

const { resolveInvocationMode, resolveOnPath, formatDocumentationDlxCommand, NPX_REF } =
  createRequire(
    import.meta.url,
    // `require()` returns `any`; go through `unknown` so the cast reads as an
    // explicit narrowing to the subset this module uses, not a claim that the
    // cjs's full export shape is known here. The drift guard below verifies it.
  )('../../hooks/claude/resolve-analyze-cmd.cjs') as unknown as InvocationResolver;

// Fail loud at module load if the canonical cjs export shape drifts (e.g. a
// renamed export), rather than as a late TypeError inside warnIfNpm11NpxRisk.
if (
  typeof resolveInvocationMode !== 'function' ||
  typeof resolveOnPath !== 'function' ||
  typeof formatDocumentationDlxCommand !== 'function' ||
  typeof NPX_REF !== 'string'
) {
  throw new Error(
    'resolve-analyze-cmd.cjs must export resolveInvocationMode (function), resolveOnPath (function), formatDocumentationDlxCommand (function), and NPX_REF (string)',
  );
}

export { NPX_REF };

function readNpmManifest(manifest: string): string | null {
  // Check the same file we read, even if the installation changes during startup.
  const fd = openSync(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const bytes = Buffer.alloc(stat.size);
    return readSync(fd, bytes) === stat.size ? bytes.toString('utf8') : null;
  } finally {
    closeSync(fd);
  }
}

// A direct npm launcher reports its own package version. Shims, Windows
// command files and unrecognized layouts still need the actual command.
function directNpmMajorVersion(): number | null {
  if (process.platform === 'win32') return null;
  // exec searches the working directory for empty entries and resolves ".."
  // on disk. The PATH helper skips empty entries and normalizes paths first.
  const dirs = process.env.PATH?.split(path.delimiter);
  if (!dirs || dirs.some((dir) => !dir || dir.split(path.sep).includes('..'))) return null;
  try {
    const npm = resolveOnPath('npm');
    if (!npm) return null;
    const cli = realpathSync.native(npm);
    if (!cli.endsWith('/npm/bin/npm-cli.js')) return null;
    const manifest = readNpmManifest(path.resolve(path.dirname(cli), '../package.json'));
    if (!manifest) return null;
    const pkg = JSON.parse(manifest);
    if (pkg?.name !== 'npm' || pkg.bin?.npm !== 'bin/npm-cli.js' || typeof pkg.version !== 'string')
      return null;
    const major = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(pkg.version);
    return major ? Number(major[1]) : null;
  } catch {
    return null;
  }
}

// Re-implemented here (rather than reusing the cjs export) so vitest's
// `vi.mock('node:child_process')` intercepts it — the cjs uses bare
// `require('child_process')`, which the mock cannot reach. Timeout matches the
// cjs PROBE_TIMEOUT_MS (1s) so this CLI probe shares the same hook-budget cap;
// `npm --version` is a sub-second local call.
export function getNpmMajorVersion(): number | null {
  const installed = directNpmMajorVersion();
  if (installed !== null) return installed;
  try {
    const options = {
      encoding: 'utf-8' as const,
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    };
    // Windows `npm` is a `.cmd` shim; without a shell execFileSync ENOENTs
    // (CVE-2024-27980) and the npm-11 npx-crash warning below would never
    // fire on Windows. Mirrors probeVersion in resolve-analyze-cmd.cjs. The
    // shell gets one command line, not an args array: Node >=24 prints a
    // DEP0190 deprecation warning for shell:true plus args on every analyze.
    const output =
      process.platform === 'win32'
        ? execFileSync('npm --version', { ...options, shell: true })
        : execFileSync('npm', ['--version'], { ...options, shell: false });
    // Read the first version-shaped line so a Corepack/update banner on stdout
    // doesn't defeat the parse (mirrors the cjs probeVersion hardening).
    const major = output
      .split('\n')
      .map((l) => l.trim())
      .find((l) => /^v?\d+\./.test(l))
      ?.match(/^v?(\d+)\./);
    return major ? Number(major[1]) : null;
  } catch {
    return null;
  }
}

/**
 * One-line stderr nudge when an npm 11+ user is on the npx install path (#1939).
 * Skipped when a global `gitnexus`, `pnpm` or `bunx` is already preferred, so it
 * never nags users who are not exposed to the npx/arborist crash. "Preferred"
 * means usable, not merely on PATH: a `bunx` shim that no longer runs fails the
 * cjs liveness probe, resolves back to `npx`, and so still gets warned here —
 * without that, a broken bunx would suppress the warning AND emit a command that
 * cannot run.
 */
export function warnIfNpm11NpxRisk(): void {
  // The resolver and warning need the same version. Probe once, lazily: a
  // preferred global binary or forced alternative still needs no npm spawn.
  let cachedMajor: number | null | undefined;
  const deps = {
    get npmMajor(): number | null {
      if (cachedMajor === undefined) cachedMajor = getNpmMajorVersion();
      return cachedMajor;
    },
  };
  if (resolveInvocationMode(undefined, deps) !== 'npx') return;
  const major = deps.npmMajor;
  if (major === null || major < 11) return;
  process.stderr.write(
    `Warning: npm ${major}.x can crash while installing gitnexus via npx ` +
      `(npm/arborist "node.target is null"). Prefer: ${formatDocumentationDlxCommand('analyze')} ` +
      `or npm install -g ${NPX_REF}. See https://github.com/abhigyanpatwari/GitNexus/issues/1939\n`,
  );
}
