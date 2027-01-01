import { useRef } from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { getBreaker } from 'gitnexus-shared';
import App from '../../src/App';
import * as onboarding from '../../src/components/DropZone';
import * as header from '../../src/components/Header';
import type { AnalysisReceipt } from '../../src/components/RepoAnalyzer';
import { QueryFAB } from '../../src/components/QueryFAB';
import { buildCodebaseContext, type CodebaseContext } from '../../src/core/llm/context-builder';
import { AppStateProvider, useAppState } from '../../src/hooks/useAppState';
import i18n, { i18nReady } from '../../src/i18n';
import {
  BackendError,
  connectToServer,
  connectHeartbeat,
  fetchRepos,
  setBackendUrl,
  getBackendUrl,
  probeQueryService,
  runQuery,
  startEmbeddings,
  type ConnectResult,
} from '../../src/services/backend-client';

// Keep App's manual-connect callback, the state provider and the actual query UI.
vi.mock('../../src/components/DropZone', () => ({
  DropZone: ({
    onServerConnect,
  }: {
    onServerConnect: (result: ConnectResult, url: string) => Promise<void>;
  }) => (
    <button
      onClick={() =>
        void onServerConnect(
          {
            nodes: [],
            relationships: [],
            graphSkipped: false,
            repoInfo: { name: 'app', path: '/work/app', indexedAt: '' },
          },
          getBackendUrl(),
        )
      }
    >
      Connect
    </button>
  ),
}));
vi.mock('../../src/components/GraphCanvas', () => ({
  GraphCanvas: () => {
    const { graphMode, loadGraphAnyway } = useAppState();
    return (
      <>
        {graphMode === 'chatOnly' && (
          <button onClick={() => void loadGraphAnyway()}>Load graph anyway</button>
        )}
        <QueryFAB />
      </>
    );
  },
}));
vi.mock('../../src/components/Header', () => ({
  Header: ({
    onAnalyzeComplete,
    onSwitchRepo,
  }: {
    onAnalyzeComplete: (repo: string, receipt: AnalysisReceipt) => void;
    onSwitchRepo: (repo: string) => void;
  }) => {
    const order = useRef(0);
    const complete = (repo: string) =>
      onAnalyzeComplete(repo, { order: ++order.current, publication: {} });
    return (
      <>
        <button onClick={() => complete('indexed')}>Finish analysis</button>
        <button onClick={() => complete('/work/app')}>Finish current analysis</button>
        <button onClick={() => complete('candidate')}>Finish candidate</button>
        <button onClick={() => onSwitchRepo('/work/chosen')}>Choose repo</button>
      </>
    );
  },
}));
vi.mock('../../src/components/FileTreePanel', () => ({ FileTreePanel: () => null }));
vi.mock('../../src/components/RightPanel', () => ({ RightPanel: () => null }));
vi.mock('../../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));
vi.mock('../../src/core/llm/agent', () => ({ createGraphRAGAgent: () => ({}) }));
vi.mock('../../src/core/llm/context-builder', () => ({ buildCodebaseContext: vi.fn() }));
vi.mock('../../src/core/llm/settings-service', async (original) => ({
  ...(await original<typeof import('../../src/core/llm/settings-service')>()),
  getActiveProviderConfig: () => ({ provider: 'ollama', model: 'test' }),
}));
vi.mock('../../src/services/backend-client', async (original) => ({
  ...(await original<typeof import('../../src/services/backend-client')>()),
  fetchServerInfo: async () => ({ version: 'test' }),
  fetchRepos: vi.fn(async () => []),
  connectToServer: vi.fn(),
  connectHeartbeat: vi.fn(() => () => {}),
  probeBackendStatus: async () => 'ok',
  probeQueryService: vi.fn(async () => ({ status: 'ready' })),
  startEmbeddings: vi.fn(() => new Promise(() => {})),
  runQuery: vi.fn(),
}));

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(connectToServer).mockReset();
  vi.mocked(fetchRepos).mockReset();
  act(() => setBackendUrl('http://localhost:4747'));
});

it('shows an in-flight query result when manual connection finishes initializing the agent', async () => {
  await i18nReady;
  await i18n.changeLanguage('en');
  const context = Promise.withResolvers<Partial<CodebaseContext>>();
  const response = Promise.withResolvers<{ answer: number }[]>();
  vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(context.promise);
  vi.mocked(runQuery).mockReturnValueOnce(response.promise);
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  await screen.findByTestId('status-ready');
  await waitFor(() => expect(buildCodebaseContext).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Query' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'RETURN 42 AS answer' } });
  fireEvent.click(screen.getByRole('button', { name: /^Run/ }));
  await waitFor(() =>
    expect(runQuery).toHaveBeenCalledWith('RETURN 42 AS answer', '/work/app', expect.any(Function)),
  );

  await act(async () => context.resolve({}));
  expect(new URL(location.href).searchParams.get('server')).toBe(getBackendUrl());
  await act(async () => response.resolve([{ answer: 42 }]));
  expect(screen.getByRole('cell', { name: '42' })).toBeInTheDocument();
  expect(runQuery).toHaveBeenCalledOnce();
  expect(probeQueryService).toHaveBeenCalledTimes(2);
});

it('retires completed results on graph replacement before an old readiness probe settles', async () => {
  await i18nReady;
  await i18n.changeLanguage('en');
  const pending = Promise.withResolvers<{ status: 'ready' }>();
  vi.mocked(runQuery)
    .mockResolvedValueOnce([{ answer: 42 }])
    .mockResolvedValueOnce([{ answer: 7 }]);
  vi.mocked(connectToServer).mockResolvedValueOnce({
    nodes: [],
    relationships: [],
    graphSkipped: false,
    repoInfo: { name: 'indexed', path: '/work/indexed', indexedAt: '' },
  });
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  await screen.findByTestId('status-ready');
  fireEvent.click(screen.getByRole('button', { name: 'Query' }));
  const run = () => fireEvent.click(screen.getByRole('button', { name: /^Run/ }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'RETURN 42 AS answer' } });
  run();
  await screen.findByRole('cell', { name: '42' });

  vi.mocked(probeQueryService).mockReturnValueOnce(pending.promise);
  run();
  await waitFor(() => expect(probeQueryService).toHaveBeenCalledTimes(3));
  fireEvent.click(screen.getByText('Finish analysis'));
  await waitFor(() => expect(probeQueryService).toHaveBeenLastCalledWith('/work/indexed'));
  await screen.findByTestId('status-ready');
  expect.soft(screen.queryByRole('cell', { name: '42' })).not.toBeInTheDocument();
  expect(runQuery).toHaveBeenCalledOnce();

  // A new graph mounts its own query panel. The previous one stays retired.
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Query' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'RETURN 7 AS answer' } });
  run();
  await screen.findByRole('cell', { name: '7' });
  await act(async () => pending.resolve({ status: 'ready' }));
  expect(screen.queryByRole('cell', { name: '42' })).not.toBeInTheDocument();
  expect(screen.getByRole('cell', { name: '7' })).toBeInTheDocument();
  expect(runQuery).toHaveBeenCalledTimes(2);
  expect(runQuery).toHaveBeenLastCalledWith(
    'RETURN 7 AS answer',
    '/work/indexed',
    expect.any(Function),
  );
});

it.each(['app', 'indexed'])(
  'keeps the winning server bookmark when %s replaces a pending manual agent',
  async (name) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    const server = 'https://remote.test/prefix';
    const landing = vi.spyOn(onboarding, 'DropZone');
    const context = Promise.withResolvers<Partial<CodebaseContext>>();
    vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(context.promise);
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ name: 'app', path: '/work/app' }))
        .mockResolvedValueOnce(
          Response.json({ name, path: '/work/' + name, stats: { nodes: 100_000 } }),
        ),
    );
    window.history.replaceState(null, '', '/?skipGraph=1&lang=en#graph');
    localStorage.setItem('gitnexus.autoStartEmbeddings', 'true');
    try {
      render(<App />);
      const first = await connectToServer(server, undefined, undefined, 'app', { skipGraph: true });
      const publish = landing.mock.calls[0][0].onServerConnect;
      if (!publish) throw new Error('Missing manual connect callback');
      let pending: void | Promise<void> = undefined;
      await act(async () => {
        pending = publish(first, server + '/api/');
        await vi.dynamicImportSettled();
      });
      expect(buildCodebaseContext).toHaveBeenCalledOnce();
      expect(startEmbeddings).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(
          screen.getByText(name === 'app' ? 'Finish current analysis' : 'Finish analysis'),
        );
        await vi.dynamicImportSettled();
      });
      expect(vi.mocked(connectToServer).mock.calls.at(-1)?.[3]).toBe(
        name === 'app' ? '/work/app' : 'indexed',
      );
      expect(first.superseded).toBe(true);
      await act(async () => {
        context.resolve({});
        await pending;
      });
      const url = new URL(location.href);
      expect.soft(url.searchParams.get('server')).toBe(server);
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        project: name,
        repo: '/work/' + name,
        lang: 'en',
      });
      // A new publication must make its own graph-size decision on reload.
      expect(url.searchParams.has('skipGraph')).toBe(false);
      expect(url.hash).toBe('#graph');
      expect(vi.mocked(startEmbeddings).mock.calls).toEqual([['/work/' + name]]);
    } finally {
      localStorage.removeItem('gitnexus.autoStartEmbeddings');
    }
  },
);

