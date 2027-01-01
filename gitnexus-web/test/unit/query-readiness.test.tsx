import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryFAB } from '../../src/components/QueryFAB';
import { StatusBar } from '../../src/components/StatusBar';
import { QUERY_READINESS_RETRY_DELAYS_MS } from '../../src/config/ui-constants';
import { createKnowledgeGraph } from '../../src/core/graph/graph';
import { AppStateProvider, useAppState } from '../../src/hooks/useAppState';
import { GraphVerificationContext } from '../../src/hooks/useGraphRequest';
import i18n, { i18nReady } from '../../src/i18n';
import {
  BackendError,
  probeBackendStatus,
  probeQueryService,
  runQuery,
  type BackendProbeStatus,
} from '../../src/services/backend-client';

vi.mock('../../src/services/backend-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/backend-client')>()),
  probeBackendStatus: vi.fn(),
  probeQueryService: vi.fn(),
  runQuery: vi.fn(),
}));

const Harness = () => {
  const {
    highlightedNodeIds,
    resetRepoState,
    setCurrentRepo,
    setGraph,
    setServerBaseUrl,
    setViewMode,
    setQueryServerConnected,
  } = useAppState();

  return (
    <>
      <button
        onClick={() => {
          setServerBaseUrl('http://localhost:4747');
          setCurrentRepo('repo-a');
          setGraph(createKnowledgeGraph());
          setViewMode('exploring');
        }}
      >
        Load repo
      </button>
      <button onClick={resetRepoState}>Reset session</button>
      <button onClick={() => setCurrentRepo('repo-b')}>Switch repo</button>
      <button onClick={() => setQueryServerConnected(false)}>Disconnect</button>
      <button onClick={() => setQueryServerConnected(true)}>Reconnect</button>
      <div data-testid="query-highlight-ids">{Array.from(highlightedNodeIds).join(', ')}</div>
      <StatusBar />
      <QueryFAB />
    </>
  );
};

const start = () => {
  render(
    <AppStateProvider>
      <Harness />
    </AppStateProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Load repo' }));
};

const openQuery = (query = 'RETURN 1') => {
  fireEvent.click(screen.getByRole('button', { name: /^Query$/ }));
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: query } });
  return { input, run: screen.getByRole('button', { name: /^Run/ }) };
};

beforeEach(async () => {
  vi.mocked(probeBackendStatus).mockReset().mockResolvedValue('ok');
  vi.mocked(probeQueryService).mockReset().mockResolvedValue({ status: 'ready' });
  vi.mocked(runQuery).mockReset().mockResolvedValue([]);
  await i18nReady;
  await i18n.changeLanguage('en');
});

