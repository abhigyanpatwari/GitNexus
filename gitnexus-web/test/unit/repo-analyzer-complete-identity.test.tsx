/**
 * Analyze completion: display vs identity split (PR #2420 review R2/R7).
 *
 * The SSE complete event may carry `repoPath` (the analyzed path). RepoAnalyzer
 * must pass that IDENTITY to onComplete — so the post-analyze reconnect targets
 * the exact repo even when basenames collide — while the done screen keeps
 * rendering the display NAME and never shows an absolute path. Current servers
 * omit repoPath and send an opaque repoId, resolved against /api/repos; with
 * neither, use a typed local path before falling back to a display name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { RepoAnalyzer } from '../../src/components/RepoAnalyzer';
import { repoPathKey, sameRepoPath } from '../../src/lib/repo-bookmark';
import { i18nReady } from '../../src/i18n';
import {
  type BackendRepo,
  cancelAnalyze,
  fetchRepos,
  startAnalyze,
  streamAnalyzeProgress,
  uploadFolder,
} from '../../src/services/backend-client';

vi.mock('../../src/services/backend-client', () => ({
  BackendError: class BackendError extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly code: string,
      public readonly retryAfterMs?: number,
    ) {
      super(message);
      this.name = 'BackendError';
    }
  },
  startAnalyze: vi.fn(),
  cancelAnalyze: vi.fn(),
  fetchRepos: vi.fn(),
  streamAnalyzeProgress: vi.fn(),
  uploadFolder: vi.fn(),
}));

const JOB = { jobId: 'job-1', status: 'queued' };

type CompleteData = { repoName?: string; repoPath?: string; repoId?: string };

beforeEach(async () => {
  await i18nReady;
  vi.clearAllMocks();
  vi.mocked(cancelAnalyze).mockResolvedValue(undefined as never);
  vi.mocked(uploadFolder).mockResolvedValue(JOB);
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Render RepoAnalyzer, drive a local analyze to the SSE stream, and
 * return the onComplete spy plus the captured SSE complete callback. Uses fake
 * timers because completion holds a ~1200ms timer before firing onComplete.
 */
async function startTrackedJob(requestedPath?: string, knownRepos: BackendRepo[] = []) {
  let sseComplete: ((data: CompleteData) => void) | undefined;
  vi.mocked(streamAnalyzeProgress).mockImplementation((_jobId, _onProgress, onComplete) => {
    sseComplete = onComplete;
    return new AbortController();
  });

  vi.useFakeTimers();
  const onDone = vi.fn<(repoIdentity: string) => void>();
  const { unmount } = render(
    <RepoAnalyzer variant="onboarding" knownRepos={() => knownRepos} onComplete={onDone} />,
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
  if (requestedPath) {
    vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: JOB.jobId, status: 'queued' });
    fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: requestedPath } });
    fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
    expect(startAnalyze).toHaveBeenCalledWith({ path: requestedPath });
  } else {
    fireEvent.change(screen.getByTestId('folder-upload-input'), {
      target: { files: [new File(['x'], 'a.ts')] },
    });
  }
  // Flush the submission so trackJob subscribes to the SSE stream.
  await act(async () => {});
  expect(streamAnalyzeProgress).toHaveBeenCalledTimes(1);

  return { onDone, unmount, complete: (data: CompleteData) => sseComplete?.(data) };
}