it('retires a superseded metadata request without resetting the winning switch', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
    '../../src/services/backend-client',
  );
  vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const metadata = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  const request = vi
    .fn<typeof fetch>()
    .mockImplementationOnce((_url, init) => {
      if (!init?.signal) throw new Error('Expected a cancellable metadata request');
      started.resolve(init.signal);
      return metadata.promise;
    })
    .mockResolvedValueOnce(Response.json({ name: 'winner', path: '/work/winner' }))
    .mockResolvedValueOnce(Response.json({ nodes: [], relationships: [] }));
  vi.stubGlobal('fetch', request);
  const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
  act(() => result.current.setServerBaseUrl('http://metadata-switch.test'));
  let first: Promise<void>;
  act(() => {
    first = result.current.switchRepo('/work/old');
  });
  const signal = await started.promise;
  await act(async () => result.current.switchRepo('/work/winner'));
  expect(signal.aborted).toBe(true);
  await act(async () => {
    metadata.reject(signal.reason);
    await first;
  });
  expect(result.current.currentRepo).toBe('/work/winner');
  expect(result.current.viewMode).toBe('exploring');
  expect(result.current.progress).toBeNull();
  expect(report).not.toHaveBeenCalledWith('Repo switch failed:', expect.anything());
});

it.each(['other server', 'same server', 'failed selection', 'installed', 'installed then 429'])(
  'only publishes the winning auto-connect graph (%s)',
  async (selection) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    const landing = vi.spyOn(onboarding, 'DropZone');
    const first = 'http://first-' + selection.replaceAll(' ', '-') + '.test';
    const second = selection === 'same server' ? first : 'http://second.test';
    const graph = Promise.withResolvers<Response>();
    const downloading = Promise.withResolvers<void>();
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ name: 'first', path: '/first' }))
        .mockImplementationOnce(() => {
          downloading.resolve();
          return graph.promise;
        })
        .mockResolvedValueOnce(
          selection === 'failed selection'
            ? new Response(null, { status: 404 })
            : Response.json({ name: 'second', path: '/second' }),
        ),
    );
    window.history.replaceState(null, '', '/?server=' + first);
    render(<App />);
    await act(async () => downloading.promise);
    const newer = connectToServer(second, undefined, undefined, 'second', { skipGraph: true });
    if (selection === 'failed selection')
      await expect(newer).rejects.toMatchObject({ status: 404 });
    else {
      const result = await newer;
      expect(result.graphSkipped).toBe(true);
      if (selection.startsWith('installed')) {
        const publish = landing.mock.calls[0]?.[0].onServerConnect;
        if (!publish) throw new Error('Missing manual connect callback');
        await act(async () => publish(result, second));
        expect(screen.getByTestId('status-ready')).toBeInTheDocument();
      }
    }
    await act(async () => {
      graph.resolve(
        selection === 'installed then 429'
          ? new Response(null, { status: 429, headers: { 'Retry-After': '45' } })
          : Response.json({ nodes: [], relationships: [] }),
      );
      await vi.dynamicImportSettled();
    });

    const repo = new URL(location.href).searchParams.get('repo');
    if (selection === 'failed selection') {
      expect(getBackendUrl()).toBe(first);
      expect(repo).toBe('/first');
      expect(probeQueryService).toHaveBeenCalledWith('/first');
    } else if (selection.startsWith('installed')) {
      expect(getBackendUrl()).toBe(second);
      expect(repo).toBe('/second');
      expect(vi.mocked(probeQueryService).mock.calls).toEqual([['/second']]);
      expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    } else {
      expect(getBackendUrl()).toBe(second);
      expect(probeQueryService).not.toHaveBeenCalled();
      expect(buildCodebaseContext).not.toHaveBeenCalled();
      expect(repo).toBeNull();
      expect(screen.getByText('Connect')).toBeInTheDocument();
    }
  },
);

it.each(['indexed', 'app'])(
  'drops Run when analysis installs %s between readiness and dispatch',
  async (name) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    const ready = Promise.withResolvers<{ status: 'ready' }>();
    const connected = Promise.withResolvers<ConnectResult>();
    const install = Promise.withResolvers<ConnectResult>();
    const path = '/work/' + name;
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ name, path }))
        .mockResolvedValueOnce(Response.json({ nodes: [], relationships: [] })),
    );
    vi.mocked(connectToServer).mockImplementationOnce((...args) => {
      void actual.connectToServer(...args).then(connected.resolve, connected.reject);
      return install.promise;
    });
    render(<App />);
    fireEvent.click(screen.getByText('Connect'));
    await screen.findByTestId('status-ready');
    fireEvent.click(screen.getByRole('button', { name: 'Query' }));
    const run = screen.getByRole('button', { name: /^Run/ });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'RETURN 42' } });
    vi.mocked(probeQueryService).mockReturnValueOnce(ready.promise);
    vi.mocked(runQuery).mockResolvedValueOnce([]);
    fireEvent.click(run);
    await waitFor(() => expect(probeQueryService).toHaveBeenCalledTimes(2));
    fireEvent.click(
      screen.getByText(name === 'app' ? 'Finish current analysis' : 'Finish analysis'),
    );
    const result = await connected.promise;
    expect(vi.mocked(connectToServer).mock.calls[0][3]).toBe(name === 'app' ? path : 'indexed');
    await act(async () => {
      // The probe completes first, then the replacement installs before Run resumes.
      ready.resolve({ status: 'ready' });
      install.resolve(result);
    });
    expect(new URL(location.href).searchParams.get('repo')).toBe(path);
    expect(vi.mocked(probeQueryService).mock.calls).toEqual([['/work/app'], ['/work/app'], [path]]);
    expect(vi.mocked(runQuery).mock.calls).toEqual([]);
    expect(run).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Query' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'RETURN 42' } });
    const newRun = screen.getByRole('button', { name: /^Run/ });
    expect(newRun).toBeEnabled();
    await act(async () => fireEvent.click(newRun));
    expect(vi.mocked(runQuery).mock.calls).toEqual([['RETURN 42', path, expect.any(Function)]]);
    expect(probeQueryService).toHaveBeenCalledTimes(4);
  },
);

it.each(['pending list', 'pending agent', 'new list', 'new server', 'without AbortSignal.any'])(
  'preserves ownership of the initial list across a full graph upgrade (%s)',
  async (scenario) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    const view = vi.spyOn(header, 'Header');
    const repo = { name: 'app', path: '/work/app', indexedAt: '' };
    const other = { name: 'other', path: '/work/other', indexedAt: '' };
    const list = Promise.withResolvers<(typeof repo)[]>();
    const agent = Promise.withResolvers<Partial<CodebaseContext>>();
    if (scenario === 'without AbortSignal.any') {
      vi.stubGlobal('AbortSignal', { timeout: AbortSignal.timeout.bind(AbortSignal) });
    }
    if (scenario === 'pending agent')
      vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(agent.promise);
    vi.mocked(fetchRepos).mockReturnValueOnce(list.promise);
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(repo))
        .mockResolvedValueOnce(Response.json(repo))
        .mockResolvedValueOnce(Response.json({ nodes: [], relationships: [] })),
    );
    window.history.replaceState(null, '', '/?server=http://upgrade.test&skipGraph=1');
    render(<App />);
    await waitFor(() => expect(buildCodebaseContext).toHaveBeenCalledOnce());
    // The picker now loads as soon as the graph is installed, independent of agent setup.
    expect(fetchRepos).toHaveBeenCalledOnce();
    await act(async () => {
      fireEvent.click(screen.getByText('Load graph anyway'));
      await vi.dynamicImportSettled();
    });
    expect(screen.queryByText('Load graph anyway')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    expect(connectToServer).toHaveBeenCalledTimes(2);
    await expect(vi.mocked(connectToServer).mock.results[0].value).resolves.toMatchObject({
      graphSkipped: true,
      superseded: true,
    });
    await act(async () => {
      if (scenario === 'new list') {
        const onReposChanged = view.mock.lastCall?.[0].onReposChanged;
        if (!onReposChanged) throw new Error('Missing repository list callback');
        vi.mocked(fetchRepos).mockResolvedValueOnce([other]);
        await onReposChanged('/work/deleted');
      }
      if (scenario === 'new server') setBackendUrl('http://elsewhere.test');
      agent.resolve({});
      list.resolve([repo, other]);
    });
    expect(fetchRepos).toHaveBeenCalledTimes(scenario === 'new list' ? 2 : 1);
    expect(vi.mocked(fetchRepos).mock.calls[0][0]?.aborted).toBe(
      scenario === 'new server' || scenario === 'new list',
    );
    const repos = view.mock.lastCall?.[0].availableRepos;
    if (!repos) throw new Error('Missing Header repository list');
    if (scenario === 'new server') expect(repos).toEqual([]);
    else if (scenario === 'new list') expect(repos).toEqual([other]);
    else expect(repos).toEqual([repo, other]);
  },
);

