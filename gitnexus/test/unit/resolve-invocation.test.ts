import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

import { execFileSync } from 'node:child_process';
import {
  getNpmMajorVersion,
  warnIfNpm11NpxRisk,
  NPX_REF,
} from '../../src/cli/resolve-invocation.js';
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  chmodSync,
  rmSync,
  mkdirSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';

const mockedExec = vi.mocked(execFileSync);

const cjsRequire = createRequire(import.meta.url);
const CANONICAL_CJS = path.resolve(
  __dirname,
  '..',
  '..',
  'hooks',
  'claude',
  'resolve-analyze-cmd.cjs',
);

interface CjsModule {
  formatAnalyzeCommand: (
    o?: { embeddings?: boolean; indexOnly?: boolean },
    deps?: {
      npmMajor?: number | null;
      pnpmMajor?: number | null;
      pnpmMinor?: number | null;
      pnpmPresent?: boolean;
      pnpmRuns?: boolean;
      bunPresent?: boolean;
      bunRuns?: boolean;
    },
  ) => string;
  formatBunxCommand: (args: string) => string;
  formatDocumentationDlxCommand: (args: string, o?: { embeddings?: boolean }) => string;
  formatPnpmAllowBuildArgs: (
    o?: { embeddings?: boolean; alwaysAllowBuild?: boolean },
    deps?: { pnpmMajor?: number | null; pnpmMinor?: number | null },
  ) => string[];
  resolveInvocationMode: (
    probe?: (command: string, gitnexusWrapper?: boolean) => string | null,
    deps?: {
      npmMajor?: number | null;
      pnpmMajor?: number | null;
      pnpmPresent?: boolean;
      pnpmRuns?: boolean;
      bunPresent?: boolean;
      bunRuns?: boolean;
    },
  ) => 'gitnexus' | 'pnpm' | 'npx' | 'bun';
  resolveOnPath: (
    command: string,
    preferExecExt?: boolean,
    opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
  ) => string | null;
  buildRunnerArgv: (
    mode: 'gitnexus' | 'pnpm' | 'npx' | 'bun',
    gitnexusArgs: string[],
    deps?: { pnpmMajor?: number | null; pnpmMinor?: number | null },
  ) => { program: string; args: string[] };
  NPX_REF: string;
}

// Require the real shipped artifact — the hook runtime loads this exact file, so
// the tests exercise production code, not a TypeScript mirror of it.
//
// Determinism invariant: createRequire bypasses vitest's node:child_process mock,
// so the only live subprocess this module can run is probeVersion (`npm`/`pnpm`/
// `bunx --version`). resolveOnPath is now spawn-free — a pure PATH scan — so tests
// pin it by passing an injected `{ platform, env }` (never the host PATH). Mode
// tests inject a fake `probe` or force GITNEXUS_INVOCATION; version tests inject
// `deps`. Any test whose `probe` reports a pnpm/bunx PATH hit MUST also inject
// `pnpmRuns`/`bunRuns`, or the liveness probe spawns the host's real tool and
// the result depends on whether that tool is installed.
// Keep new tests on one of those paths so results never depend on the host.
const cjs = cjsRequire(CANONICAL_CJS) as CjsModule;

