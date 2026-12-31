import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * #4812: on Windows, doctor's OpenSSL 3 check must come before the shared
 * missing-dependency remedy (which leads with the Visual C++ runtime), and
 * print once even when FTS and VECTOR both fail.
 */

const state = vi.hoisted(() => ({
  windows: true,
  fts: { loaded: true } as { loaded: boolean; reason?: string },
  vector: { loaded: true } as { loaded: boolean; reason?: string },
}));

vi.mock('../../src/core/lbug/native-check.js', () => ({
  checkLbugNative: () => ({ ok: true, binaryPath: '/synthetic/lbugjs.node' }),
  ftsAvailabilityLabel: (probe: { loaded: boolean }) =>
    probe.loaded ? 'available' : 'unavailable',
  probeFtsExtensionLoad: async () => state.fts,
  probeVectorExtensionLoad: async () => state.vector,
}));

vi.mock('../../src/core/lbug/windows-openssl-probe.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/core/lbug/windows-openssl-probe.js')>();
  return {
    ...actual,
    appliesToHost: () => state.windows,
    windowsDllSearchDirs: () => ({ dirs: ['C:\\Windows\\System32'], skipped: [] }),
    probeWindowsOpenSsl3Bounded: () => ({
      status: 'done',
      probe: { missing: ['libcrypto-3-x64.dll'], otherMajors: [] },
    }),
  };
});

import { doctorCommand } from '../../src/cli/doctor.js';

const error126 = (name: string) =>
  `IO exception: Failed to load library: C:\\gn-missing\\lib${name}.lbug_extension which is ` +
  `needed by extension: ${name}. Error: The specified module could not be found.`;

const CHECK = 'OpenSSL 3 check: libcrypto-3-x64.dll not found';
const VC_REMEDY = 'Install the Microsoft Visual C++ 2015-2022 Redistributable';

const renderDoctor = async (): Promise<string[]> => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  await doctorCommand();
  return log.mock.calls.map((args) => args.map(String).join(' '));
};

const indexOf = (lines: string[], text: string) => lines.findIndex((l) => l.includes(text));

describe('doctor OpenSSL 3 check (#4812)', () => {
  afterEach(() => {
    state.windows = true;
    state.fts = { loaded: true };
    state.vector = { loaded: true };
    vi.restoreAllMocks();
  });

  it('prints the check once, before the first remedy, when FTS and VECTOR both fail', async () => {
    state.fts = { loaded: false, reason: error126('fts') };
    state.vector = { loaded: false, reason: error126('vector') };
    const lines = await renderDoctor();

    expect(lines.filter((l) => l.includes('OpenSSL 3 check:'))).toHaveLength(1);
    const section = indexOf(lines, 'Full-text search:');
    const remedy = indexOf(lines, VC_REMEDY);
    expect(section).toBeGreaterThan(-1);
    expect(remedy).toBeGreaterThan(-1);
    const check = indexOf(lines, CHECK);
    expect(check).toBeGreaterThan(section);
    expect(check).toBeLessThan(remedy);
  });

  it('prints the check before the VECTOR remedy when only VECTOR fails', async () => {
    state.vector = { loaded: false, reason: error126('vector') };
    const lines = await renderDoctor();

    const section = indexOf(lines, 'VECTOR extension:');
    const remedy = indexOf(lines, VC_REMEDY);
    expect(section).toBeGreaterThan(-1);
    expect(remedy).toBeGreaterThan(-1);
    const check = indexOf(lines, CHECK);
    expect(check).toBeGreaterThan(section);
    expect(check).toBeLessThan(remedy);
  });

  it('skips the check off Windows', async () => {
    state.windows = false;
    state.fts = { loaded: false, reason: error126('fts') };
    const lines = await renderDoctor();

    expect(indexOf(lines, 'OpenSSL 3 check:')).toBe(-1);
    expect(indexOf(lines, VC_REMEDY)).toBeGreaterThan(-1);
  });
});