it.each(['installed', 'throttled'])(
  'ignores a late auto-connect list after analysis publishes a newer list (%s)',
  async (outcome) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    const view = vi.spyOn(header, 'Header');
    const first = { name: 'app', path: '/work/app', indexedAt: '' };
    const next = { name: 'indexed', path: '/work/indexed', indexedAt: '' };
    const pending = Promise.withResolvers<(typeof first)[]>();
    vi.mocked(fetchRepos).mockReturnValueOnce(pending.promise).mockResolvedValueOnce([first, next]);
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(first))
        .mockResolvedValueOnce(Response.json(next))
        .mockResolvedValueOnce(
          outcome === 'installed'
            ? Response.json({ nodes: [], relationships: [] })
            : new Response(null, { status: 429, headers: { 'Retry-After': '45' } }),
        ),
    );
    window.history.replaceState(null, '', '/?server=http://list-' + outcome + '.test&skipGraph=1');
    render(<App />);
    await waitFor(() => expect(fetchRepos).toHaveBeenCalledOnce());
    await act(async () => fireEvent.click(screen.getByText('Finish analysis')));
    const repos = () => view.mock.calls.at(-1)?.[0].availableRepos;
    expect(repos()).toEqual([first, next]);
    expect(vi.mocked(fetchRepos).mock.calls[0][0]?.aborted).toBe(true);
    await act(async () => pending.resolve([first]));
    expect(new URL(location.href).searchParams.get('repo')).toBe(
      outcome === 'installed' ? next.path : first.path,
    );
    expect(repos()).toEqual([first, next]);
    expect(runQuery).not.toHaveBeenCalled();
  },
);

it.each(['recover', 'switch', 'disconnect', 'backend'])(
  'honors the current selection after a two-second post-analysis graph throttle (%s)',
  async (action) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    setBackendUrl('http://' + action + '.test');
    let downloads = 0;
    const request = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/repo') {
        const chosen = url.searchParams.get('repo') === '/work/chosen';
        const name = chosen ? 'chosen' : 'indexed';
        return Response.json({
          name,
          path: '/work/' + name,
          stats: { nodes: chosen ? 100_000 : 1 },
        });
      }
      if (url.pathname !== '/api/graph') throw new Error('Unexpected request: ' + url);
      if (++downloads === 1)
        return new Response(null, { status: 429, headers: { 'Retry-After': '2' } });
      return Response.json({ nodes: [], relationships: [] });
    });
    vi.stubGlobal('fetch', request);
    render(<App />);
    fireEvent.click(screen.getByText('Connect'));
    const finish = await screen.findByText('Finish analysis');
    vi.useFakeTimers();
    fireEvent.click(finish);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999);
    });
    expect(downloads).toBe(1);
    await act(async () => {
      if (action === 'switch') fireEvent.click(screen.getByText('Choose repo'));
      if (action === 'disconnect') heartbeatCallbacks().disconnect();
      if (action === 'backend') setBackendUrl('http://127.0.0.1:24792');
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await vi.dynamicImportSettled();
    });
    const expected = action === 'recover' ? 'indexed' : action === 'switch' ? 'chosen' : 'app';
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/' + expected);
    expect(downloads).toBe(action === 'recover' ? 2 : 1);
    if (action === 'backend') expect(getBackendUrl()).toBe('http://127.0.0.1:24792');
  },
);

it('returns to onboarding if auto-connect fails while publishing a chat-only repo', async () => {
  await i18nReady;
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.history.replaceState(null, '', '/?server=http://localhost:4747&skipGraph=1');
  vi.mocked(connectToServer).mockResolvedValueOnce({
    nodes: [],
    relationships: [],
    graphSkipped: true,
    repoInfo: { name: '', path: '', repoPath: 42 as unknown as string, indexedAt: '' },
  });
  await act(async () => {
    render(<App />);
  });
  expect(screen.getByText(/Failed to connect to server/)).toBeInTheDocument();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(screen.getByText('Connect')).toBeInTheDocument();
  expect(probeQueryService).not.toHaveBeenCalled();
});

function heartbeatCallbacks() {
  const call = vi.mocked(connectHeartbeat).mock.lastCall;
  if (!call) throw new Error('Missing heartbeat callbacks');
  const [reconnect, disconnect] = call;
  return { reconnect, disconnect };
}

async function connectForAnalysis() {
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  const finish = await screen.findByText('Finish analysis');
  await waitFor(() => expect(connectHeartbeat).toHaveBeenCalled());
  const { reconnect, disconnect } = heartbeatCallbacks();
  vi.useFakeTimers();
  return { finish, reconnect, disconnect };
}

it.each(['ready', 'unavailable'] as const)(
  'releases Run when an agent throttle supersedes a still pending probe (late %s)',
  async (status) => {
    const agent = Promise.withResolvers<never>();
    vi.mocked(runQuery)
      .mockReset()
      .mockReturnValueOnce(agent.promise)
      .mockResolvedValueOnce([{ answer: 7 }]);
    vi.mocked(buildCodebaseContext, { partial: true }).mockImplementationOnce(async (query) => {
      await query('RETURN 3');
      return {};
    });
    await connectForAnalysis();
    await act(async () => vi.dynamicImportSettled());
    expect(runQuery).toHaveBeenCalledWith('RETURN 3', '/work/app', expect.any(Function));
    const old = Promise.withResolvers<Awaited<ReturnType<typeof probeQueryService>>>();
    vi.mocked(probeQueryService).mockReturnValueOnce(old.promise);
    fireEvent.click(screen.getByRole('button', { name: /^Query$/ }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'RETURN 42' } });
    const run = screen.getByRole('button', { name: /^Run/ });
    await act(async () => fireEvent.click(run));
    expect(probeQueryService).toHaveBeenCalledTimes(2);

    await act(async () => {
      agent.reject(new BackendError('limited', 429, 'rate_limited', 1_000));
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(run).toBeDisabled();
    expect(probeQueryService).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByTestId('status-ready')).toBeInTheDocument();
    expect(runQuery).toHaveBeenCalledOnce();
    expect.soft(run).toBeEnabled();
    fireEvent.change(input, { target: { value: 'RETURN 7' } });
    await act(async () => fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true }));
    expect
      .soft(vi.mocked(runQuery).mock.calls.map(([text]) => text))
      .toEqual(['RETURN 3', 'RETURN 7']);
    await act(async () => old.resolve({ status }));
    expect(screen.getByRole('cell', { name: '7' })).toBeInTheDocument();
    expect(probeQueryService).toHaveBeenCalledTimes(4);
    expect(runQuery).toHaveBeenCalledTimes(2);
  },
);

