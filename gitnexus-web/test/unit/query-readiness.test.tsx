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
  fireEvent.click(screen.getByRole('button', { name: 'Query', exact: true }));
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: query } });
  return { input, run: screen.getByRole('button', { name: /^Run/ }) };
};

beforeEach(async () => {
  vi.mocked(probeBackendStatus).mockReset().mockResolvedValue('ok');
  vi.mocked(probeQueryService).mockReset().mockResolvedValue(true);
  vi.mocked(runQuery).mockReset().mockResolvedValue([]);
  await i18nReady;
  await i18n.changeLanguage('en');
});

describe('query readiness', () => {
  it.each(['during', 'after'])(
    'keeps a query resolving %s verification of a sibling',
    async (when) => {
      const pending = Promise.withResolvers<{ id: string }[]>();
      vi.mocked(runQuery).mockReturnValueOnce(pending.promise);
      const view = (checking: boolean) => (
        <AppStateProvider>
          <GraphVerificationContext.Provider value={checking}>
            <Harness />
          </GraphVerificationContext.Provider>
        </AppStateProvider>
      );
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
    expect(runQuery).toHaveBeenCalledWith('RETURN 1', 'repo-a');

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
      expect(runQuery).toHaveBeenLastCalledWith('RETURN 2', 'repo-b');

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
    expect(runQuery).toHaveBeenCalledWith('RETURN 1', 'repo-a');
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
    vi.mocked(probeQueryService).mockResolvedValue(false);
    start();
    const { run } = openQuery();
    expect(await screen.findByTestId('status-query-unavailable')).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledWith('repo-a');
    expect(run).toBeDisabled();

    vi.mocked(probeQueryService).mockResolvedValue(true);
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
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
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
    vi.mocked(probeQueryService).mockResolvedValue(false);
    for (let attempt = 0; attempt < QUERY_READINESS_RETRY_DELAYS_MS.length; attempt += 1) {
      vi.mocked(probeQueryService).mockResolvedValueOnce(false);
    }
    vi.mocked(probeQueryService).mockResolvedValueOnce(true);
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

  it('stops after the bounded retry window', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService).mockResolvedValue(false);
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
  });

  it('cancels the automatic re-check on disconnect', async () => {
    vi.useFakeTimers();
    vi.mocked(probeQueryService).mockResolvedValueOnce(false).mockResolvedValue(true);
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
    vi.mocked(probeQueryService).mockResolvedValueOnce(false).mockResolvedValue(true);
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
    vi.mocked(probeQueryService).mockResolvedValue(false);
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
});
