import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/App';
import { ERROR_RESET_DELAY_MS } from '../../src/config/ui-constants';
import { buildCodebaseContext } from '../../src/core/llm/context-builder';
import type { AgentStreamChunk } from '../../src/core/llm/types';
import { AUTO_START_EMBEDDINGS_STORAGE_KEY, type useAppState } from '../../src/hooks/useAppState';
import {
  BackendError,
  connectToServer,
  deleteRepo,
  fetchRepoInfo,
  fetchRepos,
  getBackendUrl,
  getAnalyzeStatus,
  probeBackendStatus,
  probeQueryService,
  readFile,
  runQuery,
  setBackendUrl,
  startAnalyze,
  startEmbeddings,
  streamAnalyzeProgress,
  streamEmbeddingProgress,
  uploadFolder,
  type BackendRepo,
  type ConnectResult,
} from '../../src/services/backend-client';

const repoA: BackendRepo = {
  name: 'repo-a',
  path: '/repos/repo-a',
  repoPath: '/repos/repo-a',
  indexedAt: '2026-12-01T00:00:00Z',
  stats: { files: 1, nodes: 1 },
};

const repoB: BackendRepo = {
  ...repoA,
  name: 'repo-b',
  path: '/repos/repo-b',
  repoPath: '/repos/repo-b',
};

const repoC: BackendRepo = {
  ...repoA,
  name: 'repo-c',
  path: '/repos/repo-c',
  repoPath: '/repos/repo-c',
};

// The detail endpoint returns repoPath without the listing's id and path.
function repoDetail({ name, path, indexedAt, stats }: BackendRepo): BackendRepo {
  return { name, repoPath: path, indexedAt, stats } as BackendRepo;
}

const connectResultA: ConnectResult = {
  repoInfo: repoA,
  nodes: [
    {
      id: 'File:src/alpha.ts',
      label: 'File',
      properties: { name: 'alpha.ts', filePath: 'src/alpha.ts' },
    },
  ],
  relationships: [],
  graphSkipped: false,
};

const connectResultB: ConnectResult = {
  repoInfo: repoB,
  nodes: [
    {
      id: 'File:src/beta.ts',
      label: 'File',
      properties: { name: 'beta.ts', filePath: 'src/beta.ts' },
    },
  ],
  relationships: [],
  graphSkipped: false,
};

const updatedB: ConnectResult = {
  ...connectResultB,
  nodes: [...connectResultB.nodes, ...connectResultA.nodes],
  relationships: [
    {
      id: 'updated-import',
      sourceId: connectResultB.nodes[0].id,
      targetId: connectResultA.nodes[0].id,
      type: 'IMPORTS',
      confidence: 1,
      reason: 'direct import',
    },
  ],
};

const observeState = vi.fn<(state: ReturnType<typeof useAppState>) => void>();
function currentState() {
  const state = observeState.mock.lastCall?.[0];
  if (!state) throw new Error('GraphCanvas has not rendered');
  return state;
}

vi.mock('../../src/components/GraphCanvas', async () => {
  const { useAppState } = await import('../../src/hooks/useAppState');
  const { QueryFAB } = await import('../../src/components/QueryFAB');
  return {
    GraphCanvas: () => {
      observeState(useAppState());
      return (
        <div data-testid="graph-canvas">
          <QueryFAB />
        </div>
      );
    },
  };
});

vi.mock('../../src/components/FileTreePanel', () => ({
  FileTreePanel: () => <div data-testid="file-tree" />,
}));

vi.mock('../../src/components/RightPanel', () => ({
  RightPanel: () => <div data-testid="right-panel" />,
}));

vi.mock('../../src/services/backend-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/backend-client')>();
  return {
    ...actual,
    connectToServer: vi.fn(),
    deleteRepo: vi.fn().mockResolvedValue(undefined),
    fetchRepoInfo: vi.fn(),
    fetchRepos: vi.fn(),
    getAnalyzeStatus: vi.fn(),
    fetchServerInfo: vi.fn().mockResolvedValue({ version: '1.6.12', latestVersion: '1.6.12' }),
    connectHeartbeat: vi.fn(() => () => {}),
    probeBackendStatus: vi.fn().mockResolvedValue('ok'),
    probeQueryService: vi.fn().mockResolvedValue({ status: 'ready' }),
    runQuery: vi.fn(),
    readFile: vi.fn(),
    startAnalyze: vi.fn(),
    startEmbeddings: vi.fn(),
    streamAnalyzeProgress: vi.fn(),
    streamEmbeddingProgress: vi.fn(),
    uploadFolder: vi.fn(),
  };
});

vi.mock('../../src/core/llm/settings-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm/settings-service')>();
  return {
    ...actual,
    getActiveProviderConfig: vi.fn(() => ({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
    })),
  };
});

vi.mock('../../src/core/llm/context-builder', () => ({
  buildCodebaseContext: vi.fn(async (_exec, projectName: string) => ({
    stats: {
      projectName,
      fileCount: 1,
      functionCount: 0,
      classCount: 0,
      interfaceCount: 0,
      methodCount: 0,
    },
    hotspots: [],
    folderTree: '',
  })),
}));

vi.mock('../../src/core/llm/agent', () => ({
  createGraphRAGAgent: vi.fn(() => ({})),
  streamAgentResponse: vi.fn(async function* (): AsyncGenerator<AgentStreamChunk> {
    const tool = { id: 'tc-1', name: 'impact', args: {} };
    yield { type: 'tool_call', toolCall: { ...tool, status: 'running' } };
    yield {
      type: 'tool_result',
      toolCall: {
        ...tool,
        status: 'completed',
        result: '[HIGHLIGHT_NODES:File:src/alpha.ts] [IMPACT:File:src/alpha.ts]',
      },
    };
    yield { type: 'content', content: 'See [[src/alpha.ts:1-5]]' };
    yield { type: 'done', historyMessages: [] };
  }),
}));

async function exploreRepoA() {
  render(<App />);
  const canvas = await screen.findByTestId('graph-canvas');
  await waitFor(() => expect(currentState().isAgentReady).toBe(true));
  expect(currentState().graphMode).toBe('full');
  expect(new URLSearchParams(window.location.search).get('skipGraph')).toBe('0');

  const [file] = connectResultA.nodes;
  act(() => {
    const state = currentState();
    state.setSelectedNode(file);
    state.setHighlightedNodeIds(new Set([file.id]));
    state.setQueryResult({ rows: [{ name: 'alpha' }], nodeIds: [file.id], executionTime: 1 });
    state.setRightPanelOpen(true);
  });
  await act(async () => currentState().sendChatMessage('Explain alpha.ts'));
  // Start the two-second pulse after the async chat turn so it is still live.
  act(() => currentState().triggerNodeAnimation([file.id], 'pulse'));

  const state = currentState();
  expect(state.chatMessages.map((message) => message.content)).toEqual([
    'Explain alpha.ts',
    'See [[src/alpha.ts:1-5]]',
  ]);
  expect(state.aiToolHighlightedNodeIds).toEqual(new Set([file.id]));
  expect(state.aiCitationHighlightedNodeIds).toEqual(new Set([file.id]));
  expect(state.blastRadiusNodeIds).toEqual(new Set([file.id]));
  expect(state.codeReferences).toHaveLength(1);
  expect(state.animatedNodes.has(file.id)).toBe(true);
  expect(readFile).toHaveBeenCalledWith(file.properties.filePath, { repo: repoA.path });
  vi.mocked(readFile).mockClear();

  return {
    canvas,
    fileTree: screen.getByTestId('file-tree'),
    rightPanel: screen.getByTestId('right-panel'),
    history: state.chatMessages,
  };
}

async function expectFreshSession(
  previous: Awaited<ReturnType<typeof exploreRepoA>>,
  repo: BackendRepo,
) {
  await waitFor(() => expect(screen.getByTestId('graph-canvas')).not.toBe(previous.canvas));
  expect(screen.getByTestId('file-tree')).not.toBe(previous.fileTree);
  expect(screen.getByTestId('right-panel')).not.toBe(previous.rightPanel);
  expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repo.path);
  expect(vi.mocked(connectToServer).mock.lastCall?.[4]?.skipGraph).toBeUndefined();

  const state = currentState();
  expect(state.currentRepo).toBe(repo.path);
  expect(state.selectedNode).toBeNull();
  expect(state.highlightedNodeIds.size).toBe(0);
  expect(state.aiToolHighlightedNodeIds.size).toBe(0);
  expect(state.aiCitationHighlightedNodeIds.size).toBe(0);
  expect(state.blastRadiusNodeIds.size).toBe(0);
  expect(state.animatedNodes.size).toBe(0);
  expect(state.queryResult).toBeNull();
  expect(state.codeReferences).toEqual([]);
  expect(state.isCodePanelOpen).toBe(false);
  expect(readFile).not.toHaveBeenCalled();
  const params = new URLSearchParams(window.location.search);
  expect(params.has('skipGraph')).toBe(false);
  expect(params.get('repo')).toBe(repo.path);
}

async function startAnalysisDuringDownload(target: BackendRepo, downloading = repoB) {
  const previous = await exploreRepoA();
  const download = Promise.withResolvers<ConnectResult>();
  vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
  fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
  fireEvent.click(screen.getByTitle(`Re-analyze ${downloading.name}`));
  await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
  vi.mocked(streamAnalyzeProgress).mockImplementationOnce(() => new AbortController());
  fireEvent.click(screen.getByTitle(`Re-analyze ${target.name}`));
  await waitFor(() => expect(streamAnalyzeProgress).toHaveBeenCalledTimes(2));
  const complete = vi.mocked(streamAnalyzeProgress).mock.calls[1][2];
  return { previous, download, complete };
}

async function analyzeLocalFolder(repo = repoB, submittedPath = repo.path, dismiss = false) {
  vi.mocked(streamAnalyzeProgress).mockImplementationOnce((_jobId, _progress, complete) => {
    queueMicrotask(() =>
      complete(repo.id ? { repoId: repo.id, repoName: repo.name } : { repoPath: repo.path }),
    );
    return new AbortController();
  });
  fireEvent.click(screen.getByText(/analyze a new repository/i));
  fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
  fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: submittedPath } });
  vi.useFakeTimers();
  try {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
    });
    if (dismiss) fireEvent.mouseDown(document.body);
    // New destinations hold their result on the confirmation screen.
    await act(async () => vi.advanceTimersByTimeAsync(1200));
  } finally {
    vi.useRealTimers();
  }
}

async function submitRepoUrl(repo: BackendRepo, dismiss = false, owner = 'owner') {
  fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
  fireEvent.click(screen.getByText(/analyze a new repository/i));
  const url = `https://github.com/${owner}/${repo.name}`;
  fireEvent.change(screen.getByPlaceholderText('https://github.com/owner/repo'), {
    target: { value: url },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
  });
  expect(startAnalyze).toHaveBeenLastCalledWith({ url });
  if (dismiss) fireEvent.mouseDown(document.body);
}

async function renderLandingPage() {
  window.history.replaceState(null, '', '/');
  // Allow the server-detection success screen and crossfade to finish.
  vi.useFakeTimers();
  try {
    await act(async () => {
      render(<App />);
    });
    await act(async () => vi.advanceTimersByTimeAsync(1200));
    await act(async () => vi.advanceTimersByTimeAsync(300));
  } finally {
    vi.useRealTimers();
  }
}

async function waitForGraphRetry(delay = 45_000) {
  const retry = screen.getByRole('button', { name: 'Retry' });
  const attempts = vi.mocked(connectToServer).mock.calls.length;
  expect(retry).toBeDisabled();
  await act(async () => vi.advanceTimersByTimeAsync(delay));
  expect(retry).toBeEnabled();
  expect(connectToServer).toHaveBeenCalledTimes(attempts);
}