describe('analyze completion identity', () => {
  it('checks the completed ID before using an ID-less picker path', async () => {
    const submitted = { name: 'reels', path: '/ws/b/reels', indexedAt: '' };
    const published = { ...submitted, id: 'id-a', path: '/ws/a/reels' };
    vi.mocked(fetchRepos).mockResolvedValueOnce([submitted, published]);
    const { onDone, complete } = await startTrackedJob(submitted.path, [submitted]);
    act(() => complete({ repoName: 'reels', repoId: published.id }));
    await act(async () => vi.advanceTimersByTimeAsync(1200));
    expect(fetchRepos).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledExactlyOnceWith(published.path);
  });

  it.each([
    [{ repoName: 'reels' }, '/ws/b/reels'],
    [{ repoName: 'reels', repoPath: '/ws/a/reels' }, '/ws/a/reels'],
    [{ repoName: 'reels', repoId: 'id-a' }, '/ws/a/reels'],
  ] as const)(
    'uses the typed path only when the completion has no identity (%o)',
    async (data, expected) => {
      vi.mocked(fetchRepos).mockResolvedValue([
        { id: 'id-a', name: 'reels', path: '/ws/a/reels', indexedAt: '' },
        { id: 'id-b', name: 'reels', path: '/ws/b/reels', indexedAt: '' },
      ]);
      const { onDone, complete } = await startTrackedJob('/ws/b/reels');
      act(() => complete(data));
      expect(screen.getByText('reels')).toBeInTheDocument();
      expect(screen.queryByText(/\/ws\//)).toBeNull();
      expect(onDone).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1200));
      expect(onDone).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  it('requires Windows evidence before treating double-slash selectors as UNC', () => {
    expect(sameRepoPath('\\\\SERVER\\Share', '//server/share')).toBe(true);
    expect(sameRepoPath('//server/SHARE', '\\\\SERVER\\Share')).toBe(true);
    expect(sameRepoPath('//server/share', '//SERVER/share')).toBe(false);
    expect(sameRepoPath('/server/share', '/SERVER/share')).toBe(false);
    expect(sameRepoPath('/server/share', '\\\\SERVER\\Share')).toBe(false);
    expect(sameRepoPath('///server/share', '\\\\SERVER\\Share')).toBe(false);
    expect(sameRepoPath('server/share', '\\\\SERVER\\Share')).toBe(false);
  });

  it('keeps case-sensitive map entries separate until an explicit UNC selector matches', () => {
    const entries = new Map([['//Host/Share', 42]]);
    expect(entries.get(repoPathKey('//host/share', entries))).toBeUndefined();
    expect(entries.get(repoPathKey('/Host/Share', entries))).toBeUndefined();
    const key = repoPathKey('\\\\host\\share', entries);
    expect(entries.get(key)).toBe(42);
    entries.delete(key);
    expect(entries.size).toBe(0);
  });

  it('passes repoPath to onComplete but renders only the display name', async () => {
    const { onDone, complete } = await startTrackedJob();

    act(() => {
      complete({ repoName: 'reels', repoPath: '/ws/b/reels' });
    });

    // Done screen shows the display name, never the absolute path.
    expect(screen.getByText('reels')).toBeInTheDocument();
    expect(screen.queryByText('/ws/b/reels')).toBeNull();

    // onComplete fires after the ~1200ms done-screen dwell, with the identity.
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('/ws/b/reels');
  });

  it('falls back to the display name when the server omits repoPath', async () => {
    const { onDone, complete } = await startTrackedJob();

    act(() => {
      complete({ repoName: 'reels' });
    });

    expect(screen.getByText('reels')).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('reels');
  });

  it('resolves repoId to the exact /api/repos entry when names collide', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([
      { id: 'id-a', name: 'reels', path: '/ws/a/reels', indexedAt: '' },
      { id: 'id-b', name: 'reels', path: '/ws/b/reels', indexedAt: '' },
    ]);
    const { onDone, complete } = await startTrackedJob();

    act(() => {
      complete({ repoName: 'reels', repoId: 'id-b' });
    });
    expect(screen.getByText('reels')).toBeInTheDocument();
    expect(screen.queryByText('/ws/b/reels')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(onDone).toHaveBeenCalledWith('/ws/b/reels');
  });

  it('falls back to the display name when repoId matches no entry', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([]);
    const { onDone, complete } = await startTrackedJob();

    act(() => {
      complete({ repoName: 'reels', repoId: 'gone' });
    });
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(onDone).toHaveBeenCalledWith('reels');
  });

  it('does not call onComplete when unmounted while repoId is still resolving', async () => {
    let resolveRepos: ((repos: never[]) => void) | undefined;
    vi.mocked(fetchRepos).mockReturnValue(
      new Promise((resolve) => {
        resolveRepos = resolve;
      }),
    );
    const { onDone, complete, unmount } = await startTrackedJob();

    act(() => {
      complete({ repoName: 'reels', repoId: 'id-b' });
    });
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    unmount();
    await act(async () => {
      resolveRepos?.([]);
    });
    expect(onDone).not.toHaveBeenCalled();
  });
});
