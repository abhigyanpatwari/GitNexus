import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/App';
import { buildCodebaseContext } from '../../src/core/llm/context-builder';
import type { AgentStreamChunk } from '../../src/core/llm/types';
import type { useAppState } from '../../src/hooks/useAppState';
import {
  connectToServer,
  fetchRepos,
  readFile,
  startAnalyze,
  streamAnalyzeProgress,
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

const observeState = vi.fn<(state: ReturnType<typeof useAppState>) => void>();
function currentState() {
  const state = observeState.mock.lastCall?.[0];
  if (!state) throw new Error('GraphCanvas has not rendered');
  return state;
}

vi.mock('../../src/components/GraphCanvas', async () => {
  const { useAppState } = await import('../../src/hooks/useAppState');
  return {
    GraphCanvas: () => {
      observeState(useAppState());
      return <div data-testid="graph-canvas" />;
    },
  };
});

vi.mock('../../src/components/FileTreePanel', () => ({
  FileTreePanel: () => <div data-testid="file-tree" />,
}));

vi.mock('../../src/components/RightPanel', () => ({
  RightPanel: () => <div data-testid="right-panel" />,
}));

vi.mock('../../src/components/RepoAnalyzer', () => ({
  RepoAnalyzer: ({ onComplete }: { onComplete: (repo: string) => void }) => (
    <button data-testid="finish-analyze-b" onClick={() => onComplete(repoB.path)}>
      Finish Analyze B
    </button>
  ),
}));

vi.mock('../../src/services/backend-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/backend-client')>();
  return {
    ...actual,
    connectToServer: vi.fn(),
    fetchRepos: vi.fn(),
    fetchServerInfo: vi.fn().mockResolvedValue({ version: '1.6.12', latestVersion: '1.6.12' }),
    connectHeartbeat: vi.fn(() => () => {}),
    probeBackendStatus: vi.fn().mockResolvedValue('ok'),
    probeQueryService: vi.fn().mockResolvedValue(true),
    readFile: vi.fn(),
    startAnalyze: vi.fn(),
    streamAnalyzeProgress: vi.fn(),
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
    state.triggerNodeAnimation([file.id], 'pulse');
    state.setRightPanelOpen(true);
  });
  await act(async () => currentState().sendChatMessage('Explain alpha.ts'));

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

describe('App onAnalyzeComplete state reset (#4585)', () => {
  const scrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    vi.clearAllMocks();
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
    Element.prototype.scrollIntoView = scrollIntoView;
    window.history.replaceState(null, '', '/');
  });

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
    fireEvent.click(screen.getByText(/analyze a new repository/i));
    fireEvent.click(screen.getByTestId('finish-analyze-b'));

    await expectFreshSession(previous, repoB);
    expect(screen.getByTestId('repo-switcher-trigger')).toHaveTextContent(repoB.name);
    expect(currentState().graphMode).toBe(mode);
    expect(currentState().chatOnlyNodeCount).toBe(mode === 'chatOnly' ? 300_000 : null);
    expect(currentState().chatMessages).toEqual([]);
  });

  it('resets exploration on Re-analyze but keeps the same index’s chat history', async () => {
    const previous = await exploreRepoA();
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByTitle('Re-analyze repo-a'));

    await expectFreshSession(previous, repoA);
    expect(startAnalyze).toHaveBeenCalledWith({ path: repoA.path, force: true });
    expect(currentState().chatMessages).toEqual(previous.history);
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