it.each(['retained', 'reselected', 'offline', 'uninterrupted'])(
  'starts embeddings only for the installed analysis after agent setup (%s)',
  async (action) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    const { finish, disconnect, reconnect } = await connectForAnalysis();
    await act(async () => vi.dynamicImportSettled());
    const context = Promise.withResolvers<Partial<CodebaseContext>>();
    vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(context.promise);
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ name: 'indexed', path: '/work/indexed' }))
        .mockResolvedValueOnce(Response.json({ nodes: [], relationships: [] })),
    );
    localStorage.setItem('gitnexus.autoStartEmbeddings', 'true');
    try {
      await act(async () => {
        fireEvent.click(finish);
        await vi.dynamicImportSettled();
      });
      expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
      expect(buildCodebaseContext).toHaveBeenLastCalledWith(expect.any(Function), 'indexed');
      expect(startEmbeddings).not.toHaveBeenCalled();
      if (action !== 'uninterrupted') {
        act(() => disconnect());
        if (action !== 'offline') await act(async () => reconnect());
      }
      if (action === 'reselected') act(() => setBackendUrl(getBackendUrl()));
      await act(async () => context.resolve({}));
      if (action === 'offline') {
        expect(startEmbeddings).not.toHaveBeenCalled();
        await act(async () => reconnect());
        act(() => disconnect());
        await act(async () => reconnect());
      }
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(vi.mocked(startEmbeddings).mock.calls).toEqual(
        action === 'reselected' ? [] : [['/work/indexed']],
      );
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem('gitnexus.autoStartEmbeddings');
    }
  },
);

it.each(['dismiss', 'offline', 'retry'])(
  'keeps embeddings with the installed analysis when a subsequent graph is throttled (%s)',
  async (action) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    setBackendUrl('http://successive-' + action + '.test');
    const { finish, disconnect, reconnect } = await connectForAnalysis();
    await act(async () => vi.dynamicImportSettled());
    const context = Promise.withResolvers<Partial<CodebaseContext>>();
    vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(context.promise);
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    const graph = () => Response.json({ nodes: [], relationships: [] });
    const candidate = () => Response.json({ name: 'candidate', path: '/work/candidate' });
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ name: 'indexed', path: '/work/indexed' }))
      .mockResolvedValueOnce(graph())
      .mockResolvedValueOnce(candidate())
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '45' } }))
      .mockResolvedValueOnce(candidate())
      .mockResolvedValueOnce(graph());
    vi.stubGlobal('fetch', request);
    localStorage.setItem('gitnexus.autoStartEmbeddings', 'true');
    try {
      await act(async () => {
        fireEvent.click(finish);
        await vi.dynamicImportSettled();
      });
      expect(buildCodebaseContext).toHaveBeenLastCalledWith(expect.any(Function), 'indexed');
      await act(async () => fireEvent.click(screen.getByText('Finish candidate')));
      expect(screen.getByRole('alert')).toHaveTextContent('candidate');
      expect(startEmbeddings).not.toHaveBeenCalled();
      if (action === 'retry') {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(45_000);
        });
        expect(request).toHaveBeenCalledTimes(4);
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
          await vi.dynamicImportSettled();
        });
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      }
      if (action === 'offline') act(() => disconnect());
      await act(async () => context.resolve({}));
      if (action === 'offline') {
        expect(startEmbeddings).not.toHaveBeenCalled();
        await act(async () => reconnect());
      }
      const installed = action === 'retry' ? '/work/candidate' : '/work/indexed';
      expect(new URL(location.href).searchParams.get('repo')).toBe(installed);
      expect(vi.mocked(startEmbeddings).mock.calls).toEqual([[installed]]);
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem('gitnexus.autoStartEmbeddings');
    }
  },
);

it.each(['/api/repos', '/api/repo'])(
  'preserves the deadline of an interrupted repository GET on explicit retry (%s)',
  async (route) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    const { finish, disconnect, reconnect } = await connectForAnalysis();
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    const attempts: number[] = [];
    const start = Date.now();
    vi.stubGlobal('fetch', async (input: string) => {
      const path = new URL(input).pathname;
      if (path === route) {
        attempts.push(Date.now() - start);
        if (attempts.length === 1) {
          return new Response(null, { status: 429, headers: { 'Retry-After': '2' } });
        }
      }
      if (path === '/api/repos') return Response.json([]);
      return Response.json({ name: 'indexed', path: '/work/indexed', stats: { nodes: 100_000 } });
    });
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    vi.mocked(fetchRepos).mockImplementation(actual.fetchRepos);
    try {
      await act(async () => fireEvent.click(finish));
      await advance(250);
      act(() => disconnect());
      await advance(1_000);
      await act(async () => reconnect());
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect.soft(retry).toBeDisabled();
      await act(async () => fireEvent.click(retry));
      await advance(749);
      expect(attempts).toEqual([0]);
      expect(retry).toBeDisabled();
      await advance(1);
      expect(retry).toBeEnabled();
      expect(attempts).toEqual([0]);
      await act(async () => fireEvent.click(retry));
      expect(attempts).toEqual([0, 2_000]);
      expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      vi.mocked(fetchRepos).mockResolvedValue([]);
    }
  },
);

it.each(['dismissed', 'active'])(
  'keeps the post-analysis repository-list retry tied to its connection (%s)',
  async (action) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    setBackendUrl('http://' + action + '.test');
    const { finish, disconnect, reconnect } = await connectForAnalysis();
    vi.mocked(fetchRepos).mockImplementationOnce(actual.fetchRepos);
    vi.mocked(connectToServer).mockResolvedValueOnce({
      nodes: [],
      relationships: [],
      graphSkipped: true,
      repoInfo: { name: 'indexed', path: '/work/indexed', indexedAt: '' },
    });
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(
        action === 'active' ? Response.json([]) : new Response(null, { status: 503 }),
      );
    vi.stubGlobal('fetch', request);
    vi.stubGlobal('AbortSignal', { timeout: AbortSignal.timeout.bind(AbortSignal) });
    await act(async () => fireEvent.click(finish));
    expect(request.mock.calls[0][0]).toBe(getBackendUrl() + '/api/repos');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999);
    });
    expect(request).toHaveBeenCalledOnce();
    if (action === 'dismissed') {
      act(() => disconnect());
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      await act(async () => reconnect());
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect.soft(request).toHaveBeenCalledTimes(action === 'active' ? 2 : 1);
    expect(getBreaker('web-backend:' + getBackendUrl()).getConsecutiveFailures()).toBe(0);
    expect(connectToServer).toHaveBeenCalledTimes(action === 'active' ? 1 : 0);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  },
);

it('retires an interrupted Retry on an explicit server selection', async () => {
  const pending = Promise.withResolvers<ConnectResult>();
  vi.mocked(connectToServer).mockReturnValueOnce(pending.promise);
  const { finish, disconnect, reconnect } = await connectForAnalysis();
  await act(async () => fireEvent.click(finish));
  act(() => disconnect());
  expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
  act(() => setBackendUrl(getBackendUrl()));
  await act(async () => {
    reconnect();
    pending.reject(new BackendError('late', 429, 'rate_limited', 45_000));
  });
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(connectToServer).toHaveBeenCalledOnce();
});

it('retains an analysis completed offline for explicit retry after reconnecting', async () => {
  vi.mocked(connectToServer).mockResolvedValueOnce({
    nodes: [],
    relationships: [],
    graphSkipped: true,
    repoInfo: { name: 'indexed', path: '/work/indexed', indexedAt: '' },
  });
  const { finish, disconnect, reconnect } = await connectForAnalysis();
  act(() => disconnect());
  await act(async () => fireEvent.click(finish));
  expect(screen.getByRole('alert')).toHaveTextContent('indexed');
  const retry = screen.getByRole('button', { name: 'Retry' });
  expect(retry).toBeDisabled();
  await act(async () => reconnect());
  expect(retry).toBeEnabled();
  expect(connectToServer).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(retry));
  expect(connectToServer).toHaveBeenCalledOnce();
  expect(vi.mocked(connectToServer).mock.calls[0][3]).toBe('indexed');
  expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
  expect(runQuery).not.toHaveBeenCalled();
});

