import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessesPanel } from '../../src/components/ProcessesPanel';

const runQuery = vi.fn();
const setHighlightedNodeIds = vi.fn();

const appState = {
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
  ProcessFlowModal: () => null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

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
    try {
      const { rerender } = render(<ProcessesPanel />);

      fireEvent.click(screen.getByTestId('process-highlight-button'));
      await waitFor(() => {
        expect(runQuery).toHaveBeenCalledTimes(1);
      });

      appState.graph = { ...originalGraph, nodes: [...originalGraph.nodes] };
      rerender(<ProcessesPanel />);

      fireEvent.click(screen.getByTestId('process-highlight-button'));
      await waitFor(() => {
        expect(runQuery).toHaveBeenCalledTimes(2);
      });
    } finally {
      appState.graph = originalGraph;
    }
  });
});
