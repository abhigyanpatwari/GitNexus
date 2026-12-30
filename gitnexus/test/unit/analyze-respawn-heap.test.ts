import { EventEmitter } from 'node:events';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: unknown[]) => spawnMock(...args) };
});

import { respawnWithHeap } from '../../src/cli/analyze.js';

describe('respawnWithHeap env branches', () => {
  const original = { ...process.env };

  beforeEach(() => {
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as any;
      process.nextTick(() => child.emit('close', 0, null));
      return child;
    });
  });

  afterEach(() => {
    process.env = { ...original };
  });

  it('uses fallback env guards when analyzer identity guard env is unset and heapFlag undefined', async () => {
    delete process.env.GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS;
    delete process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES;
    delete process.env.GITNEXUS_HEAP_LIMIT_SOURCE;
    const ok = await respawnWithHeap(undefined, undefined, undefined, 'oom', '', {});
    expect(ok).toBe(true);
    const env = spawnMock.mock.calls[0][2].env;
    expect(env.GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS).toBe('1');
    expect(env.GITNEXUS_ANALYSIS_MANUAL_HEAP).toBe('1');
  });

  it('preserves explicit analyzer identity guard env and marks manual heap off when heapFlag set', async () => {
    process.env.GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS = '0';
    process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES = '123';
    const ok = await respawnWithHeap(
      '--max-old-space-size=4096',
      '--max-semi-space-size=64',
      undefined,
      'oom',
      '',
      {},
    );
    expect(ok).toBe(true);
    const env = spawnMock.mock.calls[0][2].env;
    expect(env.GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS).toBe('0');
    expect(env.GITNEXUS_ANALYSIS_MANUAL_HEAP).toBe('0');
  });
});