it.each([
  { seconds: 20, replacement: false },
  { seconds: 45, replacement: false },
  { seconds: 20, replacement: true },
])(
  'keeps an interrupted $seconds s graph cooldown on its backend (replacement=$replacement)',
  async ({ seconds, replacement }) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    setBackendUrl('http://interrupted-' + seconds + '-' + replacement + '.test');
    const requests: string[] = [];
    const selectors: (string | null)[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const { pathname, searchParams } = new URL(input);
      const repo = searchParams.get('repo');
      selectors.push(repo);
      requests.push(pathname);
      if (pathname === '/api/repo')
        return Response.json({ name: repo, path: '/work/' + repo, stats: { nodes: 1 } });
      if (requests.length === 2)
        return new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } });
      return Response.json({ nodes: [], relationships: [] });
    });
    const { finish, disconnect, reconnect } = await connectForAnalysis();
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await act(async () => fireEvent.click(finish));
    await advance(1_000);
    expect(requests).toEqual(['/api/repo', '/api/graph']);
    act(() => disconnect());
    if (replacement) await act(async () => fireEvent.click(screen.getByText('Finish candidate')));
    await advance(1_000);
    await act(async () => reconnect());
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(screen.getByRole('alert')).toHaveTextContent(replacement ? 'candidate' : 'indexed');
    expect(retry).toBeDisabled();
    expect(screen.queryByText('Try again')).toBeNull();
    expect(screen.getByRole('timer')).toHaveTextContent(seconds - 2 + 's');
    if (seconds === 45) act(() => setBackendUrl(getBackendUrl()));
    await advance(seconds * 1000 - 2_001);
    expect(requests).toHaveLength(2);
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/app');
    if (seconds === 20) expect(retry).toBeDisabled();
    await advance(1);
    expect(requests).toHaveLength(2);
    if (seconds === 45) {
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    } else {
      expect(retry).toBeEnabled();
      expect(screen.getByText('Try again')).toHaveRole('status');
      await act(async () => fireEvent.click(retry));
      expect(requests).toEqual(['/api/repo', '/api/graph', '/api/repo', '/api/graph']);
      const target = replacement ? 'candidate' : 'indexed';
      expect(selectors).toEqual(['indexed', 'indexed', target, target]);
      expect(new URL(location.href).searchParams.get('repo')).toBe('/work/' + target);
    }
    expect(runQuery).not.toHaveBeenCalled();
  },
);

it.each(['heartbeat', 'reselect', 'ordinary retry'])(
  'keeps post-analysis registration retries with the current selection (%s)',
  async (action) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    const request = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_, init) => {
        if (action !== 'reselect') return new Response(null, { status: 404 });
        const signal = init?.signal;
        if (!signal) throw new Error('Missing metadata signal');
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      })
      .mockResolvedValueOnce(
        Response.json({ name: 'indexed', path: '/work/indexed', stats: { nodes: 100_000 } }),
      );
    vi.stubGlobal('fetch', request);
    const { finish, reconnect, disconnect } = await connectForAnalysis();
    await act(async () => fireEvent.click(finish));
    expect(request).toHaveBeenCalledOnce();
    const retry = () => screen.queryByRole('button', { name: 'Retry' });
    if (action === 'heartbeat') {
      act(() => disconnect());
      expect(retry()).toBeDisabled();
      await act(async () => reconnect());
    }
    if (action === 'reselect') {
      act(() => setBackendUrl(getBackendUrl()));
      expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_499);
    });
    expect(request).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    if (action === 'heartbeat') {
      expect(request).toHaveBeenCalledOnce();
      expect(retry()).toBeEnabled();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    }
    expect(request).toHaveBeenCalledTimes(action === 'reselect' ? 1 : 2);
    expect(new URL(location.href).searchParams.get('repo')).toBe(
      action === 'reselect' ? '/work/app' : '/work/indexed',
    );
    expect(retry()).toBeNull();
    expect(runQuery).not.toHaveBeenCalled();
  },
);

it.each(['resolve', 'reject'])(
  'restores interrupted manual retry and ignores its late %s after reconnection',
  async (completion) => {
    const pending = Promise.withResolvers<ConnectResult>();
    const limited = new BackendError('limited', 429, 'rate_limited', 45_000);
    const result: ConnectResult = {
      nodes: [],
      relationships: [],
      graphSkipped: true,
      repoInfo: { name: 'indexed', path: '/work/indexed', indexedAt: '' },
    };
    vi.mocked(connectToServer)
      .mockRejectedValueOnce(limited)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(result);
    const { finish, reconnect, disconnect } = await connectForAnalysis();
    await act(async () => fireEvent.click(finish));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    const retry = () => screen.getByRole('button', { name: 'Retry' });
    await act(async () => fireEvent.click(retry()));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    act(() => disconnect());
    expect(vi.mocked(connectToServer).mock.calls[1][2]?.aborted).toBe(true);
    expect(retry()).toBeDisabled();
    await act(async () => reconnect());
    expect(retry()).toBeEnabled();
    await act(async () => {
      if (completion === 'resolve') pending.resolve(result);
      else pending.reject(limited);
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/app');
    expect(retry()).toBeEnabled();
    await act(async () => fireEvent.click(retry()));
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(runQuery).not.toHaveBeenCalled();
  },
);

it('keeps a newer Header list when a pending analysis retry is throttled again', async () => {
  const view = vi.spyOn(header, 'Header');
  const { finish } = await connectForAnalysis();
  const app = { name: 'app', path: '/work/app', indexedAt: '' };
  const added = { name: 'added', path: '/work/added', indexedAt: '' };
  const pending = Promise.withResolvers<(typeof app)[]>();
  vi.mocked(fetchRepos).mockResolvedValueOnce([app]).mockReturnValueOnce(pending.promise);
  vi.mocked(connectToServer).mockRejectedValue(
    new BackendError('limited', 429, 'rate_limited', 1_000),
  );
  await act(async () => fireEvent.click(finish));
  const retry = () => screen.getByRole('button', { name: 'Retry' });
  expect(retry()).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await act(async () => fireEvent.click(retry()));
  expect(connectToServer).toHaveBeenCalledOnce();
  const props = () => {
    const current = view.mock.lastCall?.[0];
    if (!current) throw new Error('Missing Header props');
    return current;
  };
  const { onReposChanged } = props();
  if (!onReposChanged) throw new Error('Missing repository list callback');
  vi.mocked(fetchRepos).mockResolvedValueOnce([app, added]);
  await act(async () => {
    await onReposChanged('/work/deleted');
  });
  expect(props().availableRepos).toEqual([app, added]);
  await act(async () => pending.resolve([app]));
  expect(connectToServer).toHaveBeenCalledTimes(2);
  expect(retry()).toBeDisabled();
  expect(props().availableRepos).toEqual([app, added]);
});

it('keeps Retry for a listed repository until the graph loads', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const view = vi.spyOn(header, 'Header');
  const { finish } = await connectForAnalysis();
  const indexed = { name: 'indexed', path: '/work/indexed', indexedAt: '' };
  vi.mocked(fetchRepos)
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([indexed]);
  const missing = new BackendError('missing', 404, 'not_found');
  vi.mocked(connectToServer)
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({
      nodes: [],
      relationships: [],
      repoInfo: indexed,
      graphSkipped: false,
    });
  await act(async () => fireEvent.click(finish));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_500);
  });
  expect(connectToServer).toHaveBeenCalledTimes(2);
  expect(view.mock.calls.at(-1)?.[0].availableRepos).toEqual([indexed]);
  expect(screen.getByRole('alert')).toHaveTextContent('indexed');
  expect(new URL(location.href).searchParams.get('repo')).toBe('/work/app');
  const retry = screen.getByRole('button', { name: 'Retry' });
  expect(retry).toBeEnabled();
  await act(async () => fireEvent.click(retry));
  expect(connectToServer).toHaveBeenCalledTimes(3);
  expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe('indexed');
  expect(new URL(location.href).searchParams.get('repo')).toBe(indexed.path);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(runQuery).not.toHaveBeenCalled();
});

it.each(['empty', 'unrelated', 'unavailable', 'ambiguous'])(
  'keeps Retry after the final registration refresh is %s',
  async (outcome) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { finish } = await connectForAnalysis();
    const listed = { name: 'indexed', path: '/work/indexed', indexedAt: '' };
    const list = vi.mocked(fetchRepos).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    if (outcome === 'unavailable') list.mockRejectedValueOnce(new Error('offline'));
    if (outcome === 'empty') list.mockResolvedValueOnce([]);
    if (outcome === 'unrelated')
      list.mockResolvedValueOnce([{ ...listed, name: 'other', path: '/work/other' }]);
    if (outcome === 'ambiguous')
      list.mockResolvedValueOnce([listed, { ...listed, path: '/other/indexed' }]);
    const missing = new BackendError('missing', 404, 'not_found');
    vi.mocked(connectToServer)
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(missing)
      .mockResolvedValueOnce({
        nodes: [],
        relationships: [],
        repoInfo: listed,
        graphSkipped: false,
      });
    await act(async () => fireEvent.click(finish));
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
    expect(screen.getByRole('alert')).toHaveTextContent('indexed');
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry).toBeEnabled();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    await act(async () => fireEvent.click(retry));
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe('indexed');
    expect(new URL(location.href).searchParams.get('repo')).toBe(listed.path);
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