describe('query readiness', () => {
  const view = (checking: boolean) => (
    <AppStateProvider>
      <GraphVerificationContext.Provider value={checking}>
        <Harness />
      </GraphVerificationContext.Provider>
    </AppStateProvider>
  );

  it.each(['during', 'after'])(
    'keeps a query resolving %s verification of a sibling',
    async (when) => {
      const pending = Promise.withResolvers<{ id: string }[]>();
      vi.mocked(runQuery).mockReturnValueOnce(pending.promise);
      const { rerender } = render(view(false));
      fireEvent.click(screen.getByRole('button', { name: 'Load repo' }));
      await screen.findByTestId('status-ready');
      const { run } = openQuery();
      await act(async () => {
        fireEvent.click(run);
      });
      rerender(view(true));
      expect(run).toBeDisabled();
      const finish = () => act(async () => pending.resolve([{ id: 'Function:valid' }]));
      if (when === 'during') await finish();
      expect(screen.getByTestId('query-highlight-ids')).toBeEmptyDOMElement();
      rerender(view(false));
      if (when === 'after') await finish();
      await waitFor(() =>
        expect(screen.getByTestId('query-highlight-ids')).toHaveTextContent('Function:valid'),
      );
    },
  );

  it.each(['resumes', 'is replaced'])(
    'holds a 429 notification until the graph %s after verification',
    async (outcome) => {
      const body = Promise.withResolvers<never>();
      vi.mocked(runQuery)
        .mockResolvedValueOnce([{ id: 'Function:previous' }])
        .mockReturnValueOnce(body.promise);
      const { rerender } = render(view(false));
      const load = screen.getByRole('button', { name: 'Load repo' });
      fireEvent.click(load);
      await screen.findByTestId('status-ready');
      const { run } = openQuery();
      await act(async () => fireEvent.click(run));
      const highlights = screen.getByTestId('query-highlight-ids');
      expect(highlights).toHaveTextContent('Function:previous');
      await act(async () => fireEvent.click(run));
      rerender(view(true));
      const notify = vi.mocked(runQuery).mock.calls[1][2];
      act(() => notify?.(45_000));

      // Start the server cooldown now, but withhold changes to the graph under review.
      expect(screen.getByTestId('status-query-checking')).toBeInTheDocument();
      expect(highlights).toHaveTextContent('Function:previous');
      expect(screen.queryByText(/Query rate limit reached/)).not.toBeInTheDocument();
      if (outcome === 'is replaced') fireEvent.click(load);
      await act(async () => rerender(view(false)));
      if (outcome === 'resumes') {
        expect(screen.getByRole('alert')).toHaveTextContent('Query rate limit reached');
        expect(highlights).toBeEmptyDOMElement();
      } else {
        expect(screen.queryByText(/Query rate limit reached/)).not.toBeInTheDocument();
      }
      await act(async () => body.reject(new BackendError('late throttle', 429, 'rate_limited')));
      if (outcome === 'is replaced')
        expect(screen.queryByText('late throttle')).not.toBeInTheDocument();
      expect(runQuery).toHaveBeenCalledTimes(2);
    },
  );

  it('invalidates the old session before a replacement graph renders', async () => {
    const pending = Promise.withResolvers<{ id: string }[]>();
    vi.mocked(runQuery).mockReturnValueOnce(pending.promise);
    start();
    await screen.findByTestId('status-ready');
    const { run } = openQuery();
    await act(async () => {
      fireEvent.click(run);
    });
    expect(runQuery).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reset session' }));
    await act(async () => pending.resolve([{ id: 'Function:old' }]));
    expect(screen.getByTestId('query-highlight-ids')).toBeEmptyDOMElement();
  });

  it('discards a query response after replacing the graph at the same path', async () => {
    const pending = Promise.withResolvers<{ id: string }[]>();
    vi.mocked(runQuery).mockReturnValueOnce(pending.promise);
    start();
    await screen.findByTestId('status-ready');
    const { run } = openQuery();
    await act(async () => {
      fireEvent.click(run);
    });
    expect(runQuery).toHaveBeenCalledWith('RETURN 1', 'repo-a', expect.any(Function));

    fireEvent.click(screen.getByRole('button', { name: 'Load repo' }));
    await act(async () => pending.resolve([{ id: 'Function:old' }]));
    expect(screen.getByTestId('query-highlight-ids')).toBeEmptyDOMElement();
    expect(screen.queryByText('Function:old')).not.toBeInTheDocument();
  });

  it.each(['preflight', 'query'])(
    'keeps the new repo result when the previous %s fails late',
    async (stage) => {
      start();
      await screen.findByTestId('status-ready');
      const { input, run } = openQuery();
      const preflight = Promise.withResolvers<BackendProbeStatus>();
      const query = Promise.withResolvers<never[]>();
      if (stage === 'preflight')
        vi.mocked(probeBackendStatus).mockReturnValueOnce(preflight.promise);
      else vi.mocked(runQuery).mockReturnValueOnce(query.promise);
      await act(async () => {
        fireEvent.click(run);
      });
      expect(run).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: 'Switch repo' }));
      await screen.findByTestId('status-ready');
      vi.mocked(runQuery).mockResolvedValueOnce([
        { id: 'Function:new', message: 'current result' },
      ]);
      fireEvent.change(input, { target: { value: 'RETURN 2' } });
      fireEvent.click(run);
      expect(await screen.findByText('current result')).toBeInTheDocument();
      expect(runQuery).toHaveBeenLastCalledWith('RETURN 2', 'repo-b', expect.any(Function));

      await act(async () => {
        if (stage === 'preflight') preflight.resolve('unreachable');
        else query.reject(new Error('old error'));
      });
      expect(screen.getByText('current result')).toBeInTheDocument();
      expect(screen.getByTestId('query-highlight-ids')).toHaveTextContent('Function:new');
      expect(screen.queryByText('old error')).not.toBeInTheDocument();
    },
  );

  it('shows checking and disables both submission paths until the backend is available', async () => {
    const probe = Promise.withResolvers<BackendProbeStatus>();
    vi.mocked(probeBackendStatus).mockReturnValueOnce(probe.promise);
    start();
    const { input, run } = openQuery();

    expect(screen.getByTestId('status-query-checking')).toBeInTheDocument();
    expect(screen.queryByTestId('status-ready')).not.toBeInTheDocument();
    expect(run).toBeDisabled();
    await act(async () => probe.resolve('unreachable'));
    expect(screen.getByTestId('status-query-unavailable')).toHaveTextContent('Query unavailable');
    expect(run).toHaveAccessibleDescription(/check the backend connection/i);
    fireEvent.click(run);
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(runQuery).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    expect(run).toBeEnabled();
    await act(async () => fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true }));
    expect(runQuery).toHaveBeenCalledWith('RETURN 1', 'repo-a', expect.any(Function));
  });

  it('drops a stale successful check after losing the heartbeat and recovers on reconnect', async () => {
    start();
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    const { run } = openQuery();
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    const probe = Promise.withResolvers<BackendProbeStatus>();
    vi.mocked(probeBackendStatus).mockReturnValueOnce(probe.promise);
    fireEvent.click(run);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await act(async () => probe.resolve('ok'));

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(run).toBeDisabled();
    expect(runQuery).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    expect(run).toBeEnabled();
  });

  it('disables empty submissions and reports when the preflight health check fails', async () => {
    start();
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    const probesBeforeOpen = vi.mocked(probeBackendStatus).mock.calls.length;
    const { input, run } = openQuery(' ');
    expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    expect(probeBackendStatus).toHaveBeenCalledTimes(probesBeforeOpen);
    expect(run).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    expect(runQuery).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'RETURN 1' } });
    expect(run).toBeEnabled();
    vi.mocked(probeBackendStatus).mockResolvedValueOnce('unreachable');
    fireEvent.click(run);
    expect(await screen.findByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(run).toBeDisabled();
    expect(runQuery).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Escape' });
    const reopened = openQuery();
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    expect(reopened.run).toBeEnabled();
  });

  it('clears prior results and highlights when the next query fails its availability check', async () => {
    const highlightedId = 'Function:src/index.ts:hello';
    vi.mocked(runQuery).mockResolvedValueOnce([
      { id: highlightedId, message: 'previous query result' },
    ]);
    start();
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    const { input, run } = openQuery();
    fireEvent.click(run);
    expect(await screen.findByText('previous query result')).toBeInTheDocument();
    expect(screen.getByTestId('query-highlight-ids')).toHaveTextContent(highlightedId);

    fireEvent.change(input, { target: { value: 'RETURN 2' } });
    vi.mocked(probeBackendStatus).mockResolvedValueOnce('unreachable');
    fireEvent.click(run);

    expect(await screen.findByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('previous query result')).not.toBeInTheDocument();
    expect(screen.getByTestId('query-highlight-ids')).toBeEmptyDOMElement();
  });

  it('checks again on a repo switch instead of displaying the previous repo as ready', async () => {
    start();
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    const probe = Promise.withResolvers<BackendProbeStatus>();
    vi.mocked(probeBackendStatus).mockReturnValueOnce(probe.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Switch repo' }));
    expect(screen.getByTestId('status-query-checking')).toBeInTheDocument();
    await act(async () => probe.resolve('unauthorized'));
    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
  });

  it('stays unavailable when the server is live but the repo cannot be queried', async () => {
    vi.mocked(probeQueryService).mockResolvedValue({ status: 'unavailable' });
    start();
    const { run } = openQuery();
    expect(await screen.findByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledWith('repo-a');
    expect(run).toBeDisabled();

    vi.mocked(probeQueryService).mockResolvedValue({ status: 'ready' });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByTestId('status-ready')).toBeInTheDocument();
    expect(run).toBeEnabled();
  });
});

