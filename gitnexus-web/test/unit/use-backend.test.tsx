import { act, cleanup, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBackend } from '../../src/hooks/useBackend';
import {
  probeBackendStatus,
  setBackendUrl,
  type BackendProbeStatus,
} from '../../src/services/backend-client';

vi.mock('../../src/services/backend-client', () => ({
  probeBackendStatus: vi.fn(),
  setBackendUrl: vi.fn(),
}));

const probe = vi.mocked(probeBackendStatus);
const pollingInterval = 3_000;
let hidden = false;

async function advancePoll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(pollingInterval);
  });
}

function setHidden(value: boolean) {
  hidden = value;
  fireEvent(document, new Event('visibilitychange'));
}

function delayNextProbe() {
  let resolve!: (status: BackendProbeStatus) => void;
  probe.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  return async (status: BackendProbeStatus) => {
    await act(async () => resolve(status));
  };
}

async function startPolling() {
  const hook = renderHook(() => useBackend());
  await act(async () => {});
  expect(probe).toHaveBeenCalledTimes(1);
  act(hook.result.current.startPolling);
  return hook;
}

describe('useBackend polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.mocked(setBackendUrl).mockClear();
    probe.mockReset().mockResolvedValue('unreachable');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not schedule another probe when an in-flight retry fails after stop', async () => {
    const { result } = await startPolling();
    const finish = delayNextProbe();
    await advancePoll();
    expect(probe).toHaveBeenCalledTimes(2);

    act(result.current.stopPolling);
    await finish('unreachable');
    await advancePoll();

    expect(result.current.isPolling).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('does not schedule another probe when an in-flight retry fails after unmount', async () => {
    const { unmount } = await startPolling();
    const finish = delayNextProbe();
    await advancePoll();
    expect(probe).toHaveBeenCalledTimes(2);

    unmount();
    await finish('unreachable');
    await advancePoll();

    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('does not overlap polling probes when the tab becomes visible', async () => {
    await startPolling();
    const finish = delayNextProbe();
    await advancePoll();

    setHidden(true);
    setHidden(false);
    expect(probe).toHaveBeenCalledTimes(2);

    await finish('unreachable');
    await advancePoll();
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('pauses while hidden and stops if the immediate visibility probe succeeds', async () => {
    const { result } = await startPolling();
    setHidden(true);
    await advancePoll();
    expect(probe).toHaveBeenCalledTimes(1);

    probe.mockResolvedValueOnce('ok');
    await act(async () => setHidden(false));
    expect(result.current.isConnected).toBe(true);
    expect(result.current.isPolling).toBe(false);

    await advancePoll();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('repeats the health probe without reselecting the backend on StrictMode replay', async () => {
    probe.mockResolvedValue('ok');
    const { result } = renderHook(() => useBackend(), { reactStrictMode: true });
    await act(async () => {});

    expect(setBackendUrl).toHaveBeenCalledExactlyOnceWith(result.current.backendUrl);
    expect(result.current.isConnected).toBe(true);
  });

  it('starts clean after a StrictMode unmount and remount', async () => {
    const previous = renderHook(() => useBackend(), { reactStrictMode: true });
    await act(async () => {});
    act(previous.result.current.startPolling);

    const finish = delayNextProbe();
    await advancePoll();
    previous.unmount();
    const current = renderHook(() => useBackend(), { reactStrictMode: true });
    await act(async () => {});
    expect(setBackendUrl).toHaveBeenCalledTimes(2);
    expect(current.result.current.isPolling).toBe(false);
    expect(current.result.current.isConnected).toBe(false);
    const probesAtRemount = probe.mock.calls.length;

    await finish('unreachable');
    await advancePoll();
    expect(probe).toHaveBeenCalledTimes(probesAtRemount);
  });
});