it('ignores a late registration refresh after a newer analysis takes ownership', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { finish } = await connectForAnalysis();
  const next = { name: 'candidate', path: '/work/candidate', indexedAt: '' };
  const final = Promise.withResolvers<(typeof next)[]>();
  vi.mocked(fetchRepos)
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(final.promise)
    .mockResolvedValueOnce([next]);
  const missing = new BackendError('missing', 404, 'not_found');
  vi.mocked(connectToServer)
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ nodes: [], relationships: [], repoInfo: next, graphSkipped: false });
  await act(async () => fireEvent.click(finish));
  await act(async () => vi.advanceTimersByTimeAsync(1_500));
  await act(async () => fireEvent.click(screen.getByText('Finish candidate')));
  await act(async () => final.resolve([]));
  expect(new URL(location.href).searchParams.get('repo')).toBe(next.path);
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('remembers a 429 from the final registration refresh and respects it for a new selection', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
    '../../src/services/backend-client',
  );
  setBackendUrl('http://background-refresh.test');
  const { finish } = await connectForAnalysis();
  vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
  vi.mocked(fetchRepos).mockImplementation(actual.fetchRepos);
  const start = Date.now();
  const lists: number[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname === '/api/repos') {
      lists.push(Date.now() - start);
      return lists.length === 3
        ? new Response(null, { status: 429, headers: { 'Retry-After': '45' } })
        : Response.json([]);
    }
    const name = url.searchParams.get('repo');
    if (name === 'indexed') return new Response(null, { status: 404 });
    return Response.json({ name, path: '/work/' + name, stats: { nodes: 100_000 } });
  });
  const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  try {
    await act(async () => fireEvent.click(finish));
    await advance(1_500);
    expect(lists).toEqual([0, 1_500, 1_500]);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('indexed');
    expect(screen.getByRole('timer')).toHaveTextContent('45s');
    await advance(1_000);
    await act(async () => fireEvent.click(screen.getByText('Finish candidate')));
    expect(lists).toEqual([0, 1_500, 1_500]);
    expect(screen.getByRole('timer')).toHaveTextContent('44s');
    const retry = screen.getByRole('button', { name: 'Retry' });
    await advance(43_999);
    expect(retry).toBeDisabled();
    await advance(1);
    expect(retry).toBeEnabled();
    expect(lists).toHaveLength(3);
    await act(async () => fireEvent.click(retry));
    expect(lists).toEqual([0, 1_500, 1_500, 46_500]);
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/candidate');
    expect(screen.getByText('Load graph anyway')).toBeInTheDocument();
    expect(runQuery).not.toHaveBeenCalled();
  } finally {
    vi.mocked(fetchRepos).mockResolvedValue([]);
  }
});

it('does not let a failed manual retry refresh repositories behind the Retry button', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
    '../../src/services/backend-client',
  );
  setBackendUrl('http://manual-refresh.test');
  const { finish } = await connectForAnalysis();
  vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
  const start = Date.now();
  const lists: number[] = [];
  const graphs: number[] = [];
  let metadata = 0;
  const limited = () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } });
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(input).pathname;
    if (path === '/api/repos') {
      lists.push(Date.now() - start);
      return lists.length === 4 ? limited() : Response.json([]);
    }
    if (path === '/api/repo') {
      metadata++;
      if (metadata === 2 || metadata === 3) return new Response(null, { status: 404 });
      return Response.json({ name: 'indexed', path: '/work/indexed' });
    }
    graphs.push(Date.now() - start);
    return graphs.length === 1 ? limited() : Response.json({ nodes: [], relationships: [] });
  });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const retry = () => screen.getByRole('button', { name: 'Retry' });
  vi.mocked(fetchRepos).mockImplementation(actual.fetchRepos);
  try {
    await act(async () => fireEvent.click(finish));
    await advance(44_999);
    expect(retry()).toBeDisabled();
    expect(graphs).toEqual([0]);
    await advance(1);
    expect(retry()).toBeEnabled();
    expect(lists).toEqual([0]);
    await act(async () => fireEvent.click(retry()));
    await advance(1_500);
    expect(metadata).toBe(3);
    expect.soft(lists).toEqual([0, 45_000, 46_500]);
    await advance(1_000);
    await act(async () => fireEvent.click(retry()));
    expect(lists).toEqual([0, 45_000, 46_500, 47_500]);
    await advance(44_999);
    expect(retry()).toBeDisabled();
    await act(async () => fireEvent.click(retry()));
    await advance(1);
    expect(retry()).toBeEnabled();
    expect(lists).toHaveLength(4);
    expect(graphs).toEqual([0]);
    expect(metadata).toBe(3);
    await act(async () => fireEvent.click(retry()));
    expect(lists.at(-1)).toBe(92_500);
    expect(graphs).toEqual([0, 92_500]);
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
    expect(runQuery).not.toHaveBeenCalled();
  } finally {
    vi.mocked(fetchRepos).mockResolvedValue([]);
  }
});

it('restores manual Retry after both transient attempts fail without replaying it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const busy = new BackendError('busy', 503, 'server');
  vi.mocked(connectToServer)
    .mockRejectedValueOnce(new BackendError('limited', 429, 'rate_limited', 45_000))
    .mockRejectedValueOnce(busy)
    .mockRejectedValueOnce(busy)
    .mockResolvedValueOnce({
      nodes: [],
      relationships: [],
      graphSkipped: true,
      repoInfo: { name: 'indexed', path: '/work/indexed', indexedAt: '' },
    });
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  const finish = await screen.findByText('Finish analysis');
  const retry = () => screen.getByRole('button', { name: 'Retry' });
  vi.useFakeTimers();
  finish.focus();
  await act(async () => fireEvent.click(finish));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(44_999);
  });
  expect(retry()).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  await act(async () => fireEvent.click(retry()));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_499);
  });
  expect(connectToServer).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(connectToServer).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('alert')).toHaveTextContent('indexed');
  expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveFocus();
  expect(retry()).toBeEnabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(connectToServer).toHaveBeenCalledTimes(3);
  expect(new URL(location.href).searchParams.get('repo')).toBe('/work/app');
  await act(async () => fireEvent.click(retry()));
  expect(connectToServer).toHaveBeenCalledTimes(4);
  expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(runQuery).not.toHaveBeenCalled();
});

it('focuses main on keyboard dismissal when a query throttle disabled the trigger', async () => {
  const user = userEvent.setup();
  const limited = new BackendError('limited', 429, 'rate_limited', 45_000);
  vi.mocked(connectToServer).mockRejectedValueOnce(limited);
  vi.mocked(runQuery).mockRejectedValueOnce(limited);
  render(<App />);
  await user.click(screen.getByText('Connect'));
  await screen.findByTestId('status-ready');
  await user.click(screen.getByRole('button', { name: 'Query' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'RETURN 42' } });
  const run = screen.getByRole('button', { name: /^Run/ });
  run.focus();
  await act(async () => fireEvent.click(screen.getByText('Finish analysis')));
  expect(run).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(run).toBeDisabled();
  screen.getByRole('button', { name: 'Dismiss' }).focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('main')).toHaveFocus();
  expect(runQuery).toHaveBeenCalledOnce();
});

it('returns focus after dismissing a throttle with the keyboard', async () => {
  const user = userEvent.setup();
  vi.mocked(connectToServer).mockRejectedValue(
    new BackendError('limited', 429, 'rate_limited', 45_000),
  );
  render(<App />);
  await user.click(screen.getByText('Connect'));
  const finish = await screen.findByText('Finish analysis');
  await user.click(finish);
  screen.getByRole('button', { name: 'Dismiss' }).focus();
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(finish).toHaveFocus();
});

it('moves focus to Dismiss only when the heartbeat disables a focused Retry', async () => {
  vi.mocked(connectToServer).mockRejectedValueOnce(
    new BackendError('limited', 429, 'rate_limited', 1_000),
  );
  const { finish, disconnect, reconnect } = await connectForAnalysis();
  await act(async () => fireEvent.click(finish));
  const retry = screen.getByRole('button', { name: 'Retry' });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  retry.focus();
  expect(retry).toHaveFocus();
  act(() => disconnect());
  expect(retry).toBeDisabled();
  const dismiss = screen.getByRole('button', { name: 'Dismiss' });
  expect.soft(dismiss).toHaveFocus();
  await act(async () => reconnect());
  expect(retry).toBeEnabled();
  expect.soft(dismiss).toHaveFocus();

  finish.focus();
  act(() => disconnect());
  expect(finish).toHaveFocus();
  await act(async () => reconnect());
  expect(finish).toHaveFocus();
  expect(connectToServer).toHaveBeenCalledOnce();
  expect(runQuery).not.toHaveBeenCalled();
});