describe('resolve-analyze-cmd.cjs (canonical invocation resolver)', () => {
  beforeEach(() => {
    vi.stubEnv('PATH', '');
    if (process.platform !== 'win32') {
      vi.stubEnv('Path', '');
      vi.stubEnv('path', '');
    }
    vi.stubEnv('GITNEXUS_INVOCATION', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('standardizes the invocation ref on gitnexus@latest', () => {
    expect(cjs.NPX_REF).toBe('gitnexus@latest');
  });

  it('formats each forced mode, with and without --embeddings', () => {
    const allow = '--allow-build=@ladybugdb/core --allow-build=gitnexus --allow-build=tree-sitter';
    const allowEmb =
      '--allow-build=@ladybugdb/core --allow-build=gitnexus --allow-build=tree-sitter --allow-build=onnxruntime-node';
    const cases = [
      ['gitnexus', 'gitnexus analyze', 'gitnexus analyze --embeddings'],
      [
        'pnpm',
        `pnpm ${allow} dlx ${cjs.NPX_REF} analyze`,
        `pnpm ${allowEmb} dlx ${cjs.NPX_REF} analyze --embeddings`,
      ],
      ['npx', `npx ${cjs.NPX_REF} analyze`, `npx ${cjs.NPX_REF} analyze --embeddings`],
    ] as const;
    for (const [mode, plain, withEmbeddings] of cases) {
      process.env.GITNEXUS_INVOCATION = mode;
      expect(cjs.formatAnalyzeCommand(undefined, { pnpmMajor: 11 })).toBe(plain);
      expect(cjs.formatAnalyzeCommand({ embeddings: true }, { pnpmMajor: 11 })).toBe(
        withEmbeddings,
      );
    }
  });

  it('appends --index-only for the routine stale-index nudge (#2907)', () => {
    process.env.GITNEXUS_INVOCATION = 'gitnexus';
    expect(cjs.formatAnalyzeCommand({ indexOnly: true })).toBe('gitnexus analyze --index-only');
    expect(cjs.formatAnalyzeCommand({ indexOnly: true, embeddings: true })).toBe(
      'gitnexus analyze --index-only --embeddings',
    );
    // Absent/false leaves the doc-refreshing form untouched.
    expect(cjs.formatAnalyzeCommand({ indexOnly: false })).toBe('gitnexus analyze');
  });

  it('auto-selects global gitnexus first', () => {
    expect(cjs.resolveInvocationMode(() => '/usr/local/bin/gitnexus')).toBe('gitnexus');
  });

  it('auto-selects pnpm on npm 11+ when pnpm is on PATH', () => {
    const probe = (c: string) => (c === 'pnpm' ? '/usr/local/bin/pnpm' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 11, pnpmRuns: true })).toBe('pnpm');
  });

  it('auto-selects npx on npm 10 even when pnpm is on PATH', () => {
    const probe = (c: string) => (c === 'pnpm' ? '/usr/local/bin/pnpm' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 10 })).toBe('npx');
  });

  it('auto-selects pnpm when npm is absent (null injected) but pnpm is on PATH', () => {
    // npmMajor:null means "npm absent" and must be honored via the `in` seam —
    // not fall through to the host's real npm (npm 10.x on CI → would route npx).
    const probe = (c: string) => (c === 'pnpm' ? '/usr/local/bin/pnpm' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: null, pnpmRuns: true })).toBe('pnpm');
  });

  it('falls back to npx when npm is null-absent and pnpm is also absent', () => {
    // Also pins the cheapest-first gate order in hasBun: neither `bunPresent` nor
    // `bunRuns` is injected, so a liveness spawn ahead of the PATH scan would
    // reach the host's real bunx and make this host-dependent.
    expect(cjs.resolveInvocationMode(() => null, { npmMajor: null })).toBe('npx');
  });

  it('falls back to npx when neither global gitnexus nor pnpm is available', () => {
    expect(cjs.resolveInvocationMode(() => null, { npmMajor: 11 })).toBe('npx');
  });

  it('honors pnpmPresent:true — a present-but-unparseable pnpm selects pnpm, not the npx crash path', () => {
    // Windows headline regression guard: when probeVersion cannot read the
    // version after a successful probe (Corepack banner), formatAnalyzeCommand
    // sets pnpmPresent:true so npm-11 users still get pnpm rather than the npx crash.
    expect(cjs.resolveInvocationMode(() => null, { npmMajor: 11, pnpmPresent: true })).toBe('pnpm');
  });

  it('honors pnpmPresent:false as explicit absence (overrides a PATH hit)', () => {
    const probe = (c: string) => (c === 'pnpm' ? '/usr/local/bin/pnpm' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 11, pnpmPresent: false })).toBe('npx');
  });

  it('omits --allow-build on pnpm 9 (scripts run by default)', () => {
    process.env.GITNEXUS_INVOCATION = 'pnpm';
    expect(cjs.formatAnalyzeCommand(undefined, { pnpmMajor: 9 })).toBe(
      `pnpm dlx ${cjs.NPX_REF} analyze`,
    );
  });

  it('includes --allow-build (pre-dlx) on pnpm 10.x with unknown minor (conservative)', () => {
    // No pnpmMinor injected → minor is null → the gate cannot prove < 10.2, so
    // it conservatively emits the flags. This is the unknown-minor fallback, NOT
    // real pnpm 10.0 (which reports minor=0 and is covered separately below).
    process.env.GITNEXUS_INVOCATION = 'pnpm';
    const allow = '--allow-build=@ladybugdb/core --allow-build=gitnexus --allow-build=tree-sitter';
    expect(cjs.formatAnalyzeCommand(undefined, { pnpmMajor: 10 })).toBe(
      `pnpm ${allow} dlx ${cjs.NPX_REF} analyze`,
    );
  });

  it('omits --allow-build on pnpm 10.0 (the flag did not exist until 10.2)', () => {
    process.env.GITNEXUS_INVOCATION = 'pnpm';
    expect(cjs.formatAnalyzeCommand(undefined, { pnpmMajor: 10, pnpmMinor: 0 })).toBe(
      `pnpm dlx ${cjs.NPX_REF} analyze`,
    );
  });

  it('omits --allow-build on pnpm 10.1 (the flag was added in 10.2)', () => {
    process.env.GITNEXUS_INVOCATION = 'pnpm';
    expect(cjs.formatAnalyzeCommand(undefined, { pnpmMajor: 10, pnpmMinor: 1 })).toBe(
      `pnpm dlx ${cjs.NPX_REF} analyze`,
    );
  });

  it('includes --allow-build on pnpm 10.2 (the first minor that accepts the flag)', () => {
    process.env.GITNEXUS_INVOCATION = 'pnpm';
    const allow = '--allow-build=@ladybugdb/core --allow-build=gitnexus --allow-build=tree-sitter';
    expect(cjs.formatAnalyzeCommand(undefined, { pnpmMajor: 10, pnpmMinor: 2 })).toBe(
      `pnpm ${allow} dlx ${cjs.NPX_REF} analyze`,
    );
  });

  it('emits --allow-build when the pnpm major is null-injected (absent/unknown)', () => {
    expect(cjs.formatPnpmAllowBuildArgs({}, { pnpmMajor: null })).toEqual([
      '--allow-build=@ladybugdb/core',
      '--allow-build=gitnexus',
      '--allow-build=tree-sitter',
    ]);
  });

  it('formatDocumentationDlxCommand always includes allow-build for committed docs', () => {
    expect(cjs.formatDocumentationDlxCommand('analyze')).toContain('--allow-build=@ladybugdb/core');
    expect(cjs.formatDocumentationDlxCommand('analyze')).toContain('gitnexus@latest analyze');
  });

  it('auto-selects bunx when npm and pnpm are both absent (bun-only machine)', () => {
    // The headline gap: with no npm/npx/pnpm on PATH every rung used to fall
    // through to `npx`, emitting a command the machine cannot run at all.
    const probe = (c: string) => (c === 'bunx' ? '/usr/local/bin/bunx' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: null, bunRuns: true })).toBe('bun');
  });

  it('auto-selects bunx on npm 11+ when pnpm is absent but bunx is present', () => {
    // Same #1939 crash avoidance as the pnpm rung — bunx is install-free too.
    const probe = (c: string) => (c === 'bunx' ? '/usr/local/bin/bunx' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 11, bunRuns: true })).toBe('bun');
  });

  it('still prefers pnpm over bunx on npm 11+ when both are present', () => {
    const probe = (c: string) =>
      c === 'pnpm' ? '/usr/local/bin/pnpm' : c === 'bunx' ? '/usr/local/bin/bunx' : null;
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 11, pnpmRuns: true, bunRuns: true })).toBe(
      'pnpm',
    );
  });

  it('still prefers npx on npm 10 even when bunx is present (no behavior change)', () => {
    // Regression guard: the bun rungs must not steal the working npm<11 path.
    const probe = (c: string) => (c === 'bunx' ? '/usr/local/bin/bunx' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 10, bunRuns: true })).toBe('npx');
  });

  it('still prefers pnpm over bunx when npm is absent and both are present', () => {
    const probe = (c: string) =>
      c === 'pnpm' ? '/usr/local/bin/pnpm' : c === 'bunx' ? '/usr/local/bin/bunx' : null;
    expect(
      cjs.resolveInvocationMode(probe, { npmMajor: null, pnpmRuns: true, bunRuns: true }),
    ).toBe('pnpm');
  });

  it('honors bunPresent:false as explicit absence (overrides a PATH hit)', () => {
    const probe = (c: string) => (c === 'bunx' ? '/usr/local/bin/bunx' : null);
    expect(
      cjs.resolveInvocationMode(probe, { npmMajor: null, bunPresent: false, bunRuns: true }),
    ).toBe('npx');
  });

  it('rejects a bunx that is on PATH but does not run (stale shim)', () => {
    // A partial bun uninstall leaves an executable `bunx` behind that no longer
    // runs. PATH existence alone would select bun, emit `bunx gitnexus@latest`,
    // AND suppress the npm-11 npx warning — a silent dead end until execution.
    const probe = (c: string) => (c === 'bunx' ? '/usr/local/bin/bunx' : null);
    expect(cjs.resolveInvocationMode(probe, { npmMajor: null, bunRuns: false })).toBe('npx');
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 11, bunRuns: false })).toBe('npx');
  });

  it('rejects a pnpm that is on PATH but does not run (stale shim, #3717)', () => {
    // When pnpm is an unusable shim (e.g. NVM for Windows: `pnpm --version` exits
    // non-zero), mode resolution must not pick pnpm. On npm 11+ with bunx
    // available, it falls through to bunx; without bunx, to npx.
    const probeBoth = (c: string) =>
      c === 'pnpm' ? '/usr/local/bin/pnpm' : c === 'bunx' ? '/usr/local/bin/bunx' : null;
    const probePnpmOnly = (c: string) => (c === 'pnpm' ? '/usr/local/bin/pnpm' : null);

    // With working bunx available -> falls through to bun
    expect(
      cjs.resolveInvocationMode(probeBoth, { npmMajor: 11, pnpmRuns: false, bunRuns: true }),
    ).toBe('bun');
    expect(
      cjs.resolveInvocationMode(probeBoth, { npmMajor: null, pnpmRuns: false, bunRuns: true }),
    ).toBe('bun');

    // Without bunx available -> falls through to npx
    expect(
      cjs.resolveInvocationMode(probePnpmOnly, { npmMajor: 11, pnpmRuns: false, bunRuns: false }),
    ).toBe('npx');
    expect(
      cjs.resolveInvocationMode(probePnpmOnly, { npmMajor: null, pnpmRuns: false, bunRuns: false }),
    ).toBe('npx');
  });

  it('formatAnalyzeCommand falls through to bunx or npx when pnpm does not run (#3717)', () => {
    expect(
      cjs.formatAnalyzeCommand(undefined, {
        npmMajor: 11,
        pnpmRuns: false,
        bunPresent: true,
        bunRuns: true,
      }),
    ).toBe(`bunx ${cjs.NPX_REF} analyze`);
    expect(
      cjs.formatAnalyzeCommand(undefined, { npmMajor: 11, pnpmRuns: false, bunPresent: false }),
    ).toBe(`npx ${cjs.NPX_REF} analyze`);
  });

  it('keeps pnpm when pnpmRuns:true even if version is unparseable (#3717)', () => {
    const probe = (c: string) => (c === 'pnpm' ? '/usr/local/bin/pnpm' : null);
    expect(
      cjs.resolveInvocationMode(probe, { npmMajor: 11, pnpmMajor: null, pnpmRuns: true }),
    ).toBe('pnpm');
  });

  it('never probes bunx when npm or pnpm already decides the mode', () => {
    // The bun lookup is lazy so machines with a Node toolchain pay no extra
    // PATH scan — the stale-index hook budget is tight (PROBE_TIMEOUT_MS).
    const probed: string[] = [];
    const probe = (c: string) => {
      probed.push(c);
      return c === 'pnpm' ? '/usr/local/bin/pnpm' : null;
    };
    expect(cjs.resolveInvocationMode(probe, { npmMajor: 11, pnpmRuns: true })).toBe('pnpm');
    expect(probed).not.toContain('bunx');
  });

  it('formats and executes the bun mode as an install-free bunx one-shot', () => {
    expect(cjs.formatBunxCommand('analyze')).toBe(`bunx ${cjs.NPX_REF} analyze`);
    process.env.GITNEXUS_INVOCATION = 'bun';
    expect(cjs.formatAnalyzeCommand()).toBe(`bunx ${cjs.NPX_REF} analyze`);
    expect(cjs.formatAnalyzeCommand({ embeddings: true })).toBe(
      `bunx ${cjs.NPX_REF} analyze --embeddings`,
    );
    expect(cjs.buildRunnerArgv('bun', ['analyze'])).toEqual({
      program: 'bunx',
      args: [cjs.NPX_REF, 'analyze'],
    });
    // bun has no per-invocation allow-build equivalent, so the argv stays flag-free.
    expect(cjs.buildRunnerArgv('bun', ['analyze']).args).not.toContain(
      '--allow-build=@ladybugdb/core',
    );
  });

  it('lets GITNEXUS_INVOCATION override the probe without consulting it', () => {
    process.env.GITNEXUS_INVOCATION = 'pnpm';
    const probe = vi.fn(() => '/usr/local/bin/gitnexus');
    expect(cjs.resolveInvocationMode(probe)).toBe('pnpm');
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('warnIfNpm11NpxRisk (#1939 npm-11 nudge)', () => {
  beforeEach(() => {
    vi.stubEnv('PATH', '');
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    delete process.env.GITNEXUS_INVOCATION;
  });

  it('exposes the resolver contract the load-time guard enforces', () => {
    // The module's createRequire guard throws at load if the cjs export shape
    // drifts; that this module imported at all (and these hold) proves it passed.
    expect(typeof NPX_REF).toBe('string');
    expect(typeof getNpmMajorVersion).toBe('function');
    expect(typeof warnIfNpm11NpxRisk).toBe('function');
  });

  it('parses the npm major version', () => {
    mockedExec.mockReturnValue('11.5.2\n');
    expect(getNpmMajorVersion()).toBe(11);
  });

  it.skipIf(process.platform === 'win32')(
    'reads a direct npm installation and probes wrappers or unrecognized packages',
    () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'npm version '));
      const manifest = path.join(dir, 'npm', 'package.json');
      const cli = path.join(dir, 'npm', 'bin', 'npm-cli.js');
      const bin = path.join(dir, 'npm-bin');
      const pkg = { name: 'npm', version: '12.1.0', bin: { npm: 'bin/npm-cli.js' } };
      try {
        mkdirSync(path.dirname(cli), { recursive: true });
        mkdirSync(bin);
        writeFileSync(cli, '#!/usr/bin/env node\n', { mode: 0o755 });
        symlinkSync(cli, path.join(bin, 'npm'));
        vi.stubEnv('PATH', bin);
        mockedExec.mockReturnValue('10.9.0\n');
        writeFileSync(manifest, JSON.stringify(pkg));
        expect(getNpmMajorVersion()).toBe(12);
        expect(mockedExec).not.toHaveBeenCalled();

        // The OS cannot enter the missing directory, even though path.join would remove it.
        vi.stubEnv('PATH', `${dir}/missing/../npm-bin`);
        expect(getNpmMajorVersion()).toBe(10);
        vi.stubEnv('PATH', bin);

        for (const invalid of [
          '{',
          JSON.stringify({ ...pkg, name: 'shim' }),
          JSON.stringify({ ...pkg, version: 'unknown' }),
          JSON.stringify({ ...pkg, description: 'x'.repeat(64 * 1024) }),
        ]) {
          writeFileSync(manifest, invalid);
          expect(getNpmMajorVersion()).toBe(10);
        }
        rmSync(manifest);
        expect(getNpmMajorVersion()).toBe(10);
        const linkedManifest = path.join(dir, 'linked.json');
        writeFileSync(linkedManifest, JSON.stringify(pkg));
        symlinkSync(linkedManifest, manifest);
        expect(getNpmMajorVersion()).toBe(10);
        rmSync(manifest);
        const shim = path.join(dir, 'shims');
        mkdirSync(shim);
        writeFileSync(path.join(shim, 'npm'), '#!/bin/sh\n', { mode: 0o755 });
        writeFileSync(manifest, JSON.stringify(pkg));
        vi.stubEnv('PATH', shim + path.delimiter + bin);
        expect(getNpmMajorVersion()).toBe(10);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('handles edge npm --version output (pre-release / empty / non-numeric)', () => {
    mockedExec.mockReturnValue('12.0.0-pre\n');
    expect(getNpmMajorVersion()).toBe(12);
    mockedExec.mockReturnValue('\n');
    expect(getNpmMajorVersion()).toBeNull();
    mockedExec.mockReturnValue('not-a-version\n');
    expect(getNpmMajorVersion()).toBeNull();
  });

  it('tolerates a Corepack/notice banner line before the version', () => {
    mockedExec.mockReturnValue(
      'Corepack is about to download https://registry.npmjs.org/npm/-/npm-11.0.0.tgz\n11.0.0\n',
    );
    expect(getNpmMajorVersion()).toBe(11);
  });

  it('passes a shell on Windows so the .cmd npm shim resolves (load-bearing for the warning)', () => {
    const orig = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      mockedExec.mockReturnValue('11.0.0\n');
      getNpmMajorVersion();
      // One command line, no args array: shell:true plus args makes Node >=24
      // print a DEP0190 deprecation warning on every analyze.
      expect(mockedExec).toHaveBeenCalledWith(
        'npm --version',
        expect.objectContaining({ shell: true }),
      );
    } finally {
      Object.defineProperty(process, 'platform', orig);
    }
  });

  it('uses no shell on POSIX (direct PATH lookup)', () => {
    const orig = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      mockedExec.mockReturnValue('11.0.0\n');
      getNpmMajorVersion();
      expect(mockedExec).toHaveBeenCalledWith(
        'npm',
        ['--version'],
        expect.objectContaining({ shell: false }),
      );
    } finally {
      Object.defineProperty(process, 'platform', orig);
    }
  });

  it('warns on the npm 11+ npx path', () => {
    process.env.GITNEXUS_INVOCATION = 'npx';
    mockedExec.mockReturnValue('11.0.0\n');
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    warnIfNpm11NpxRisk();
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]?.[0])).toContain('node.target is null');
    expect(String(write.mock.calls[0]?.[0])).toContain('--allow-build=@ladybugdb/core');
    expect(String(write.mock.calls[0]?.[0])).toContain(`gitnexus@latest analyze`);
    write.mockRestore();
  });

  it.each(['11.0.0\n', '10.9.0\n', 'unreadable\n'])(
    'shares one npm probe with automatic runner selection for %s',
    (version) => {
      vi.stubEnv('GITNEXUS_INVOCATION', '');
      vi.stubEnv('PATH', '');
      mockedExec.mockReturnValue(version);
      const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        warnIfNpm11NpxRisk();
        expect(mockedExec).toHaveBeenCalledOnce();
        expect(write).toHaveBeenCalledTimes(version.startsWith('11.') ? 1 : 0);
      } finally {
        write.mockRestore();
      }
    },
  );

  it('does not warn when a global gitnexus or pnpm is preferred', () => {
    process.env.GITNEXUS_INVOCATION = 'pnpm';
    mockedExec.mockReturnValue('11.0.0\n');
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    warnIfNpm11NpxRisk();
    expect(write).not.toHaveBeenCalled();
    expect(mockedExec).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it('does not warn when a global gitnexus is preferred', () => {
    process.env.GITNEXUS_INVOCATION = 'gitnexus';
    mockedExec.mockReturnValue('11.0.0\n');
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    warnIfNpm11NpxRisk();
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it('does not warn when npm is older than 11', () => {
    process.env.GITNEXUS_INVOCATION = 'npx';
    mockedExec.mockReturnValue('10.9.0\n');
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    warnIfNpm11NpxRisk();
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it('does not warn when npm is absent', () => {
    process.env.GITNEXUS_INVOCATION = 'npx';
    mockedExec.mockImplementation(() => {
      throw new Error('missing');
    });
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    warnIfNpm11NpxRisk();
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });
});

describe('buildRunnerArgv (project-local runner exec, #1945)', () => {
  it('passes gitnexus args straight through for the global-binary mode', () => {
    expect(cjs.buildRunnerArgv('gitnexus', ['group', 'list'])).toEqual({
      program: 'gitnexus',
      args: ['group', 'list'],
    });
  });

  it('prefixes the registry ref for npx mode', () => {
    expect(cjs.buildRunnerArgv('npx', ['analyze'])).toEqual({
      program: 'npx',
      args: ['gitnexus@latest', 'analyze'],
    });
  });

  it('builds the pre-`dlx` --allow-build invocation for pnpm mode', () => {
    // Inject a pnpm version >= 10.2 so the allow-build flags are emitted without
    // a live `pnpm --version` probe.
    const { program, args } = cjs.buildRunnerArgv('pnpm', ['analyze'], {
      pnpmMajor: 10,
      pnpmMinor: 14,
    });
    expect(program).toBe('pnpm');
    // Flags must precede `dlx` (ERR_PNPM_SPEC_NOT_SUPPORTED otherwise, #1939).
    const dlxIdx = args.indexOf('dlx');
    expect(dlxIdx).toBeGreaterThan(0);
    expect(args.slice(0, dlxIdx)).toEqual([
      '--allow-build=@ladybugdb/core',
      '--allow-build=gitnexus',
      '--allow-build=tree-sitter',
    ]);
    expect(args.slice(dlxIdx)).toEqual(['dlx', 'gitnexus@latest', 'analyze']);
  });

  it('widens the pnpm allow-build set when --embeddings is requested', () => {
    const { args } = cjs.buildRunnerArgv('pnpm', ['analyze', '--embeddings'], {
      pnpmMajor: 10,
      pnpmMinor: 14,
    });
    expect(args).toContain('--allow-build=onnxruntime-node');
  });

  it('widens the allow-build set for the --embeddings=N equals form too', () => {
    const { args } = cjs.buildRunnerArgv('pnpm', ['analyze', '--embeddings=5000'], {
      pnpmMajor: 10,
      pnpmMinor: 14,
    });
    expect(args).toContain('--allow-build=onnxruntime-node');
  });

  it('omits onnxruntime-node when --embeddings is absent', () => {
    const { args } = cjs.buildRunnerArgv('pnpm', ['analyze'], { pnpmMajor: 10, pnpmMinor: 14 });
    expect(args).not.toContain('--allow-build=onnxruntime-node');
  });
});

describe('resolveOnPath — pure-Node PATH scan (#1938, all-OS, spawn-free)', () => {
  const tmpDirs: string[] = [];
  const mkBinDir = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'resolve-path-'));
    tmpDirs.push(dir);
    return dir;
  };
  afterEach(() => {
    while (tmpDirs.length) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  });

  it('finds an executable launcher on a POSIX PATH', () => {
    const dir = mkBinDir();
    const bin = path.join(dir, 'gitnexus');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
    expect(cjs.resolveOnPath('gitnexus', true, { platform: 'linux', env: { PATH: dir } })).toBe(
      bin,
    );
  });

  // X_OK is meaningless on Windows (every file reads as accessible), so this
  // POSIX-only guarantee can only be asserted on a POSIX host.
  it.skipIf(process.platform === 'win32')(
    'skips a non-executable file on POSIX (requires X_OK)',
    () => {
      const dir = mkBinDir();
      writeFileSync(path.join(dir, 'gitnexus'), 'not executable'); // intentionally no chmod +x
      expect(
        cjs.resolveOnPath('gitnexus', true, { platform: 'linux', env: { PATH: dir } }),
      ).toBeNull();
    },
  );

  it('returns null when the launcher is absent or PATH is empty', () => {
    const dir = mkBinDir();
    expect(
      cjs.resolveOnPath('gitnexus', true, { platform: 'linux', env: { PATH: dir } }),
    ).toBeNull();
    expect(cjs.resolveOnPath('gitnexus', true, { platform: 'linux', env: {} })).toBeNull();
  });

  it('honors PATHEXT on Windows (a .cmd shim is detected)', () => {
    const dir = mkBinDir();
    const bin = path.join(dir, 'gitnexus.cmd');
    writeFileSync(bin, '@echo off\r\n');
    // The PATHEXT entry case matches the fixture so the assertion is deterministic
    // on case-sensitive CI filesystems; real Windows is case-insensitive, so the
    // casing of PATHEXT vs the on-disk shim never matters there.
    expect(
      cjs.resolveOnPath('gitnexus', true, {
        platform: 'win32',
        env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.cmd' },
      }),
    ).toBe(bin);
  });

  it('does not treat a .ps1-only shim as on PATH when PATHEXT excludes .PS1', () => {
    // A .ps1 is not launchable as `gitnexus` without a shell and is absent from
    // default PATHEXT, so mirroring `where`/cmd.exe (PATHEXT-driven) avoids a hint
    // that would fail when run.
    const dir = mkBinDir();
    writeFileSync(path.join(dir, 'gitnexus.ps1'), 'exit 0');
    expect(
      cjs.resolveOnPath('gitnexus', true, {
        platform: 'win32',
        env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      }),
    ).toBeNull();
  });

  it('on Windows ignores a bare extensionless file and returns the PATHEXT shim', () => {
    // Windows matches PATHEXT extensions only — an extensionless `gitnexus` is not
    // launchable as `gitnexus` from a shell, so when both exist the .cmd shim wins
    // and the bare file is never the result (it would be an un-spawnable hint).
    const dir = mkBinDir();
    writeFileSync(path.join(dir, 'gitnexus'), 'not a shim');
    const cmd = path.join(dir, 'gitnexus.cmd');
    writeFileSync(cmd, '@echo off\r\n');
    expect(
      cjs.resolveOnPath('gitnexus', true, {
        platform: 'win32',
        env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.cmd' },
      }),
    ).toBe(cmd);
  });

  it('on Windows returns null for an extensionless-only file (not in PATHEXT)', () => {
    const dir = mkBinDir();
    writeFileSync(path.join(dir, 'gitnexus'), 'not a shim');
    expect(
      cjs.resolveOnPath('gitnexus', true, {
        platform: 'win32',
        env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      }),
    ).toBeNull();
  });

  it('with preferExecExt, prefers a .cmd/.exe shim over an exotic .COM hit, but accepts .COM alone', () => {
    // preferExecExt mirrors the old `where` wrapper preference: a recognized
    // .cmd/.bat/.exe wins over a .COM, yet a lone .COM is still detected (better a
    // resolvable hint than none). Fixture/PATHEXT cases match for CI determinism.
    const both = mkBinDir();
    writeFileSync(path.join(both, 'gitnexus.com'), 'x');
    const cmd = path.join(both, 'gitnexus.cmd');
    writeFileSync(cmd, '@echo off\r\n');
    expect(
      cjs.resolveOnPath('gitnexus', true, {
        platform: 'win32',
        env: { PATH: both, PATHEXT: '.com;.cmd' },
      }),
    ).toBe(cmd);

    const comOnly = mkBinDir();
    const com = path.join(comOnly, 'gitnexus.com');
    writeFileSync(com, 'x');
    expect(
      cjs.resolveOnPath('gitnexus', true, {
        platform: 'win32',
        env: { PATH: comOnly, PATHEXT: '.com;.cmd' },
      }),
    ).toBe(com);
  });
});

describe('formatAnalyzeCommand end-to-end via the pure scan (#1938)', () => {
  // Real probes and runner execution, with every tool controlled by the fixture.
  // Do not append the host PATH: npm 10 or a global gitnexus would win selection.
  const { spawnSync } = cjsRequire('node:child_process') as typeof import('node:child_process');
  const isWin = process.platform === 'win32';
  let binDir: string;
  beforeEach(() => {
    binDir = mkdtempSync(path.join(os.tmpdir(), 'gn-runner-probe-'));
    vi.stubEnv('PATH', binDir);
    if (!isWin) {
      vi.stubEnv('Path', '');
      vi.stubEnv('path', '');
    }
    vi.stubEnv('PATHEXT', '.COM;.EXE;.BAT;.CMD');
    vi.stubEnv('GITNEXUS_INVOCATION', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(binDir, { recursive: true, force: true });
  });

  function writeTool(name: string, version: string, versionExit = 0): void {
    const launcher = path.join(binDir, isWin ? `${name}.cmd` : name);
    writeFileSync(
      launcher,
      isWin
        ? `@echo off\r\nif "%~1"=="--version" (\r\n  echo ${version}\r\n  exit /b ${versionExit}\r\n)\r\necho ${name} %*\r\nexit /b 23\r\n`
        : `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo '${version}'\n  exit ${versionExit}\nfi\necho "${name} $@"\nexit 23\n`,
    );
    if (!isWin) chmodSync(launcher, 0o755);
  }

  function expectRunner(program: string, prefix = cjs.NPX_REF): void {
    const result = spawnSync(process.execPath, [CANONICAL_CJS, 'analyze', '--index-only'], {
      env: process.env,
      cwd: binDir,
      encoding: 'utf-8',
      timeout: 15000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(23);
    expect(result.stdout.trim()).toBe(`${program} ${prefix} analyze --index-only`);
  }

  it('resolves `gitnexus analyze` when a launcher is the only thing on PATH', () => {
    writeTool('gitnexus', '1.6.12');
    expect(cjs.formatAnalyzeCommand()).toBe('gitnexus analyze');
  });

  it.each([11, null])(
    'falls through to bunx when pnpm fails and npm major is %s (#3717)',
    (npmMajor) => {
      if (npmMajor !== null) writeTool('npm', `${npmMajor}.0.0`);
      writeTool('pnpm', 'pnpm is not installed for this Node.js version', 1);
      writeTool('bunx', '1.2.0');
      expect(cjs.formatAnalyzeCommand()).toBe(`bunx ${cjs.NPX_REF} analyze`);
      expect(cjs.resolveInvocationMode()).toBe('bun');
      expectRunner('bunx');
    },
  );

  it.each([11, null])(
    'falls through to npx when pnpm fails, bunx is absent, and npm major is %s',
    (npmMajor) => {
      if (npmMajor !== null) writeTool('npm', `${npmMajor}.0.0`);
      writeTool('pnpm', 'pnpm is not installed for this Node.js version', 1);
      writeTool('npx', '11.0.0');
      expect(cjs.formatAnalyzeCommand()).toBe(`npx ${cjs.NPX_REF} analyze`);
      expect(cjs.resolveInvocationMode()).toBe('npx');
      expectRunner('npx');
    },
  );

  it.each(['10.2.0', 'Notice: pnpm is active'])(
    'keeps pnpm when a successful probe prints %s (#3717)',
    (version) => {
      writeTool('npm', '11.0.0');
      writeTool('pnpm', version);
      const prefix = `--allow-build=@ladybugdb/core --allow-build=gitnexus --allow-build=tree-sitter dlx ${cjs.NPX_REF}`;
      expect(cjs.formatAnalyzeCommand()).toBe(`pnpm ${prefix} analyze`);
      expect(cjs.resolveInvocationMode()).toBe('pnpm');
      expectRunner('pnpm', prefix);
    },
  );

  it('preserves the npx preference on npm 10 with a broken pnpm and working bunx', () => {
    writeTool('npm', '10.9.0');
    writeTool('pnpm', 'pnpm is not installed for this Node.js version', 1);
    writeTool('bunx', '1.2.0');
    writeTool('npx', '10.9.0');
    expect(cjs.formatAnalyzeCommand()).toBe(`npx ${cjs.NPX_REF} analyze`);
    expect(cjs.resolveInvocationMode()).toBe('npx');
    expectRunner('npx');
  });
});

describe('CLI module-load posture (R3/R4 regression guard)', () => {
  const cliDir = path.resolve(__dirname, '..', '..', 'src', 'cli');

  it('does not probe invocation hints at index.ts module load (#207/#1383)', () => {
    const indexSrc = readFileSync(path.join(cliDir, 'index.ts'), 'utf-8');
    // Every command — including the `gitnexus mcp` stdio server — pays index.ts
    // module load. warnIfNpm11NpxRisk()/PATH probing must stay out of module
    // scope, or it reintroduces the startup-spawn regression (#207, #1383).
    expect(indexSrc).not.toMatch(/warnIfNpm11NpxRisk/);
    expect(indexSrc).not.toMatch(/resolve-invocation/);
  });

  it('wires the npm-11 warning into the analyze command instead', () => {
    const analyzeSrc = readFileSync(path.join(cliDir, 'analyze.ts'), 'utf-8');
    expect(analyzeSrc).toMatch(/warnIfNpm11NpxRisk\(\)/);
  });
});