describe('automatic re-check', () => {
  const retryWindowMs = QUERY_READINESS_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0);

  afterEach(() => {
    vi.useRealTimers();
  });

  it('recovers on the same connection after subsequent failed probes', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService)
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValue({ status: 'ready' });
    start();
    const { run } = openQuery();

    await act(async () => {});

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(run).toBeDisabled();
    expect(probeQueryService).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUERY_READINESS_RETRY_DELAYS_MS[0]);
    });

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('status-query-checking')).not.toBeInTheDocument();
    expect(run).toBeDisabled();
    expect(probeQueryService).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUERY_READINESS_RETRY_DELAYS_MS[1]);
    });

    expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    expect(run).toBeEnabled();
    expect(probeQueryService).toHaveBeenCalledTimes(3);
  });

  it('recovers on the last retry in the bounded window', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService).mockResolvedValue({ status: 'unavailable' });
    for (let attempt = 0; attempt < QUERY_READINESS_RETRY_DELAYS_MS.length; attempt += 1) {
      vi.mocked(probeQueryService).mockResolvedValueOnce({ status: 'unavailable' });
    }
    vi.mocked(probeQueryService).mockResolvedValueOnce({ status: 'ready' });
    start();
    const { run } = openQuery();

    await act(async () => {});

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(run).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(retryWindowMs);
    });

    expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    expect(run).toBeEnabled();
    expect(probeQueryService).toHaveBeenCalledTimes(1 + QUERY_READINESS_RETRY_DELAYS_MS.length);
  });

  it.each([
    [45_000, 45_250],
    [0, 1_000],
  ])(
    'honors a 429 with %ims on the final scheduled availability check',
    async (retryAfterMs, wait) => {
      vi.useFakeTimers();
      for (const _delay of QUERY_READINESS_RETRY_DELAYS_MS) {
        vi.mocked(probeQueryService).mockResolvedValueOnce({ status: 'unavailable' });
      }
      vi.mocked(probeQueryService).mockResolvedValueOnce({
        status: 'rate-limited',
        retryAfterMs,
      });
      start();
      const { run } = openQuery();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(retryWindowMs);
      });
      const count = QUERY_READINESS_RETRY_DELAYS_MS.length + 1;
      expect(probeQueryService).toHaveBeenCalledTimes(count);
      const beforeReset = Math.max(0, retryAfterMs - 1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(beforeReset);
      });
      expect(probeQueryService).toHaveBeenCalledTimes(count);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(wait - 1 - beforeReset);
      });
      expect(probeQueryService).toHaveBeenCalledTimes(count);
      expect(screen.getByTestId('status-query-checking')).toBeInTheDocument();
      expect(run).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(probeQueryService).toHaveBeenCalledTimes(count + 1);
      expect(run).toBeEnabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(probeQueryService).toHaveBeenCalledTimes(count + 1);
      expect(runQuery).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, '', 'invalid'])(
    'keeps probing after repeated 429s with Retry-After %s beyond the availability window',
    async (header) => {
      vi.useFakeTimers();
      const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
        '../../src/services/backend-client',
      );
      vi.mocked(probeQueryService).mockImplementation(actual.probeQueryService);
      const request = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () =>
          Response.json(
            { error: 'limited' },
            { status: 429, headers: header === undefined ? {} : { 'Retry-After': header } },
          ),
        );
      const advance = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      try {
        start();
        const { run } = openQuery('RETURN 42');
        await advance(0);
        fireEvent.click(screen.getByText('Reconnect'));
        let probes = 1;
        for (const delay of QUERY_READINESS_RETRY_DELAYS_MS) {
          await advance(delay - 1);
          expect(request).toHaveBeenCalledTimes(probes);
          await advance(1);
          probes += 1;
          expect(request).toHaveBeenCalledTimes(probes);
        }
        expect.soft(screen.queryByTestId('status-query-checking')).toBeInTheDocument();
        expect(run).toBeDisabled();
        const backoff = Math.max(...QUERY_READINESS_RETRY_DELAYS_MS);
        await advance(backoff - 1);
        expect(request).toHaveBeenCalledTimes(probes);
        await advance(1);
        expect.soft(request).toHaveBeenCalledTimes(probes + 1);
        request.mockResolvedValueOnce(Response.json([]));
        await advance(backoff - 1);
        expect(run).toBeDisabled();
        await advance(1);
        expect.soft(run).toBeEnabled();
        await advance(60_000);
        expect(request).toHaveBeenCalledTimes(probes + 2);
        expect(runQuery).not.toHaveBeenCalled();
      } finally {
        request.mockRestore();
      }
    },
  );

  it('retains availability retries after headerless throttles and a 503', async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(probeQueryService).mockImplementation(actual.probeQueryService);
    const request = vi.spyOn(globalThis, 'fetch');
    const count = QUERY_READINESS_RETRY_DELAYS_MS.length;
    for (let i = 0; i < count; i++) {
      request.mockResolvedValueOnce(new Response(null, { status: 429 }));
    }
    const cancel = vi.fn();
    request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 503 }));
    request.mockImplementation(async () => Response.json([]));
    try {
      start();
      const { run } = openQuery('RETURN 42');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByText('Reconnect'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(retryWindowMs + QUERY_READINESS_RETRY_DELAYS_MS[0] - 1);
      });
      expect(request).toHaveBeenCalledTimes(count + 1);
      expect.soft(cancel).toHaveBeenCalledOnce();
      expect(run).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect.soft(run).toBeEnabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(retryWindowMs);
      });
      expect(request).toHaveBeenCalledTimes(count + 2);
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
    }
  });

  it('stops after the bounded retry window', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService).mockResolvedValue({ status: 'unavailable' });
    start();
    const { run } = openQuery();

    await act(async () => {});

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(run).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(retryWindowMs);
    });

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(1 + QUERY_READINESS_RETRY_DELAYS_MS.length);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    });

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(1 + QUERY_READINESS_RETRY_DELAYS_MS.length);

    // The initial heartbeat can arrive after all scheduled probes failed.
    vi.mocked(probeQueryService).mockResolvedValue({ status: 'ready' });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reconnect' })));
    expect(run).toBeEnabled();
    expect(probeQueryService).toHaveBeenCalledTimes(2 + QUERY_READINESS_RETRY_DELAYS_MS.length);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('cancels the automatic re-check on disconnect', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService)
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValue({ status: 'ready' });
    start();
    openQuery();

    await act(async () => {});

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(retryWindowMs);
    });

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(1);
  });

  it('cancels the automatic re-check when switching repos', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService)
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValue({ status: 'ready' });
    start();
    openQuery();

    await act(async () => {});

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Switch repo' }));

    await act(async () => {});

    expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    expect(probeQueryService).toHaveBeenLastCalledWith('repo-b');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(retryWindowMs);
    });

    expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(2);
  });

  it('restarts the bounded schedule after Check again', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService).mockResolvedValue({ status: 'unavailable' });
    start();
    openQuery();

    await act(async () => {});

    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(retryWindowMs);
    });

    expect(probeQueryService).toHaveBeenCalledTimes(1 + QUERY_READINESS_RETRY_DELAYS_MS.length);
    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

    await act(async () => {});

    expect(probeQueryService).toHaveBeenCalledTimes(2 + QUERY_READINESS_RETRY_DELAYS_MS.length);
    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUERY_READINESS_RETRY_DELAYS_MS[0]);
    });

    expect(probeQueryService).toHaveBeenCalledTimes(3 + QUERY_READINESS_RETRY_DELAYS_MS.length);
    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
  });

  it.each(['Disconnect', 'Switch repo'])(
    'drops a pending health check on %s before it can spend a query',
    async (action) => {
      const health = Promise.withResolvers<BackendProbeStatus>();
      vi.mocked(probeBackendStatus).mockReturnValueOnce(health.promise);
      start();
      fireEvent.click(screen.getByRole('button', { name: action }));
      await act(async () => health.resolve('ok'));
      expect(vi.mocked(probeQueryService).mock.calls).toEqual(
        action === 'Disconnect' ? [] : [['repo-b']],
      );
    },
  );

  it('honors the full Retry-After window before rechecking a throttled probe', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService)
      .mockResolvedValueOnce({ status: 'rate-limited', retryAfterMs: 45_000 })
      .mockResolvedValueOnce({ status: 'unavailable' });
    start();
    const { run } = openQuery();
    await act(async () => {});
    // A late initial heartbeat must not spend another token.
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(44_999);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('status-query-checking')).toBeInTheDocument();
    expect(run).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_249 - 44_999);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(1);
    expect(run).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(run).toBeDisabled();
  });

  it.each([
    [5_000, 45_000],
    [45_000, 5_000],
  ])('keeps the later deadline when B gets %ims and A replies late with %ims', async (b, a) => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof probeQueryService>>>();
    vi.mocked(probeQueryService)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ status: 'rate-limited', retryAfterMs: b });
    start();
    const { run } = openQuery();
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Switch repo' }));
    await act(async () => {});
    await act(async () => pending.resolve({ status: 'rate-limited', retryAfterMs: a }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(44_999);
    });
    expect(vi.mocked(probeQueryService).mock.calls).toEqual([['repo-a'], ['repo-b']]);
    expect(run).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(vi.mocked(probeQueryService).mock.calls).toEqual([['repo-a'], ['repo-b'], ['repo-b']]);
    expect(run).toBeEnabled();
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('splits long waits into safe timer intervals without moving the deadline', async () => {
    vi.useFakeTimers();
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const retryAfterMs = 60 * 24 * 60 * 60 * 1000;
    const maxDelay = 2_147_483_647;
    try {
      vi.mocked(probeQueryService).mockResolvedValueOnce({ status: 'rate-limited', retryAfterMs });
      start();
      const { run } = openQuery();
      await act(async () => {});
      for (let i = 0; i < 2; ++i) {
        expect(timer).toHaveBeenCalledWith(expect.any(Function), maxDelay);
        timer.mockClear();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(maxDelay);
        });
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(retryAfterMs + 250 - 2 * maxDelay - 1);
      });
      expect(probeQueryService).toHaveBeenCalledOnce();
      expect(run).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(probeQueryService).toHaveBeenCalledTimes(2);
      expect(run).toBeEnabled();
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
  });

  it('retains the deadline across reconnect and only rechecks the current repository', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService).mockResolvedValueOnce({
      status: 'rate-limited',
      retryAfterMs: 45_000,
    });
    start();
    const { run } = openQuery();
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch repo' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(24_999);
    });
    expect(run).toBeDisabled();
    expect(probeQueryService).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(251);
    });
    expect(vi.mocked(probeQueryService).mock.calls).toEqual([['repo-a'], ['repo-b']]);
    expect(run).toBeEnabled();
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('shows that the query was not sent when Run preflight hits 429', async () => {
    vi.useFakeTimers();
    const recovery = Promise.withResolvers<{ status: 'ready' }>();
    start();
    const { input, run } = openQuery('RETURN 42');
    await act(async () => {});
    expect(run).toBeEnabled();
    vi.mocked(probeQueryService)
      .mockResolvedValueOnce({ status: 'rate-limited', retryAfterMs: 45_000 })
      .mockReturnValueOnce(recovery.promise);
    await act(async () => fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true }));
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    expect(run).toBeDisabled();
    expect(runQuery).not.toHaveBeenCalled();
    const notice = /query was not sent.*Run again/i;
    expect(screen.getByRole('alert')).toHaveTextContent(notice);
    fireEvent.click(run);
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(44_999);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_249 - 44_999);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(3);
    expect(run).toBeDisabled();
    await act(async () => recovery.resolve({ status: 'ready' }));
    expect(run).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent(notice);
    expect(input).toHaveValue('RETURN 42');
    expect(runQuery).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(run));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(runQuery).toHaveBeenCalledExactlyOnceWith('RETURN 42', 'repo-a', expect.any(Function));
  });

  it('rechecks readiness after a user query hits 429 and only runs it again on explicit submission', async () => {
    vi.useFakeTimers();
    const recovery = Promise.withResolvers<{ status: 'ready' }>();
    vi.mocked(runQuery).mockRejectedValueOnce(
      new BackendError('Too many requests', 429, 'rate_limited', 45_000),
    );
    start();
    const { input, run } = openQuery('RETURN 42');
    await act(async () => {});
    await act(async () => fireEvent.click(run));
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('status-query-checking')).toBeInTheDocument();
    expect(run).toBeDisabled();
    expect(screen.getByText('Too many requests')).toBeInTheDocument();
    vi.mocked(probeQueryService).mockReturnValueOnce(recovery.promise);
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(44_999);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    expect(run).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(probeQueryService).toHaveBeenCalledTimes(3);
    expect(run).toBeDisabled();
    await act(async () => recovery.resolve({ status: 'ready' }));
    expect(run).toBeEnabled();
    expect(screen.queryByText('Too many requests')).not.toBeInTheDocument();
    expect(input).toHaveValue('RETURN 42');
    expect(runQuery).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(run));
    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(runQuery).toHaveBeenLastCalledWith('RETURN 42', 'repo-a', expect.any(Function));
  });

  it('clears the previous result and highlights at 429 headers before the body arrives', async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(runQuery)
      .mockResolvedValueOnce([{ answer: 42, id: 'Function:old' }])
      .mockImplementationOnce(actual.runQuery);
    const body = Promise.withResolvers<{ error: string }>();
    const limited = new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
    vi.spyOn(limited, 'json').mockReturnValue(body.promise);
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(limited);
    try {
      start();
      const { input, run } = openQuery('RETURN 42');
      await act(async () => {});
      await act(async () => fireEvent.click(run));
      const highlights = screen.getByTestId('query-highlight-ids');
      expect(screen.getByRole('cell', { name: '42' })).toBeInTheDocument();
      expect(highlights).toHaveTextContent('Function:old');

      fireEvent.change(input, { target: { value: 'RETURN 7' } });
      await act(async () => fireEvent.click(run));
      expect(run).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('Query rate limit reached');
      expect.soft(screen.queryByRole('table')).not.toBeInTheDocument();
      expect.soft(highlights).toBeEmptyDOMElement();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(run).toBeEnabled();
      expect(input).toHaveValue('RETURN 7');
      expect.soft(screen.queryByRole('table')).not.toBeInTheDocument();
      expect.soft(highlights).toBeEmptyDOMElement();
      await act(async () => body.resolve({ error: 'late throttle' }));
      expect(runQuery).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      request.mockRestore();
    }
  });

  it.each(['Clear', 'Close'])(
    'keeps a dismissed 429 hidden when its body arrives after %s',
    async (action) => {
      vi.useFakeTimers();
      const body = Promise.withResolvers<never>();
      vi.mocked(runQuery).mockImplementationOnce((_query, _repo, onRateLimit) => {
        onRateLimit?.(1_000);
        return body.promise;
      });
      start();
      const { run } = openQuery();
      await act(async () => {});
      await act(async () => fireEvent.click(run));
      expect(screen.getByRole('alert')).toHaveTextContent('Query rate limit reached');
      fireEvent.click(screen.getByRole('button', { name: action }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      await act(async () =>
        body.reject(new BackendError('late throttle', 429, 'rate_limited', 1_000)),
      );
      if (action === 'Close') fireEvent.click(screen.getByRole('button', { name: 'Query' }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByRole('textbox')).toHaveValue(action === 'Clear' ? '' : 'RETURN 1');
      expect(screen.getByTestId('status-query-checking')).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(screen.getByTestId('status-ready')).toBeInTheDocument();
      expect(runQuery).toHaveBeenCalledOnce();
    },
  );

  it('keeps a completed query diagnostic across heartbeat recovery for the same repo', async () => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(runQuery).mockImplementationOnce(actual.runQuery);
    const message = 'Syntax error at offset 6';
    const request = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: message }, { status: 400 }));
    try {
      start();
      await screen.findByTestId('status-ready');
      const { run } = openQuery('RETURN )');
      await act(async () => fireEvent.click(run));
      expect(screen.getByText(message)).toBeInTheDocument();

      fireEvent.click(screen.getByText('Disconnect'));
      expect(run).toBeDisabled();
      expect.soft(screen.queryByText(message)).toBeInTheDocument();
      await act(async () => fireEvent.click(screen.getByText('Reconnect')));
      expect(run).toBeEnabled();
      expect.soft(screen.queryByText(message)).toBeInTheDocument();
      expect(request).toHaveBeenCalledOnce();
      expect(runQuery).toHaveBeenCalledOnce();

      await act(async () => fireEvent.click(screen.getByText('Switch repo')));
      expect(screen.queryByText(message)).not.toBeInTheDocument();
    } finally {
      request.mockRestore();
    }
  });

  it('keeps completed query output through a heartbeat outage until the repository changes', async () => {
    vi.mocked(runQuery).mockResolvedValueOnce([{ answer: 42, id: 'Function:answer' }]);
    start();
    await screen.findByTestId('status-ready');
    const { run } = openQuery('RETURN 42');
    await act(async () => fireEvent.click(run));
    const highlights = screen.getByTestId('query-highlight-ids');
    const answer = screen.getByRole('cell', { name: '42' });
    expect(highlights).toHaveTextContent('Function:answer');

    fireEvent.click(screen.getByText('Disconnect'));
    expect(run).toBeDisabled();
    expect.soft(answer).toBeInTheDocument();
    expect.soft(highlights).toHaveTextContent('Function:answer');
    await act(async () => fireEvent.click(screen.getByText('Reconnect')));
    expect(run).toBeEnabled();
    expect.soft(answer).toBeInTheDocument();
    expect.soft(highlights).toHaveTextContent('Function:answer');
    expect(runQuery).toHaveBeenCalledOnce();

    await act(async () => fireEvent.click(screen.getByText('Switch repo')));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(highlights).toBeEmptyDOMElement();
  });

  it('expires the table and highlights on disconnect before a late query throttle', async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<never>();
    vi.mocked(runQuery)
      .mockResolvedValueOnce([{ answer: 42, id: 'Function:old' }])
      .mockReturnValueOnce(pending.promise);
    start();
    const { input, run } = openQuery('RETURN 42');
    await act(async () => {});
    await act(async () => fireEvent.click(run));
    const highlights = screen.getByTestId('query-highlight-ids');
    expect(screen.getByRole('cell', { name: '42' })).toBeInTheDocument();
    expect(highlights).toHaveTextContent('Function:old');
    fireEvent.change(input, { target: { value: 'RETURN 7' } });
    await act(async () => fireEvent.click(run));
    expect(runQuery).toHaveBeenLastCalledWith('RETURN 7', 'repo-a', expect.any(Function));
    fireEvent.click(screen.getByText('Disconnect'));
    expect.soft(screen.queryByRole('table')).not.toBeInTheDocument();
    expect.soft(highlights).toBeEmptyDOMElement();
    await act(async () => pending.reject(new BackendError('late', 429, 'rate_limited', 1_000)));
    await act(async () => fireEvent.click(screen.getByText('Reconnect')));
    expect(run).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(run).toBeEnabled();
    expect(input).toHaveValue('RETURN 7');
    expect(screen.queryByText('late')).not.toBeInTheDocument();
    expect.soft(screen.queryByRole('table')).not.toBeInTheDocument();
    expect.soft(highlights).toBeEmptyDOMElement();
    expect(runQuery).toHaveBeenCalledTimes(2);
  });

  it('accepts explicit Run after recovery before the first 429 body arrives', async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(probeBackendStatus).mockImplementation(actual.probeBackendStatus);
    vi.mocked(probeQueryService).mockImplementation(actual.probeQueryService);
    vi.mocked(runQuery).mockImplementation(actual.runQuery);
    const body = Promise.withResolvers<{ error: string }>();
    const limited = new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
    vi.spyOn(limited, 'json').mockReturnValue(body.promise);
    const posts: string[] = [];
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/api/health')) return Response.json({ status: 'ok' });
      posts.push(JSON.parse(String(init?.body)).cypher);
      return posts.length === 3 ? limited : Response.json({ result: [{ answer: 42 }] });
    });
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      start();
      const { input, run } = openQuery('RETURN 42');
      await advance(0);
      await act(async () => fireEvent.click(run));
      await advance(999);
      expect(posts).toEqual(['RETURN 1', 'RETURN 1', 'RETURN 42']);
      expect(run).toBeDisabled();
      await advance(1);
      expect(screen.getByTestId('status-ready')).toBeInTheDocument();
      expect(posts).toEqual(['RETURN 1', 'RETURN 1', 'RETURN 42', 'RETURN 1']);
      expect.soft(run).toBeEnabled();
      await act(async () => fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true }));
      expect.soft(posts.slice(4)).toEqual(['RETURN 1', 'RETURN 42']);
      await advance(4_000);
      await act(async () => body.resolve({ error: 'late throttle' }));
      expect(screen.queryByText('late throttle')).not.toBeInTheDocument();
      expect(runQuery).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('cell', { name: '42' })).toBeInTheDocument();
    } finally {
      request.mockRestore();
    }
  });

  it.each(['Disconnect', 'Switch repo'])(
    'hides a late query error after %s and only rechecks an active repository',
    async (action) => {
      vi.useFakeTimers();
      const result = Promise.withResolvers<never>();
      vi.mocked(runQuery).mockReturnValueOnce(result.promise);
      start();
      const { run } = openQuery('RETURN 42');
      await act(async () => {});
      await act(async () => fireEvent.click(run));
      fireEvent.click(screen.getByRole('button', { name: action }));
      await act(async () =>
        result.reject(new BackendError('Too many requests', 429, 'rate_limited', 45_000)),
      );
      expect(screen.queryByText('Too many requests')).not.toBeInTheDocument();
      expect(run).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(44_999);
      });
      expect(probeQueryService).toHaveBeenCalledTimes(action === 'Disconnect' ? 2 : 3);
      expect(run).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      if (action === 'Disconnect') {
        expect(run).toBeDisabled();
      } else {
        expect(run).toBeEnabled();
        expect(probeQueryService).toHaveBeenLastCalledWith('repo-b');
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(screen.queryByText('Too many requests')).not.toBeInTheDocument();
      expect(probeQueryService).toHaveBeenCalledTimes(action === 'Disconnect' ? 2 : 4);
      expect(runQuery).toHaveBeenCalledTimes(1);
      expect(runQuery).toHaveBeenCalledWith('RETURN 42', 'repo-a', expect.any(Function));
    },
  );
});