it.each([
  ['typing', '', 'RETURN 42', 9, 9, 'RETURN 42\n'],
  ['selecting all', 'RETURN 42', '{Control>}a{/Control}', 0, 9, '\n'],
  ['moving the caret', 'RETURN 42', '{ArrowLeft}', 8, 8, 'RETURN 4\n2'],
  ['selectionchange alone', 'RETURN 42', null, 8, 8, 'RETURN 4\n2'],
] as const)(
  'keeps editing focus after %s during a pending keyboard retry that is throttled again',
  async (_, initial, keys, start, end, edited) => {
    const user = userEvent.setup();
    const next = Promise.withResolvers<ConnectResult>();
    const limited = new BackendError('limited', 429, 'rate_limited', 1_000);
    vi.mocked(connectToServer).mockRejectedValueOnce(limited).mockReturnValueOnce(next.promise);
    render(<App />);
    await user.click(screen.getByText('Connect'));
    const finish = await screen.findByText('Finish analysis');
    await user.click(screen.getByRole('button', { name: 'Query' }));
    const input = screen.getByRole('textbox');
    expect(input).toHaveFocus();
    if (initial) await user.keyboard(initial);
    vi.useFakeTimers();
    await act(async () => fireEvent.click(finish));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    vi.useRealTimers();
    screen.getByRole('button', { name: 'Retry' }).focus();
    await user.keyboard('{Enter}');
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(input).toHaveFocus();
    if (keys) {
      await user.keyboard(keys);
    } else {
      // Chromium can move the collapsed caret without firing select or input.
      vi.useFakeTimers();
      (input as HTMLTextAreaElement).setSelectionRange(start, end);
      fireEvent(input, new Event('selectionchange', { bubbles: true }));
      vi.useRealTimers();
    }
    expect(input).toHaveValue('RETURN 42');
    expect(input).toHaveProperty('selectionStart', start);
    expect(input).toHaveProperty('selectionEnd', end);
    await act(async () => next.reject(limited));
    expect.soft(input).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input).toHaveValue(edited);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(runQuery).not.toHaveBeenCalled();
  },
);

it.each(['keyboard navigation', 'disabled control'])(
  'respects %s during a pending Retry from Run',
  async (scenario) => {
    const user = userEvent.setup();
    const next = Promise.withResolvers<ConnectResult>();
    const limited = new BackendError('limited', 429, 'rate_limited', 1_000);
    vi.mocked(connectToServer).mockRejectedValueOnce(limited).mockReturnValueOnce(next.promise);
    render(<App />);
    await user.click(screen.getByText('Connect'));
    await screen.findByTestId('status-ready');
    await user.click(screen.getByRole('button', { name: 'Query' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'RETURN 42' } });
    const run = screen.getByRole('button', { name: /^Run/ });
    run.focus();
    vi.useFakeTimers();
    await act(async () => fireEvent.click(screen.getByText('Finish analysis')));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    vi.useRealTimers();
    screen.getByRole('button', { name: 'Retry' }).focus();
    await user.keyboard('{Enter}');
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(run).toHaveFocus();

    if (scenario === 'disabled control') {
      vi.mocked(runQuery).mockRejectedValueOnce(limited);
      // Simulate the browser blur before jsdom stops accepting blur on a disabled button.
      await act(async () => {
        run.click();
        run.blur();
      });
      expect(run).toBeDisabled();
      expect(document.body).toHaveFocus();
      await act(async () => next.reject(limited));
      expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveFocus();
      return;
    }

    await user.tab();
    expect(run).not.toHaveFocus();
    await user.tab({ shift: true });
    expect(run).toHaveFocus();

    await act(async () => next.reject(limited));
    expect.soft(run).toHaveFocus();
    vi.mocked(runQuery).mockResolvedValueOnce([]);
    await user.keyboard('{Enter}');
    expect.soft(runQuery).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  },
);

it('returns keyboard focus through a pending retry, another throttle and dismissal', async () => {
  const next = Promise.withResolvers<ConnectResult>();
  const limited = new BackendError('limited', 429, 'rate_limited', 1_000);
  vi.mocked(connectToServer).mockRejectedValueOnce(limited).mockReturnValueOnce(next.promise);
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  const finish = await screen.findByText('Finish analysis');
  vi.useFakeTimers();
  finish.focus();
  await act(async () => fireEvent.click(finish));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  vi.useRealTimers();
  const user = userEvent.setup();
  screen.getByRole('button', { name: 'Retry' }).focus();
  await user.keyboard('{Enter}');
  expect(connectToServer).toHaveBeenCalledTimes(2);
  expect.soft(finish).toHaveFocus();
  await act(async () => next.reject(limited));
  const dismiss = screen.getByRole('button', { name: 'Dismiss' });
  expect.soft(dismiss).toHaveFocus();
  dismiss.focus();
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(finish).toHaveFocus();
});

it('offers manual recovery at the graph header deadline even if the 429 body stalls', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
    '../../src/services/backend-client',
  );
  setBackendUrl('http://stalled-graph.test');
  const { finish } = await connectForAnalysis();
  vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
  const cleanup = Promise.withResolvers<void>();
  const cancel = vi.fn(() => cleanup.promise);
  const limited = new Response(new ReadableStream({ cancel }), {
    status: 429,
    headers: { 'Retry-After': '45' },
  });
  const start = Date.now();
  const downloads: number[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    if (new URL(input).pathname === '/api/repo') {
      return Response.json({ name: 'indexed', path: '/work/indexed' });
    }
    downloads.push(Date.now() - start);
    return downloads.length === 1 ? limited : Response.json({ nodes: [], relationships: [] });
  });

  await act(async () => fireEvent.click(finish));
  expect(actual.getGraphRetryAt(getBackendUrl())).toBe(start + 45_000);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(44_999);
  });
  expect.soft(screen.queryByRole('button', { name: 'Retry' })).toBeDisabled();
  expect.soft(screen.queryByRole('button', { name: 'Dismiss' })).toBeEnabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(downloads).toEqual([0]);
  const retry = screen.getByRole('button', { name: 'Retry' });
  expect(retry).toBeEnabled();
  expect(cancel).toHaveBeenCalledOnce();
  await act(async () => fireEvent.click(retry));
  expect(downloads).toEqual([0, 45_000]);
  expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
  expect(runQuery).not.toHaveBeenCalled();
  cleanup.resolve();
});

it.each(['/api/repos', '/api/repo'])(
  'keeps the %s quota across analysis completions until an explicit retry',
  async (route) => {
    const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
      '../../src/services/backend-client',
    );
    setBackendUrl('http://analysis-metadata.test');
    const { finish } = await connectForAnalysis();
    vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
    vi.mocked(fetchRepos).mockImplementation(actual.fetchRepos);
    const start = Date.now();
    const attempts: number[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      if (url.pathname === route) {
        attempts.push(Date.now() - start);
        if (attempts.length === 1) {
          return new Response(null, { status: 429, headers: { 'Retry-After': '45' } });
        }
      }
      if (url.pathname === '/api/repos') return Response.json([]);
      const name = url.searchParams.get('repo');
      return Response.json({ name, path: '/work/' + name, stats: { nodes: 100_000 } });
    });
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      await act(async () => fireEvent.click(finish));
      expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
      await advance(1_000);
      await act(async () => fireEvent.click(screen.getByText('Finish candidate')));
      expect(attempts).toEqual([0]);
      expect(screen.getByRole('alert')).toHaveTextContent('candidate');
      expect(screen.getByRole('timer')).toHaveTextContent('44s');
      await advance(43_999);
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect(retry).toBeDisabled();
      await act(async () => fireEvent.click(retry));
      await advance(1);
      expect(retry).toBeEnabled();
      expect(attempts).toEqual([0]);
      await act(async () => fireEvent.click(retry));
      expect(attempts).toEqual([0, 45_000]);
      expect(new URL(location.href).searchParams.get('repo')).toBe('/work/candidate');
      expect(screen.getByText('Load graph anyway')).toBeInTheDocument();
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      vi.mocked(fetchRepos).mockResolvedValue([]);
    }
  },
);

