import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessesPanel } from '../../src/components/ProcessesPanel';
import { GraphVerificationContext } from '../../src/hooks/useGraphRequest';

const runQuery = vi.fn();
const setHighlightedNodeIds = vi.fn();

const appState = {
  getRepoSession: () => 1,
  graph: {
    nodes: [
      {
        id: 'proc:src/auth.ts:login',
        label: 'Process',
        properties: {
          name: 'login',
          heuristicLabel: 'Login Flow',
          processType: 'cross_community',
          stepCount: 2,
          communities: ['Auth'],
        },
      },
    ],
    relationships: [],
  },
  runQuery,
  setHighlightedNodeIds,
  highlightedNodeIds: new Set<string>(),
};

vi.mock('../../src/hooks/useAppState', () => ({
  useAppState: () => appState,
}));

vi.mock('../../src/components/ProcessFlowModal', () => ({
  ProcessFlowModal: ({ process }: { readonly process: { id: string } | null }) =>
    process && <dialog open>{process.id}</dialog>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const openProcess = (view: string) => {
  if (view === 'map') fireEvent.click(screen.getByText('graph:processes.fullMap'));
  else if (view === 'detail') fireEvent.click(screen.getByTestId('process-view-button'));
  else fireEvent.click(screen.getByTestId('process-highlight-button'));
};

describe('ProcessesPanel Cypher queries', () => {
  beforeEach(() => {
    runQuery.mockReset();
    setHighlightedNodeIds.mockReset();
    runQuery.mockImplementation(async (query: string) => {
      if (query.includes('STEP_IN_PROCESS')) {
        return [
          {
            id: 'Function:src/auth.ts:verify',
            name: 'verify',
            filePath: 'src/auth.ts',
            stepNumber: 1,
          },
        ];
      }
      if (query.includes('CALLS')) {
        return [
          {
            fromId: 'Function:src/auth.ts:verify',
            toId: 'Function:src/db.ts:find',
            type: 'CALLS',
          },
        ];
      }
      return [];
    });
  });

  it('resumes a pending process highlight after verifying a sibling', async () => {
    const pending = Promise.withResolvers<{ id: string }[]>();
    runQuery.mockReturnValueOnce(pending.promise);
    const view = (checking: boolean) => (
      <GraphVerificationContext.Provider value={checking}>
        <ProcessesPanel />
      </GraphVerificationContext.Provider>
    );
    const { rerender } = render(view(false));
    fireEvent.click(screen.getByTestId('process-highlight-button'));
    rerender(view(true));
    await act(async () => pending.resolve([{ id: 'Function:valid' }]));
    expect(setHighlightedNodeIds).not.toHaveBeenCalled();
    rerender(view(false));
    await waitFor(() =>
      expect(setHighlightedNodeIds).toHaveBeenCalledWith(new Set(['Function:valid'])),
    );
  });

  it('discards a pending process highlight after the panel unmounts', async () => {
    const pending = Promise.withResolvers<{ id: string }[]>();
    runQuery.mockReturnValueOnce(pending.promise);
    const { unmount } = render(<ProcessesPanel />);
    fireEvent.click(screen.getByTestId('process-highlight-button'));
    expect(runQuery).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => pending.resolve([{ id: 'Function:old' }]));
    expect(setHighlightedNodeIds).not.toHaveBeenCalled();
  });

  it.each(['map', 'detail'])('does not query %s edges on a replacement graph', async (view) => {
    const pending = Promise.withResolvers<{ id: string }[]>();
    runQuery.mockReturnValueOnce(pending.promise);
    const { rerender } = render(<ProcessesPanel />);
    openProcess(view);
    expect(runQuery).toHaveBeenCalledTimes(1);

    appState.graph = { ...appState.graph };
    rerender(<ProcessesPanel />);
    expect(screen.getByTestId('process-view-button')).toBeEnabled();
    await act(async () => pending.resolve([{ id: 'Function:old' }]));
    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each(['map', 'detail', 'focus'])(
    'does not stop a new process lookup when an old %s request fails',
    async (view) => {
      const previous = Promise.withResolvers<never[]>();
      const current = Promise.withResolvers<never[]>();
      runQuery.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
      const { rerender } = render(<ProcessesPanel />);
      openProcess(view);
      appState.graph = { ...appState.graph };
      rerender(<ProcessesPanel />);
      openProcess('detail');
      expect(runQuery).toHaveBeenCalledTimes(2);

      await act(async () => previous.reject(new Error('previous request failed')));
      expect(screen.getByTestId('process-view-button')).toBeDisabled();
      await act(async () => current.resolve([]));
      expect(screen.getByTestId('process-view-button')).toBeEnabled();
      expect(screen.getByRole('dialog')).toHaveTextContent('proc:src/auth.ts:login');
    },
  );

  it('does not reopen a stale process when its edges arrive after re-analysis', async () => {
    const pending = Promise.withResolvers<never[]>();
    runQuery.mockResolvedValueOnce([{ id: 'Function:old' }]).mockReturnValueOnce(pending.promise);
    const { rerender } = render(<ProcessesPanel />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('process-view-button'));
    });
    expect(runQuery).toHaveBeenCalledTimes(2);

    appState.graph = { ...appState.graph };
    rerender(<ProcessesPanel />);
    await act(async () => pending.resolve([]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('still shows the current process when the edge lookup fails', async () => {
    const error = new Error('edges unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      runQuery.mockResolvedValueOnce([{ id: 'Function:step' }]).mockRejectedValueOnce(error);
      render(<ProcessesPanel />);
      fireEvent.click(screen.getByTestId('process-view-button'));
      expect(await screen.findByRole('dialog')).toHaveTextContent('proc:src/auth.ts:login');
      expect(warn).toHaveBeenCalledWith('Could not fetch process edges:', error);
    } finally {
      warn.mockRestore();
    }
  });

  it('uses the selected process and step IDs in the map, detail, and focus queries', async () => {
    render(<ProcessesPanel />);

    // View all processes (covers allStepsQuery + edgesQuery)
    fireEvent.click(screen.getByText('graph:processes.fullMap'));
    await waitFor(() => {
      expect(runQuery).toHaveBeenCalledWith(expect.stringContaining('CALLS'));
    });

    // View single process (covers stepsQuery + edgesQuery)
    fireEvent.click(screen.getByTestId('process-view-button'));
    await waitFor(() => {
      expect(runQuery).toHaveBeenCalledWith(
        expect.stringContaining("p:Process {id: 'proc:src/auth.ts:login'}"),
      );
    });

    // Toggle focus for process (covers focus stepsQuery)
    fireEvent.click(screen.getByTestId('process-highlight-button'));
    await waitFor(() => {
      expect(setHighlightedNodeIds).toHaveBeenCalledWith(new Set(['Function:src/auth.ts:verify']));
    });

    expect(runQuery).toHaveBeenCalledWith(
      expect.stringContaining("WHERE p.id IN ['proc:src/auth.ts:login']"),
    );
    const edgeQueries = runQuery.mock.calls
      .map(([query]) => String(query))
      .filter((query) => query.includes('CALLS'));
    expect(edgeQueries).toHaveLength(2);
    for (const query of edgeQueries) {
      expect(query).toContain("WHERE from.id IN ['Function:src/auth.ts:verify']");
      expect(query).toContain("AND to.id IN ['Function:src/auth.ts:verify']");
    }
  });

  it('clears cached process steps and focus when graph changes', async () => {
    const originalGraph = appState.graph;
    const originalHighlights = appState.highlightedNodeIds;
    // An always-empty mock would clear focus on every render.
    setHighlightedNodeIds.mockImplementation((ids: Set<string>) => {
      appState.highlightedNodeIds = ids;
    });
    try {
      const { rerender } = render(<ProcessesPanel />);

      await act(async () => openProcess('focus'));
      openProcess('focus');
      expect(runQuery).toHaveBeenCalledTimes(1);
      expect(setHighlightedNodeIds).toHaveBeenCalledTimes(2);
      expect(setHighlightedNodeIds).toHaveBeenLastCalledWith(new Set());
      openProcess('focus');
      expect(runQuery).toHaveBeenCalledTimes(1);
      expect(setHighlightedNodeIds).toHaveBeenCalledTimes(3);
      expect(setHighlightedNodeIds).toHaveBeenLastCalledWith(
        new Set(['Function:src/auth.ts:verify']),
      );
      const focus = screen.getByTestId('process-highlight-button');
      expect(focus).toHaveAttribute('title', 'graph:processes.removeHighlightTitle');

      appState.graph = { ...originalGraph, nodes: [...originalGraph.nodes] };
      rerender(<ProcessesPanel />);
      expect(focus).toHaveAttribute('title', 'graph:processes.highlightTitle');

      runQuery.mockResolvedValueOnce([['Function:new']]);
      await act(async () => openProcess('focus'));
      expect(runQuery).toHaveBeenCalledTimes(2);
      expect(setHighlightedNodeIds).toHaveBeenLastCalledWith(new Set(['Function:new']));
      expect(focus).toHaveAttribute('title', 'graph:processes.removeHighlightTitle');
    } finally {
      appState.graph = originalGraph;
      appState.highlightedNodeIds = originalHighlights;
    }
  });
});