describe('App onAnalyzeComplete state reset (#4585)', () => {
  const scrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchRepoInfo).mockReset().mockRejectedValue(new Error('Detail unavailable'));
    vi.mocked(getAnalyzeStatus).mockReset();
    sessionStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    window.history.replaceState(
      null,
      '',
      '/?server=http://localhost:4747&repo=%2Frepos%2Frepo-a&skipGraph=0',
    );
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB]);
    vi.mocked(connectToServer).mockImplementation(async (_url, _p, _s, target) =>
      target === repoB.path ? connectResultB : connectResultA,
    );
    vi.mocked(readFile).mockResolvedValue({ content: 'const x = 1;', totalLines: 1 });
    vi.mocked(startAnalyze).mockResolvedValue({ jobId: 'job-1', status: 'running' });
    vi.mocked(streamAnalyzeProgress).mockImplementation((_jobId, _onProgress, onComplete) => {
      queueMicrotask(() => onComplete({}));
      return new AbortController();
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Element.prototype.scrollIntoView = scrollIntoView;
    window.history.replaceState(null, '', '/');
  });

  it.each([
    ['C:\\Work\\Repo', 'c:\\work\\repo'],
    ['\\\\Host\\Share\\Repo', '\\\\host\\share\\repo'],
  ])(
    'verifies a dismissed URL against Windows detail %s returned as %s without a listing',
    async (path, spelling) => {
      const active = { ...repoA, path, repoPath: path };
      const fresh = {
        ...repoA,
        path: spelling,
        repoPath: spelling,
        indexedAt: '2026-12-02T00:00:00Z',
      };
      window.history.replaceState(null, '', '/?repo=' + encodeURIComponent(path));
      vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
      vi.mocked(fetchRepoInfo).mockResolvedValue(fresh);
      const read = vi
        .mocked(connectToServer)
        .mockResolvedValueOnce({ ...connectResultA, repoInfo: active })
        .mockResolvedValue({ ...updatedB, repoInfo: fresh });
      render(<App />);
      await screen.findByTestId('graph-canvas');
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(active, true);
      await act(async () =>
        stream.mock.calls[0][2]({ repoName: active.name, repoId: 'published' }),
      );
      expect(fetchRepoInfo).toHaveBeenCalledExactlyOnceWith(path);
      expect(read.mock.calls.map((call) => call[3])).toEqual([path, path]);
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
      expect(new URLSearchParams(location.search).get('repo')).toBe(spelling);
    },
  );

  it('keeps Retry reachable when verification holds both full and analysis downloads', async () => {
    const analysis = Promise.withResolvers<ConnectResult>();
    const full = Promise.withResolvers<ConnectResult>();
    const read = vi
      .mocked(connectToServer)
      .mockResolvedValueOnce({ ...connectResultA, nodes: [], graphSkipped: true })
      .mockReturnValueOnce(analysis.promise)
      .mockReturnValueOnce(full.promise);
    render(<App />);
    await screen.findByTestId('graph-canvas');
    expect(currentState().graphMode).toBe('chatOnly');
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    });
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'local', status: 'running' });
    fireEvent.click(screen.getByText(/analyze a new repository/i));
    fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
    fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: repoC.path } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
    });
    fireEvent.mouseDown(document.body);
    act(() => {
      void currentState().loadGraphAnyway();
    });
    vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
    await act(async () => stream.mock.calls[1][2]({ repoName: repoC.name, repoId: 'local-id' }));
    await act(async () => {
      analysis.resolve(connectResultB);
      full.resolve(connectResultA);
    });
    expect(fetchRepoInfo).toHaveBeenCalledWith(repoA.path);
    expect(fetchRepoInfo).toHaveBeenCalledWith(repoB.path);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    const retry = screen.getByRole('button', { name: 'Retry' });
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, { ...repoC, id: 'local-id' }]);
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(currentState().currentRepo).toBe(repoB.path);
    expect(screen.getByTestId('graph-canvas')).toBeVisible();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps a newer publication across a failed picker and a delayed older identity', async () => {
    const indexed = { ...repoA, id: 'id-a' };
    const repos = [indexed, { ...repoB, id: 'id-b' }];
    vi.mocked(fetchRepos)
      .mockRejectedValueOnce(new Error('No initial list'))
      .mockResolvedValue(repos);
    await exploreRepoA();
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(repoA, true);
    const listing = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise);
    const result = { repoName: repoA.name, repoId: indexed.id };
    await act(async () => stream.mock.calls[0][2](result));
    vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'newer', status: 'running' });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    });
    const read = vi.mocked(connectToServer).mockResolvedValueOnce({
      ...updatedB,
      repoInfo: { ...repoA, indexedAt: '2026-12-03T00:00:00Z' },
    });
    await act(async () => stream.mock.calls[1][2](result));
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    read
      .mockRejectedValueOnce(new Error('Picker unavailable'))
      .mockRejectedValue(new BackendError('Busy', 429, 'rate_limited'));
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      });
      await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS));
    } finally {
      vi.useRealTimers();
    }
    expect(currentState().currentRepo).toBe(repoA.path);
    const canvas = screen.getByTestId('graph-canvas');
    await act(async () => listing.resolve(repos));
    expect(read).toHaveBeenCalledTimes(3);
    expect(getAnalyzeStatus).not.toHaveBeenCalled();
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
  });

  it.each([
    'stale',
    'stale with detail IDs',
    'stale without detail',
    'fresh before lookup',
    'fresh after lookup',
  ])('verifies the selected graph despite an older picker row (%s)', async (mode) => {
    const stale = mode.startsWith('stale');
    const target = { ...repoB, name: stale ? repoA.name : repoB.name };
    const listed = vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    const detail = vi.mocked(fetchRepoInfo).mockResolvedValue(repoA);
    await exploreRepoA();
    // Populate both rows through graph responses without cached IDs.
    const old = { ...connectResultB, repoInfo: target };
    const read = vi.mocked(connectToServer).mockResolvedValueOnce(old);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder({ ...target, id: 'opaque-b' });
    expect(currentState().currentRepo).toBe(target.path);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      const row = within(screen.getAllByTestId('repo-switcher-row')[0]);
      fireEvent.click(row.getByRole('button', { name: repoA.name }));
    });
    expect(currentState().currentRepo).toBe(repoA.path);

    const fresh = { ...target, indexedAt: '2026-12-03T00:00:00Z' };
    const updated = { ...updatedB, repoInfo: fresh };
    const picker = Promise.withResolvers<ConnectResult>();
    const listing = Promise.withResolvers<BackendRepo[]>();
    const publication = stale ? 'opaque-b' : 'opaque-c';
    vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'second', status: 'running' });
    const stream = vi
      .mocked(streamAnalyzeProgress)
      .mockImplementationOnce(() => new AbortController());
    await submitRepoUrl(target, true, 'second');
    listed.mockReturnValueOnce(listing.promise);
    detail.mockClear().mockImplementation(async (path) => {
      const active = path === repoA.path;
      if (!active && mode === 'stale without detail') throw new Error('No detail');
      return {
        ...(active ? { ...repoA, indexedAt: '2026-12-02T00:00:00Z' } : fresh),
        ...(mode === 'stale with detail IDs' ? { id: active ? 'opaque-a' : publication } : {}),
      };
    });
    read.mockClear().mockReturnValueOnce(picker.promise);
    if (stale) read.mockResolvedValue(updated);
    else read.mockRejectedValue(new BackendError('Busy', 429, 'rate_limited', 45000));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      const row = within(screen.getAllByTestId('repo-switcher-row')[1]);
      fireEvent.click(row.getByRole('button', { name: target.name }));
    });
    observeState.mockClear();
    await act(async () => stream.mock.calls[1][2]({ repoId: publication, repoName: target.name }));
    if (mode === 'fresh before lookup') await act(async () => picker.resolve(updated));
    await act(async () => listing.reject(new Error('Lookup unavailable')));
    if (mode !== 'fresh before lookup')
      await act(async () => picker.resolve(stale ? old : updated));
    expect(detail).toHaveBeenCalledWith(target.path);
    if (mode === 'stale without detail') {
      expect(read).toHaveBeenCalledTimes(1);
      listed.mockResolvedValue([repoA, { ...fresh, id: publication }]);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      });
    }
    expect(read.mock.calls.map((call) => call[3])).toEqual(
      stale ? [target.path, target.path] : [target.path],
    );
    expect(
      observeState.mock.calls.some(
        ([state]) => state.currentRepo === target.path && state.graph?.nodes.length === 1,
      ),
    ).toBe(false);
    expect(currentState().currentRepo).toBe(target.path);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(screen.getByTestId('graph-canvas')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('verifies a picker graph against its installed version during agent setup', async () => {
    await exploreRepoA();
    const context = vi.mocked(buildCodebaseContext).mock.results[0];
    if (context.type !== 'return') throw new Error('Missing context');
    const setup = Promise.withResolvers<void>();
    vi.mocked(buildCodebaseContext).mockReturnValueOnce(setup.promise.then(() => context.value));
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(repoB, true, 'sibling');
    const fresh = { ...repoB, indexedAt: '2026-12-02T00:00:00Z' };
    const read = vi
      .mocked(connectToServer)
      .mockResolvedValueOnce({ ...connectResultB, repoInfo: fresh });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: repoB.name }));
    });
    expect(new URLSearchParams(location.search).get('repo')).toBe(repoB.path);
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    vi.mocked(fetchRepoInfo).mockResolvedValue(fresh);
    read.mockRejectedValue(new BackendError('Busy', 429, 'rate_limited'));
    await act(async () => stream.mock.calls[0][2]({ repoName: repoB.name, repoId: 'sibling' }));
    await act(async () => setup.resolve());
    expect(read).toHaveBeenCalledTimes(2);
    expect(fetchRepoInfo).toHaveBeenCalledTimes(1);
    expect(currentState().graph?.nodes).toEqual(connectResultB.nodes);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('verifies the installed full graph after Load graph anyway', async () => {
    const fresh = { ...repoA, indexedAt: '2026-12-02T00:00:00Z' };
    const read = vi
      .mocked(connectToServer)
      .mockResolvedValueOnce({ ...connectResultA, nodes: [], graphSkipped: true })
      .mockResolvedValueOnce({ ...updatedB, repoInfo: fresh });
    render(<App />);
    await screen.findByTestId('graph-canvas');
    expect(currentState().graphMode).toBe('chatOnly');
    await act(async () => currentState().loadGraphAnyway());
    expect(currentState().graphMode).toBe('full');
    const installed = currentState().getInstalledRepo();
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(repoA, true, 'sibling');
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    vi.mocked(fetchRepoInfo).mockResolvedValue(fresh);
    read.mockRejectedValue(new BackendError('Busy', 429, 'rate_limited'));
    await act(async () => stream.mock.calls[0][2]({ repoName: repoA.name, repoId: 'sibling' }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(installed).toEqual(fresh);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['active', false],
    ['sibling', false],
    ['unverified sibling', false],
    ['active', true],
    ['sibling', true],
    ['unverified sibling', true],
  ] as const)(
    'holds a streaming answer while verifying a publication on the %s index (same batch %s)',
    async (mode, batched) => {
      await exploreRepoA();
      const late = Promise.withResolvers<void>();
      const { streamAgentResponse } = await import('../../src/core/llm/agent');
      vi.mocked(streamAgentResponse).mockImplementationOnce(
        async function* (): AsyncGenerator<AgentStreamChunk> {
          yield { type: 'content', content: 'early' };
          await late.promise;
          yield { type: 'content', content: ' late' };
          yield { type: 'done', historyMessages: [] };
        },
      );
      let reply!: Promise<void>;
      await act(async () => {
        reply = currentState().sendChatMessage('Follow-up');
      });
      await waitFor(() => expect(currentState().chatMessages.at(-1)?.content).toBe('early'));
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(repoA, true);
      const listing = Promise.withResolvers<BackendRepo[]>();
      vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise);
      const complete = () => stream.mock.calls[0][2]({ repoName: repoA.name, repoId: 'published' });
      if (batched) {
        await act(async () => {
          complete();
          late.resolve();
          // Allow the async iterator to advance before the batch commits.
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      } else {
        await act(async () => complete());
        await act(async () => late.resolve());
      }
      const held = currentState().chatMessages.at(-1)?.content;
      const published = {
        ...(mode === 'active' ? repoA : repoC),
        id: 'published',
        name: repoA.name,
      };
      vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: repoA });
      // Both paths must be listed to rule out an alias without a detail lookup.
      const listed = [{ ...repoA, id: 'active' }, published];
      await act(async () => listing.resolve(mode === 'sibling' ? listed : [published]));
      if (mode === 'unverified sibling') {
        expect(fetchRepoInfo).toHaveBeenCalledWith(repoA.path);
        expect(screen.getByTestId('graph-canvas').closest('main')).toHaveAttribute('inert');
        expect(currentState().chatMessages.at(-1)?.content).toBe('early');
        vi.mocked(fetchRepos).mockResolvedValueOnce(listed);
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
      }
      await act(async () => reply);
      expect(currentState().chatMessages.at(-1)?.content).toBe(
        mode === 'active' ? 'early' : 'early late',
      );
      expect(held).toBe('early');
      expect(screen.getByTestId('graph-canvas').closest('main')).not.toHaveAttribute('inert');
      expect(connectToServer).toHaveBeenCalledTimes(mode === 'active' ? 2 : 1);
    },
  );

  it.each([
    ['C:\\Work\\Repo', '\\\\?\\C:\\Work\\Repo'],
    ['\\\\Host\\Share\\Repo', '\\\\?\\UNC\\Host\\Share\\Repo'],
  ])('clears the final bookmark when Windows relists %s as %s', async (path, extended) => {
    const active = { ...repoA, path, repoPath: path };
    const row = { ...active, path: extended, repoPath: extended, id: 'id-a' };
    window.history.replaceState(null, '', '/?repo=' + encodeURIComponent(path));
    const listing = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise).mockResolvedValue([]);
    vi.mocked(connectToServer).mockResolvedValueOnce({ ...connectResultA, repoInfo: active });
    render(<App />);
    await screen.findByTestId('graph-canvas');
    await act(async () => listing.resolve([row]));
    const original = window.location;
    const reload = vi.fn();
    vi.stubGlobal('location', { href: original.href, reload });
    try {
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByTitle('Delete repo-a'));
      });
      expect(deleteRepo).toHaveBeenCalledExactlyOnceWith(extended);
      expect(new URL(original.href).searchParams.has('repo')).toBe(false);
      expect(screen.queryByTestId('graph-canvas')).toBeNull();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['re-analyze', 'delete', 'delete during refresh'])(
    'recognizes an active Windows row when choosing %s',
    async (action) => {
      const active = { ...repoA, path: 'C:\\Work\\Repo', repoPath: 'C:\\Work\\Repo' };
      const row = { ...repoA, path: 'c:\\work\\repo', repoPath: 'c:\\work\\repo' };
      window.history.replaceState(null, '', '/?repo=' + encodeURIComponent(active.path));
      const listing = Promise.withResolvers<BackendRepo[]>();
      const list = vi
        .mocked(fetchRepos)
        .mockReturnValueOnce(listing.promise)
        .mockResolvedValue([row, repoB]);
      const read = vi
        .mocked(connectToServer)
        .mockResolvedValueOnce({ ...connectResultA, repoInfo: active });
      render(<App />);
      await screen.findByTestId('graph-canvas');
      await act(async () => listing.resolve([row, repoB]));
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      if (action !== 're-analyze') {
        const download = Promise.withResolvers<ConnectResult>();
        if (action === 'delete during refresh') {
          read.mockReturnValueOnce(download.promise);
          await act(async () => {
            fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
          });
        }
        list.mockResolvedValue([repoB]);
        await act(async () => {
          fireEvent.click(screen.getByTitle('Delete repo-a'));
        });
        await act(async () => download.resolve({ ...updatedB, repoInfo: active }));
        expect(currentState().currentRepo).toBe(repoB.path);
      } else {
        await act(async () => currentState().sendChatMessage('Explain alpha.ts'));
        const history = currentState().chatMessages;
        expect(history).toHaveLength(2);
        vi.useFakeTimers();
        read.mockRejectedValueOnce(new BackendError('Busy', 429, 'rate_limited', 45000));
        await act(async () => {
          fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
        });
        expect(screen.getByRole('timer')).toHaveTextContent('45s');
        expect(screen.queryByTestId('graph-canvas')).toBeNull();
        read.mockResolvedValueOnce({ ...updatedB, repoInfo: row });
        await waitForGraphRetry();
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
        expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
        expect(currentState().chatMessages).toEqual(history);
      }
    },
  );

  it('keeps a picker graph acquired after publication while the identity is pending', async () => {
    await exploreRepoA();
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(repoB);
    const listing = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise);
    await act(async () => stream.mock.calls[0][2]({ repoName: repoB.name, repoId: 'published' }));
    fireEvent.mouseDown(document.body);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: repoB.name }));
    });
    expect(currentState().currentRepo).toBe(repoB.path);
    act(() => currentState().setSelectedNode(connectResultB.nodes[0]));
    const read = vi
      .mocked(connectToServer)
      .mockRejectedValue(new BackendError('Busy', 429, 'rate_limited'));
    await act(async () => listing.resolve([repoA, { ...repoB, id: 'published' }]));
    expect(read).toHaveBeenCalledTimes(2);
    expect(currentState().selectedNode).toEqual(connectResultB.nodes[0]);
    expect(screen.getByTestId('graph-canvas')).toBeVisible();
  });

  it.each(['older', 'older with immediate status', 'newer'])(
    'checks a delayed publication before replacing a picker read (%s)',
    async (order) => {
      const row = { ...repoB, id: 'b' };
      vi.mocked(fetchRepos).mockResolvedValue([repoA, row]);
      await exploreRepoA();
      const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      vi.mocked(startAnalyze)
        .mockReturnValueOnce(accepted.promise)
        .mockResolvedValueOnce({ jobId: 'second', status: 'running' });
      vi.mocked(streamAnalyzeProgress).mockImplementation((_id, _progress, complete) => {
        queueMicrotask(() => complete({ repoName: row.name, repoId: row.id }));
        return new AbortController();
      });
      await submitRepoUrl(row, true);
      const firstRead = Promise.withResolvers<ConnectResult>();
      const picker = Promise.withResolvers<ConnectResult>();
      const history = Promise.withResolvers<void>();
      const older = order.startsWith('older');
      const immediate = order === 'older with immediate status';
      if (immediate) history.resolve();
      vi.mocked(getAnalyzeStatus).mockImplementation(async (id) => {
        await history.promise;
        return {
          id,
          status: 'complete',
          startedAt: id === 'second' ? 200 : older ? 100 : 300,
          progress: { phase: 'complete', percent: 100, message: '' },
        };
      });
      const read = vi
        .mocked(connectToServer)
        .mockReturnValueOnce(firstRead.promise)
        .mockReturnValueOnce(picker.promise)
        .mockResolvedValue(updatedB);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
      });
      fireEvent.click(screen.getByRole('button', { name: row.name }));
      expect(read.mock.calls[1][2]?.aborted).toBe(true);
      await act(async () => accepted.resolve({ jobId: 'first', status: 'running' }));
      const start = vi
        .mocked(startEmbeddings)
        .mockResolvedValue({ jobId: 'embed', status: 'running' });
      const stream = vi.mocked(streamEmbeddingProgress).mockReturnValue(new AbortController());
      localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
      try {
        await act(async () => picker.resolve(older ? updatedB : connectResultB));
        if (!immediate) expect(screen.queryByTestId('graph-canvas')).toBeNull();
        await act(async () => history.resolve());
        await act(async () => firstRead.resolve(connectResultB));
        expect(start).toHaveBeenCalledExactlyOnceWith(row.path);
      } finally {
        localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
        start.mockReset();
        stream.mockReset();
      }
      expect(getAnalyzeStatus).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
      expect(currentState().viewMode).toBe('exploring');
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
      expect(read).toHaveBeenCalledTimes(older ? 3 : 4);
    },
  );

  it.each([
    'stale',
    'stale with renamed row',
    'stale before list',
    'fresh',
    'fresh at same path',
    'unrelated',
  ])(
    'uses the returned picker path when a dismissed URL publishes during a read (%s)',
    async (version) => {
      const row = {
        ...repoB,
        id: 'old-b',
        name: version === 'stale with renamed row' ? 'former' : repoB.name,
      };
      const alias =
        version === 'fresh at same path'
          ? repoB
          : { ...repoB, path: '/alias/repo-b', repoPath: '/alias/repo-b' };
      const fresh = { ...alias, indexedAt: '2026-12-02T00:00:00Z' };
      const listed = { ...fresh, id: 'new-b' };
      const list = vi.mocked(fetchRepos).mockResolvedValue([{ ...repoA, id: 'old-a' }, row]);
      await exploreRepoA();
      const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      vi.mocked(startAnalyze).mockReturnValueOnce(accepted.promise);
      vi.mocked(streamAnalyzeProgress).mockImplementation((_id, _progress, complete) => {
        queueMicrotask(() => complete({ repoName: listed.name, repoId: listed.id }));
        return new AbortController();
      });
      await submitRepoUrl(alias, true);
      const picker = Promise.withResolvers<ConnectResult>();
      const updated = { ...updatedB, repoInfo: fresh };
      const read = vi
        .mocked(connectToServer)
        .mockReturnValueOnce(picker.promise)
        .mockResolvedValue(updated);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByRole('button', { name: row.name }));
      const unrelated = version === 'unrelated';
      const selected = unrelated ? repoB : alias;
      const listing = Promise.withResolvers<BackendRepo[]>();
      const repos = [{ ...repoA, id: 'new-a' }, listed, ...(unrelated ? [row] : [])];
      list.mockReturnValueOnce(listing.promise);
      await act(async () => accepted.resolve({ jobId: 'url', status: 'running' }));
      if (version !== 'stale before list') await act(async () => listing.resolve(repos));
      observeState.mockClear();
      await act(async () =>
        picker.resolve(
          version.startsWith('fresh') ? updated : { ...connectResultB, repoInfo: selected },
        ),
      );
      if (version === 'stale before list') await act(async () => listing.resolve(repos));
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
      expect(currentState().currentRepo).toBe(selected.path);
      expect(currentState().graph?.nodes).toEqual(
        unrelated ? connectResultB.nodes : updatedB.nodes,
      );
      expect(observeState.mock.calls.some(([state]) => state.graph?.nodes.length === 1)).toBe(
        unrelated,
      );
      expect(read.mock.calls.map((call) => call[3])).toEqual([
        repoA.path,
        row.path,
        ...(version.startsWith('stale') ? [alias.path] : []),
      ]);
    },
  );

  it('shares a rejected publication decision across duplicate observers', async () => {
    const active = { ...repoA, id: 'opaque-a' };
    vi.mocked(fetchRepos).mockResolvedValue([active, repoB]);
    await exploreRepoA();
    const first = { jobId: 'first', status: 'running' as const };
    vi.mocked(startAnalyze)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ jobId: 'next', status: 'running' });
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(active, true);
    await submitRepoUrl(active, true);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    });
    expect(stream).toHaveBeenCalledTimes(2);
    const status = vi.mocked(getAnalyzeStatus);
    status.mockImplementation(async (id) => {
      if (status.mock.calls.length > 2) throw new Error('Status expired');
      return {
        id,
        status: 'complete',
        startedAt: id === 'first' ? 100 : 200,
        progress: { phase: 'complete', percent: 100, message: '' },
      };
    });
    await act(async () => stream.mock.calls[1][2]({ repoId: active.id, repoName: active.name }));
    const canvas = screen.getByTestId('graph-canvas');
    await act(async () => stream.mock.calls[0][2]({ repoId: active.id, repoName: active.name }));
    expect(status).toHaveBeenCalledTimes(2);
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
  });

  it.each(['newer detail', 'newer detail without a cached ID', 'unchanged detail'])(
    'starts embeddings once for a picker with %s during agent setup',
    async (version) => {
      const changed = version !== 'unchanged detail';
      const uncached = version === 'newer detail without a cached ID';
      const first = { ...repoA, id: 'id-a' };
      const list = vi
        .mocked(fetchRepos)
        .mockResolvedValue(uncached ? [first] : [first, { ...repoB, id: 'previous-process' }]);
      await exploreRepoA();
      if (uncached) {
        // With the list down, a confirmed download adds its ID-less detail
        // to the picker. Return to A before submitting the URL for B.
        list.mockRejectedValue(new Error('No list'));
        vi.mocked(fetchRepoInfo).mockResolvedValueOnce(repoA);
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await analyzeLocalFolder({ ...repoB, id: 'published' });
        expect(currentState().currentRepo).toBe(repoB.path);
        expect(currentState().availableRepos.find((row) => row.path === repoB.path)).toEqual(repoB);
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: repoA.name }));
        });
        expect(currentState().currentRepo).toBe(repoA.path);
        vi.mocked(streamAnalyzeProgress).mockClear();
      }
      const context = vi.mocked(buildCodebaseContext).mock.results[0];
      if (context.type !== 'return') throw new Error('Missing context');
      const setup = Promise.withResolvers<void>();
      vi.mocked(buildCodebaseContext).mockReturnValueOnce(setup.promise.then(() => context.value));
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(repoB, true);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      });
      expect(new URLSearchParams(location.search).get('repo')).toBe(repoB.path);
      const detail = changed ? { ...repoB, indexedAt: '2026-12-02T00:00:00Z' } : repoB;
      vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
      vi.mocked(fetchRepoInfo).mockResolvedValue(detail);
      vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: detail });
      const start = vi
        .mocked(startEmbeddings)
        .mockResolvedValueOnce({ jobId: 'only', status: 'running' })
        .mockRejectedValue(new BackendError('Already active', 409, 'server'));
      const progress = vi.mocked(streamEmbeddingProgress).mockReturnValue(new AbortController());
      localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
      try {
        await act(async () =>
          stream.mock.calls[0][2]({ repoName: repoB.name, repoId: 'published' }),
        );
        expect(fetchRepoInfo).toHaveBeenCalledWith(repoB.path);
        expect(start).not.toHaveBeenCalled();
        await act(async () => setup.resolve());
        expect(currentState().graph?.nodes).toEqual((changed ? updatedB : connectResultB).nodes);
        expect(start).toHaveBeenCalledExactlyOnceWith(repoB.path);
        await act(async () => progress.mock.calls[0][2]({}));
        expect(currentState().embeddingStatus).toBe('ready');
      } finally {
        localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
        start.mockReset();
        progress.mockReset();
      }
    },
  );

  it('offers verification retry without cancelling an installed picker graph during agent setup', async () => {
    await exploreRepoA();
    const context = vi.mocked(buildCodebaseContext).mock.results[0];
    if (context.type !== 'return') throw new Error('Missing context');
    const setup = Promise.withResolvers<void>();
    vi.mocked(buildCodebaseContext).mockReturnValueOnce(setup.promise.then(() => context.value));
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(repoB, true);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: repoB.name }));
    });
    expect(new URLSearchParams(location.search).get('repo')).toBe(repoB.path);
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    await act(async () => stream.mock.calls[0][2]({ repoName: repoB.name, repoId: 'published' }));
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    vi.mocked(fetchRepos).mockResolvedValue([repoA, { ...repoB, id: 'published' }]);
    vi.mocked(connectToServer).mockResolvedValue(updatedB);
    await act(async () => {
      fireEvent.click(retry);
      setup.resolve();
    });
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refreshes a newer index published by an earlier submission with no listing', async () => {
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    await exploreRepoA();
    const held = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze)
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce({ jobId: 'picker', status: 'running' });
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    vi.mocked(getAnalyzeStatus).mockImplementation(async (id) => ({
      id,
      status: 'complete',
      startedAt: id === 'picker' ? 100 : 200,
      progress: { phase: 'complete', percent: 100, message: '' },
    }));
    await submitRepoUrl(repoA, true);
    const second = { ...repoA, indexedAt: '2026-12-02T00:00:00Z' };
    const third = { ...repoA, indexedAt: '2026-12-03T00:00:00Z' };
    const read = vi
      .mocked(connectToServer)
      .mockResolvedValueOnce({ ...connectResultA, repoInfo: second })
      .mockResolvedValueOnce({ ...updatedB, repoInfo: third });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    });
    const completion = { repoName: repoA.name, repoId: 'opaque-a' };
    await act(async () => stream.mock.calls[0][2](completion));
    expect(currentState().getInstalledRepo()?.indexedAt).toBe(second.indexedAt);
    vi.mocked(fetchRepoInfo).mockResolvedValue(third);
    await act(async () => held.resolve({ jobId: 'typed', status: 'running' }));
    await act(async () => stream.mock.calls[1][2](completion));
    expect(fetchRepoInfo).toHaveBeenCalledWith(repoA.path);
    expect(
      vi
        .mocked(getAnalyzeStatus)
        .mock.calls.map(([id]) => id)
        .sort(),
    ).toEqual(['picker', 'typed']);
    expect(read.mock.calls.map((call) => call[3])).toEqual([repoA.path, repoA.path, repoA.path]);
    expect(currentState().getInstalledRepo()?.indexedAt).toBe(third.indexedAt);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
  });

  it('starts embeddings after a picker recovers a failed shared download', async () => {
    const target = { ...repoB, id: 'opaque-b' };
    vi.mocked(fetchRepos).mockResolvedValue([repoA, target]);
    await exploreRepoA();
    const held = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    const job = { jobId: 'shared', status: 'running' as const };
    vi.mocked(startAnalyze).mockReturnValueOnce(held.promise).mockResolvedValueOnce(job);
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(target, true);
    await submitRepoUrl(target);
    vi.mocked(connectToServer).mockRejectedValueOnce(new BackendError('Busy', 429, 'rate_limited'));
    vi.useFakeTimers();
    try {
      await act(async () => stream.mock.calls[0][2]({ repoName: target.name, repoId: target.id }));
      await act(async () => vi.advanceTimersByTimeAsync(1200));
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByRole('alert')).toHaveTextContent('429');
    const start = vi
      .mocked(startEmbeddings)
      .mockResolvedValue({ jobId: 'fresh', status: 'running' });
    const embeddings = vi
      .mocked(streamEmbeddingProgress)
      .mockReturnValueOnce(new AbortController());
    localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
    try {
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: target.name }));
      });
      expect(currentState().currentRepo).toBe(target.path);
      await act(async () => held.resolve(job));
      expect(stream).toHaveBeenCalledTimes(1);
      expect(connectToServer).toHaveBeenCalledTimes(3);
      expect(start).toHaveBeenCalledExactlyOnceWith(target.path);
      await act(async () => embeddings.mock.calls[0][2]({}));
      expect(currentState().embeddingStatus).toBe('ready');
    } finally {
      localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
      start.mockReset();
      embeddings.mockReset();
    }
  });

  it.each([
    ['before', repoB.path, repoB.path],
    ['after', repoB.path, repoB.path],
    ['before', '\\\\Host\\Share\\Repo', '//HOST/share/Repo'],
    ['after', '//HOST/share/Repo', '\\\\Host\\Share\\Repo'],
  ])(
    'does not retry a picker throttled %s deletion (%s relisted as %s)',
    async (timing, path, relisted) => {
      vi.mocked(fetchRepos).mockResolvedValueOnce([repoA, { ...repoB, path, repoPath: path }]);
      await exploreRepoA();
      const deletion = Promise.withResolvers<void>();
      const download = Promise.withResolvers<ConnectResult>();
      vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
      vi.mocked(fetchRepos).mockResolvedValue([{ ...repoB, path: relisted, repoPath: relisted }]);
      const read = vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Delete repo-a'));
      fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      vi.useFakeTimers();
      try {
        if (timing === 'after') await act(async () => deletion.resolve());
        await act(async () =>
          download.reject(new BackendError('Busy', 429, 'rate_limited', 45000)),
        );
        await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
        if (timing === 'before') await act(async () => deletion.resolve());
        await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
      } finally {
        vi.useRealTimers();
      }
      expect(read.mock.calls.map((call) => call[3])).toEqual([repoA.path, path]);
      expect(screen.queryByTestId('repo-switcher-trigger')).not.toBeInTheDocument();
      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      expect(new URLSearchParams(location.search).has('repo')).toBe(false);
    },
  );

  it.each([
    ['C:\\Work\\Repo', 'c:\\work\\repo', false],
    ['\\\\Host\\Share\\Repo', '\\\\host\\share\\repo', false],
    ['\\\\Host\\Share\\Repo', '//HOST/share/Repo', false],
    ['C:\\Work\\Repo', 'c:\\work\\repo', true],
    ['\\\\Host\\Share\\Repo', '\\\\host\\share\\repo', true],
    ['\\\\Host\\Share\\Repo', '//HOST/share/Repo', true],
  ] as const)(
    'refreshes a dismissed Windows path %s submitted as %s (opaque ID %s)',
    async (path, submitted, opaque) => {
      const active = { ...repoA, path, repoPath: path };
      const installed = opaque ? { ...active, path: submitted, repoPath: submitted } : active;
      window.history.replaceState(null, '', '/?repo=' + encodeURIComponent(path));
      vi.mocked(fetchRepos).mockResolvedValue([{ ...active, id: 'old-id' }]);
      const read = vi
        .mocked(connectToServer)
        .mockResolvedValueOnce({ ...connectResultA, repoInfo: active })
        .mockResolvedValue({ ...updatedB, repoInfo: installed });
      render(<App />);
      await screen.findByTestId('graph-canvas');
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByText(/analyze a new repository/i));
      fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
      fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: submitted } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
      });
      expect(startAnalyze).toHaveBeenCalledWith({ path: submitted });
      fireEvent.mouseDown(document.body);
      vi.mocked(fetchRepos).mockResolvedValue([{ ...installed, id: 'new-id' }]);
      await act(async () =>
        stream.mock.calls[0][2](
          opaque ? { repoId: 'new-id', repoName: active.name } : { repoPath: submitted },
        ),
      );
      expect(read.mock.calls.map((call) => call[3])).toEqual([path, path]);
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
      expect(new URLSearchParams(location.search).get('repo')).toBe(installed.path);
    },
  );

  it.each(['path', 'opaque ID'])(
    'refreshes a picker selection when its Windows spelling changes (%s)',
    async (frame) => {
      const path = 'c:\\work\\repo';
      const canonical = 'C:\\Work\\Repo';
      const selected = { ...repoB, path, repoPath: path, id: 'old-id' };
      const installed = { ...repoB, path: canonical, repoPath: canonical };
      const list = vi.mocked(fetchRepos).mockResolvedValue([repoA, selected]);
      await exploreRepoA();
      const read = vi
        .mocked(connectToServer)
        .mockResolvedValueOnce({ ...connectResultB, repoInfo: installed })
        .mockResolvedValue({ ...updatedB, repoInfo: installed });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      });
      expect(read.mock.lastCall?.[3]).toBe(path);
      const session = currentState().getRepoSession();
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByText(/analyze a new repository/i));
      fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
      fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: canonical } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
      });
      fireEvent.mouseDown(document.body);
      list.mockResolvedValue([repoA, { ...installed, id: 'new-id' }]);
      await act(async () =>
        stream.mock.calls[0][2](
          frame === 'path'
            ? { repoPath: canonical }
            : { repoId: 'new-id', repoName: installed.name },
        ),
      );
      expect(read).toHaveBeenCalledTimes(3);
      expect(currentState().getRepoSession()).toBeGreaterThan(session);
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
      expect(new URLSearchParams(location.search).get('repo')).toBe(canonical);
    },
  );

  it.each([
    [repoA.path, repoA.path],
    ['\\\\Host\\Share\\Repo', '//HOST/share/Repo'],
    ['//HOST/share/Repo', '\\\\Host\\Share\\Repo'],
  ])(
    'discards a delayed identity for a deleted index before the fallback list arrives (%s relisted as %s)',
    async (path, relisted) => {
      const list = vi.mocked(fetchRepos).mockRejectedValueOnce(new Error('No initial list'));
      if (path === repoA.path) await exploreRepoA();
      else {
        window.history.replaceState(null, '', '/?repo=' + encodeURIComponent(path));
        vi.mocked(connectToServer).mockResolvedValueOnce({
          ...connectResultA,
          repoInfo: { ...repoA, path, repoPath: path },
        });
        render(<App />);
        await screen.findByTestId('graph-canvas');
      }
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(repoA, true);
      const identity = Promise.withResolvers<BackendRepo[]>();
      const fallback = Promise.withResolvers<BackendRepo[]>();
      list.mockReturnValueOnce(identity.promise).mockReturnValueOnce(fallback.promise);
      await act(async () => stream.mock.calls[0][2]({ repoName: repoA.name, repoId: 'removed' }));
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByTitle('Delete repo-a'));
      });
      expect(deleteRepo).toHaveBeenCalledWith(path);
      await act(async () =>
        identity.resolve([{ ...repoA, path: relisted, repoPath: relisted, id: 'removed' }, repoB]),
      );
      expect(connectToServer).toHaveBeenCalledTimes(1);
      await act(async () => fallback.resolve([repoB]));
      expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
        path,
        repoB.path,
      ]);
      expect(currentState().currentRepo).toBe(repoB.path);
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
    },
  );

  it.each([
    ['picker', 'analysis'],
    ['picker', 'picker'],
    ['analysis', 'analysis'],
    ['analysis', 'picker'],
  ] as const)(
    'preserves another index’s %s throttle after a successful %s',
    async (first, mode) => {
      const list = vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
      await exploreRepoA();
      const target = mode === 'analysis' ? repoA : repoC;
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'first', status: 'running' });
      const read = vi
        .mocked(connectToServer)
        .mockRejectedValueOnce(new BackendError('Busy', 429, 'rate_limited', 45000))
        .mockResolvedValueOnce({ ...connectResultA, repoInfo: target });
      vi.useFakeTimers();
      try {
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await act(async () => {
          fireEvent.click(
            first === 'analysis'
              ? screen.getByTitle('Re-analyze repo-b')
              : screen.getByRole('button', { name: repoB.name }),
          );
        });
        if (first === 'analysis') {
          expect(screen.getByRole('timer')).toHaveTextContent('45s');
          fireEvent.mouseDown(document.body);
        }
        await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await act(async () => {
          fireEvent.click(
            mode === 'analysis'
              ? screen.getByTitle('Re-analyze repo-a')
              : screen.getByRole('button', { name: repoC.name }),
          );
        });
        expect(currentState().currentRepo).toBe(target.path);
        fireEvent.mouseDown(document.body);
        list.mockResolvedValue([repoB]);
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await act(async () => {
          fireEvent.click(screen.getByTitle('Delete ' + target.name));
        });
        expect(read.mock.calls.map((call) => call[3])).toEqual([
          repoA.path,
          repoB.path,
          target.path,
        ]);
        expect(screen.queryByTestId('graph-canvas')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['expired', 'another server'])(
    'scopes a picker throttle during a later deletion (%s)',
    async (mode) => {
      const original = getBackendUrl();
      const other = 'http://127.0.0.1:14589';
      const next = { ...repoA, name: 'repo-d', path: '/other/repo-d', repoPath: '/other/repo-d' };
      const list = vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
      await exploreRepoA();
      const busy = new BackendError('Busy', 429, 'rate_limited', 45000);
      const read = vi.mocked(connectToServer).mockRejectedValueOnce(busy);
      vi.useFakeTimers();
      try {
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: repoB.name }));
        });
        await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
        if (mode === 'expired') {
          await act(async () => vi.advanceTimersByTimeAsync(45000));
          list.mockResolvedValue([repoB]);
        } else {
          read.mockRejectedValueOnce(busy);
          fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
          await act(async () => {
            fireEvent.click(screen.getByTitle('Re-analyze repo-c'));
          });
          expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
          fireEvent.mouseDown(document.body);
          localStorage.setItem('gitnexus-backend-url', other);
          list.mockResolvedValueOnce([repoB, repoC]).mockResolvedValue([next]);
        }
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await act(async () => {
          fireEvent.click(screen.getByTitle('Delete repo-a'));
        });
        if (mode === 'expired') {
          expect(read.mock.calls.map((call) => call[3])).toEqual([
            repoA.path,
            repoB.path,
            repoB.path,
          ]);
          expect(currentState().currentRepo).toBe(repoB.path);
        } else {
          await act(async () => vi.advanceTimersByTimeAsync(1200));
          await act(async () => vi.advanceTimersByTimeAsync(300));
          read.mockResolvedValueOnce({ ...connectResultB, repoInfo: next });
          await act(async () => {
            fireEvent.click(screen.getAllByTestId('landing-repo-card')[0]);
          });
          expect(currentState().serverBaseUrl).toBe(other);
          expect(currentState().currentRepo).toBe(next.path);
          expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
        }
      } finally {
        vi.useRealTimers();
        localStorage.removeItem('gitnexus-backend-url');
        setBackendUrl(original);
      }
    },
  );

  it.each(['upload', 'throttled upload', 'throttled URL'])(
    'recovers the exact destination after a failed listing for %s',
    async (mode) => {
      const upload = mode !== 'throttled URL';
      const throttled = mode !== 'upload';
      const destination = { ...repoB, id: 'opaque-b' };
      const sibling = { ...repoC, name: repoB.name, id: 'opaque-c' };
      const list = vi.mocked(fetchRepos).mockResolvedValueOnce([repoA]);
      await exploreRepoA();
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      if (upload) {
        vi.mocked(uploadFolder).mockResolvedValue({ jobId: 'upload', status: 'running' });
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        fireEvent.click(screen.getByText(/analyze a new repository/i));
        fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
        const file = new File(['export const b = 2'], 'b.ts');
        Object.defineProperty(file, 'webkitRelativePath', { value: 'repo-b/b.ts' });
        await act(async () => {
          fireEvent.change(screen.getByTestId('folder-upload-input'), {
            target: { files: [file] },
          });
        });
      } else await submitRepoUrl(destination);
      expect(stream).toHaveBeenCalledTimes(1);
      list
        .mockRejectedValueOnce(
          throttled ? new BackendError('Busy', 429, 'rate_limited', 45000) : new Error('No list'),
        )
        .mockResolvedValue([repoA, sibling, destination]);
      vi.useFakeTimers();
      try {
        await act(async () =>
          stream.mock.calls[0][2]({ repoId: destination.id, repoName: destination.name }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(1200));
        if (throttled) {
          expect(list).toHaveBeenCalledTimes(2);
          expect(connectToServer).toHaveBeenCalledTimes(1);
          expect(screen.getByRole('timer')).toHaveTextContent('44s');
          const retry = screen.getByRole('button', { name: 'Retry' });
          expect(retry).toBeDisabled();
          fireEvent.click(retry);
          await act(async () => vi.advanceTimersByTimeAsync(43_800));
          expect(retry).toBeEnabled();
          expect(list).toHaveBeenCalledTimes(2);
          fireEvent.mouseDown(retry);
          await act(async () => {
            fireEvent.click(retry);
          });
        }
        expect(list).toHaveBeenCalledTimes(3);
        expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
          repoA.path,
          destination.path,
        ]);
        expect(currentState().currentRepo).toBe(destination.path);
        expect(upload ? uploadFolder : startAnalyze).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['full', 'chatOnly'])('resets the previous session on Analyze New (%s)', async (mode) => {
    const previous = await exploreRepoA();
    if (mode === 'chatOnly') {
      vi.mocked(connectToServer).mockResolvedValueOnce({
        ...connectResultB,
        repoInfo: { ...repoB, stats: { nodes: 300_000 } },
        nodes: [],
        graphSkipped: true,
      });
    }

    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder();

    await expectFreshSession(previous, repoB);
    expect(screen.getByTestId('repo-switcher-trigger')).toHaveTextContent(repoB.name);
    expect(currentState().graphMode).toBe(mode);
    expect(currentState().chatOnlyNodeCount).toBe(mode === 'chatOnly' ? 300_000 : null);
    expect(currentState().chatMessages).toEqual([]);
  });

  it.each(['pending', 'unavailable'])(
    'retires the active index on Analyze New while the repo list is %s',
    async (listing) => {
      const active = { ...repoA, id: 'opaque-a' };
      const repos = [{ ...repoB, name: repoA.name, id: 'opaque-b' }, active];
      if (listing === 'unavailable') {
        // A deep link can load /api/repo without ever receiving a picker ID.
        vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
      } else {
        vi.mocked(fetchRepos).mockResolvedValue(repos);
      }
      await exploreRepoA();
      const pending = Promise.withResolvers<BackendRepo[]>();
      if (listing === 'pending') vi.mocked(fetchRepos).mockReturnValueOnce(pending.promise);
      vi.mocked(connectToServer).mockRejectedValue(new Error('Graph unavailable'));
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(
        active,
        listing === 'pending' ? '/alias/repo-a' : repoA.path + '/src/..',
      );
      expect(connectToServer).toHaveBeenCalledTimes(2);
      expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repoA.path);
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to load graph');
      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      expect(new URLSearchParams(window.location.search).has('skipGraph')).toBe(false);
      await act(async () => pending.resolve(repos));
    },
  );

  it('retires a replaced graph even if the user clicks outside the success sheet', async () => {
    const active = { ...repoA, id: 'opaque-a' };
    vi.mocked(fetchRepos).mockResolvedValue([active, repoB]);
    await exploreRepoA();
    vi.mocked(connectToServer).mockRejectedValue(new Error('Graph unavailable'));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(active, active.path, true);
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load graph');
  });

  it('refreshes a dismissed analysis once the server identifies the active path', async () => {
    const active = { ...repoA, id: 'opaque-a' };
    vi.mocked(fetchRepos).mockRejectedValueOnce(new Error('List unavailable'));
    await exploreRepoA();
    const listing = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise);
    vi.mocked(connectToServer).mockRejectedValue(new Error('Graph unavailable'));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(active, '/alias/repo-a', true);
    await act(async () => listing.resolve([active, repoB]));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(active.path);
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load graph');
  });

  it.each(['confirmed', 'late listing', 'dismissed', 'download failed'])(
    'handles a listed local destination while the old detail is unavailable (%s)',
    async (outcome) => {
      const previous = { ...repoA, id: 'old-id' };
      const detail = { ...repoB, name: repoA.name };
      const next = { ...detail, id: 'new-id' };
      const list = vi.mocked(fetchRepos).mockResolvedValue([previous]);
      const { canvas } = await exploreRepoA();
      const listing = Promise.withResolvers<BackendRepo[]>();
      list.mockResolvedValue([previous, next]);
      if (outcome === 'late listing') list.mockReturnValueOnce(listing.promise);
      const read = vi
        .mocked(connectToServer)
        .mockResolvedValue({ ...connectResultB, repoInfo: detail });
      if (outcome === 'download failed') read.mockRejectedValue(new Error('Unavailable'));
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(next, next.path, outcome === 'dismissed');
      if (outcome === 'late listing') await act(async () => listing.resolve([previous, next]));
      expect(startAnalyze).toHaveBeenCalledTimes(1);
      expect(read.mock.calls.map((call) => call[3])).toEqual(
        outcome === 'dismissed' ? [repoA.path] : [repoA.path, next.path],
      );
      if (outcome === 'dismissed' || outcome === 'download failed') {
        expect(canvas.closest('main')).toHaveAttribute('inert');
        const retry = screen.getByRole('button', { name: 'Retry' });
        expect(retry).toBeVisible();
        if (outcome === 'download failed') {
          read.mockResolvedValue({ ...connectResultB, repoInfo: detail });
          await act(async () => {
            fireEvent.click(retry);
          });
          expect(read.mock.calls.map((call) => call[3])).toEqual([
            repoA.path,
            next.path,
            next.path,
          ]);
          expect(startAnalyze).toHaveBeenCalledTimes(1);
        }
      }
      if (outcome !== 'dismissed') {
        expect(currentState().currentRepo).toBe(next.path);
        expect(currentState().chatMessages).toEqual([]);
        expect(screen.queryByRole('alert')).toBeNull();
      }
    },
  );

  it.each(['active row', 'failed switch', 'reanalysis', 'another branch'])(
    'keeps the verified picker paths through %s',
    async (mode) => {
      const row = { ...repoB, id: 'old-b' };
      const alias = { ...repoB, path: '/alias/repo-b', repoPath: '/alias/repo-b' };
      const list = vi.mocked(fetchRepos).mockResolvedValue([{ ...repoA, id: 'old-a' }, row]);
      await exploreRepoA();
      const read = vi
        .mocked(connectToServer)
        .mockResolvedValueOnce({ ...connectResultB, repoInfo: alias });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: row.name }));
      });
      expect(currentState().currentRepo).toBe(alias.path);
      const fresh = { indexedAt: '2026-12-02T00:00:00Z' };
      if (mode === 'reanalysis' || mode === 'another branch') {
        await act(async () => currentState().sendChatMessage('Explain beta.ts'));
        const history = currentState().chatMessages;
        expect(history).toHaveLength(2);
        sessionStorage.clear();
        const info = {
          ...repoB,
          ...fresh,
          ...(mode === 'another branch' ? { branch: 'release' } : {}),
        };
        read.mockResolvedValue({ ...updatedB, repoInfo: info });
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await act(async () => {
          fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
        });
        expect(startAnalyze).toHaveBeenCalledExactlyOnceWith({ path: row.path, force: true });
        expect(currentState().currentRepo).toBe(row.path);
        expect(currentState().chatMessages).toEqual(mode === 'reanalysis' ? history : []);
      } else {
        const listing = Promise.withResolvers<BackendRepo[]>();
        const published = { ...alias, ...fresh, id: 'new-b' };
        list.mockReturnValueOnce(listing.promise);
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        await analyzeLocalFolder(published, alias.path, true);
        expect(screen.getByTestId('graph-canvas').closest('main')).toHaveAttribute('inert');
        read.mockRejectedValue(new Error('Switch failed'));
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        const rows = screen.getAllByTestId('repo-switcher-row');
        const button = within(rows[mode === 'active row' ? 1 : 0]).getAllByRole('button')[0];
        vi.useFakeTimers();
        try {
          await act(async () => {
            fireEvent.click(button);
          });
          await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS));
        } finally {
          vi.useRealTimers();
        }
        read.mockResolvedValue({ ...updatedB, repoInfo: { ...alias, ...fresh } });
        await act(async () => listing.resolve([{ ...repoA, id: 'new-a' }, published]));
        expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
        expect(rows[1]).toHaveAttribute('data-active', 'true');
        expect(read.mock.calls.map((call) => call[3])).toEqual([
          repoA.path,
          row.path,
          ...(mode === 'failed switch' ? [repoA.path] : []),
          alias.path,
        ]);
      }
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
    },
  );

  it('deletes the server-resolved alias after selecting a stale picker row', async () => {
    // The cached rows predate the server restart, so both IDs change.
    const first = { ...repoA, id: 'new-a' };
    const old = { ...repoB, id: 'old-b' };
    const alias = { ...repoB, path: '/alias/repo-b', repoPath: '/alias/repo-b' };
    const listed = { ...alias, id: 'new-b' };
    const list = vi.mocked(fetchRepos).mockResolvedValue([{ ...repoA, id: 'old-a' }, old]);
    await exploreRepoA();
    const listing = Promise.withResolvers<BackendRepo[]>();
    list.mockReturnValueOnce(listing.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(listed, listed.path, true);
    vi.mocked(connectToServer).mockResolvedValueOnce({ ...connectResultB, repoInfo: alias });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: old.name }));
    });
    expect(new URLSearchParams(location.search).get('repo')).toBe(alias.path);
    expect(currentState().currentRepo).toBe(alias.path);
    expect(currentState().isCurrentRepo(old.path)).toBe(true);
    expect(currentState().isCurrentRepo(alias.path)).toBe(true);
    expect(currentState().isCurrentRepo(old.name)).toBe(false);
    await act(async () => listing.resolve([first, listed]));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    list.mockResolvedValue([first]);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Delete repo-b'));
    });
    expect(deleteRepo).toHaveBeenCalledExactlyOnceWith(alias.path);
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(currentState().isCurrentRepo(old.path)).toBe(false);
    expect(currentState().isCurrentRepo(alias.path)).toBe(false);
    expect(new URLSearchParams(location.search).get('repo')).toBe(repoA.path);
    expect(currentState().graph?.nodes).toEqual(connectResultA.nodes);
  });

  it.each(['same index', 'another branch'])(
    'restores chat after an installed selector resolves to an alias (%s)',
    async (kind) => {
      const alias = {
        ...repoA,
        path: '/alias/repo-a',
        repoPath: '/alias/repo-a',
        indexedAt: '2026-12-02T00:00:00Z',
        ...(kind === 'another branch' ? { branch: 'release' } : {}),
      };
      const list = vi.mocked(fetchRepos).mockResolvedValue([{ ...repoA, id: 'old-id' }]);
      const { history } = await exploreRepoA();
      sessionStorage.clear();
      const next = { ...alias, id: 'new-id' };
      list.mockResolvedValue([next]);
      vi.mocked(fetchRepoInfo).mockResolvedValue(alias);
      vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: alias });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(next, next.path, true);
      expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repoA.path);
      expect(currentState().currentRepo).toBe(alias.path);
      expect(currentState().chatMessages).toEqual(kind === 'same index' ? history : []);
      act(() => currentState().restoreChatHistory('http://localhost:4749', repoA.path));
      expect(currentState().chatMessages).toEqual([]);
    },
  );

  it.each(['alias', 'distinct'])(
    'checks a dismissed local analysis when only the listing is available (%s)',
    async (kind) => {
      const alias = {
        ...repoA,
        path: '/alias/repo-a',
        repoPath: '/alias/repo-a',
        indexedAt: '2026-12-02T00:00:00Z',
      };
      const listed = { ...alias, id: 'new-id' };
      const list = vi.mocked(fetchRepos).mockResolvedValue([{ ...repoA, id: 'old-id' }, repoB]);
      const { canvas } = await exploreRepoA();
      const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      vi.mocked(startAnalyze).mockReturnValueOnce(accepted.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(listed, listed.path, true);
      list.mockResolvedValue(kind === 'alias' ? [listed] : [{ ...repoA, id: 'current-a' }, listed]);
      await act(async () => accepted.resolve({ jobId: 'alias', status: 'running' }));
      expect(fetchRepoInfo).toHaveBeenCalledWith(repoA.path);
      expect(canvas.closest('main')).toHaveAttribute('inert');
      const detail = kind === 'alias' ? alias : repoA;
      vi.mocked(fetchRepoInfo).mockResolvedValue(detail);
      vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: detail });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      });
      expect(startAnalyze).toHaveBeenCalledTimes(1);
      expect(connectToServer).toHaveBeenCalledTimes(kind === 'alias' ? 2 : 1);
      expect(currentState().graph?.nodes).toEqual(
        (kind === 'alias' ? updatedB : connectResultA).nodes,
      );
      if (kind === 'distinct') expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    },
  );

  it('keeps an unconfirmed alias blocked and preserves focus across failed retries', async () => {
    const active = { ...repoA, id: 'id-a' };
    const latest = { ...repoA, indexedAt: '2026-12-02T00:00:00Z' };
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    vi.mocked(fetchRepoInfo).mockResolvedValueOnce(latest);
    const { canvas } = await exploreRepoA();
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(active, '/alias/repo-a', true);
    expect(vi.mocked(fetchRepoInfo).mock.calls.map(([path]) => path)).toEqual([
      repoA.path,
      '/alias/repo-a',
    ]);
    expect(canvas.closest('main')).toHaveAttribute('inert');
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    const listing = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise);
    fireEvent.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    await act(async () => listing.reject(new Error('Still unavailable')));
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    expect(canvas).not.toBeVisible();
    vi.mocked(fetchRepoInfo).mockResolvedValue(latest);
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(startAnalyze).toHaveBeenCalledTimes(1);
    expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
      repoA.path,
      repoA.path,
    ]);
    expect(screen.getByTestId('graph-canvas')).not.toBe(canvas);
  });

  it.each(['backend', 'query service'])(
    'clears a completed cell before and after A’s delayed %s probe',
    async (stage) => {
      render(<App />);
      await screen.findByTestId('graph-canvas');
      await waitFor(() => expect(currentState().queryReadiness).toBe('ready'));
      const query = vi.mocked(runQuery).mockResolvedValueOnce([{ answer: 42 }]);
      const open = () =>
        fireEvent.click(screen.getByRole('button', { name: 'Query', exact: true }));
      open();
      fireEvent.change(
        screen.getByPlaceholderText('MATCH (n:Function) RETURN n.name, n.filePath LIMIT 10'),
        {
          target: { value: 'RETURN 42 AS answer' },
        },
      );
      const run = screen.getByRole('button', { name: /^Run/ });
      fireEvent.click(run);
      expect(await screen.findByRole('cell', { name: '42' })).toBeVisible();
      const probe = Promise.withResolvers<void>();
      if (stage === 'backend')
        vi.mocked(probeBackendStatus).mockImplementationOnce(async () => {
          await probe.promise;
          return 'ok' as const;
        });
      else
        vi.mocked(probeQueryService).mockImplementationOnce(async () => {
          await probe.promise;
          return { status: 'ready' } as const;
        });
      await act(async () => {
        fireEvent.click(run);
      });
      expect(run).toBeDisabled();
      expect(currentState().queryReadiness).toBe('checking');
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
      await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
      await waitFor(() => expect(currentState().queryReadiness).toBe('ready'));
      fireEvent.mouseDown(document.body);
      open();
      expect(screen.queryByRole('cell', { name: '42' })).not.toBeInTheDocument();
      expect(currentState().queryResult).toBeNull();
      await act(async () => probe.resolve());
      expect(screen.queryByRole('cell', { name: '42' })).not.toBeInTheDocument();
      expect(currentState().queryResult).toBeNull();
      expect(query).toHaveBeenCalledExactlyOnceWith(
        'RETURN 42 AS answer',
        repoA.path,
        expect.any(Function),
      );
      expect(currentState().queryReadiness).toBe('ready');
      expect(currentState().currentRepo).toBe(repoB.path);
    },
  );

  it('can cancel a failed picker while its new publication remains unidentified', async () => {
    vi.mocked(fetchRepos)
      .mockResolvedValueOnce([repoA, repoB])
      .mockRejectedValue(new Error('No list'));
    await exploreRepoA();
    const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    const picker = Promise.withResolvers<ConnectResult>();
    vi.mocked(startAnalyze).mockReturnValueOnce(accepted.promise);
    const stream = vi
      .mocked(streamAnalyzeProgress)
      .mockImplementationOnce(() => new AbortController());
    const read = vi.mocked(connectToServer).mockReturnValueOnce(picker.promise);
    await submitRepoUrl(repoB, true);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByText(repoB.name));
    const signal = read.mock.lastCall?.[2];
    await act(async () => accepted.resolve({ jobId: 'published', status: 'running' }));
    await act(async () => stream.mock.calls[0][2]({ repoName: repoB.name, repoId: 'new-id' }));
    await act(async () => picker.reject(new Error('Picker unavailable')));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    expect(signal?.aborted).toBe(true);
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(screen.getByTestId('graph-canvas')).toBeVisible();
    expect(screen.getByTestId('repo-switcher-trigger')).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('installs a later analysis after retrying the previous download', async () => {
    await exploreRepoA();
    vi.mocked(connectToServer).mockRejectedValueOnce(new Error('A unavailable'));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const started = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(started.promise);
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    expect(startAnalyze).toHaveBeenCalledTimes(2);
    fireEvent.click(retry);
    await screen.findByTestId('graph-canvas');
    expect(currentState().graph?.nodes).toEqual(connectResultA.nodes);
    const replacement = { ...updatedB, repoInfo: repoA };
    vi.mocked(connectToServer).mockResolvedValue(replacement);
    await act(async () => started.resolve({ jobId: 'second', status: 'running' }));
    expect(connectToServer).toHaveBeenCalledTimes(4);
    expect(currentState().graph?.nodes).toEqual(replacement.nodes);
    expect(currentState().graph?.relationships).toEqual(replacement.relationships);
  });

  it.each([
    'before',
    'before with a new ID',
    'before the picker fails',
    'after',
    'rejected after a failed switch',
  ])('starts embeddings once when a dismissed picker analysis settles (%s)', async (timing) => {
    const rejected = timing === 'rejected after a failed switch';
    const target = { ...repoB, id: 'id-b' };
    vi.mocked(fetchRepos).mockResolvedValue([repoA, target]);
    await exploreRepoA();
    const started = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    const picker = Promise.withResolvers<ConnectResult>();
    vi.mocked(startAnalyze).mockReturnValueOnce(started.promise);
    vi.mocked(connectToServer).mockReturnValueOnce(picker.promise).mockResolvedValue(updatedB);
    const newId = timing === 'before with a new ID';
    if (newId) {
      vi.mocked(fetchRepos).mockRejectedValue(new Error('Listing unavailable'));
      vi.mocked(fetchRepoInfo).mockResolvedValue({
        ...target,
        id: 'replacement',
        indexedAt: '2026-12-02T00:00:00Z',
      });
      vi.mocked(streamAnalyzeProgress).mockImplementationOnce((_id, _progress, complete) => {
        queueMicrotask(() => complete({ repoName: target.name, repoId: 'replacement' }));
        return new AbortController();
      });
      await submitRepoUrl(target, true);
    } else {
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(target, target.path, true);
    }
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByText(target.name));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    const embedding = Promise.withResolvers<Awaited<ReturnType<typeof startEmbeddings>>>();
    const start = vi
      .mocked(startEmbeddings)
      .mockReturnValueOnce(embedding.promise)
      .mockRejectedValue(new BackendError('Already active', 409, 'server'));
    const stream = vi.mocked(streamEmbeddingProgress).mockReturnValueOnce(new AbortController());
    localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
    try {
      const publish = async () =>
        act(async () => started.resolve({ jobId: 'typed', status: 'running' }));
      if (timing.startsWith('before')) await publish();
      vi.mocked(buildCodebaseContext).mockClear();
      if (timing === 'before the picker fails') {
        await act(async () => picker.reject(new BackendError('Old read failed', 503, 'server')));
      } else {
        await act(async () => picker.resolve(connectResultB));
      }
      if (newId) expect(fetchRepoInfo).toHaveBeenCalledWith(target.path);
      if (timing.startsWith('before')) {
        expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
          repoA.path,
          target.path,
          target.path,
        ]);
        expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
        expect(buildCodebaseContext).toHaveBeenCalledTimes(1);
      }
      if (timing === 'after') await publish();
      if (rejected) {
        expect(start).not.toHaveBeenCalled();
        vi.mocked(connectToServer).mockRejectedValueOnce(new Error('Cannot return to A'));
        vi.useFakeTimers();
        try {
          fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
          await act(async () => {
            fireEvent.click(screen.getByText(repoA.name));
          });
          await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS));
          await act(async () => started.reject(new Error('Analysis rejected')));
        } finally {
          vi.useRealTimers();
        }
      }
      expect(streamAnalyzeProgress).toHaveBeenCalledTimes(rejected ? 0 : 1);
      await act(async () => embedding.resolve({ jobId: 'fresh', status: 'running' }));
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(target.path);
      expect(stream).toHaveBeenCalledTimes(1);
      await act(async () => stream.mock.calls[0][2]({}));
      expect(currentState().embeddingStatus).toBe('ready');
    } finally {
      localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
      start.mockReset();
      stream.mockReset();
      vi.mocked(streamAnalyzeProgress).mockReset();
    }
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(currentState().currentRepo).toBe(target.path);
    const expected = rejected ? connectResultB : updatedB;
    expect(currentState().graph?.nodes).toEqual(expected.nodes);
    expect(currentState().graph?.relationships).toEqual(expected.relationships);
  });

  it.each([
    'new publication',
    'unrelated deletion',
    'late notification',
    'failed picker',
    'fallback retry',
    'return',
    'pending graph',
  ])('checks server order for a delayed submission (%s)', async (delivery) => {
    const active = { ...repoA, id: 'id-a' };
    vi.mocked(fetchRepos).mockResolvedValue([active, repoB]);
    await exploreRepoA();
    const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze)
      .mockReturnValueOnce(accepted.promise)
      .mockResolvedValueOnce({ jobId: 'picker', status: 'running' });
    const fresh = delivery !== 'late notification';
    const retry = delivery === 'fallback retry';
    const failedSwitch = delivery === 'failed picker';
    const returning = delivery === 'return' ? Promise.withResolvers<ConnectResult>() : null;
    const pending = delivery === 'pending graph' ? Promise.withResolvers<ConnectResult>() : null;
    const deleting = delivery === 'unrelated deletion';
    const installed =
      delivery === 'new publication' || delivery === 'late notification' || deleting;
    const history = Promise.withResolvers<void>();
    if (!failedSwitch && !pending && !installed) history.resolve();
    vi.mocked(getAnalyzeStatus).mockImplementation(async (id) => {
      await history.promise;
      return {
        id,
        status: 'complete',
        startedAt: id === 'picker' ? 200 : fresh ? 400 : 100,
        progress: { phase: 'complete', percent: 100, message: '' },
      };
    });
    vi.mocked(streamAnalyzeProgress).mockImplementation((_id, _progress, complete) => {
      queueMicrotask(() => complete({ repoId: active.id, repoName: active.name }));
      return new AbortController();
    });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(active, active.path, true);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    if (returning) {
      await act(async () => {
        fireEvent.click(screen.getByText(repoB.name));
      });
      expect(currentState().currentRepo).toBe(repoB.path);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      vi.mocked(connectToServer).mockReturnValueOnce(returning.promise);
    }
    const unavailable = new BackendError('Busy', 429, 'rate_limited');
    if (pending) vi.mocked(connectToServer).mockReturnValueOnce(pending.promise);
    if (retry) vi.mocked(connectToServer).mockRejectedValueOnce(unavailable);
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    });
    if (retry) {
      vi.mocked(connectToServer).mockRejectedValueOnce(unavailable);
      await act(async () => {
        fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
      });
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    }
    if (!pending) await screen.findByTestId('graph-canvas');
    expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(active.path);
    vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: active });
    if (installed) act(() => currentState().setSelectedNode(connectResultA.nodes[0]));
    const canvas = screen.queryByTestId('graph-canvas');
    if (canvas && !fresh) {
      canvas.tabIndex = 0;
      canvas.focus();
    }
    await act(async () => accepted.resolve({ jobId: 'typed', status: 'running' }));
    if (installed) {
      expect(getAnalyzeStatus).toHaveBeenCalledTimes(2);
      expect(canvas).not.toBeVisible();
      expect(canvas?.closest('main')).toHaveAttribute('inert');
      canvas?.blur(); // JSDOM does not implement inert's native focus loss.
      const search = screen.getByPlaceholderText(/search nodes/i);
      expect(search).toBeDisabled();
      fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
      expect(search).not.toHaveFocus();
      if (deleting) {
        const download = Promise.withResolvers<ConnectResult>();
        vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
        await act(async () => {
          fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
        });
        expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repoB.path);
        vi.mocked(fetchRepos).mockResolvedValue([active]);
        await act(async () => {
          fireEvent.click(screen.getByTitle('Delete repo-b'));
        });
        await act(async () => download.resolve(connectResultB));
        expect(canvas).not.toBeVisible();
      }
      await act(async () => history.resolve());
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
      if (!fresh) {
        expect(screen.getByTestId('graph-canvas')).toBe(canvas);
        expect(canvas).toHaveFocus();
      }
      expect(search).toBeEnabled();
      fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
      expect(search).toHaveFocus();
      expect(currentState().selectedNode === null).toBe(fresh);
    }
    if (pending) {
      expect(getAnalyzeStatus).toHaveBeenCalledTimes(2);
      vi.mocked(buildCodebaseContext).mockClear();
      await act(async () => pending.resolve(connectResultA));
      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      expect(buildCodebaseContext).not.toHaveBeenCalled();
      await act(async () => history.resolve());
    }
    if (failedSwitch) {
      expect(getAnalyzeStatus).toHaveBeenCalledTimes(2);
      vi.mocked(connectToServer).mockRejectedValueOnce(new Error('Cannot open B'));
      vi.useFakeTimers();
      try {
        await act(async () => {
          fireEvent.click(screen.getByText(repoB.name));
        });
        await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS));
        await act(async () => history.resolve());
      } finally {
        vi.useRealTimers();
      }
    }
    if (returning) await act(async () => returning.resolve(connectResultA));
    const expected = [active.path];
    if (returning) expected.push(repoB.path);
    expected.push(active.path);
    if (retry) expected.push(repoB.path, active.path);
    if (failedSwitch || deleting) expected.push(repoB.path);
    if (fresh) expected.push(active.path);
    expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual(expected);
    expect(currentState().graph?.nodes).toEqual((fresh ? updatedB : connectResultA).nodes);
    expect(currentState().currentRepo).toBe(active.path);
  });

  it('opens a confirmed publication after an overlapping graph download fails', async () => {
    const target = { ...repoB, id: 'id-b' };
    vi.mocked(fetchRepos).mockResolvedValue([repoA, target]);
    await exploreRepoA();
    const first = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer)
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new BackendError('Busy', 429, 'rate_limited'))
      .mockResolvedValue(updatedB);
    vi.mocked(startAnalyze)
      .mockResolvedValueOnce({ jobId: 'first', status: 'running' })
      .mockResolvedValueOnce({ jobId: 'earlier', status: 'running' })
      .mockResolvedValueOnce({ jobId: 'latest', status: 'running' });
    vi.mocked(getAnalyzeStatus).mockImplementation(async (id) => ({
      id,
      status: 'complete',
      startedAt: id === 'latest' ? 300 : 200,
      progress: { phase: 'complete', percent: 100, message: '' },
    }));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    const submit = async () => {
      fireEvent.click(screen.getByText(/analyze a new repository/i));
      fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
      fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: target.path } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
      });
    };
    await submit();
    fireEvent.mouseDown(document.body);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await submit();
    const result = { repoId: target.id, repoName: target.name };
    await act(async () => stream.mock.calls[1][2](result));
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 429');
    vi.useFakeTimers();
    try {
      await act(async () => stream.mock.calls[2][2](result));
      await act(async () => vi.advanceTimersByTimeAsync(1200));
    } finally {
      vi.useRealTimers();
    }
    await act(async () => first.resolve(connectResultB));
    expect(connectToServer).toHaveBeenCalledTimes(4);
    expect(currentState().currentRepo).toBe(target.path);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['before', 'after', 'unavailable', 'with a cached old ID'])(
    'resolves a dismissed local alias when the picker responds %s',
    async (timing) => {
      const active = { ...repoA, id: 'opaque-a' };
      const listing = Promise.withResolvers<BackendRepo[]>();
      vi.mocked(fetchRepos)
        .mockReturnValueOnce(listing.promise)
        .mockRejectedValue(new Error('List unavailable'));
      if (timing === 'with a cached old ID') listing.resolve([{ ...repoA, id: 'old-id' }, repoB]);
      if (timing === 'unavailable' || timing === 'with a cached old ID') {
        vi.mocked(fetchRepoInfo).mockResolvedValueOnce({
          ...repoA,
          repoPath: '/alias/repo-a',
          indexedAt: '2026-12-02T00:00:00Z',
        });
      }
      await exploreRepoA();
      const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      vi.mocked(startAnalyze).mockReturnValueOnce(accepted.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(active, '/alias/repo-a', true);
      if (timing === 'before') await act(async () => listing.resolve([active, repoB]));
      if (timing === 'unavailable') await act(async () => listing.reject(new Error('No picker')));
      await act(async () => accepted.resolve({ jobId: 'alias', status: 'running' }));
      if (timing === 'after') await act(async () => listing.resolve([active, repoB]));
      expect(connectToServer).toHaveBeenCalledTimes(2);
      expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(active.path);
      expect(new URLSearchParams(location.search).has('skipGraph')).toBe(false);
    },
  );

  it.each([
    { target: repoA, timing: 'before' },
    { target: repoA, timing: 'after' },
    { target: repoB, timing: 'before' },
  ])(
    'discards a $target.name download arriving $timing the next publication is identified',
    async ({ target, timing }) => {
      const incoming = target === repoB;
      const listing = Promise.withResolvers<BackendRepo[]>();
      if (incoming) vi.mocked(fetchRepos).mockResolvedValueOnce([repoA, repoB]);
      vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
      await exploreRepoA();
      const first = Promise.withResolvers<ConnectResult>();
      const metadata = Promise.withResolvers<BackendRepo>();
      const second = { ...target, id: 'opaque', indexedAt: '2026-12-03T00:00:00Z' };
      vi.mocked(fetchRepoInfo).mockReturnValueOnce(metadata.promise);
      vi.mocked(connectToServer)
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ ...updatedB, repoInfo: second });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByTitle(`Re-analyze ${target.name}`));
      });
      const displayed = currentState().graph;
      if (!incoming) expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      const signal = vi.mocked(connectToServer).mock.lastCall?.[2];
      fireEvent.mouseDown(document.body);
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'second', status: 'running' });
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementationOnce(() => new AbortController());
      if (incoming) vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise);
      await submitRepoUrl(target, true);
      await act(async () => stream.mock.calls[1][2]({ repoName: target.name, repoId: second.id }));
      if (!incoming) expect(fetchRepoInfo).toHaveBeenCalledWith(target.path);
      const older = {
        ...(incoming ? connectResultB : connectResultA),
        repoInfo: { ...target, indexedAt: '2026-12-02T00:00:00Z' },
      };
      // Keep the older browser API surface through the asynchronous wait.
      const descriptor = Object.getOwnPropertyDescriptor(Promise, 'withResolvers');
      try {
        if (incoming) Reflect.deleteProperty(Promise, 'withResolvers');
        if (timing === 'before') await act(async () => first.resolve(older));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      } finally {
        if (descriptor) Object.defineProperty(Promise, 'withResolvers', descriptor);
      }
      expect(currentState().graph).toBe(displayed);
      if (!incoming) expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      if (incoming) await act(async () => listing.resolve([repoA, second]));
      else await act(async () => metadata.resolve({ ...target, indexedAt: second.indexedAt }));
      if (timing === 'after') await act(async () => first.resolve(older));
      expect(signal?.aborted).toBe(true);
      expect(connectToServer).toHaveBeenCalledTimes(3);
      expect(currentState().currentRepo).toBe(target.path);
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    },
  );

  it.each(['active', 'same-name sibling', 'active after retry', 'same-name sibling after retry'])(
    'pauses an unidentified deep link until the pending listing resolves the %s',
    async (target) => {
      const active = { ...repoA, id: 'id-a' };
      const sibling = { ...repoB, id: 'id-b', name: active.name };
      const published = target.startsWith('active') ? active : sibling;
      const retry = target.endsWith('after retry');
      const initial = Promise.withResolvers<BackendRepo[]>();
      vi.mocked(fetchRepos)
        .mockReturnValueOnce(initial.promise)
        .mockRejectedValueOnce(new Error('Lookup unavailable'))
        .mockResolvedValue([active, sibling]);
      if (retry) vi.mocked(fetchRepos).mockRejectedValueOnce(new Error('Still unavailable'));
      const { canvas } = await exploreRepoA();
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementationOnce(() => new AbortController());
      await submitRepoUrl(published, true);
      const search = screen.getByPlaceholderText(/search nodes/i);
      fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
      expect(search).toHaveFocus();
      await act(async () =>
        stream.mock.calls[0][2]({ repoName: published.name, repoId: published.id }),
      );
      expect(fetchRepos).toHaveBeenCalledTimes(2);
      expect(canvas).not.toBeVisible();
      expect(canvas.closest('main')).toHaveAttribute('inert');
      expect(search).toBeDisabled();
      // JSDOM keeps disabled inputs focused. Simulate browser focus loss.
      document.body.tabIndex = -1;
      document.body.focus();
      document.body.removeAttribute('tabindex');
      expect(search).not.toHaveFocus();
      expect(connectToServer).toHaveBeenCalledTimes(1);
      if (retry) {
        await act(async () => initial.reject(new Error('Picker unavailable')));
        expect(fetchRepoInfo).toHaveBeenCalledWith(active.path);
        expect(canvas).not.toBeVisible();
        expect(search).toBeDisabled();
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
        expect(startAnalyze).toHaveBeenCalledTimes(1);
      } else {
        await act(async () => initial.resolve([active, sibling]));
      }
      const installed = screen.getByTestId('graph-canvas');
      expect(installed).toBeVisible();
      expect(installed.closest('main')).not.toHaveAttribute('inert');
      expect(installed === canvas).toBe(published === sibling);
      expect(search).toBeEnabled();
      if (published === sibling) expect(search).toHaveFocus();
      expect(connectToServer).toHaveBeenCalledTimes(published === active ? 2 : 1);
      expect(currentState().selectedNode === null).toBe(published === active);
    },
  );

  it.each([true, false])(
    'recovers the active URL from the picker refresh after both earlier lists fail (dismissed %s)',
    async (dismiss) => {
      const active = { ...repoA, id: 'id-a' };
      vi.mocked(fetchRepos)
        .mockRejectedValueOnce(new Error('Picker unavailable'))
        .mockRejectedValueOnce(new Error('Lookup unavailable'))
        .mockResolvedValue([{ ...repoB, name: active.name, id: 'id-b' }, active]);
      await exploreRepoA();
      vi.mocked(connectToServer).mockRejectedValueOnce(
        new BackendError('Busy', 429, 'rate_limited'),
      );
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(active, dismiss);
      vi.useFakeTimers();
      try {
        await act(async () =>
          stream.mock.calls[0][2]({ repoId: active.id, repoName: active.name }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(1200));
      } finally {
        vi.useRealTimers();
      }
      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      expect(new URLSearchParams(window.location.search).has('skipGraph')).toBe(false);
      expect(fetchRepos).toHaveBeenCalledTimes(3);
      expect(vi.mocked(connectToServer).mock.calls.map((c) => c[3])).toEqual([
        active.path,
        active.path,
      ]);
      expect(screen.getByRole('alert')).toBeInTheDocument();
    },
  );

  it.each([true, false])(
    'opens a local folder after the previous index failed to download (listing recovered %s)',
    async (recovered) => {
      vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
      await exploreRepoA();
      vi.mocked(connectToServer).mockRejectedValueOnce(
        new BackendError('Busy', 429, 'rate_limited'),
      );
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      });
      expect(screen.getByRole('alert')).toHaveTextContent('HTTP 429');
      const next = { ...repoB, id: 'id-b' };
      if (recovered) vi.mocked(fetchRepos).mockResolvedValue([next]);
      vi.mocked(fetchRepoInfo).mockResolvedValue({ ...repoA, indexedAt: '2026-12-02T00:00:00Z' });
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'new-folder', status: 'running' });
      await analyzeLocalFolder(next);
      expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
        repoA.path,
        repoA.path,
        next.path,
      ]);
      expect(currentState().currentRepo).toBe(next.path);
      expect(fetchRepoInfo).not.toHaveBeenCalled();
    },
  );

  it.each(['different name', 'unchanged sibling', 'uncertain sibling'])(
    'checks an unlisted download after a dismissed URL publication (%s)',
    async (mode) => {
      const listing = vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
      const detail = vi.mocked(fetchRepoInfo).mockImplementation(async (path) => {
        if (path === repoA.path) return repoA;
        if (path === repoB.path && mode !== 'uncertain sibling') return repoB;
        throw new Error('Detail unavailable');
      });
      await exploreRepoA();
      const download = Promise.withResolvers<ConnectResult>();
      const read = vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder({ ...repoB, id: 'local-b' });
      expect(read.mock.lastCall?.[3]).toBe(repoB.path);
      const published = {
        ...repoC,
        id: 'url-c',
        name: mode === 'different name' ? repoC.name : repoB.name,
      };
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'second', status: 'running' });
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementationOnce(() => new AbortController());
      await submitRepoUrl(published, true);
      await act(async () =>
        stream.mock.calls[1][2]({ repoId: published.id, repoName: published.name }),
      );
      expect(currentState().currentRepo).toBe(repoA.path);
      await act(async () => download.resolve(connectResultB));
      if (mode === 'uncertain sibling') {
        expect(currentState().currentRepo).toBe(repoA.path);
        listing.mockResolvedValue([repoA, repoB, published]);
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
      }
      expect(currentState().currentRepo).toBe(repoB.path);
      expect(currentState().graph?.nodes).toEqual(connectResultB.nodes);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(read.mock.calls.map((call) => call[3])).toEqual([repoA.path, repoB.path]);
      expect(startAnalyze).toHaveBeenCalledTimes(2);
      expect(detail.mock.calls.map((call) => call[0])).toEqual(
        mode === 'different name' ? [repoA.path] : [repoA.path, repoB.path],
      );
    },
  );

  it('opens a different local folder while a previous publication awaits notification', async () => {
    vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
    await exploreRepoA();
    const active = { ...repoA, id: 'id-a' };
    const next = { ...repoB, id: 'id-b' };
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(active, true);
    vi.mocked(fetchRepoInfo).mockImplementation(async (path) =>
      path === active.path ? { ...active, indexedAt: '2026-12-02T00:00:00Z' } : next,
    );
    vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'new-folder', status: 'running' });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(next);
    expect(currentState().currentRepo).toBe(next.path);
    await act(async () => stream.mock.calls[0][2]({ repoId: active.id, repoName: active.name }));
    expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
      active.path,
      next.path,
    ]);
  });

  it.each([
    ['/repos/repo-b/', repoB.path],
    ['/alias/repo-b', repoB.path],
    ['/repos/Repo-b', '/repos/Repo-b'],
  ])(
    'matches a dismissed publication against the graph returned for %s as %s',
    async (selector, returned) => {
      const list = vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
      const active = repoDetail(repoA);
      vi.mocked(connectToServer).mockResolvedValueOnce({ ...connectResultA, repoInfo: active });
      await exploreRepoA();
      const same = returned === repoB.path;
      const firstJob = {
        ...repoB,
        id: same ? 'id-b' : 'other',
        path: returned,
        repoPath: returned,
      };
      const secondJob = { ...repoB, id: 'id-b', indexedAt: '2026-12-02T00:00:00Z' };
      const first = repoDetail(firstJob);
      const second = repoDetail(secondJob);
      vi.mocked(fetchRepoInfo).mockImplementation(async (path) =>
        path === repoA.path ? active : first,
      );
      vi.mocked(startAnalyze)
        .mockResolvedValueOnce({ jobId: 'first', status: 'running' })
        .mockResolvedValueOnce({ jobId: 'second', status: 'running' });
      const held = Promise.withResolvers<ConnectResult>();
      const read = vi
        .mocked(connectToServer)
        .mockReturnValueOnce(held.promise)
        .mockResolvedValue({ ...updatedB, repoInfo: second });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(firstJob, selector);
      expect(read.mock.lastCall?.[3]).toBe(selector);
      const signal = read.mock.lastCall?.[2];
      list.mockResolvedValue([{ ...repoA, id: 'local' }, secondJob, ...(same ? [] : [firstJob])]);
      vi.mocked(fetchRepoInfo).mockImplementation(async (path) =>
        path === repoA.path ? active : path === repoB.path || same ? second : first,
      );
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(secondJob, repoB.path, true);
      observeState.mockClear();
      await act(async () => held.resolve({ ...connectResultB, repoInfo: first }));
      if (same)
        expect(
          observeState.mock.calls.some(
            ([state]) =>
              state.graph?.nodes.length === 1 &&
              state.graph.nodes[0].id === connectResultB.nodes[0].id,
          ),
        ).toBe(false);
      expect(signal?.aborted).toBe(same);
      expect(read.mock.calls.map((call) => call[3])).toEqual([
        repoA.path,
        selector,
        ...(same ? [repoB.path] : []),
      ]);
      const expected = same ? updatedB : connectResultB;
      expect(currentState().graph?.nodes).toEqual(expected.nodes);
      expect(currentState().graph?.relationships).toEqual(expected.relationships);
      expect(startAnalyze).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['unchanged', 1],
    ['stale', 2],
    ['throttled', 3],
    ['early', 2],
  ] as const)(
    'recovers the %s active graph when a sibling verification retry is dismissed',
    async (version, fetchCount) => {
      const list = vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
      vi.mocked(connectToServer).mockResolvedValueOnce({
        ...connectResultA,
        repoInfo: repoDetail(repoA),
      });
      const { canvas } = await exploreRepoA();
      const active = repoDetail({
        ...repoA,
        indexedAt: version === 'unchanged' ? repoA.indexedAt : '2026-12-02T00:00:00Z',
      });
      vi.mocked(fetchRepoInfo).mockResolvedValue(active);
      const path = '/clones/repo-a';
      const sibling = { ...repoA, id: 'sibling', path, repoPath: path };
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(sibling);
      vi.useFakeTimers();
      try {
        await act(async () =>
          stream.mock.calls[0][2]({ repoName: sibling.name, repoId: sibling.id }),
        );
        if (version !== 'early') await act(async () => vi.advanceTimersByTimeAsync(1200));
        if (version !== 'unchanged') expect(canvas.closest('main')).toHaveAttribute('inert');
        const listing = Promise.withResolvers<BackendRepo[]>();
        list.mockReturnValueOnce(listing.promise);
        const retry = screen.getByRole('button', { name: 'Retry' });
        fireEvent.mouseDown(retry);
        await act(async () => {
          fireEvent.click(retry);
        });
        expect(retry).toHaveAttribute('aria-disabled', 'true');
        if (version !== 'early') fireEvent.mouseDown(document.body);
        let throttled = version === 'throttled';
        const read = vi.mocked(connectToServer).mockImplementation(async () => {
          if (throttled) {
            throttled = false;
            throw new BackendError('Busy', 429, 'rate_limited', 45000);
          }
          return { ...updatedB, repoInfo: active };
        });
        await act(async () =>
          listing.resolve([{ ...repoA, id: 'local', indexedAt: active.indexedAt }, sibling]),
        );
        if (version === 'early') {
          fireEvent.mouseDown(document.body);
          await act(async () => vi.advanceTimersByTimeAsync(1200));
        }
        if (version === 'throttled') {
          expect(screen.getByRole('timer')).toHaveTextContent('45s');
          await waitForGraphRetry();
          await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
          });
        }
        expect(screen.getByTestId('graph-canvas')).toBeVisible();
        expect(currentState().currentRepo).toBe(repoA.path);
        if (version === 'unchanged') expect(canvas).toBeVisible();
        else expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
        expect(read.mock.calls.map((call) => call[3])).toEqual(Array(fetchCount).fill(repoA.path));
        expect(startAnalyze).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['failed', 'failed before listing', 'successful', 'unchanged'])(
    'handles a picker switch during dismissed sibling verification (%s)',
    async (version) => {
      const path = '/clones/repo-a';
      const sibling = { ...repoA, id: 'sibling', path, repoPath: path };
      const list = vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
      const read = vi
        .mocked(connectToServer)
        .mockResolvedValue({ ...connectResultA, repoInfo: repoDetail(repoA) });
      vi.mocked(fetchRepoInfo).mockResolvedValue(repoDetail(repoA));
      await exploreRepoA();
      // Populate the picker from two successful downloads while /repos is down.
      read.mockResolvedValueOnce({ ...connectResultB, repoInfo: repoDetail(sibling) });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder(sibling);
      expect(currentState().currentRepo).toBe(path);
      expect(currentState().availableRepos.map((row) => [row.path, row.id])).toEqual([
        [repoA.path, undefined],
        [path, undefined],
      ]);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(
          within(screen.getAllByTestId('repo-switcher-row')[0]).getAllByRole('button')[0],
        );
      });
      expect(currentState().currentRepo).toBe(repoA.path);
      const active = {
        ...repoA,
        id: 'local',
        indexedAt: version === 'unchanged' ? repoA.indexedAt : '2026-12-02T00:00:00Z',
      };
      const next = { ...sibling, indexedAt: '2026-12-03T00:00:00Z' };
      vi.mocked(fetchRepoInfo).mockResolvedValue(repoDetail(active));
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'url', status: 'running' });
      await submitRepoUrl(sibling);
      vi.useFakeTimers();
      try {
        await act(async () =>
          stream.mock.calls[1][2]({ repoName: sibling.name, repoId: sibling.id }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(1200));
        if (version !== 'unchanged')
          expect(screen.getByTestId('graph-canvas').closest('main')).toHaveAttribute('inert');
        const listing = Promise.withResolvers<BackendRepo[]>();
        list.mockReturnValueOnce(listing.promise);
        const retry = screen.getByRole('button', { name: 'Retry' });
        fireEvent.mouseDown(retry);
        await act(async () => {
          fireEvent.click(retry);
        });
        fireEvent.mouseDown(document.body);
        const picker = Promise.withResolvers<ConnectResult>();
        read
          .mockReturnValueOnce(picker.promise)
          .mockResolvedValue({ ...updatedB, repoInfo: repoDetail(active) });
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        fireEvent.click(
          within(screen.getAllByTestId('repo-switcher-row')[1]).getAllByRole('button')[0],
        );
        expect(read.mock.lastCall?.[3]).toBe(path);
        observeState.mockClear();
        if (version !== 'failed before listing')
          await act(async () => listing.resolve([active, next]));
        if (version === 'successful') {
          await act(async () => picker.resolve({ ...updatedB, repoInfo: repoDetail(next) }));
        } else {
          await act(async () => picker.reject(new Error('Picker failed')));
          await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
        }
        if (version === 'failed before listing') {
          expect(screen.getByTestId('graph-canvas').closest('main')).toHaveAttribute('inert');
          observeState.mockClear();
          await act(async () => listing.resolve([active, next]));
        }
        expect(screen.getByTestId('graph-canvas')).toBeVisible();
        expect(currentState().currentRepo).toBe(version === 'successful' ? path : repoA.path);
        if (version !== 'unchanged') {
          expect(
            observeState.mock.calls.some(
              ([state]) => state.currentRepo === repoA.path && state.graph?.nodes.length === 1,
            ),
          ).toBe(false);
        }
        expect(currentState().graph?.nodes).toEqual(
          version === 'unchanged' ? connectResultA.nodes : updatedB.nodes,
        );
        expect(read.mock.calls.map((call) => call[3])).toEqual([
          repoA.path,
          path,
          repoA.path,
          path,
          ...(version.startsWith('failed') ? [repoA.path] : []),
        ]);
        expect(startAnalyze).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['stale', 'unchanged', 'refreshed'])(
    'keeps a %s graph safe when a sibling URL is identified but throttled',
    async (version) => {
      const active =
        version === 'unchanged' ? repoA : { ...repoA, indexedAt: '2026-12-02T00:00:00Z' };
      const path = '/clones/repo-a';
      const sibling = { ...repoA, id: 'sibling', path, repoPath: path };
      const list = vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
      vi.mocked(fetchRepoInfo).mockResolvedValue(active);
      const { canvas } = await exploreRepoA();
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      // An existing local checkout and a URL clone can share a registry name.
      // The local job publishes first, but its notification is still delayed.
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByText(/analyze a new repository/i));
      fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
      fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: repoA.path } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
      });
      fireEvent.mouseDown(document.body);
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'sibling', status: 'running' });
      await submitRepoUrl(sibling);
      vi.useFakeTimers();
      try {
        await act(async () =>
          stream.mock.calls[1][2]({ repoName: sibling.name, repoId: sibling.id }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(1200));
        if (version !== 'unchanged') expect(canvas.closest('main')).toHaveAttribute('inert');
        list.mockResolvedValue([{ ...active, id: 'local' }, sibling]);
        const read = vi.mocked(connectToServer);
        if (version === 'refreshed') {
          read.mockResolvedValueOnce({ ...updatedB, repoInfo: active });
          await act(async () =>
            stream.mock.calls[0][2]({ repoName: active.name, repoId: 'local' }),
          );
        }
        read.mockRejectedValueOnce(new BackendError('Busy', 429, 'rate_limited', 45000));
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
        expect(screen.getByRole('timer')).toHaveTextContent('45s');
        expect(read.mock.calls.map((call) => call[3])).toEqual([
          repoA.path,
          ...(version === 'refreshed' ? [repoA.path] : []),
          path,
        ]);
        if (version === 'stale') expect(canvas).not.toBeInTheDocument();
        else if (version === 'refreshed') {
          expect(screen.getByTestId('graph-canvas')).toBeVisible();
          expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
        } else expect(canvas).toBeVisible();
        read.mockResolvedValue({ ...updatedB, repoInfo: { ...repoA, path, repoPath: path } });
        await waitForGraphRetry();
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
        expect(currentState().currentRepo).toBe(path);
        expect(startAnalyze).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['direct', 'retry'])(
    'checks an installed alias after a dismissed URL returns a new opaque ID (%s)',
    async (mode) => {
      const path = '/clones/repo-a';
      const alias = { ...repoA, path, repoPath: path, indexedAt: '2026-12-02T00:00:00Z' };
      const list = vi.mocked(fetchRepos).mockResolvedValue([{ ...repoA, id: 'old-id' }]);
      const { history, canvas } = await exploreRepoA();
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(alias, true);
      list.mockResolvedValue([{ ...alias, id: 'published' }]);
      const detail = vi.mocked(fetchRepoInfo).mockResolvedValue(alias);
      if (mode === 'retry') detail.mockRejectedValueOnce(new Error('No detail'));
      vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: alias });
      await act(async () => stream.mock.calls[0][2]({ repoName: alias.name, repoId: 'published' }));
      if (mode === 'retry') {
        expect(canvas.closest('main')).toHaveAttribute('inert');
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
      }
      expect(fetchRepoInfo).toHaveBeenCalledWith(repoA.path);
      expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
        repoA.path,
        repoA.path,
      ]);
      expect(currentState().currentRepo).toBe(path);
      expect(currentState().chatMessages).toEqual(history);
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    },
  );

  it.each(['fresh', 'stale'])(
    'checks the %s incoming graph version even when the URL job ID matches a cached repository',
    async (version) => {
      const row = { ...repoB, id: 'cached' };
      const fresh = { ...repoB, indexedAt: '2026-12-02T00:00:00Z' };
      const updated = { ...updatedB, repoInfo: fresh };
      const list = vi.mocked(fetchRepos).mockResolvedValue([repoA, row]);
      await exploreRepoA();
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(row, true);
      const picker = Promise.withResolvers<ConnectResult>();
      const read = vi.mocked(connectToServer).mockReturnValueOnce(picker.promise);
      if (version === 'fresh')
        read.mockRejectedValue(new BackendError('Busy', 429, 'rate_limited'));
      else read.mockResolvedValue(updated);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByRole('button', { name: row.name }));
      list.mockResolvedValue([repoA, { ...fresh, id: row.id }]);
      await act(async () => stream.mock.calls[0][2]({ repoName: row.name, repoId: row.id }));
      observeState.mockClear();
      await act(async () => picker.resolve(version === 'fresh' ? updated : connectResultB));
      expect(read).toHaveBeenCalledTimes(version === 'fresh' ? 2 : 3);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
      expect(observeState.mock.calls.some(([state]) => state.graph?.nodes.length === 1)).toBe(
        false,
      );
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    },
  );

  it.each(['installed', 'downloading', 'updated before retry', 'updated after retry'])(
    'resolves a same-named URL while A is %s',
    async (state) => {
      const downloading = state === 'downloading';
      const updated = state === 'updated before retry' || state === 'updated after retry';
      const active =
        downloading || updated ? { ...repoA, indexedAt: '2026-12-02T00:00:00Z' } : repoA;
      const sibling = { ...repoB, id: 'id-b', name: active.name };
      vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
      vi.mocked(fetchRepoInfo).mockResolvedValue(active);
      const { canvas } = await exploreRepoA();
      const download = Promise.withResolvers<ConnectResult>();
      const read = vi.mocked(connectToServer);
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      if (updated) await submitRepoUrl(active, true, 'other');
      if (downloading) {
        read.mockReturnValueOnce(download.promise);
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
        await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
        await act(async () => stream.mock.calls[0][2]({ repoName: active.name, repoId: 'id-a' }));
        fireEvent.mouseDown(document.body);
      }
      const signal = read.mock.lastCall?.[2];
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'sibling', status: 'running' });
      await submitRepoUrl(sibling);
      vi.useFakeTimers();
      try {
        await act(async () =>
          stream.mock.calls[downloading || updated ? 1 : 0][2]({
            repoName: sibling.name,
            repoId: sibling.id,
          }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(1200));
        expect(read).toHaveBeenCalledTimes(downloading ? 2 : 1);
        if (downloading) {
          expect(signal?.aborted).toBe(false);
          await act(async () => download.resolve({ ...connectResultA, repoInfo: active }));
          expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
        } else if (updated) {
          expect(canvas.closest('main')).toHaveAttribute('inert');
        } else {
          expect(screen.getByTestId('graph-canvas')).toBe(canvas);
          expect(canvas).toBeVisible();
        }
        if (state === 'updated before retry') {
          read.mockResolvedValueOnce({ ...connectResultA, repoInfo: active });
          await act(async () => stream.mock.calls[0][2]({ repoName: active.name, repoId: 'id-a' }));
        }
        vi.mocked(fetchRepos).mockResolvedValue([{ ...active, id: 'id-a' }, sibling]);
        read.mockResolvedValue({ ...updatedB, repoInfo: sibling });
        const retry = screen.getByRole('button', { name: 'Retry' });
        fireEvent.mouseDown(retry);
        await act(async () => {
          fireEvent.click(retry);
        });
        if (state === 'updated after retry') {
          await act(async () => stream.mock.calls[0][2]({ repoName: active.name, repoId: 'id-a' }));
        }
        expect(read.mock.calls.map((call) => call[3])).toEqual([
          repoA.path,
          ...(downloading || state === 'updated before retry' ? [repoA.path] : []),
          sibling.path,
        ]);
        expect(currentState().currentRepo).toBe(sibling.path);
        expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('keeps identity retry for the open confirmation of a shared URL analysis', async () => {
    const sibling = { ...repoB, id: 'id-b' };
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    const { canvas } = await exploreRepoA();
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(sibling, true);
    await submitRepoUrl(sibling);
    expect(stream).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    try {
      await act(async () =>
        stream.mock.calls[0][2]({ repoId: sibling.id, repoName: sibling.name }),
      );
      await act(async () => vi.advanceTimersByTimeAsync(1200));
      expect(canvas).toBeVisible();
      expect(connectToServer).toHaveBeenCalledTimes(1);
      vi.mocked(fetchRepos).mockResolvedValue([repoA, sibling]);
      const retry = screen.getByRole('button', { name: 'Retry' });
      fireEvent.mouseDown(retry);
      await act(async () => {
        fireEvent.click(retry);
      });
      expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
        repoA.path,
        sibling.path,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases an already-current download after dismissing its unresolved sibling', async () => {
    await exploreRepoA();
    const active = { ...repoB, indexedAt: '2026-12-02T00:00:00Z' };
    const download = Promise.withResolvers<ConnectResult>();
    const read = vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No listing'));
    vi.mocked(fetchRepoInfo).mockResolvedValue(active);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    });
    fireEvent.mouseDown(document.body);
    const stream = vi
      .mocked(streamAnalyzeProgress)
      .mockImplementationOnce(() => new AbortController());
    vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'sibling', status: 'running' });
    await submitRepoUrl(repoB, false, 'sibling');
    await act(async () => stream.mock.calls[1][2]({ repoName: repoB.name, repoId: 'sibling' }));
    await act(async () => download.resolve({ ...updatedB, repoInfo: active }));
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    await act(async () => {
      fireEvent.mouseDown(document.body);
    });
    expect(read.mock.calls.map((call) => call[3])).toEqual([repoA.path, repoB.path]);
    expect(currentState().currentRepo).toBe(repoB.path);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it.each(['updated', 'unchanged', 'unavailable', 'matching detail ID'])(
    'settles the active URL after a late confirmation dismissal (%s)',
    async (state) => {
      const exact = state === 'matching detail ID';
      const changed = state === 'updated';
      const info = {
        ...repoA,
        indexedAt: changed ? '2026-12-02T00:00:00Z' : repoA.indexedAt,
        ...(exact ? { id: 'opaque-a' } : {}),
      };
      const listing = vi.mocked(fetchRepos).mockRejectedValue(new Error('No listing'));
      if (state !== 'unavailable') vi.mocked(fetchRepoInfo).mockResolvedValue(info);
      const { canvas } = await exploreRepoA();
      const read = vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: info });
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(repoA);
      await act(async () => stream.mock.calls[0][2]({ repoName: repoA.name, repoId: 'opaque-a' }));
      expect(fetchRepoInfo).toHaveBeenCalledExactlyOnceWith(repoA.path);
      if (!exact) {
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
        expect(read).toHaveBeenCalledTimes(1);
        if (state !== 'unchanged') expect(canvas.closest('main')).toHaveAttribute('inert');
        await act(async () => {
          fireEvent.mouseDown(document.body);
        });
      }
      if (state === 'unavailable') {
        expect(read).toHaveBeenCalledTimes(1);
        expect(canvas.closest('main')).toHaveAttribute('inert');
        listing.mockResolvedValue([repoA, { ...repoB, name: repoA.name, id: 'opaque-a' }]);
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        });
      }
      expect(read.mock.calls.map((call) => call[3])).toEqual(
        changed || exact ? [repoA.path, repoA.path] : [repoA.path],
      );
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(startAnalyze).toHaveBeenCalledTimes(1);
      expect(currentState().selectedNode === null).toBe(changed || exact);
    },
  );

  it.each(['replaced', 'unchanged'])(
    'checks the exact restored path when every listing fails and the index is %s',
    async (version) => {
      const changed = version === 'replaced';
      const indexedAt = changed ? '2026-12-02T00:00:00Z' : repoA.indexedAt;
      vi.mocked(fetchRepos).mockRejectedValue(new Error('List unavailable'));
      vi.mocked(fetchRepoInfo).mockResolvedValue({ ...repoA, indexedAt });
      await exploreRepoA();
      vi.mocked(connectToServer).mockResolvedValueOnce({
        ...connectResultA,
        repoInfo: { ...repoA, indexedAt },
      });
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      await submitRepoUrl(repoA, true);
      await act(async () =>
        stream.mock.calls[0][2]({
          repoName: repoA.name,
          repoId: changed ? 'id-a' : 'same-named-sibling',
        }),
      );
      expect(fetchRepoInfo).toHaveBeenCalledExactlyOnceWith(repoA.path);
      expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual(
        changed ? [repoA.path, repoA.path] : [repoA.path],
      );
      expect(currentState().selectedNode === null).toBe(changed);
      expect(new URLSearchParams(window.location.search).has('skipGraph')).toBe(!changed);
      if (changed) {
        // The picker is still unavailable after reconnecting. A sibling
        // publication leaves the installed version and selection intact.
        act(() => currentState().setSelectedNode(connectResultA.nodes[0]));
        vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'sibling', status: 'running' });
        await submitRepoUrl(repoA, true);
        await act(async () =>
          stream.mock.calls[1][2]({ repoName: repoA.name, repoId: 'same-named-sibling' }),
        );
        expect(connectToServer).toHaveBeenCalledTimes(2);
        expect(currentState().selectedNode).not.toBeNull();
      }
    },
  );

  it.each(['first', 'last'])('lists dismissed URL analyses when B responds %s', async (order) => {
    const next = { ...repoB, id: 'id-b' };
    const latest = { ...repoC, id: 'id-c' };
    const b = Promise.withResolvers<BackendRepo[]>(),
      c = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos)
      .mockResolvedValueOnce([repoA])
      .mockReturnValueOnce(b.promise)
      .mockReturnValueOnce(c.promise);
    await exploreRepoA();
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(next, true);
    await act(async () => stream.mock.calls[0][2]({ repoId: next.id, repoName: next.name }));
    vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'repo-c', status: 'running' });
    await submitRepoUrl(latest, true);
    await act(async () => stream.mock.calls[1][2]({ repoId: latest.id, repoName: latest.name }));
    if (order === 'first') await act(async () => b.resolve([repoA, next]));
    await act(async () => c.resolve([repoA, next, latest]));
    if (order === 'last') await act(async () => b.resolve([repoA, next]));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    expect(screen.getByTitle(`Re-analyze ${next.name}`)).toBeInTheDocument();
    expect(screen.getByTitle(`Re-analyze ${latest.name}`)).toBeInTheDocument();
    expect(fetchRepos).toHaveBeenCalledTimes(3);
    expect(connectToServer).toHaveBeenCalledTimes(1);
    expect(currentState().currentRepo).toBe(repoA.path);
  });

  it.each(['fails first', 'fails last', 'opens C', 'deletes B', 'deletes C', 'succeeds'])(
    'reconciles a dismissed analysis when a newer refresh %s',
    async (timing) => {
      const next = { ...repoB, id: 'id-b' };
      const deleted = timing === 'deletes C' ? repoC : timing === 'deletes B' ? repoB : undefined;
      const initial = deleted ? [repoA, deleted] : [repoA];
      const listed = deleted === repoC ? [repoA, next, repoC] : [repoA, next];
      const listing = Promise.withResolvers<BackendRepo[]>();
      const newer = Promise.withResolvers<BackendRepo[]>();
      vi.mocked(fetchRepos)
        .mockResolvedValueOnce(initial)
        .mockReturnValueOnce(listing.promise)
        .mockReturnValueOnce(newer.promise);
      await exploreRepoA();
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementationOnce(() => new AbortController());
      await submitRepoUrl(next, true);
      await act(async () => stream.mock.calls[0][2]({ repoId: next.id, repoName: next.name }));
      if (!deleted)
        vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'refresh', status: 'running' });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      if (timing === 'opens C') {
        vi.mocked(connectToServer).mockResolvedValueOnce({ ...connectResultB, repoInfo: repoC });
        await analyzeLocalFolder(repoC);
      } else {
        await act(async () => {
          fireEvent.click(
            screen.getByTitle(deleted ? `Delete ${deleted.name}` : 'Re-analyze repo-a'),
          );
        });
      }
      expect(fetchRepos).toHaveBeenCalledTimes(3);
      if (timing === 'fails last') await act(async () => listing.resolve(listed));
      if (timing === 'succeeds') await act(async () => newer.resolve([repoA, repoC]));
      else await act(async () => newer.reject(new Error('List unavailable')));
      if (timing !== 'fails last') await act(async () => listing.resolve(listed));
      const repos = currentState().availableRepos;
      if (timing === 'succeeds') expect(repos).toEqual([repoA, repoC]);
      else if (timing === 'deletes B') expect(repos).toEqual([repoA]);
      else if (timing === 'opens C')
        expect(repos).toEqual(expect.arrayContaining([repoA, next, repoC]));
      else expect(repos).toEqual([repoA, next]);
      expect(currentState().currentRepo).toBe(timing === 'opens C' ? repoC.path : repoA.path);
    },
  );

  it.each(['A', 'B'])('confirms a shared URL across a %s download', async (row) => {
    const active = { ...repoA, id: 'id-a' };
    const other = { ...repoB, id: 'id-b' };
    const picker = row === 'A' ? active : other;
    const next = row === 'A' ? other : active;
    vi.mocked(fetchRepos).mockResolvedValue([active, other]);
    await exploreRepoA();
    const held = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze)
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce({ jobId: 'picker', status: 'running' })
      .mockResolvedValueOnce({ jobId: 'shared', status: 'running' });
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    const downloading = row === 'B' ? Promise.withResolvers<ConnectResult>() : null;
    if (downloading) vi.mocked(connectToServer).mockReturnValueOnce(downloading.promise);
    await submitRepoUrl(next, true);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle(`Re-analyze ${picker.name}`));
    });
    await act(async () => stream.mock.calls[0][2]({ repoId: picker.id, repoName: picker.name }));
    await act(async () => held.resolve({ jobId: 'shared', status: 'running' }));
    fireEvent.mouseDown(document.body);
    await submitRepoUrl(next);
    expect(stream.mock.calls.map((c) => c[0])).toEqual(['picker', 'shared']);
    vi.useFakeTimers();
    try {
      await act(async () => stream.mock.calls[1][2]({ repoId: next.id, repoName: next.name }));
      await act(async () => vi.advanceTimersByTimeAsync(1200));
    } finally {
      vi.useRealTimers();
    }
    if (downloading) await act(async () => downloading.resolve(connectResultB));
    expect(vi.mocked(connectToServer).mock.calls.map((c) => c[3])).toEqual([
      active.path,
      picker.path,
      next.path,
    ]);
    expect(currentState().currentRepo).toBe(next.path);
    expect(currentState().graph?.nodes).toEqual(
      (row === 'A' ? connectResultB : connectResultA).nodes,
    );
  });

  it.each([true, false])(
    'keeps the latest confirmation of a shared download (delayed acknowledgement %s)',
    async (late) => {
      const active = { ...repoA, id: 'id-a' };
      const next = { ...repoB, id: 'id-b' };
      vi.mocked(fetchRepos).mockResolvedValue([active, next]);
      await exploreRepoA();
      const first = Promise.withResolvers<ConnectResult>();
      const replacement = Promise.withResolvers<ConnectResult>();
      vi.mocked(connectToServer)
        .mockReturnValueOnce(first.promise)
        .mockImplementation(async (_url, _p, _s, repo) =>
          repo === next.path ? replacement.promise : connectResultA,
        );
      const held = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      const repeated = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      const job = { jobId: 'shared', status: 'running' as const };
      vi.mocked(startAnalyze)
        .mockResolvedValueOnce({ jobId: 'picker', status: 'running' })
        .mockResolvedValueOnce(job)
        .mockReturnValueOnce(held.promise)
        .mockReturnValueOnce(repeated.promise);
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      const result = { repoId: next.id, repoName: next.name };
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await act(async () => {
        fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
      });
      await act(async () => stream.mock.calls[0][2](result));
      fireEvent.mouseDown(document.body);
      await submitRepoUrl(next, true);
      await submitRepoUrl(active, true);
      await submitRepoUrl(next);
      if (!late) await act(async () => repeated.resolve(job));
      vi.useFakeTimers();
      try {
        await act(async () => stream.mock.calls[1][2](result));
        await act(async () => held.resolve({ jobId: 'active', status: 'running' }));
        await act(async () =>
          stream.mock.calls[2][2]({ repoId: active.id, repoName: active.name }),
        );
        if (late) await act(async () => repeated.resolve(job));
        await act(async () => vi.advanceTimersByTimeAsync(1200));
      } finally {
        vi.useRealTimers();
      }
      await act(async () => replacement.resolve(updatedB));
      await act(async () => first.resolve(connectResultB));
      expect(stream.mock.calls.map((c) => c[0])).toEqual(['picker', 'shared', 'active']);
      expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual(
        late
          ? [active.path, next.path, next.path, active.path, next.path]
          : [active.path, next.path, next.path],
      );
      expect(currentState().currentRepo).toBe(next.path);
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    },
  );

  it.each([true, false])(
    'shares a single analysis for repeated submissions (cached ID %s)',
    async (cached) => {
      const active = { ...repoA, id: 'id-a' };
      vi.mocked(fetchRepos).mockResolvedValue([active, repoB]);
      if (!cached) vi.mocked(fetchRepos).mockResolvedValueOnce([repoA, repoB]);
      await exploreRepoA();
      vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
      await submitRepoUrl(active, true);
      await submitRepoUrl(active, true);
      expect(startAnalyze).toHaveBeenCalledTimes(2);
      const subscriptions = vi.mocked(streamAnalyzeProgress).mock.calls;
      for (const [id, , complete] of subscriptions) {
        expect(id).toBe('job-1');
        await act(async () => complete({ repoId: active.id, repoName: active.name }));
      }
      expect(connectToServer).toHaveBeenCalledTimes(2);
      expect(fetchRepos).toHaveBeenCalledTimes(2);
      expect(subscriptions).toHaveLength(1);
      expect(currentState().currentRepo).toBe(active.path);
    },
  );

  it('keeps the installed graph and the new target when a duplicate acknowledgement arrives', async () => {
    const active = { ...repoA, id: 'id-a' };
    vi.mocked(fetchRepos).mockResolvedValue([active, repoB]);
    await exploreRepoA();
    const repeated = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    const job = { jobId: 'shared', status: 'running' as const };
    vi.mocked(startAnalyze)
      .mockResolvedValueOnce(job)
      .mockReturnValueOnce(repeated.promise)
      .mockResolvedValueOnce({ jobId: 'next', status: 'running' });
    const stream = vi
      .mocked(streamAnalyzeProgress)
      .mockImplementationOnce(() => new AbortController());
    await submitRepoUrl(active, true);
    await submitRepoUrl(active, true);
    await act(async () => stream.mock.calls[0][2]({ repoId: active.id, repoName: active.name }));
    const canvas = screen.getByTestId('graph-canvas');
    act(() => currentState().setSelectedNode(connectResultA.nodes[0]));
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    });
    await act(async () => repeated.resolve(job));
    await act(async () => download.reject(new BackendError('Busy', 429, 'rate_limited')));
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    expect(currentState().selectedNode).toEqual(connectResultA.nodes[0]);
    expect(screen.getByRole('alert')).toHaveTextContent('429');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
      repoA.path,
      repoA.path,
      repoB.path,
      repoB.path,
    ]);
  });

  it('clears the previous picker after a deleted index returns to onboarding', async () => {
    const original = getBackendUrl();
    const other = 'http://127.0.0.1:14589';
    await exploreRepoA();
    const retired = Promise.withResolvers<ConnectResult>();
    vi.mocked(fetchRepos).mockResolvedValueOnce([repoB]);
    vi.mocked(connectToServer).mockReturnValueOnce(retired.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Delete repo-a'));
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
    localStorage.setItem('gitnexus-backend-url', other);
    try {
      vi.mocked(fetchRepos)
        .mockResolvedValueOnce([repoC])
        .mockRejectedValue(new Error('List unavailable'));
      vi.useFakeTimers();
      try {
        await act(async () => retired.reject(new Error('B unavailable')));
        await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
        await act(async () => vi.advanceTimersByTimeAsync(1200));
        await act(async () => vi.advanceTimersByTimeAsync(300));
      } finally {
        vi.useRealTimers();
      }
      vi.mocked(connectToServer).mockResolvedValueOnce({ ...connectResultB, repoInfo: repoC });
      fireEvent.click(screen.getAllByTestId('landing-repo-card')[0]);
      await screen.findByTestId('graph-canvas');
      expect(currentState().serverBaseUrl).toBe(other);
      expect(currentState().currentRepo).toBe(repoC.path);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      expect(screen.queryByTitle('Delete repo-b')).not.toBeInTheDocument();
      expect(currentState().availableRepos).toEqual([repoC]);
    } finally {
      localStorage.removeItem('gitnexus-backend-url');
      setBackendUrl(original);
    }
  });

  it('leaves a throttled graph download to manual Retry', async () => {
    await exploreRepoA();
    vi.mocked(connectToServer).mockRejectedValueOnce(
      new BackendError('slow down', 429, 'rate_limited', 45000),
    );
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      });
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(connectToServer).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('alert')).toHaveTextContent('HTTP 429');
      expect(screen.getByRole('timer')).toHaveTextContent('Too many requests. Try again in 44s.');
      expect(screen.getAllByText(/Too many requests/)).toHaveLength(1);
      await waitForGraphRetry(43_500);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      });
      expect(connectToServer).toHaveBeenCalledTimes(3);
      expect(startAnalyze).toHaveBeenCalledTimes(1);
      expect(currentState().currentRepo).toBe(repoA.path);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts re-analysis on browsers without Promise.withResolvers', async () => {
    await exploreRepoA();
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    const descriptor = Object.getOwnPropertyDescriptor(Promise, 'withResolvers');
    try {
      Reflect.deleteProperty(Promise, 'withResolvers');
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    } finally {
      if (descriptor) Object.defineProperty(Promise, 'withResolvers', descriptor);
    }
    expect(startAnalyze).toHaveBeenCalledWith({ path: repoA.path, force: true });
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
  });

  it.each(['pending', 'installed'])(
    'refreshes B if its previous download is %s when a second analysis finishes',
    async (phase) => {
      await exploreRepoA();
      const first = Promise.withResolvers<ConnectResult>();
      vi.mocked(connectToServer).mockReturnValueOnce(first.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
      await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
      vi.mocked(streamAnalyzeProgress).mockImplementationOnce(() => new AbortController());
      fireEvent.click(screen.getByText(/analyze a new repository/i));
      fireEvent.click(screen.getByRole('tab', { name: 'Local Folder' }));
      fireEvent.change(screen.getByTestId('local-path-input'), { target: { value: repoB.path } });
      fireEvent.click(screen.getByRole('button', { name: /analyze repository/i }));
      await waitFor(() => expect(streamAnalyzeProgress).toHaveBeenCalledTimes(2));
      if (phase === 'installed') await act(async () => first.resolve(connectResultB));
      const complete = vi.mocked(streamAnalyzeProgress).mock.calls[1][2];
      await act(async () => complete({ repoPath: repoB.path }));
      fireEvent.mouseDown(document.body);
      expect(connectToServer).toHaveBeenCalledTimes(3);
      const canvas = screen.getByTestId('graph-canvas');
      if (phase === 'pending') await act(async () => first.resolve(connectResultB));
      expect(screen.getByTestId('graph-canvas')).toBe(canvas);
      expect(currentState().currentRepo).toBe(repoB.path);
    },
  );

  it('tracks the active folder when the sheet closes before its job ID arrives', async () => {
    await exploreRepoA();
    const post = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(post.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(repoA, repoA.path, true);
    expect(streamAnalyzeProgress).not.toHaveBeenCalled();
    await act(async () => post.resolve({ jobId: 'submitted', status: 'running' }));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repoA.path);
  });

  it.each(['pending', 'failed', 'late'])('recovers A with B %s', async (stage) => {
    const active = { ...repoA, id: 'new-id' };
    vi.mocked(fetchRepos).mockResolvedValue([{ ...repoA, id: 'old-id' }, repoB]);
    await exploreRepoA();
    const listing = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos).mockReturnValueOnce(listing.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(active, active.path, true);
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder(repoB);
    const signal = vi.mocked(connectToServer).mock.lastCall?.[2];
    const fail = () =>
      act(async () => download.reject(new BackendError('Busy', 429, 'rate_limited')));
    if (stage === 'failed') await fail();
    await act(async () => listing.resolve([active, repoB]));
    if (stage === 'failed') {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(vi.mocked(connectToServer).mock.calls.map((c) => c[3])).toEqual([
        active.path,
        repoB.path,
        active.path,
      ]);
      expect(currentState().currentRepo).toBe(active.path);
      return;
    }
    expect(signal?.aborted).toBe(false);
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    if (stage === 'late') {
      await fail();
      expect(screen.getByRole('alert')).not.toHaveTextContent('429');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      });
      expect(currentState().currentRepo).toBe(active.path);
      return;
    }
    await act(async () => download.resolve(connectResultB));
    expect(currentState().currentRepo).toBe(repoB.path);
  });

  it('keeps a deletion from an unmounted app from clearing the new bookmark', async () => {
    await exploreRepoA();
    const deletion = Promise.withResolvers<void>();
    vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Delete repo-a'));
    expect(deleteRepo).toHaveBeenCalledWith(repoA.path);
    cleanup();
    window.history.replaceState(
      null,
      '',
      '/?server=http://localhost:4747&repo=%2Frepos%2Frepo-b&skipGraph=1',
    );
    render(<App />);
    await screen.findByTestId('graph-canvas');
    const bookmark = window.location.href;
    await act(async () => deletion.resolve());
    expect(window.location.href).toBe(bookmark);
    expect(currentState().currentRepo).toBe(repoB.path);
  });

  it('resets exploration on Re-analyze but keeps the same index’s chat history', async () => {
    const previous = await exploreRepoA();
    const replacement: ConnectResult = {
      ...connectResultA,
      nodes: [...connectResultA.nodes, ...connectResultB.nodes],
      relationships: [
        {
          id: 'new-import',
          sourceId: connectResultA.nodes[0].id,
          targetId: connectResultB.nodes[0].id,
          type: 'IMPORTS',
          confidence: 1,
          reason: 'direct import',
        },
      ],
    };
    vi.mocked(connectToServer).mockResolvedValueOnce(replacement);
    fireEvent.change(screen.getByPlaceholderText(/search nodes/i), { target: { value: 'alpha' } });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));

    await expectFreshSession(previous, repoA);
    expect(startAnalyze).toHaveBeenCalledWith({ path: repoA.path, force: true });
    expect(currentState().graph?.nodes).toEqual(replacement.nodes);
    expect(currentState().graph?.relationships).toEqual(replacement.relationships);
    expect(screen.getByPlaceholderText(/search nodes/i)).toHaveValue('');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.getByPlaceholderText(/search nodes/i)).toHaveFocus();
    expect(currentState().chatMessages).toEqual(previous.history);
  });

  it('retains the chosen server when re-analysis supersedes a landing connection during setup', async () => {
    const originalBackend = getBackendUrl();
    const server = 'http://127.0.0.1:14589';
    localStorage.setItem('gitnexus-backend-url', server + '/');
    try {
      const setup = Promise.withResolvers<never>();
      vi.mocked(buildCodebaseContext).mockReturnValueOnce(setup.promise);
      await renderLandingPage();
      fireEvent.click(screen.getAllByTestId('landing-repo-card')[0]);
      await waitFor(() => expect(buildCodebaseContext).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      await waitFor(() => expect(currentState().isAgentReady).toBe(true));
      await act(async () => setup.reject(new Error('superseded setup')));

      expect(vi.mocked(connectToServer).mock.lastCall?.[0]).toBe(server);
      expect(currentState().serverBaseUrl).toBe(server);
      expect(new URLSearchParams(window.location.search).get('server')).toBe(server);
    } finally {
      localStorage.removeItem('gitnexus-backend-url');
      setBackendUrl(originalBackend);
    }
  });

  it('retires a superseded graph and retries a failed download without re-analyzing', async () => {
    const previous = await exploreRepoA();
    const error = new BackendError('graph unavailable', 503, 'server');
    vi.mocked(connectToServer).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));

    const alert = await screen.findByRole('alert', {}, { timeout: 5000 });
    expect(alert).toHaveTextContent('Failed to load graph');
    expect(new URLSearchParams(window.location.search).has('skipGraph')).toBe(false);
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    const retry = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const pending = screen.getByRole('button', { name: 'Retry' });
    expect(pending).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(pending);
    expect(connectToServer).toHaveBeenCalledTimes(4);
    await act(async () => retry.resolve({ ...connectResultB, repoInfo: repoA }));
    await expectFreshSession(previous, repoA);
    expect(currentState().graph?.nodes).toEqual(connectResultB.nodes);
    expect(currentState().chatMessages).toEqual(previous.history);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(startAnalyze).toHaveBeenCalledTimes(1);
  });

  it('keeps the active graph usable when a different repo fails to reconnect', async () => {
    const previous = await exploreRepoA();
    vi.mocked(connectToServer).mockRejectedValueOnce(new Error('unavailable repo'));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    await screen.findByRole('alert');
    expect(screen.getByTestId('graph-canvas')).toBe(previous.canvas);
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(currentState().selectedNode).toEqual(connectResultA.nodes[0]);
    expect(new URLSearchParams(window.location.search).get('skipGraph')).toBe('0');

    fireEvent.click(screen.getByText(repoB.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps keyboard focus and reports progress while retrying a different repo', async () => {
    const previous = await exploreRepoA();
    const user = userEvent.setup();
    const retry = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer)
      .mockRejectedValueOnce(new Error('unavailable repo'))
      .mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    const button = await screen.findByRole('button', { name: 'Retry' });
    button.focus();
    await user.keyboard('{Enter}');
    expect(button).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Downloading graph');
    await user.keyboard('{Enter}');
    expect(connectToServer).toHaveBeenCalledTimes(3);
    await act(async () => retry.reject(new Error('still unavailable')));
    expect(button).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load graph');
    expect(screen.getByTestId('graph-canvas')).toBe(previous.canvas);
  });

  it('cancels the automatic reconnect retry after switching repositories', async () => {
    await exploreRepoA();
    const first = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(first.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));

    vi.useFakeTimers();
    try {
      await act(async () => first.reject(new BackendError('reopening', 503, 'server')));
      expect(screen.getByRole('button', { name: 'Retry' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(connectToServer).toHaveBeenCalledTimes(3);
      expect(currentState().currentRepo).toBe(repoB.path);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([repoA, repoB])(
    'ignores a delayed embedding job ID after analyzing $name',
    async (repo) => {
      const old = Promise.withResolvers<Awaited<ReturnType<typeof startEmbeddings>>>();
      vi.mocked(startEmbeddings)
        .mockReturnValueOnce(old.promise)
        .mockResolvedValueOnce({ jobId: 'fresh', status: 'running' });
      const stream = vi
        .mocked(streamEmbeddingProgress)
        .mockImplementation(() => new AbortController());
      localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
      try {
        await exploreRepoA();
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        fireEvent.click(screen.getByTitle('Re-analyze ' + repo.name));
        await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
        expect(currentState().currentRepo).toBe(repo.path);
        await act(async () => old.resolve({ jobId: 'old', status: 'running' }));
        expect(stream.mock.calls.map(([id]) => id)).toEqual(['fresh']);
        await act(async () => stream.mock.calls[0][2]({}));
        expect(currentState().embeddingStatus).toBe('ready');
      } finally {
        localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
      }
    },
  );

  it('detaches old embedding progress and ignores queued frames on another index', async () => {
    const controller = new AbortController();
    vi.mocked(startEmbeddings).mockResolvedValueOnce({ jobId: 'old', status: 'running' });
    const stream = vi.mocked(streamEmbeddingProgress).mockReturnValueOnce(controller);
    localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
    try {
      await exploreRepoA();
    } finally {
      localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
    }
    const [, progress, done] = stream.mock.calls[0];
    await act(async () => progress({ phase: 'embedding', percent: 43, message: 'working' }));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
    expect(controller.signal.aborted).toBe(true);
    await act(async () => progress({ phase: 'indexing', percent: 99, message: 'obsolete' }));
    await act(async () => done({}));
    expect(currentState().embeddingStatus).toBe('idle');
    expect(currentState().embeddingProgress).toBeNull();
  });

  it('keeps tracking embeddings for the original graph when a picker switch fails', async () => {
    const controller = new AbortController();
    vi.mocked(startEmbeddings).mockResolvedValueOnce({ jobId: 'initial', status: 'running' });
    const stream = vi.mocked(streamEmbeddingProgress).mockReturnValueOnce(controller);
    localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
    try {
      await exploreRepoA();
    } finally {
      localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
    }
    const [, progress, done] = stream.mock.calls[0];
    await act(async () => progress({ phase: 'indexing', percent: 90, message: 'preparing' }));
    const pending = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByRole('button', { name: repoB.name }));
    vi.useFakeTimers();
    try {
      await act(async () => pending.reject(new Error('B unavailable')));
      await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
    } finally {
      vi.useRealTimers();
    }
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(currentState().embeddingStatus).toBe('indexing');
    expect(controller.signal.aborted).toBe(false);
    await act(async () => done({}));
    expect(currentState().embeddingStatus).toBe('ready');
  });

  it('keeps automatic embeddings if a picker switch fails during agent setup', async () => {
    await exploreRepoA();
    const setup = Promise.withResolvers<void>();
    const context = vi.mocked(buildCodebaseContext).mock.results[0];
    if (context.type !== 'return') throw new Error('Agent context was unavailable');
    vi.mocked(buildCodebaseContext).mockReturnValueOnce(setup.promise.then(() => context.value));
    vi.mocked(startEmbeddings).mockResolvedValueOnce({ jobId: 'job-a', status: 'running' });
    vi.mocked(streamEmbeddingProgress).mockReturnValueOnce(new AbortController());
    localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
    try {
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      await waitFor(() => expect(buildCodebaseContext).toHaveBeenCalledTimes(2));
      vi.mocked(connectToServer).mockRejectedValueOnce(new Error('B unavailable'));
      vi.useFakeTimers();
      fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
      await act(async () => setup.resolve());
      expect(currentState().currentRepo).toBe(repoA.path);
      expect(startEmbeddings).toHaveBeenCalledTimes(1);
      expect(startEmbeddings).toHaveBeenCalledWith(repoA.path);
    } finally {
      localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
      vi.useRealTimers();
    }
  });

  it('keeps following a delayed re-analysis when deletion is rejected', async () => {
    const previous = await exploreRepoA();
    const job = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(job.promise);
    vi.mocked(deleteRepo).mockRejectedValueOnce(new Error('Repository busy'));
    vi.mocked(connectToServer).mockResolvedValueOnce({ ...updatedB, repoInfo: repoA });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    fireEvent.click(screen.getByTitle('Delete repo-a'));
    await screen.findByRole('alert');
    await act(async () => job.resolve({ jobId: 'late-job', status: 'running' }));
    expect(streamAnalyzeProgress).toHaveBeenCalledOnce();
    await expectFreshSession(previous, repoA);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(currentState().chatMessages).toEqual(previous.history);
  });

  it('does not subscribe to a delayed re-analysis job after the app unmounts', async () => {
    await exploreRepoA();
    const job = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(job.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    cleanup();

    await act(async () => job.resolve({ jobId: 'old-job', status: 'running' }));
    expect(streamAnalyzeProgress).not.toHaveBeenCalled();
  });

  it.each(['deep link', 'landing page', 'landing list'])(
    'ignores a late %s connection after unmount',
    async (source) => {
      const download = Promise.withResolvers<ConnectResult>();
      const repos = Promise.withResolvers<BackendRepo[]>();
      if (source !== 'landing list')
        vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
      if (source === 'deep link') {
        render(<App />);
      } else {
        await renderLandingPage();
        if (source === 'landing list') vi.mocked(fetchRepos).mockReturnValueOnce(repos.promise);
        fireEvent.click(screen.getAllByTestId('landing-repo-card')[0]);
      }
      if (source === 'landing list')
        await waitFor(() => expect(fetchRepos).toHaveBeenCalledTimes(2));
      else await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(1));
      cleanup();

      window.history.replaceState(
        null,
        '',
        '/?server=http://localhost:4747&repo=%2Frepos%2Frepo-b&skipGraph=1',
      );
      render(<App />);
      await screen.findByTestId('graph-canvas');
      const bookmark = window.location.href;
      await act(async () => {
        download.resolve(connectResultA);
        repos.resolve([repoA, repoB]);
      });
      expect(window.location.href).toBe(bookmark);
      expect(currentState().currentRepo).toBe(repoB.path);
      expect(vi.mocked(connectToServer).mock.lastCall?.[4]?.skipGraph).toBe(true);
    },
  );

  it.each(['analysis', 'picker'])(
    'keeps an unmounted %s download from rewriting a replacement app’s URL',
    async (source) => {
      await exploreRepoA();
      const download = Promise.withResolvers<ConnectResult>();
      vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(
        source === 'analysis'
          ? screen.getByTitle('Re-analyze repo-b')
          : screen.getByText(repoB.name),
      );
      await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
      cleanup();

      render(<App />);
      await screen.findByTestId('graph-canvas');
      await act(async () => download.resolve(connectResultB));
      expect(new URLSearchParams(window.location.search).get('repo')).toBe(repoA.path);
      expect(currentState().currentRepo).toBe(repoA.path);
      if (source === 'analysis')
        expect(vi.mocked(connectToServer).mock.calls[1][2]?.aborted).toBe(true);
    },
  );

  it('does not retry a failed analysis connection after unmount', async () => {
    await exploreRepoA();
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
    vi.useFakeTimers();
    try {
      await act(async () => download.reject(new BackendError('reopening', 503, 'server')));
      cleanup();
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(connectToServer).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a delayed analysis completion from navigating away from a different repo', async () => {
    await exploreRepoA();
    const job = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(job.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    fireEvent.click(screen.getByText(repoB.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));

    const canvas = screen.getByTestId('graph-canvas');
    await act(async () => job.resolve({ jobId: 'old-job', status: 'running' }));
    expect(streamAnalyzeProgress).toHaveBeenCalledTimes(1);
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    expect(currentState().currentRepo).toBe(repoB.path);
    expect(currentState().chatMessages).toEqual([]);
  });

  it.each(['early', 'late', 'failed'])(
    'starts embeddings once when returning during reanalysis (%s)',
    async (timing) => {
      await exploreRepoA();
      const job = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      vi.mocked(startAnalyze).mockReturnValueOnce(job.promise);
      vi.mocked(streamAnalyzeProgress).mockImplementationOnce(() => new AbortController());
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      fireEvent.click(screen.getByText(repoB.name));
      await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
      await act(async () => job.resolve({ jobId: 'in-flight', status: 'running' }));
      expect(streamAnalyzeProgress).toHaveBeenCalledTimes(1);
      const [, , complete, fail] = vi.mocked(streamAnalyzeProgress).mock.calls[0];

      const returning = Promise.withResolvers<ConnectResult>();
      vi.mocked(connectToServer)
        .mockReturnValueOnce(returning.promise)
        .mockResolvedValue({ ...updatedB, repoInfo: repoA });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByText(repoA.name));
      if (timing === 'early') await act(async () => complete({}));
      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      expect(connectToServer).toHaveBeenCalledTimes(3);
      const controller = new AbortController();
      vi.mocked(startEmbeddings).mockResolvedValueOnce({ jobId: 'fresh', status: 'running' });
      const stream = vi.mocked(streamEmbeddingProgress).mockReturnValueOnce(controller);
      localStorage.setItem(AUTO_START_EMBEDDINGS_STORAGE_KEY, 'true');
      try {
        await act(async () => returning.resolve(connectResultA));
        if (timing !== 'early') {
          expect(startEmbeddings).not.toHaveBeenCalled();
          await act(async () => (timing === 'failed' ? fail('Analysis failed') : complete({})));
        }
        await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
      } finally {
        localStorage.removeItem(AUTO_START_EMBEDDINGS_STORAGE_KEY);
      }
      expect(currentState().currentRepo).toBe(repoA.path);
      expect(connectToServer).toHaveBeenCalledTimes(timing === 'failed' ? 3 : 4);
      expect(currentState().graph?.nodes).toEqual(
        timing === 'failed' ? connectResultA.nodes : updatedB.nodes,
      );
      expect(startEmbeddings).toHaveBeenCalledTimes(1);
      expect(startEmbeddings).toHaveBeenCalledWith(repoA.path);
      expect(controller.signal.aborted).toBe(false);
      await act(async () => stream.mock.calls[0][2]({}));
      expect(currentState().embeddingStatus).toBe('ready');
    },
  );

  it('refreshes an index revisited before its analysis job ID arrives', async () => {
    const previous = await exploreRepoA();
    const job = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(job.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    fireEvent.click(screen.getByText(repoB.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByText(repoA.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoA.path));
    const canvas = screen.getByTestId('graph-canvas');
    const restored = currentState().chatMessages;
    expect(restored.map((message) => message.content)).toEqual(
      previous.history.map((message) => message.content),
    );
    expect(currentState().graph?.nodes).toEqual(connectResultA.nodes);
    vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: repoA });

    await act(async () => job.resolve({ jobId: 'returning-job', status: 'running' }));
    expect(streamAnalyzeProgress).toHaveBeenCalledTimes(1);
    expect(connectToServer).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId('graph-canvas')).not.toBe(canvas);
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(currentState().chatMessages).toEqual(restored);
  });

  it('waits for analysis before opening the same picker destination', async () => {
    const previous = await exploreRepoA();
    const job = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(job.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    const destination = screen.getByRole('button', { name: repoB.name });
    expect(destination).toBeDisabled();
    fireEvent.click(destination);
    expect(connectToServer).toHaveBeenCalledTimes(1);

    vi.mocked(connectToServer).mockResolvedValue(updatedB);
    await act(async () => job.resolve({ jobId: 'new-job', status: 'running' }));
    expect(streamAnalyzeProgress).toHaveBeenCalledTimes(1);
    await expectFreshSession(previous, repoB);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(destination).toBeEnabled();
  });

  it('allows opening a pending analysis after leaving and returning to its starting repo', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    await exploreRepoA();
    vi.mocked(streamAnalyzeProgress).mockImplementationOnce(() => new AbortController());
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    await waitFor(() => expect(streamAnalyzeProgress).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: repoB.name })).toBeDisabled();

    vi.mocked(connectToServer).mockResolvedValueOnce({ ...connectResultA, repoInfo: repoC });
    fireEvent.click(screen.getByText(repoC.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoC.path));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByText(repoA.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoA.path));

    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    const destination = screen.getByRole('button', { name: repoB.name });
    expect(destination).toBeEnabled();
    fireEvent.click(destination);
    await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
    vi.mocked(connectToServer).mockResolvedValue(updatedB);
    const complete = vi.mocked(streamAnalyzeProgress).mock.calls[0][2];
    await act(async () => complete({}));
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
  });

  it('reloads the active index when a second analysis finishes after the first download', async () => {
    const { previous, download, complete } = await startAnalysisDuringDownload(repoB);
    await act(async () => download.resolve(connectResultB));
    await expectFreshSession(previous, repoB);
    vi.mocked(connectToServer).mockResolvedValue(updatedB);
    await act(async () => complete({}));
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(currentState().currentRepo).toBe(repoB.path);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(currentState().graph?.relationships).toEqual(updatedB.relationships);
  });

  it('opens a newer analysis after the previous active index finishes reloading', async () => {
    const { previous, download, complete } = await startAnalysisDuringDownload(repoB, repoA);
    await act(async () => download.resolve(connectResultA));
    await expectFreshSession(previous, repoA);
    await act(async () => complete({}));
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(currentState().currentRepo).toBe(repoB.path);
    expect(currentState().graph?.nodes).toEqual(connectResultB.nodes);
    expect(currentState().chatMessages).toEqual([]);
  });

  it('accepts a second completion before React commits the first replacement', async () => {
    const { download, complete } = await startAnalysisDuringDownload(repoB);
    const session = currentState().getRepoSession();
    const installed = Promise.withResolvers<void>();
    const replace = window.history.replaceState.bind(window.history);
    const update = vi.spyOn(window.history, 'replaceState').mockImplementationOnce((...args) => {
      replace(...args);
      installed.resolve();
    });
    vi.mocked(connectToServer).mockResolvedValue(updatedB);
    try {
      await act(async () => {
        download.resolve(connectResultB);
        await installed.promise;
        expect(currentState().getRepoSession()).toBeGreaterThan(session);
        expect(currentState().currentRepo).toBe(repoA.path);
        complete({});
      });
    } finally {
      update.mockRestore();
    }
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(currentState().currentRepo).toBe(repoB.path);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(currentState().graph?.relationships).toEqual(updatedB.relationships);
  });

  it('only accepts the latest of two overlapping re-analysis reconnects', async () => {
    const previous = await exploreRepoA();
    const first = Promise.withResolvers<ConnectResult>();
    const second = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(3));

    expect(previous.canvas).not.toBeInTheDocument();
    await act(async () => first.resolve(connectResultA));
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    await act(async () => second.resolve(connectResultB));
    await expectFreshSession(previous, repoB);
  });

  it.each(['superseded', 'failed'])(
    'keeps Retry on the active index after its download is %s and the next repo fails',
    async (outcome) => {
      const previous = await exploreRepoA();
      const replacement = { ...connectResultB, repoInfo: repoA };
      const first = Promise.withResolvers<ConnectResult>();
      const second = Promise.withResolvers<ConnectResult>();
      vi.mocked(connectToServer)
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValue(replacement);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
      if (outcome === 'failed') {
        await act(async () => first.reject(new Error('A unavailable')));
        expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
      }
      fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
      await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(3));
      if (outcome === 'superseded') await act(async () => first.resolve(replacement));
      await act(async () => second.reject(new Error('B unavailable')));

      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await expectFreshSession(previous, repoA);
      expect(currentState().graph?.nodes).toEqual(replacement.nodes);
      expect(currentState().chatMessages).toEqual(previous.history);
      expect(startAnalyze).toHaveBeenCalledTimes(2);
    },
  );

  it('loads the new graph when the repository list endpoint is unavailable', async () => {
    const previous = await exploreRepoA();
    vi.mocked(fetchRepos).mockRejectedValue(new BackendError('list unavailable', 503, 'server'));
    vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: repoA });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      await act(async () => vi.advanceTimersByTimeAsync(1500));
    } finally {
      vi.useRealTimers();
    }
    expect(connectToServer).toHaveBeenCalledTimes(2);
    await expectFreshSession(previous, repoA);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    expect(currentState().availableRepos).toEqual([repoA, repoB]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('accepts a new graph before the list refresh and ignores an older list arriving last', async () => {
    const initial = Promise.withResolvers<BackendRepo[]>();
    const refreshed = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos)
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refreshed.promise);
    const previous = await exploreRepoA();
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder();
    await expectFreshSession(previous, repoB);
    await act(async () => refreshed.resolve([repoA, repoB]));
    await act(async () => initial.resolve([repoA]));
    expect(currentState().availableRepos).toEqual([repoA, repoB]);
    expect(currentState().currentRepo).toBe(repoB.path);
  });

  it.each(['late', 'unavailable'])(
    'keeps a new analysis in the picker when its list is %s after switching back',
    async (outcome) => {
      vi.mocked(fetchRepos).mockResolvedValue([repoA]);
      const previous = await exploreRepoA();
      const pending = Promise.withResolvers<BackendRepo[]>();
      vi.mocked(fetchRepos).mockReturnValueOnce(pending.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await analyzeLocalFolder();
      await expectFreshSession(previous, repoB);

      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByText(repoA.name));
      await waitFor(() => expect(currentState().currentRepo).toBe(repoA.path));
      await act(async () => {
        if (outcome === 'late') pending.resolve([repoA, repoB, repoC]);
        else pending.reject(new BackendError('list unavailable', 503, 'server'));
      });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      expect(screen.getByText(repoB.name)).toBeVisible();
      if (outcome === 'late') expect(screen.getByText(repoC.name)).toBeVisible();
      expect(currentState().currentRepo).toBe(repoA.path);
    },
  );

  it.each(['analysis', 'deletion'])(
    'ignores an older list from %s after a newer refresh',
    async (first) => {
      vi.mocked(fetchRepos).mockResolvedValue([repoA, repoC]);
      const previous = await exploreRepoA();
      const pending = Promise.withResolvers<BackendRepo[]>();
      vi.mocked(fetchRepos).mockReturnValueOnce(pending.promise).mockResolvedValue([repoA, repoB]);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      if (first === 'deletion') {
        fireEvent.click(screen.getByTitle('Delete repo-c'));
        await waitFor(() => expect(fetchRepos).toHaveBeenCalledTimes(2));
      }
      await analyzeLocalFolder();
      await expectFreshSession(previous, repoB);
      if (first === 'analysis') {
        fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
        fireEvent.click(screen.getByTitle('Delete repo-c'));
      }
      await waitFor(() => expect(fetchRepos).toHaveBeenCalledTimes(3));
      expect(deleteRepo).toHaveBeenCalledWith(repoC.path);
      await act(async () =>
        pending.resolve(first === 'analysis' ? [repoA, repoB, repoC] : [repoA]),
      );
      expect(currentState().availableRepos).toEqual([repoA, repoB]);
      expect(currentState().currentRepo).toBe(repoB.path);
    },
  );

  it.each([
    { first: repoA, second: repoB, remaining: repoC },
    { first: repoA, second: repoC, remaining: repoB },
    { first: repoC, second: repoA, remaining: repoB },
  ])(
    'switches after deleting $first.name and $second.name before the older list returns',
    async ({ first, second, remaining }) => {
      vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
      await exploreRepoA();
      const pending = Promise.withResolvers<BackendRepo[]>();
      vi.mocked(fetchRepos).mockReturnValueOnce(pending.promise).mockResolvedValue([remaining]);
      vi.mocked(connectToServer).mockResolvedValue({ ...connectResultB, repoInfo: remaining });
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Delete ' + first.name));
      await waitFor(() => expect(fetchRepos).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByTitle('Delete ' + second.name));
      await waitFor(() => expect(currentState().currentRepo).toBe(remaining.path));
      await act(async () => pending.resolve([second, remaining]));
      expect(currentState().availableRepos).toEqual([remaining]);
      expect(deleteRepo).toHaveBeenCalledTimes(2);
      expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(remaining.path);
      expect(currentState().currentRepo).toBe(remaining.path);
      expect(new URLSearchParams(window.location.search).get('repo')).toBe(remaining.path);
    },
  );

  it('falls back after overlapping deletions when the newest list request fails', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    await exploreRepoA();
    const earlier = Promise.withResolvers<BackendRepo[]>();
    vi.mocked(fetchRepos)
      .mockReturnValueOnce(earlier.promise)
      .mockRejectedValueOnce(new Error('List unavailable'));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Delete repo-a'));
    await waitFor(() => expect(fetchRepos).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTitle('Delete repo-c'));
    await waitFor(() => expect(fetchRepos).toHaveBeenCalledTimes(3));
    await act(async () => earlier.resolve([repoB]));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
    expect(currentState().availableRepos).toEqual([repoB]);
    expect(new URLSearchParams(window.location.search).get('repo')).toBe(repoB.path);
  });

  it('prevents selecting a repo while its deletion is pending', async () => {
    const previous = await exploreRepoA();
    const deletion = Promise.withResolvers<void>();
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
    vi.mocked(connectToServer).mockReturnValue(download.promise);
    vi.mocked(fetchRepos).mockResolvedValue([repoA]);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Delete repo-b'));
    fireEvent.click(screen.getByRole('button', { name: repoB.name }));
    await act(async () => deletion.resolve());
    await act(async () => download.resolve(connectResultB));
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(currentState().availableRepos).toEqual([repoA]);
    expect(screen.getByTestId('graph-canvas')).toBe(previous.canvas);
    expect(new URLSearchParams(window.location.search).get('repo')).toBe(repoA.path);
  });

  it('waits for overlapping deletions before choosing a fallback', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    await exploreRepoA();
    const deletion = Promise.withResolvers<void>();
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
    vi.mocked(fetchRepos).mockResolvedValueOnce([repoB, repoC]).mockResolvedValue([repoC]);
    vi.mocked(connectToServer).mockImplementation(async (_url, _progress, _signal, repo) =>
      repo === repoB.path ? download.promise : { ...connectResultB, repoInfo: repoC },
    );
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Delete repo-b'));
    fireEvent.click(screen.getByTitle('Delete repo-a'));
    await waitFor(() => expect(fetchRepos).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).has('repo')).toBe(false);
    await act(async () => deletion.resolve());
    await act(async () => download.resolve(connectResultB));
    expect(currentState().currentRepo).toBe(repoC.path);
    expect(currentState().availableRepos).toEqual([repoC]);
    expect(new URLSearchParams(window.location.search).get('repo')).toBe(repoC.path);
    expect(vi.mocked(connectToServer).mock.calls.map((call) => call[3])).toEqual([
      repoA.path,
      repoC.path,
    ]);
  });

  it.each(['overlapping deletions', 'a throttled fallback'])(
    'reloads once when the last two repositories are removed with %s',
    async (scenario) => {
      await exploreRepoA();
      const deletion = Promise.withResolvers<void>();
      const throttled = scenario === 'a throttled fallback';
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      if (throttled) {
        vi.mocked(connectToServer).mockRejectedValueOnce(
          new BackendError('Busy', 429, 'rate_limited'),
        );
        await act(async () => {
          fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
        });
        expect(screen.getByRole('alert')).toHaveTextContent('429');
      }
      vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
      vi.mocked(fetchRepos).mockResolvedValueOnce([repoB]).mockResolvedValue([]);
      const original = window.location;
      const reload = vi.fn();
      vi.stubGlobal('location', {
        get href() {
          return original.href;
        },
        reload,
      });
      try {
        if (!throttled) fireEvent.click(screen.getByTitle('Delete repo-b'));
        await act(async () => {
          fireEvent.click(screen.getByTitle('Delete repo-a'));
        });
        expect(reload).not.toHaveBeenCalled();
        await act(async () => deletion.resolve());
        if (throttled) {
          expect(reload).not.toHaveBeenCalled();
          await act(async () => {
            fireEvent.click(screen.getByTitle('Delete repo-b'));
          });
        }
        expect(reload).toHaveBeenCalledTimes(1);
        expect(new URL(original.href).searchParams.has('repo')).toBe(false);
        expect(connectToServer).toHaveBeenCalledTimes(throttled ? 2 : 1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    'waiting for ID',
    'waiting for completion',
    'closed menu',
    'failed POST',
    'failed job',
    'manual picker',
  ])('preserves the explicit re-analysis across deletion while %s', async (mode) => {
    const list = vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    await exploreRepoA();
    const deletion = Promise.withResolvers<void>();
    const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
    vi.mocked(startAnalyze).mockReturnValueOnce(accepted.promise);
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    const read = vi
      .mocked(connectToServer)
      .mockImplementation(async (_url, _p, _s, repo) =>
        repo === repoC.path ? { ...updatedB, repoInfo: repoC } : connectResultB,
      );
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Delete repo-a'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-c'));
    expect(startAnalyze).toHaveBeenCalledExactlyOnceWith({ path: repoC.path, force: true });
    const accept = () => accepted.resolve({ jobId: 'pending-c', status: 'running' });
    if (mode === 'waiting for completion' || mode === 'failed job') await act(async () => accept());
    if (mode === 'closed menu') fireEvent.mouseDown(document.body);
    list.mockResolvedValue([repoB, repoC]);
    await act(async () => deletion.resolve());
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('graph-canvas')).toBeNull();
    if (mode === 'manual picker') {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      });
    }
    if (mode === 'failed POST')
      await act(async () => accepted.reject(new Error('Request rejected')));
    else {
      if (!stream.mock.calls.length) await act(async () => accept());
      if (mode === 'failed job') await act(async () => stream.mock.calls[0][3]('Failed'));
      else await act(async () => stream.mock.calls[0][2]({ repoName: repoC.name, repoId: 'id-c' }));
    }
    const target = mode.startsWith('failed') || mode === 'manual picker' ? repoB : repoC;
    expect(currentState().currentRepo).toBe(target.path);
    expect(read.mock.calls.map((call) => call[3])).toEqual([repoA.path, target.path]);
    expect(new URLSearchParams(location.search).get('repo')).toBe(target.path);
    expect(screen.getByTestId('graph-canvas')).toBeVisible();
  });

  it.each(['succeeds', 'is throttled'])(
    'keeps a new listing after deleting the last entry when its download %s',
    async (outcome) => {
      const list = vi.mocked(fetchRepos).mockResolvedValue([repoA]);
      await exploreRepoA();
      const deletion = Promise.withResolvers<void>();
      vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      const read = vi.mocked(connectToServer).mockResolvedValue(connectResultB);
      const target = { ...repoB, id: 'new-b' };
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Delete repo-a'));
      fireEvent.mouseDown(document.body);
      await submitRepoUrl(target);
      const original = window.location;
      const reload = vi.fn();
      vi.stubGlobal('location', {
        get href() {
          return original.href;
        },
        reload,
      });
      try {
        list.mockResolvedValue([]);
        await act(async () => deletion.resolve());
        expect(screen.queryByTestId('graph-canvas')).toBeNull();
        list.mockResolvedValue([target]);
        if (outcome === 'is throttled')
          read.mockRejectedValueOnce(new BackendError('Busy', 429, 'rate_limited', 45000));
        vi.useFakeTimers();
        try {
          await act(async () =>
            stream.mock.calls[0][2]({ repoName: target.name, repoId: target.id }),
          );
          await act(async () => vi.advanceTimersByTimeAsync(1200));
          expect(reload).not.toHaveBeenCalled();
          expect(read).toHaveBeenCalledTimes(2);
          if (outcome === 'is throttled') {
            expect(screen.getByRole('timer')).toHaveTextContent('45s');
            await waitForGraphRetry();
            await act(async () => {
              fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
            });
            expect(read).toHaveBeenCalledTimes(3);
          }
        } finally {
          vi.useRealTimers();
        }
        expect(startAnalyze).toHaveBeenCalledTimes(1);
        expect(currentState().currentRepo).toBe(target.path);
        expect(new URL(original.href).searchParams.get('repo')).toBe(target.path);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['confirmed', 'dismissed', 'failed'])(
    'preserves the analysis sheet across deletion until %s',
    async (mode) => {
      const target = { ...repoC, id: 'opaque-c' };
      const list = vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, target]);
      await exploreRepoA();
      const deletion = Promise.withResolvers<void>();
      const accepted = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
      vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
      vi.mocked(startAnalyze).mockReturnValueOnce(accepted.promise);
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      const read = vi
        .mocked(connectToServer)
        .mockImplementation(async (_url, _p, _s, repo) =>
          repo === target.path ? { ...updatedB, repoInfo: target } : connectResultB,
        );
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Delete repo-a'));
      fireEvent.mouseDown(document.body);
      await submitRepoUrl(target);
      list.mockResolvedValue([repoB, target]);
      await act(async () => deletion.resolve());
      expect(read).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('graph-canvas')).toBeNull();
      if (mode === 'dismissed')
        await act(async () => {
          fireEvent.mouseDown(document.body);
        });
      if (mode === 'failed') await act(async () => accepted.reject(new Error('Failed POST')));
      else {
        await act(async () => accepted.resolve({ jobId: 'c', status: 'running' }));
        vi.useFakeTimers();
        try {
          await act(async () =>
            stream.mock.calls[0][2]({ repoName: target.name, repoId: target.id }),
          );
          await act(async () => vi.advanceTimersByTimeAsync(1200));
        } finally {
          vi.useRealTimers();
        }
      }
      const chosen = mode === 'confirmed' ? target : repoB;
      expect(currentState().currentRepo).toBe(chosen.path);
      expect(read.mock.calls.map((call) => call[3])).toEqual([repoA.path, chosen.path]);
      expect(screen.getByTestId('graph-canvas')).toBeVisible();
    },
  );

  it.each([
    'succeeds',
    'fails',
    'is throttled',
    'is throttled before deletion',
    'outlives an empty listing',
  ])('defers deletion fallback until a newer analysis download %s', async (outcome) => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    await exploreRepoA();
    const deletion = Promise.withResolvers<void>();
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
    vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
    const early = outcome === 'is throttled before deletion';
    const throttle = () =>
      act(async () => {
        vi.useFakeTimers();
        download.reject(new BackendError('Busy', 429, 'rate_limited', 45000));
      });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    if (!early) fireEvent.click(screen.getByTitle('Delete repo-a'));
    await act(async () => {
      fireEvent.click(screen.getByTitle('Re-analyze repo-c'));
    });
    const signal = vi.mocked(connectToServer).mock.lastCall?.[2];
    expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repoC.path);
    if (early) {
      fireEvent.click(screen.getByTitle('Delete repo-a'));
      await throttle();
    }
    const remaining =
      outcome === 'outlives an empty listing'
        ? []
        : outcome === 'is throttled' || early
          ? [repoC]
          : [repoB, repoC];
    vi.mocked(fetchRepos).mockResolvedValue(remaining);
    await act(async () => deletion.resolve());
    expect(signal?.aborted).toBe(false);
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    expect(connectToServer).toHaveBeenCalledTimes(2);
    if (outcome === 'is throttled' || early) {
      if (!early) await throttle();
      expect(connectToServer).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('timer')).toHaveTextContent('45s');
      vi.mocked(connectToServer).mockResolvedValueOnce({ ...connectResultB, repoInfo: repoC });
      await waitForGraphRetry();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      });
      expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repoC.path);
      expect(currentState().currentRepo).toBe(repoC.path);
      return;
    }
    if (outcome === 'fails') {
      await act(async () => download.reject(new Error('Cannot download C')));
    } else {
      await act(async () => download.resolve({ ...connectResultB, repoInfo: repoC }));
    }
    const expected = outcome === 'fails' ? repoB : repoC;
    expect(currentState().currentRepo).toBe(expected.path);
    expect(new URLSearchParams(location.search).get('repo')).toBe(expected.path);
    expect(connectToServer).toHaveBeenCalledTimes(outcome === 'fails' ? 3 : 2);
  });

  it('keeps a newer picker switch when deletion of the original repo finishes', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    await exploreRepoA();
    const deletion = Promise.withResolvers<void>();
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
    vi.mocked(fetchRepos).mockResolvedValue([repoB, repoC]);
    vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Delete repo-a'));
    fireEvent.click(screen.getByRole('button', { name: repoC.name }));
    await act(async () => deletion.resolve());
    await act(async () => download.resolve({ ...connectResultB, repoInfo: repoC }));
    expect(currentState().currentRepo).toBe(repoC.path);
    expect(new URLSearchParams(window.location.search).get('repo')).toBe(repoC.path);
    expect(connectToServer).toHaveBeenCalledTimes(2);
  });

  it.each(['automatic', 'explicit'])(
    'returns to onboarding when the %s deletion fallback fails',
    async (choice) => {
      await exploreRepoA();
      const manual = choice === 'explicit';
      const busy = new BackendError('Busy', 429, 'rate_limited');
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      if (manual) {
        vi.mocked(connectToServer).mockRejectedValueOnce(busy);
        await act(async () => {
          fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
        });
      }
      vi.mocked(fetchRepos).mockResolvedValue([repoB]);
      const fallback = Promise.withResolvers<ConnectResult>();
      vi.mocked(connectToServer).mockReturnValueOnce(fallback.promise);
      await act(async () => {
        fireEvent.click(screen.getByTitle('Delete repo-a'));
      });
      if (manual) {
        expect(screen.getByRole('alert')).toHaveTextContent('429');
        fireEvent.click(screen.getByRole('button', { name: repoB.name }));
      }
      await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(manual ? 3 : 2));
      vi.useFakeTimers();
      try {
        await act(async () => fallback.reject(manual ? busy : new Error('B unavailable')));
        await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS + 1));
      } finally {
        vi.useRealTimers();
      }
      expect(connectToServer).toHaveBeenCalledTimes(manual ? 3 : 2);
      expect(screen.queryByTestId('repo-switcher-trigger')).not.toBeInTheDocument();
      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      expect(new URLSearchParams(window.location.search).has('repo')).toBe(false);
    },
  );

  it('lists a new repo even if a picker choice supersedes its graph download', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoC]);
    await exploreRepoA();
    const download = Promise.withResolvers<ConnectResult>();
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    vi.mocked(connectToServer)
      .mockReturnValueOnce(download.promise)
      .mockResolvedValueOnce({ ...connectResultA, repoInfo: repoC });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await analyzeLocalFolder();
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByText(repoC.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoC.path));
    await act(async () => download.resolve(connectResultB));
    expect(currentState().currentRepo).toBe(repoC.path);
    expect(currentState().availableRepos).toEqual([repoA, repoB, repoC]);
  });

  it.each(['before', 'after'])(
    'does not keep a repo deleted %s its automatic download finishes',
    async (order) => {
      await exploreRepoA();
      const download = Promise.withResolvers<ConnectResult>();
      const deletion = Promise.withResolvers<void>();
      vi.mocked(connectToServer).mockReturnValueOnce(download.promise);
      vi.mocked(deleteRepo).mockReturnValueOnce(deletion.promise);
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-b'));
      await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));
      vi.mocked(fetchRepos).mockResolvedValue([repoA]);
      fireEvent.click(screen.getByTitle('Delete repo-b'));
      if (order === 'after') {
        await act(async () => download.resolve(connectResultB));
        expect(currentState().currentRepo).toBe(repoB.path);
      }
      await act(async () => deletion.resolve());
      await waitFor(() => expect(currentState().availableRepos).toEqual([repoA]));
      if (order === 'before') await act(async () => download.resolve(connectResultB));
      expect(currentState().currentRepo).toBe(repoA.path);
      expect(currentState().availableRepos).toEqual([repoA]);
      expect(new URLSearchParams(window.location.search).get('repo')).toBe(repoA.path);
    },
  );

  it('recovers the active graph when the browser rejects bookmark writes', async () => {
    const { previous, download, complete } = await startAnalysisDuringDownload(repoA);
    const write = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {
      throw new DOMException('History update rejected', 'SecurityError');
    });
    try {
      vi.mocked(connectToServer).mockRejectedValueOnce(new Error('A unavailable'));
      await act(async () => complete({}));
      await act(async () => download.resolve(connectResultB));
      expect(write).toHaveBeenCalled();
      expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect(retry).toBeEnabled();
      vi.mocked(connectToServer).mockResolvedValueOnce({ ...updatedB, repoInfo: repoA });
      fireEvent.click(retry);
      await screen.findByTestId('graph-canvas');
      expect(currentState().currentRepo).toBe(repoA.path);
      expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
      expect(currentState().chatMessages).toEqual(previous.history);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      write.mockRestore();
    }
  });

  it('opens a third analysis target requested during an earlier download', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    const { previous, download, complete } = await startAnalysisDuringDownload(repoC);
    await act(async () => download.resolve(connectResultB));
    await expectFreshSession(previous, repoB);

    vi.mocked(connectToServer).mockResolvedValue({ ...updatedB, repoInfo: repoC });
    await act(async () => complete({}));
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(vi.mocked(connectToServer).mock.lastCall?.[3]).toBe(repoC.path);
    expect(currentState().currentRepo).toBe(repoC.path);
    expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
  });

  it('keeps a later picker choice when an earlier analysis targets a different repo', async () => {
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB, repoC]);
    const { previous, download, complete } = await startAnalysisDuringDownload(repoC);
    await act(async () => download.resolve(connectResultB));
    await expectFreshSession(previous, repoB);
    fireEvent.click(screen.getByText(repoA.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoA.path));
    await act(async () => complete({}));
    expect(connectToServer).toHaveBeenCalledTimes(3);
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(currentState().graph?.nodes).toEqual(connectResultA.nodes);
  });

  it('ignores an analysis completion from the session replaced by another download', async () => {
    const { previous, download, complete } = await startAnalysisDuringDownload(repoA);
    await act(async () => download.resolve(connectResultB));
    await expectFreshSession(previous, repoB);
    const canvas = screen.getByTestId('graph-canvas');

    vi.mocked(connectToServer).mockRejectedValue(new Error('A unavailable'));
    await act(async () => complete({}));
    expect(connectToServer).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    expect(currentState().graph?.nodes).toEqual(connectResultB.nodes);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores a re-analysis download that resolves after a later repo switch', async () => {
    await exploreRepoA();
    const reconnect = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(reconnect.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    await waitFor(() => expect(connectToServer).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByText(repoB.name));
    await waitFor(() => expect(currentState().currentRepo).toBe(repoB.path));
    const canvas = screen.getByTestId('graph-canvas');
    await act(async () => reconnect.resolve(connectResultA));

    expect(currentState().currentRepo).toBe(repoB.path);
    expect(currentState().chatMessages).toEqual([]);
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    expect(new URLSearchParams(window.location.search).get('repo')).toBe(repoB.path);
  });

  it('keeps the loading overlay when an earlier re-analysis finishes agent setup', async () => {
    await exploreRepoA();
    const setup = Promise.withResolvers<never>();
    vi.mocked(buildCodebaseContext).mockReturnValueOnce(setup.promise);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    await waitFor(() => expect(buildCodebaseContext).toHaveBeenCalledTimes(2));

    const connection = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(connection.promise);
    let switching!: Promise<void>;
    act(() => {
      switching = currentState().switchRepo(repoB.path);
    });
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    await act(async () => setup.reject(new Error('superseded setup')));
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();

    await act(async () => {
      connection.resolve(connectResultB);
      await switching;
    });
    expect(currentState().currentRepo).toBe(repoB.path);
    expect(currentState().isAgentReady).toBe(true);
  });

  it('keeps Load graph anyway progress when earlier analysis finishes agent setup', async () => {
    await exploreRepoA();
    const setup = Promise.withResolvers<void>();
    const context = vi.mocked(buildCodebaseContext).mock.results[0];
    if (context.type !== 'return') throw new Error('Agent context was unavailable');
    vi.mocked(buildCodebaseContext).mockReturnValueOnce(setup.promise.then(() => context.value));
    vi.mocked(connectToServer).mockResolvedValueOnce({
      ...connectResultA,
      nodes: [],
      graphSkipped: true,
    });
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
    await waitFor(() => expect(currentState().graphMode).toBe('chatOnly'));
    await waitFor(() => expect(buildCodebaseContext).toHaveBeenCalledTimes(2));

    const fullGraph = Promise.withResolvers<ConnectResult>();
    vi.mocked(connectToServer).mockReturnValueOnce(fullGraph.promise);
    act(() => {
      void currentState().loadGraphAnyway();
    });
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    await act(async () => setup.resolve());
    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    await act(async () => fullGraph.resolve(connectResultA));
    expect(currentState().graphMode).toBe('full');
  });

  it('does not offer picker cancellation while Load graph anyway waits for identity', async () => {
    const sibling = { ...repoB, id: 'id-b', name: repoA.name };
    vi.mocked(fetchRepos).mockRejectedValue(new Error('No list'));
    const read = vi.mocked(connectToServer).mockResolvedValueOnce({
      ...connectResultA,
      nodes: [],
      graphSkipped: true,
    });
    render(<App />);
    await screen.findByTestId('graph-canvas');
    expect(currentState().graphMode).toBe('chatOnly');
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    await submitRepoUrl(sibling, true);
    const full = Promise.withResolvers<ConnectResult>();
    read.mockReturnValueOnce(full.promise);
    act(() => {
      void currentState().loadGraphAnyway();
    });
    const signal = read.mock.lastCall?.[2];
    await act(async () => stream.mock.calls[0][2]({ repoId: sibling.id, repoName: sibling.name }));
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    vi.mocked(fetchRepos).mockResolvedValue([repoA, sibling]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(signal?.aborted).toBe(false);
    await act(async () => full.resolve(connectResultA));
    expect(currentState().graphMode).toBe('full');
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps the active chat-only graph mode when a picker switch fails', async () => {
    window.history.replaceState(
      null,
      '',
      '/?server=http://localhost:4747&repo=%2Frepos%2Frepo-a&skipGraph=1',
    );
    vi.mocked(connectToServer).mockResolvedValueOnce({
      ...connectResultA,
      nodes: [],
      graphSkipped: true,
    });
    render(<App />);
    await screen.findByTestId('graph-canvas');
    expect(currentState().graphMode).toBe('chatOnly');
    const bookmark = window.location.href;
    vi.mocked(connectToServer).mockRejectedValueOnce(new Error('B unavailable'));
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByText(repoB.name));
      await act(async () => vi.advanceTimersByTimeAsync(ERROR_RESET_DELAY_MS));
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    expect(currentState().currentRepo).toBe(repoA.path);
    expect(currentState().graphMode).toBe('chatOnly');
    expect(currentState().chatOnlyNodeCount).toBe(1);
    expect(window.location.href).toBe(bookmark);
  });

  it.each(['succeeds', 'fails'])(
    'retires Load graph anyway when the new graph download %s',
    async (outcome) => {
      vi.mocked(connectToServer).mockResolvedValueOnce({
        ...connectResultA,
        nodes: [],
        graphSkipped: true,
      });
      render(<App />);
      await screen.findByTestId('graph-canvas');
      expect(currentState().graphMode).toBe('chatOnly');
      vi.mocked(streamAnalyzeProgress).mockImplementationOnce(() => new AbortController());
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      fireEvent.click(screen.getByTitle('Re-analyze repo-a'));
      await waitFor(() => expect(streamAnalyzeProgress).toHaveBeenCalledTimes(1));

      const stale = Promise.withResolvers<ConnectResult>();
      vi.mocked(connectToServer).mockReturnValueOnce(stale.promise);
      act(() => {
        void currentState().loadGraphAnyway();
      });
      expect(vi.mocked(connectToServer).mock.lastCall?.[4]?.skipGraph).toBe(false);
      if (outcome === 'fails')
        vi.mocked(connectToServer).mockRejectedValueOnce(new Error('offline'));
      else vi.mocked(connectToServer).mockResolvedValueOnce({ ...updatedB, repoInfo: repoA });
      const complete = vi.mocked(streamAnalyzeProgress).mock.calls[0][2];
      await act(async () => complete({}));
      expect(connectToServer).toHaveBeenCalledTimes(3);
      if (outcome === 'fails') expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
      await act(async () => stale.resolve(connectResultA));
      if (outcome === 'fails') expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
      else expect(currentState().graph?.nodes).toEqual(updatedB.nodes);
    },
  );

  it('preserves ?skipGraph during initial URL auto-connect', async () => {
    window.history.replaceState(
      null,
      '',
      '/?server=http://localhost:4747&repo=%2Frepos%2Frepo-a&skipGraph=1',
    );
    vi.mocked(connectToServer).mockResolvedValueOnce({
      ...connectResultA,
      nodes: [],
      graphSkipped: true,
    });

    render(<App />);
    await screen.findByTestId('graph-canvas');
    expect(vi.mocked(connectToServer).mock.lastCall?.[4]?.skipGraph).toBe(true);
    expect(currentState().graphMode).toBe('chatOnly');
    expect(new URLSearchParams(window.location.search).get('skipGraph')).toBe('1');
  });
});