it.each<[string, number]>([
  ['/api/graph', 10_000],
  ['/api/graph', 46_000],
  ['/api/repo', 10_000],
  ['/api/repos', 10_000],
])('uses the header deadline for a delayed %s 429 body (%ims)', async (route, lag) => {
  const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
    '../../src/services/backend-client',
  );
  const base = 'http://delayed-' + lag + '.test';
  setBackendUrl(base);
  const { finish } = await connectForAnalysis();
  const start = Date.now();
  const body = Promise.withResolvers<{ error: string }>();
  const limited = new Response(null, { status: 429, headers: { 'Retry-After': '45' } });
  vi.spyOn(limited, 'json').mockReturnValue(body.promise);
  const attempts: number[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(input).pathname;
    if (path === route) {
      attempts.push(Date.now() - start);
      if (attempts.length === 1) return limited;
    }
    if (path === '/api/repos') return Response.json([]);
    if (path === '/api/repo') return Response.json({ name: 'indexed', path: '/work/indexed' });
    return Response.json({ nodes: [], relationships: [] });
  });
  vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
  vi.mocked(fetchRepos).mockImplementation(actual.fetchRepos);
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    await act(async () => fireEvent.click(finish));
    if (route === '/api/graph') {
      expect(limited.json).not.toHaveBeenCalled();
      expect(actual.getGraphRetryAt(base)).toBe(start + 45_000);
    } else {
      expect(limited.json).toHaveBeenCalledOnce();
    }
    await advance(lag);
    await act(async () => body.resolve({ error: 'limited' }));
    const retry = screen.getByRole('button', { name: 'Retry' });
    if (lag < 45_000) {
      expect.soft(screen.getByRole('timer')).toHaveTextContent('35s');
      await advance(44_999 - lag);
      expect(retry).toBeDisabled();
      await act(async () => fireEvent.click(retry));
      await advance(1);
    }
    expect(attempts).toEqual([0]);
    expect(retry).toBeEnabled();
    await act(async () => fireEvent.click(retry));
    expect(attempts).toEqual([0, Math.max(lag, 45_000)]);
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
    expect(runQuery).not.toHaveBeenCalled();
  } finally {
    vi.mocked(fetchRepos).mockResolvedValue([]);
  }
});

it.each([undefined, 45_000])(
  'uses the graph error delay (%s) without a recorded graph deadline',
  async (delay) => {
    setBackendUrl('http://unrecorded.test');
    const { finish } = await connectForAnalysis();
    vi.mocked(connectToServer)
      .mockImplementationOnce(async (_, progress) => {
        progress?.('downloading', 0, null);
        throw new BackendError('limited', 429, 'rate_limited', delay);
      })
      .mockResolvedValueOnce({
        nodes: [],
        relationships: [],
        graphSkipped: true,
        repoInfo: { name: 'indexed', path: '/work/indexed', indexedAt: '' },
      });
    await act(async () => fireEvent.click(finish));
    const retry = screen.getByRole('button', { name: 'Retry' });
    if (delay) {
      expect(retry).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
    }
    expect(retry).toBeEnabled();
    expect(connectToServer).toHaveBeenCalledOnce();
    await act(async () => fireEvent.click(retry));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
    expect(runQuery).not.toHaveBeenCalled();
  },
);

it('respects navigation while replacing a focused analysis banner without a trigger', async () => {
  vi.mocked(connectToServer).mockRejectedValue(
    new BackendError('limited', 429, 'rate_limited', 45_000),
  );
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  const finish = await screen.findByText('Finish analysis');
  await act(async () => fireEvent.click(finish));
  screen.getByRole('button', { name: 'Dismiss' }).focus();
  const list = Promise.withResolvers<Awaited<ReturnType<typeof fetchRepos>>>();
  vi.mocked(fetchRepos).mockReturnValueOnce(list.promise);
  await act(async () => fireEvent.click(screen.getByText('Finish candidate')));
  expect.soft(screen.getByRole('main')).toHaveFocus();
  finish.focus();
  await act(async () => list.resolve([]));
  expect(screen.getByRole('alert')).toHaveTextContent('candidate');
  expect(finish).toHaveFocus();
});

it('keeps the graph deadline across analysis completions without announcing every tick', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/backend-client')>(
    '../../src/services/backend-client',
  );
  vi.mocked(connectToServer).mockImplementation(actual.connectToServer);
  setBackendUrl('http://analysis.test');
  let downloads = 0;
  vi.stubGlobal('fetch', async (input: string) => {
    if (new URL(input).pathname === '/api/repo')
      return Response.json({ name: 'indexed', path: '/work/indexed', stats: { nodes: 1 } });
    if (++downloads === 1)
      return new Response(null, { status: 429, headers: { 'Retry-After': '45' } });
    return Response.json({ nodes: [], relationships: [] });
  });
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  const finish = await screen.findByText('Finish analysis');
  vi.useFakeTimers();
  finish.focus();
  await act(async () => fireEvent.click(finish));
  const alert = screen.getByRole('alert').textContent;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(screen.getByRole('alert').textContent).toBe(alert);
  expect(screen.getByRole('timer')).toHaveTextContent('44s');
  screen.getByRole('button', { name: 'Dismiss' }).focus();
  const refreshes = vi.mocked(fetchRepos).mock.calls.length;
  await act(async () => fireEvent.click(screen.getByText('Finish candidate')));
  expect(fetchRepos).toHaveBeenCalledTimes(refreshes);
  expect.soft(finish).toHaveFocus();
  expect(finish).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent('candidate');
  expect.soft(finish).toHaveFocus();
  expect(screen.getByRole('timer')).toHaveTextContent('44s');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(43_999);
  });
  expect(downloads).toBe(1);
  const retry = screen.getByRole('button', { name: 'Retry' });
  expect(retry).toBeDisabled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(retry).toBeEnabled();
  expect(screen.getByText('Try again')).toHaveRole('status');
  expect(downloads).toBe(1);
  await act(async () => fireEvent.click(retry));
  expect(downloads).toBe(2);
});

it('ignores late successful graph results even if a transport ignores cancellation', async () => {
  const late = Promise.withResolvers<ConnectResult>();
  const result = (name: string): ConnectResult => ({
    nodes: [],
    relationships: [],
    graphSkipped: true,
    repoInfo: { name, path: '/work/' + name, indexedAt: '' },
  });
  vi.mocked(connectToServer)
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(result('chosen'));
  render(<App />);
  fireEvent.click(screen.getByText('Connect'));
  fireEvent.click(await screen.findByText('Finish analysis'));
  await waitFor(() => expect(connectToServer).toHaveBeenCalledOnce());
  await act(async () => fireEvent.click(screen.getByText('Choose repo')));
  await act(async () => late.resolve(result('indexed')));
  expect(new URL(location.href).searchParams.get('repo')).toBe('/work/chosen');
  expect(buildCodebaseContext).toHaveBeenLastCalledWith(expect.any(Function), 'chosen');
});

it.each([429, 503])(
  'handles a post-analysis graph %i without bypassing the retry policy',
  async (status) => {
    vi.clearAllMocks();
    vi.mocked(connectToServer).mockRejectedValue(
      status === 429
        ? new BackendError('limited', 429, 'rate_limited', 45_000)
        : new BackendError('busy', 503, 'server'),
    );
    render(<App />);
    fireEvent.click(screen.getByText('Connect'));
    const finish = await screen.findByText('Finish analysis');
    vi.useFakeTimers();
    try {
      fireEvent.click(finish);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(44_999);
      });
      expect(connectToServer).toHaveBeenCalledTimes(status === 429 ? 1 : 2);
      if (status === 503) return;
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect(screen.getByRole('alert')).toHaveTextContent(/indexed/);
      expect(retry).toBeDisabled();
      fireEvent.click(retry);
      const { reconnect, disconnect } = heartbeatCallbacks();
      act(() => disconnect());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
      await act(async () => reconnect());
      expect(retry).toBeEnabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(connectToServer).toHaveBeenCalledOnce();
      vi.mocked(connectToServer).mockResolvedValueOnce({
        nodes: [],
        relationships: [],
        graphSkipped: true,
        repoInfo: { name: 'indexed', path: '/work/indexed', indexedAt: '' },
      });
      await act(async () => fireEvent.click(retry));
      expect(connectToServer).toHaveBeenCalledTimes(2);
      expect(new URL(location.href).searchParams.get('repo')).toBe('/work/indexed');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  },
);
