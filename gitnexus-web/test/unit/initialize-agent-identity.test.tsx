import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { AppStateProvider, useAppState } from '../../src/hooks/useAppState';
import { getActiveProviderConfig } from '../../src/core/llm/settings-service';
import { createGraphRAGAgent } from '../../src/core/llm/agent';
import { runQuery } from '../../src/services/backend-client';
import { buildCodebaseContext, type CodebaseContext } from '../../src/core/llm/context-builder';

const context: CodebaseContext = {
  stats: {
    projectName: 'stub',
    fileCount: 0,
    functionCount: 0,
    classCount: 0,
    interfaceCount: 0,
    methodCount: 0,
  },
  hotspots: [],
  folderTree: '',
};

vi.mock('../../src/core/llm/context-builder', () => ({
  buildCodebaseContext: vi.fn(async () => context),
}));

vi.mock('../../src/services/backend-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/backend-client')>()),
  runQuery: vi.fn(async () => []),
}));

vi.mock('../../src/core/llm/agent', () => ({
  createGraphRAGAgent: vi.fn(() => ({})),
}));

vi.mock('../../src/core/llm/settings-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm/settings-service')>();
  return { ...actual, getActiveProviderConfig: vi.fn(actual.getActiveProviderConfig) };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const withProvider = () => {
  vi.mocked(getActiveProviderConfig).mockReturnValue({
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: 'test-key',
  });
};

function deferContext() {
  const pending = Promise.withResolvers<CodebaseContext>();
  const started = Promise.withResolvers<void>();
  vi.mocked(buildCodebaseContext).mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  return { ...pending, started: started.promise };
}

async function beginSetup(
  result: { current: ReturnType<typeof useAppState> },
  pending: ReturnType<typeof deferContext>,
) {
  let done!: Promise<void>;
  await act(async () => {
    done = result.current.initializeAgent('reels', { repo: '/ws/a/reels' });
    await pending.started;
  });
  return { done };
}

describe('initializeAgent repo-identity writes (#2419)', () => {
  it('does not clobber the path identity when called with only a display name', async () => {
    withProvider();
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });

    act(() => {
      result.current.setCurrentRepo('/ws/b/reels');
    });

    await act(async () => {
      await result.current.initializeAgent('reels');
    });

    // The pre-PR idiom initializeAgent(projectName) must no longer overwrite
    // the path identity with an ambiguous display name.
    expect(result.current.currentRepo).toBe('/ws/b/reels');
  });

  it('writes the identity when opts.repo is provided', async () => {
    withProvider();
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });

    act(() => {
      result.current.setCurrentRepo('/ws/a/reels');
    });

    await act(async () => {
      await result.current.initializeAgent('reels', { repo: '/ws/b/reels' });
    });

    expect(result.current.currentRepo).toBe('/ws/b/reels');
  });

  it('keeps the newer agent when the previous repository finishes loading last', async () => {
    withProvider();
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    const pending = deferContext();
    const first = await beginSetup(result, pending);

    await act(async () => {
      result.current.resetRepoState();
      await result.current.initializeAgent('reels', { repo: '/ws/b/reels' });
    });
    await act(async () => {
      pending.resolve(context);
      await first.done;
    });

    expect(createGraphRAGAgent).toHaveBeenCalledTimes(1);
    expect(result.current.isAgentReady).toBe(true);
    expect(result.current.currentRepo).toBe('/ws/b/reels');
    const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
    await backend.executeQuery('RETURN 1');
    expect(runQuery).toHaveBeenCalledWith('RETURN 1', '/ws/b/reels', expect.any(Function));
  });

  it('does not expose an old setup error or end a newer setup', async () => {
    withProvider();
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    const previous = deferContext();
    const first = await beginSetup(result, previous);
    const current = deferContext();
    const second = await beginSetup(result, current);
    await act(async () => {
      previous.reject(new Error('old graph unavailable'));
      await first.done;
    });
    expect(result.current.agentError).toBeNull();
    expect(result.current.isAgentInitializing).toBe(true);
    await act(async () => {
      current.resolve(context);
      await second.done;
    });
    expect(result.current.isAgentReady).toBe(true);
    expect(result.current.isAgentInitializing).toBe(false);
  });

  it('invalidates a pending lazy send on reset even when the chat key stays the same', async () => {
    withProvider();
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    const pending = deferContext();
    let sending!: Promise<void>;
    await act(async () => {
      sending = result.current.sendChatMessage('question on old graph');
      await pending.started;
    });
    act(() => result.current.resetRepoState());
    await act(async () => {
      pending.resolve(context);
      await sending;
    });

    expect(createGraphRAGAgent).not.toHaveBeenCalled();
    expect(result.current.chatMessages).toEqual([]);
    expect(result.current.isAgentReady).toBe(false);
    expect(result.current.isAgentInitializing).toBe(false);
  });
});
