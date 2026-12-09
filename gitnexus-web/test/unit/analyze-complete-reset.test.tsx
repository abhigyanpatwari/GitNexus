import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/App';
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
  stats: { files: 1, nodes: 1, edges: 0, communities: 0, processes: 0 },
};

const repoB: BackendRepo = {
  name: 'repo-b',
  path: '/repos/repo-b',
  repoPath: '/repos/repo-b',
  stats: { files: 1, nodes: 1, edges: 0, communities: 0, processes: 0 },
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

const stateSpy = vi.fn();
let fileTreeMountCount = 0;
let rightPanelMountCount = 0;

vi.mock('../../src/components/GraphCanvas', async () => {
  const { useAppState } = await import('../../src/hooks/useAppState');
  return {
    GraphCanvas: () => {
      const state = useAppState();
      stateSpy(state);
      return (
        <div data-testid="graph-canvas">
          <button
            data-testid="seed-exploring-state"
            onClick={() => {
              state.setSelectedNode({
                id: 'File:src/alpha.ts',
                label: 'File',
                properties: { name: 'alpha.ts', filePath: 'src/alpha.ts' },
              });
              state.setHighlightedNodeIds(new Set(['File:src/alpha.ts']));
              state.setQueryResult({
                rows: [{ name: 'alpha' }],
                columns: ['name'],
                executionTime: 1,
                highlightedNodeIds: ['File:src/alpha.ts'],
              });
              state.addCodeReference({
                id: 'ref-a',
                filePath: 'src/alpha.ts',
                startLine: 1,
                endLine: 5,
                source: 'ai',
              });
              state.triggerNodeAnimation(['File:src/alpha.ts'], 'pulse');
              state.setCodePanelOpen(true);
              state.setRightPanelOpen(true);
            }}
          >
            Seed state
          </button>
          <button
            data-testid="send-chat"
            onClick={() => void state.sendChatMessage('Explain alpha.ts')}
          >
            Send chat
          </button>
        </div>
      );
    },
  };
});

vi.mock('../../src/components/FileTreePanel', async () => {
  const React = await import('react');
  return {
    FileTreePanel: () => {
      React.useEffect(() => {
        fileTreeMountCount += 1;
      }, []);
      return <div data-testid="file-tree" />;
    },
  };
});

vi.mock('../../src/components/RightPanel', async () => {
  const React = await import('react');
  return {
    RightPanel: () => {
      React.useEffect(() => {
        rightPanelMountCount += 1;
      }, []);
      return <div data-testid="right-panel" />;
    },
  };
});

vi.mock('../../src/components/RepoAnalyzer', () => ({
  RepoAnalyzer: ({ onComplete }: { onComplete: (repo: string) => void }) => (
    <button data-testid="finish-analyze-b" onClick={() => onComplete('/repos/repo-b')}>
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
    readFile: vi.fn(),
    startAnalyze: vi.fn(),
    streamAnalyzeProgress: vi.fn(),
  };
});

const providerConfigMock = vi.hoisted(() => ({
  enabled: false,
}));

vi.mock('../../src/core/llm/settings-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm/settings-service')>();
  return {
    ...actual,
    getActiveProviderConfig: vi.fn(() =>
      providerConfigMock.enabled
        ? { provider: 'openai', apiKey: 'test-key', model: 'gpt-4o-mini' }
        : null,
    ),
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
  streamAgentResponse: vi.fn(async function* () {
    yield { type: 'content', content: 'Answer for previous repo' };
    yield { type: 'done', historyMessages: [] };
  }),
}));

describe('App onAnalyzeComplete state reset (#4585)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fileTreeMountCount = 0;
    rightPanelMountCount = 0;
    providerConfigMock.enabled = true;
    Element.prototype.scrollIntoView = vi.fn();

    window.history.replaceState(
      null,
      '',
      '/?server=http://localhost:4747&repo=%2Frepos%2Frepo-a&skipGraph=0',
    );
    vi.mocked(fetchRepos).mockResolvedValue([repoA, repoB]);
    vi.mocked(connectToServer).mockImplementation(async (_url, _p, _s, target) =>
      target === '/repos/repo-b' ? connectResultB : connectResultA,
    );
    vi.mocked(readFile).mockResolvedValue({ content: 'const x = 1;', totalLines: 1 });
    vi.mocked(startAnalyze).mockResolvedValue({ jobId: 'job-1' } as never);
    vi.mocked(streamAnalyzeProgress).mockImplementation((_jobId, _onProgress, onComplete) => {
      queueMicrotask(() => onComplete({}));
      return new AbortController();
    });
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('clears selection, highlights, code refs, chat, panel mounts, and ?skipGraph on Analyze New', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(stateSpy.mock.calls.at(-1)?.[0].isAgentReady).toBe(true);
    });

    fireEvent.click(screen.getByTestId('seed-exploring-state'));
    await waitFor(() => {
      expect(readFile).toHaveBeenCalledWith('src/alpha.ts', { repo: '/repos/repo-a' });
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-chat'));
    });
    await waitFor(() => {
      expect(stateSpy.mock.calls.at(-1)?.[0].chatMessages.length).toBeGreaterThan(0);
    });

    const mountsBefore = { fileTree: fileTreeMountCount, rightPanel: rightPanelMountCount };
    vi.mocked(readFile).mockClear();

    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    fireEvent.click(screen.getByText(/analyze a new repository/i));
    await act(async () => {
      fireEvent.click(screen.getByTestId('finish-analyze-b'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('repo-switcher-trigger')).toHaveTextContent('repo-b');
    });

    const latest = stateSpy.mock.calls.at(-1)?.[0];
    expect(latest.currentRepo).toBe('/repos/repo-b');
    expect(latest.selectedNode).toBeNull();
    expect(latest.highlightedNodeIds.size).toBe(0);
    expect(latest.aiToolHighlightedNodeIds.size).toBe(0);
    expect(latest.aiCitationHighlightedNodeIds.size).toBe(0);
    expect(latest.blastRadiusNodeIds.size).toBe(0);
    expect(latest.animatedNodes.size).toBe(0);
    expect(latest.queryResult).toBeNull();
    expect(latest.codeReferences).toEqual([]);
    expect(latest.isCodePanelOpen).toBe(false);
    expect(latest.chatMessages).toEqual([]);
    expect(window.location.search).not.toContain('skipGraph');
    expect(window.location.search).toContain('repo=%2Frepos%2Frepo-b');
    expect(readFile).not.toHaveBeenCalled();
    expect(fileTreeMountCount).toBeGreaterThan(mountsBefore.fileTree);
    expect(rightPanelMountCount).toBeGreaterThan(mountsBefore.rightPanel);
  });

  it('clears stale exploring state and remounts panels on Re-analyze of the same repo', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('seed-exploring-state'));
    await waitFor(() => {
      expect(readFile).toHaveBeenCalledWith('src/alpha.ts', { repo: '/repos/repo-a' });
    });

    const mountsBefore = { fileTree: fileTreeMountCount, rightPanel: rightPanelMountCount };
    vi.mocked(readFile).mockClear();

    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    const reanalyzeButtons = screen.getAllByTestId('repo-switcher-reanalyze');
    await act(async () => {
      fireEvent.click(reanalyzeButtons[0]);
    });

    await waitFor(() => {
      expect(startAnalyze).toHaveBeenCalledWith({ path: '/repos/repo-a', force: true });
    });

    const latest = stateSpy.mock.calls.at(-1)?.[0];
    expect(latest.currentRepo).toBe('/repos/repo-a');
    expect(latest.selectedNode).toBeNull();
    expect(latest.highlightedNodeIds.size).toBe(0);
    expect(latest.queryResult).toBeNull();
    expect(latest.codeReferences).toEqual([]);
    expect(latest.isCodePanelOpen).toBe(false);
    expect(readFile).not.toHaveBeenCalled();
    expect(fileTreeMountCount).toBeGreaterThan(mountsBefore.fileTree);
    expect(rightPanelMountCount).toBeGreaterThan(mountsBefore.rightPanel);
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

    await waitFor(() => {
      expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    });

    expect(window.location.search).toContain('skipGraph=1');
  });
});
