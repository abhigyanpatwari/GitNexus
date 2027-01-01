import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { AppStateProvider, useAppState } from '../../src/hooks/useAppState';
import {
  CHAT_HISTORY_STORAGE_PREFIX,
  chatHistoryKey,
  loadChatHistory,
  saveChatHistory,
} from '../../src/core/llm/chat-history-store';
import { getActiveProviderConfig } from '../../src/core/llm/settings-service';
import type { CodebaseContext } from '../../src/core/llm/context-builder';
import type { ChatMessage } from '../../src/core/llm/types';
import type { KnowledgeGraph } from '../../src/core/graph/types';

// The test releases the stream after the first chunk and, if requested,
// again after a second chunk. An aborted stream normally yields `cancelled`.
// `chunkAfterAbort` simulates one last chunk already in flight at abort time.
const stream = vi.hoisted(() => ({
  waiting: null as (() => void) | null,
  chunkAfterAbort: false,
  toolCallFirst: false,
  moreBeforeWait: false,
  histories: [] as unknown[][],
}));

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

const waitForRelease = () =>
  new Promise<void>((resolve) => {
    stream.waiting = resolve;
  });

// Clear the handle as we take it so the next call waits for a fresh one.
const nextRelease = async (): Promise<() => void> => {
  const release = await waitFor(() => {
    expect(stream.waiting).not.toBeNull();
    return stream.waiting as () => void;
  });
  stream.waiting = null;
  return release;
};

vi.mock('../../src/core/llm/agent', () => ({
  createGraphRAGAgent: vi.fn(() => ({})),
  streamAgentResponse: vi.fn(async function* (
    _agent: unknown,
    history: unknown[],
    options?: { signal?: AbortSignal },
  ) {
    stream.histories.push(history);
    if (stream.toolCallFirst) {
      yield {
        type: 'tool_call',
        toolCall: { id: 'tc-1', name: 'search', args: {}, status: 'running' },
      };
    }
    yield { type: 'content', content: 'answer for a' };
    if (stream.moreBeforeWait) {
      await waitForRelease();
      yield { type: 'content', content: ' and more' };
    }
    await waitForRelease();
    if (options?.signal?.aborted && !stream.chunkAfterAbort) {
      yield { type: 'cancelled' };
      return;
    }
    // Cites a file, so a chunk that slips past the abort would also reach
    // the Code References panel of whatever repo is showing.
    yield { type: 'content', content: ' (late part for a, see [[src/late.ts:1-2]])' };
    await nextFrame();
    yield { type: 'done' };
  }),
}));

vi.mock('../../src/core/llm/context-builder', () => ({
  buildCodebaseContext: vi.fn(
    async (): Promise<CodebaseContext> => ({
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
    }),
  ),
}));

vi.mock('../../src/core/llm/settings-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm/settings-service')>();
  return { ...actual, getActiveProviderConfig: vi.fn(actual.getActiveProviderConfig) };
});

const SERVER = 'http://localhost:4747';
const OTHER_SERVER = 'https://gitnexus.example.com';
const REPO_A = '/ws/a/app';
const REPO_B = '/ws/b/app';

// The one file the late chunk cites, so its citation resolves to a reference.
const graphWithLateFile = {
  nodes: [
    {
      id: 'File:src/late.ts',
      label: 'File',
      properties: { name: 'late.ts', filePath: 'src/late.ts' },
    },
  ],
  relationships: [],
} as unknown as KnowledgeGraph;

const turn = (question: string, answer: string, at: number): ChatMessage[] => [
  { id: `u-${at}`, role: 'user', content: question, timestamp: at },
  { id: `a-${at}`, role: 'assistant', content: answer, timestamp: at + 1 },
];

const storedFor = (repo: string, server = SERVER, branch?: string) =>
  sessionStorage.getItem(`${CHAT_HISTORY_STORAGE_PREFIX}${chatHistoryKey(server, repo, branch)}`);
const save = (repo: string, messages: ChatMessage[], server = SERVER) =>
  saveChatHistory(chatHistoryKey(server, repo), messages);
const storedContents = (repo: string, branch?: string) =>
  loadChatHistory(chatHistoryKey(SERVER, repo, branch)).map((m) => m.content);
const contentsOf = (messages: readonly ChatMessage[]) => messages.map((m) => m.content);

const renderAppState = () => renderHook(() => useAppState(), { wrapper: AppStateProvider });

describe('chat history persistence (#432)', () => {
  beforeEach(() => sessionStorage.clear());

  it('restores the saved conversation for the repo after a reload', () => {
    save(REPO_A, turn('where is auth?', 'in auth.ts', 1));

    // A fresh provider stands in for the page after a reload.
    const { result } = renderAppState();
    expect(result.current.chatMessages).toEqual([]);

    act(() => result.current.restoreChatHistory(SERVER, REPO_A));

    expect(result.current.chatMessages.map((m) => m.content)).toEqual([
      'where is auth?',
      'in auth.ts',
    ]);
  });

  it.each(['unavailable', 'stale'])(
    'keeps the live conversation when the same index reconnects with %s storage',
    (storage) => {
      const live = turn('current question', 'current answer', 10);
      save(REPO_A, live);
      const { result } = renderAppState();
      act(() => result.current.restoreChatHistory(SERVER, REPO_A));

      if (storage === 'unavailable') vi.stubGlobal('sessionStorage', undefined);
      else save(REPO_A, turn('older question', 'older answer', 1));
      try {
        act(() => result.current.restoreChatHistory(SERVER, REPO_A));
        expect(result.current.chatMessages).toEqual(live);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('shows the last selected index when React batches two restores', () => {
    const historyA = turn('question for a', 'answer for a', 1);
    save(REPO_A, historyA);
    save(REPO_B, turn('question for b', 'answer for b', 10));
    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(SERVER, REPO_A));

    act(() => {
      result.current.restoreChatHistory(SERVER, REPO_B);
      result.current.restoreChatHistory(SERVER, REPO_A);
    });
    expect(result.current.chatMessages).toEqual(historyA);
  });

  it('switches between same-named repos without mixing their histories', () => {
    const historyA = turn('question for a', 'answer for a', 1);
    const historyB = turn('question for b', 'answer for b', 10);
    save(REPO_A, historyA);
    save(REPO_B, historyB);
    const savedA = storedFor(REPO_A);

    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(SERVER, REPO_A));
    act(() => result.current.restoreChatHistory(SERVER, REPO_B));

    expect(result.current.chatMessages).toEqual(historyB);
    // Moving to B must not write A's messages under B's key, or B's under A's.
    expect(storedFor(REPO_A)).toBe(savedA);
    expect(JSON.parse(storedFor(REPO_B) ?? '[]')).toEqual(historyB);
  });

  it('keeps the same repo path on two servers apart', () => {
    const fromServer = turn('question on server 1', 'excerpt from server 1', 1);
    save(REPO_A, fromServer);

    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(OTHER_SERVER, REPO_A));

    // Server 1's excerpts must not show up in, or be replayed to, server 2.
    expect(result.current.chatMessages).toEqual([]);
    expect(storedFor(REPO_A, OTHER_SERVER)).toBeNull();

    act(() => result.current.restoreChatHistory(SERVER, REPO_A));
    expect(result.current.chatMessages).toEqual(fromServer);
  });

  it('shows an empty chat for a repo with nothing saved', () => {
    save(REPO_A, turn('q', 'a', 1));

    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(SERVER, REPO_A));
    act(() => result.current.restoreChatHistory(SERVER, REPO_B));

    expect(result.current.chatMessages).toEqual([]);
    expect(storedFor(REPO_B)).toBeNull();
  });

  it('clearChat removes the stored copy for the current repo only', () => {
    save(REPO_A, turn('q a', 'a a', 1));
    save(REPO_B, turn('q b', 'a b', 10));

    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(SERVER, REPO_B));
    act(() => result.current.clearChat());

    expect(result.current.chatMessages).toEqual([]);
    expect(storedFor(REPO_B)).toBeNull();
    expect(storedFor(REPO_A)).not.toBeNull();
  });

  it.each(['available', 'quota exceeded'])(
    'clears both spellings after moving a verified alias with storage %s',
    (storage) => {
      const alias = '/resolved/app';
      const history = turn('question', 'answer', 1);
      save(REPO_A, history);
      save(REPO_A, turn('other server', 'answer', 2), OTHER_SERVER);
      saveChatHistory(chatHistoryKey(SERVER, REPO_A, 'release'), turn('other branch', 'answer', 3));
      const { result, unmount } = renderAppState();
      act(() => result.current.restoreChatHistory(SERVER, REPO_A));
      const write = vi.spyOn(Storage.prototype, 'setItem');
      if (storage === 'quota exceeded')
        write.mockImplementation(() => {
          throw new DOMException('full', 'QuotaExceededError');
        });
      try {
        act(() => {
          result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
          result.current.restoreChatHistory(SERVER, alias);
        });
        expect(result.current.chatMessages).toEqual(history);
        if (storage === 'available') {
          expect(storedFor(REPO_A)).toBeNull();
          expect(storedContents(alias)).toEqual(contentsOf(history));
        } else {
          expect(storedContents(REPO_A)).toEqual(contentsOf(history));
          expect(storedFor(alias)).toBeNull();
        }
      } finally {
        write.mockRestore();
      }
      act(() => result.current.clearChat());
      expect(storedFor(alias)).toBeNull();
      expect(storedFor(REPO_A)).toBeNull();
      expect(storedFor(REPO_A, OTHER_SERVER)).not.toBeNull();
      expect(storedFor(REPO_A, SERVER, 'release')).not.toBeNull();
      unmount();
      const fresh = renderAppState();
      act(() => fresh.result.current.restoreChatHistory(SERVER, REPO_A));
      expect(fresh.result.current.chatMessages).toEqual([]);
    },
  );
});

const useStreamingAgent = () => {
  beforeEach(() => {
    sessionStorage.clear();
    stream.waiting = null;
    stream.chunkAfterAbort = false;
    stream.toolCallFirst = false;
    stream.moreBeforeWait = false;
    stream.histories = [];
    vi.mocked(getActiveProviderConfig).mockReturnValue({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'test-key',
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // switchRepo writes the selected repo into the URL.
    window.history.replaceState(null, '', '/');
  });
};

type AppStateHook = ReturnType<typeof renderAppState>;

// Connect the hook to repo A on SERVER with a ready agent.
const startInRepoA = async (hook: AppStateHook) => {
  act(() => hook.result.current.setGraph(graphWithLateFile));
  act(() => hook.result.current.restoreChatHistory(SERVER, REPO_A));
  await act(async () => {
    await hook.result.current.initializeAgent('app', { repo: REPO_A });
  });
};

// Send a message and wait until the start of its reply is showing. Returns
// the send in an object: returned bare, the async function would wait for it.
const sendUntilReplyShows = async (
  hook: AppStateHook,
  text: string,
): Promise<{ sending: Promise<void> }> => {
  let sending: Promise<void> = Promise.resolve();
  act(() => {
    sending = hook.result.current.sendChatMessage(text);
  });
  await waitFor(() =>
    expect(contentsOf(hook.result.current.chatMessages)).toContain('answer for a'),
  );
  return { sending };
};

// The second chunk must arrive after the message-count effect saves the first.
const sendTwoChunks = async (hook: AppStateHook) => {
  stream.moreBeforeWait = true;
  const reply = await sendUntilReplyShows(hook, 'question for a');
  await waitFor(() => expect(storedContents(REPO_A)).toEqual(['question for a', 'answer for a']));
  const release = await nextRelease();
  release();
  await waitFor(() =>
    expect(contentsOf(hook.result.current.chatMessages)).toContain('answer for a and more'),
  );
  return reply;
};

// Let the waiting reply finish.
const finishReply = async (sending: Promise<void>) => {
  const release = await nextRelease();
  await act(async () => {
    release();
    await sending;
    await nextFrame();
  });
};

// A server that answers /api/repo with `repoInfo()` once `gate` resolves.
// The stats put the repo past the graph threshold, so switchRepo connects in
// chat-only mode without a graph download.
const stubServer = (repoInfo: () => Record<string, unknown>, gate?: Promise<void>) => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/api/repo')) {
        await gate;
        return json({
          name: 'app',
          indexedAt: '2026-11-01T00:00:00Z',
          stats: { nodes: 300_000, edges: 600_000 },
          ...repoInfo(),
        });
      }
      return json({});
    }),
  );
};

describe('switching repos while a reply streams (#432 review)', () => {
  useStreamingAgent();

  // Start a reply in repo A, wait until it shows, then switch to repo B. The
  // aborted reply is left waiting: `sending` settles once it is released.
  const switchWhileReplyWaits = async () => {
    const historyB = turn('question for b', 'answer for b', 10);
    save(REPO_B, historyB);
    const savedB = storedFor(REPO_B);

    const hook = renderAppState();
    act(() => hook.result.current.setGraph(graphWithLateFile));
    act(() => hook.result.current.restoreChatHistory(SERVER, REPO_A));
    await act(async () => {
      await hook.result.current.initializeAgent('app', { repo: REPO_A });
    });

    let sending: Promise<void> = Promise.resolve();
    act(() => {
      sending = hook.result.current.sendChatMessage('question for a');
    });
    await waitFor(() =>
      expect(hook.result.current.chatMessages.map((m) => m.content)).toContain('answer for a'),
    );

    act(() => hook.result.current.restoreChatHistory(SERVER, REPO_B));

    return { ...hook, historyB, savedB, sending };
  };

  // The same, then let the aborted reply unwind.
  const switchMidReply = async () => {
    const switched = await switchWhileReplyWaits();
    await finishReply(switched.sending);
    return switched;
  };

  it('stops the reply so it never lands in or is saved as the new repo’s history', async () => {
    const { result, historyB, savedB } = await switchMidReply();

    expect(result.current.chatMessages).toEqual(historyB);
    expect(storedFor(REPO_B)).toBe(savedB);
    expect(result.current.isChatLoading).toBe(false);
    // The turn that was in progress is kept, under repo A's own key.
    expect(storedContents(REPO_A)).toEqual(['question for a', 'answer for a']);
  });

  it('saves the reply so far under the repo being left', async () => {
    const hook = renderAppState();
    await startInRepoA(hook);
    const { sending } = await sendTwoChunks(hook);

    act(() => hook.result.current.restoreChatHistory(SERVER, REPO_B));
    await finishReply(sending);

    // Text that arrived after the last message was added is kept too.
    expect(storedContents(REPO_A)).toEqual(['question for a', 'answer for a and more']);
    expect(hook.result.current.chatMessages).toEqual([]);
  });

  it('uses the selected history when a switch and a send share a render', async () => {
    save(REPO_A, turn('private question', 'private answer', 1));
    const historyB = turn('question for b', 'answer for b', 10);
    save(REPO_B, historyB);
    const hook = renderAppState();
    await startInRepoA(hook);
    let sending = Promise.resolve();
    act(() => {
      hook.result.current.restoreChatHistory(SERVER, REPO_B);
      sending = hook.result.current.sendChatMessage('follow-up');
    });
    await finishReply(sending);
    const expected = [...contentsOf(historyB), 'follow-up'];
    expect((stream.histories[0] as { content: string }[]).map((m) => m.content)).toEqual(expected);
    expect(storedContents(REPO_B).slice(0, 3)).toEqual(expected);
  });

  // Hold the first frame until both the tool call and the text have arrived.
  const sendBeforeFirstFrame = async () => {
    stream.toolCallFirst = true;
    stream.chunkAfterAbort = true;
    const hook = renderAppState();
    await startInRepoA(hook);
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValueOnce(0);
    let sending = Promise.resolve();
    try {
      act(() => {
        sending = hook.result.current.sendChatMessage('question for a');
      });
      await waitFor(() => expect(stream.waiting).not.toBeNull());
      expect(frame).toHaveBeenCalled();
    } finally {
      frame.mockRestore();
    }
    return { result: hook.result, sending };
  };

  it.each(['stop', 'switch', 'pagehide'])(
    'keeps chunks received before the next animation frame on %s',
    async (action) => {
      const { result, sending } = await sendBeforeFirstFrame();
      act(() => {
        if (action === 'stop') result.current.stopChatResponse();
        else if (action === 'switch') result.current.restoreChatHistory(SERVER, REPO_B);
        else window.dispatchEvent(new Event('pagehide'));
      });
      const saved = loadChatHistory(chatHistoryKey(SERVER, REPO_A));
      await finishReply(sending);
      expect(contentsOf(saved)).toEqual(['question for a', 'answer for a']);
      expect(saved[1].steps?.[0].toolCall?.status).toBe('stopped');
      if (action === 'stop')
        expect(contentsOf(result.current.chatMessages)).toEqual(contentsOf(saved));
      if (action === 'switch') expect(result.current.chatMessages).toEqual([]);
    },
  );

  it('discards the pending frame on Clear', async () => {
    const { result, sending } = await sendBeforeFirstFrame();
    act(() => result.current.clearChat());
    await finishReply(sending);
    expect(result.current.chatMessages).toEqual([]);
    expect(storedFor(REPO_A)).toBeNull();
  });

  it('keeps the full answer if the reply finishes before the first frame', async () => {
    const { result, sending } = await sendBeforeFirstFrame();
    await finishReply(sending);
    expect(result.current.chatMessages).toHaveLength(2);
    expect(result.current.chatMessages[1].content).toContain('answer for a (late part for a');
    expect(storedContents(REPO_A)).toEqual(contentsOf(result.current.chatMessages));
  });

  it('ignores a chunk of the old reply that arrives after the abort', async () => {
    stream.chunkAfterAbort = true;

    const { result, historyB, savedB } = await switchMidReply();

    expect(result.current.chatMessages).toEqual(historyB);
    expect(storedFor(REPO_B)).toBe(savedB);
    // Its citation must not open the old repo's file in the new repo's panel.
    expect(result.current.codeReferences).toEqual([]);
    expect(result.current.isCodePanelOpen).toBe(false);
  });

  it('adds the late chunk’s citation when the reply is not aborted', async () => {
    // Control for the test above: the same chunk does reach the panel.
    const { result } = renderAppState();
    act(() => result.current.setGraph(graphWithLateFile));
    act(() => result.current.restoreChatHistory(SERVER, REPO_A));
    await act(async () => {
      await result.current.initializeAgent('app', { repo: REPO_A });
    });

    let sending: Promise<void> = Promise.resolve();
    act(() => {
      sending = result.current.sendChatMessage('question for a');
    });
    await waitFor(() =>
      expect(result.current.chatMessages.map((m) => m.content)).toContain('answer for a'),
    );
    await finishReply(sending);

    expect(result.current.codeReferences.map((r) => r.filePath)).toEqual(['src/late.ts']);
  });

  it('lets a new message go out right after the switch, while the old reply unwinds', async () => {
    const { result, historyB, sending: switchedAway } = await switchWhileReplyWaits();
    // Hold the switched-away reply's handle, so it is still unwinding when the
    // follow-up is sent, and the follow-up's own handle can't be mistaken for it.
    const releaseSwitchedAway = await nextRelease();

    // The Send button is back, so the user can send at once.
    expect(result.current.isChatLoading).toBe(false);
    stream.toolCallFirst = true;
    stream.chunkAfterAbort = true;
    let sending: Promise<void> = Promise.resolve();
    act(() => {
      sending = result.current.sendChatMessage('follow-up for b');
    });
    await waitFor(() =>
      expect(contentsOf(result.current.chatMessages)).toContain('follow-up for b'),
    );
    expect(stream.histories).toHaveLength(2);
    await waitFor(() => expect(result.current.currentToolCalls).toHaveLength(1));
    const runningTools = result.current.currentToolCalls;
    expect(runningTools[0].status).toBe('running');
    // The follow-up is asked in repo B's conversation, not repo A's.
    expect((stream.histories[1] as { content: string }[]).map((m) => m.content)).toEqual([
      ...contentsOf(historyB),
      'follow-up for b',
    ]);

    // The old reply unwinds now; that must not end the follow-up's reply.
    await act(async () => {
      releaseSwitchedAway();
      await switchedAway;
      await nextFrame();
    });
    expect(result.current.isChatLoading).toBe(true);
    expect(result.current.currentToolCalls).toEqual(runningTools);
    expect(result.current.codeReferences).toEqual([]);
    // The follow-up still owns the stream. A third send must be ignored.
    act(() => {
      void result.current.sendChatMessage('duplicate');
    });
    expect(contentsOf(result.current.chatMessages)).not.toContain('duplicate');

    await finishReply(sending);
    expect(stream.histories).toHaveLength(2);
    expect(result.current.isChatLoading).toBe(false);
    expect(contentsOf(result.current.chatMessages)).toContain('follow-up for b');
  });

  it('lets a message sent right after Clear stream on while the cleared reply unwinds', async () => {
    const hook = renderAppState();
    await startInRepoA(hook);
    const { sending: cleared } = await sendUntilReplyShows(hook, 'question for a');
    const releaseCleared = await nextRelease();

    act(() => hook.result.current.clearChat());
    let sending: Promise<void> = Promise.resolve();
    act(() => {
      sending = hook.result.current.sendChatMessage('new question');
    });
    await waitFor(() => expect(stream.histories).toHaveLength(2));

    await act(async () => {
      releaseCleared();
      await cleared;
      await nextFrame();
    });
    expect(hook.result.current.isChatLoading).toBe(true);

    await finishReply(sending);
    expect(hook.result.current.isChatLoading).toBe(false);
  });

  it('switchRepo aborts the reply before connecting, so nothing of it lands meanwhile', async () => {
    stream.chunkAfterAbort = true;
    const historyB = turn('question for b', 'answer for b', 10);
    save(REPO_B, historyB);
    let finishConnect: () => void = () => {};
    const connecting = new Promise<void>((resolve) => {
      finishConnect = resolve;
    });
    stubServer(() => ({ path: REPO_B, repoPath: REPO_B }), connecting);

    const hook = renderAppState();
    act(() => hook.result.current.setServerBaseUrl(SERVER));
    await startInRepoA(hook);
    const { sending } = await sendUntilReplyShows(hook, 'question for a');

    let switching: Promise<void> = Promise.resolve();
    act(() => {
      switching = hook.result.current.switchRepo(REPO_B);
    });
    // The old reply's next chunk, which cites a file, arrives while the
    // connect to B is still pending.
    await finishReply(sending);

    expect(hook.result.current.codeReferences).toEqual([]);
    expect(hook.result.current.isCodePanelOpen).toBe(false);

    await act(async () => {
      finishConnect();
      await switching;
    });

    expect(hook.result.current.chatMessages).toEqual(historyB);
    expect(hook.result.current.codeReferences).toEqual([]);
    expect(storedContents(REPO_A)).toEqual(['question for a', 'answer for a']);
  });
});

describe('a reply in progress when the page goes away (#432 review)', () => {
  useStreamingAgent();

  it('has saved the question and the reply’s start as they appeared', async () => {
    const hook = renderAppState();
    await startInRepoA(hook);
    const { sending } = await sendUntilReplyShows(hook, 'question for a');

    // A reload with no chance to run page-leave handlers.
    hook.unmount();
    const reloaded = renderAppState();
    act(() => reloaded.result.current.restoreChatHistory(SERVER, REPO_A));

    expect(contentsOf(reloaded.result.current.chatMessages)).toEqual([
      'question for a',
      'answer for a',
    ]);
    await finishReply(sending);
  });

  it('saves the reply so far, with running tool calls stopped, on pagehide', async () => {
    stream.toolCallFirst = true;
    const hook = renderAppState();
    await startInRepoA(hook);
    const { sending } = await sendTwoChunks(hook);
    // No message was added for the latest text, so only leaving saves it.
    expect(storedContents(REPO_A)).toEqual(['question for a', 'answer for a']);

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    hook.unmount();

    const reloaded = renderAppState();
    act(() => reloaded.result.current.restoreChatHistory(SERVER, REPO_A));
    const [, reply] = reloaded.result.current.chatMessages;
    expect(reply.content).toBe('answer for a and more');
    // The reply won't resume after the reload, so it can't show as running.
    expect(reply.steps?.find((step) => step.type === 'tool_call')?.toolCall?.status).toBe(
      'stopped',
    );
    await finishReply(sending);
  });
});

describe('migrating chat history with limited storage', () => {
  useStreamingAgent();

  const rejectFullTranscript = () => {
    const write = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (value.includes('old question')) throw new DOMException('full', 'QuotaExceededError');
      write.call(this, key, value);
    });
  };

  it.each([1, 2])('recovers all %i saved turns after reloading a quota-limited alias', (count) => {
    const alias = '/resolved/app';
    const history = [
      ...turn('old question', 'old answer', 1),
      ...turn('new question', 'new answer', 3),
    ].slice(0, count * 2);
    save(REPO_A, history);
    const first = renderAppState();
    act(() => first.result.current.restoreChatHistory(SERVER, REPO_A));
    const quota = rejectFullTranscript();
    try {
      act(() => {
        first.result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
        first.result.current.restoreChatHistory(SERVER, alias);
      });
      first.unmount();
      const fresh = renderAppState();
      act(() => fresh.result.current.restoreChatHistory(SERVER, alias));
      expect(fresh.result.current.chatMessages).toEqual(history);
      act(() => fresh.result.current.clearChat());
      expect(storedFor(REPO_A)).toBeNull();
      expect(storedFor(alias)).toBeNull();
    } finally {
      quota.mockRestore();
    }
  });

  it.each(['alias', 'original'])(
    'persists new replies sent from the %s during a partial migration across reloads',
    async (active) => {
      const alias = '/resolved/app';
      const latest = turn('new question', 'new answer', 3);
      const history = [...turn('old question', 'old answer', 1), ...latest];
      save(REPO_A, history);
      const hook = renderAppState();
      await startInRepoA(hook);
      const quota = rejectFullTranscript();
      try {
        act(() => {
          hook.result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
          hook.result.current.restoreChatHistory(SERVER, alias);
        });
        const current = active === 'original' ? REPO_A : alias;
        if (active === 'original')
          act(() => hook.result.current.restoreChatHistory(SERVER, current));
        const { sending } = await sendUntilReplyShows(hook, 'follow up');
        const streamed = storedContents(alias);
        await finishReply(sending);
        expect(streamed).toContain('follow up');
        const completed = contentsOf(hook.result.current.chatMessages);
        expect(storedContents(alias)).toEqual(completed.slice(2));
        expect(storedContents(REPO_A)).toEqual(contentsOf(history));
        hook.unmount();
        const fresh = renderAppState();
        act(() => fresh.result.current.restoreChatHistory(SERVER, current));
        expect(contentsOf(fresh.result.current.chatMessages)).toEqual(completed);
      } finally {
        quota.mockRestore();
      }
    },
  );

  it.each(['original', 'alias'])(
    'recovers and clears both keys from the %s after visiting another repository',
    (from) => {
      const alias = '/resolved/app';
      const latest = turn('new question', 'new answer', 3);
      const history = [...turn('old question', 'old answer', 1), ...latest];
      const other = turn('another repository', 'other answer', 9);
      save(REPO_A, history);
      save(REPO_B, other);
      save(alias, other, OTHER_SERVER);
      const { result } = renderAppState();
      act(() => result.current.restoreChatHistory(SERVER, REPO_A));
      const quota = rejectFullTranscript();
      try {
        act(() => {
          result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
          result.current.restoreChatHistory(SERVER, alias);
        });
        expect(storedContents(alias)).toEqual(contentsOf(latest));
        act(() => result.current.restoreChatHistory(SERVER, REPO_B));
        expect(result.current.chatMessages).toEqual(other);
        act(() => result.current.restoreChatHistory(OTHER_SERVER, alias));
        expect(result.current.chatMessages).toEqual(other);
        act(() => result.current.restoreChatHistory(SERVER, alias, 'release'));
        expect(result.current.chatMessages).toEqual([]);
        act(() => result.current.restoreChatHistory(SERVER, from === 'alias' ? alias : REPO_A));
        expect(result.current.chatMessages).toEqual(history);
        act(() => result.current.clearChat());
        expect(storedFor(REPO_A)).toBeNull();
        expect(storedFor(alias)).toBeNull();
        expect(storedContents(REPO_B)).toEqual(contentsOf(other));
        expect(storedFor(alias, OTHER_SERVER)).not.toBeNull();
        act(() => result.current.restoreChatHistory(SERVER, REPO_B));
        act(() => result.current.restoreChatHistory(SERVER, from === 'alias' ? REPO_A : alias));
        expect(result.current.chatMessages).toEqual([]);
      } finally {
        quota.mockRestore();
      }
    },
  );

  it('isolates a malformed record from another pending migration', () => {
    const alias = '/resolved/app';
    const history = turn('question', 'answer', 1);
    save(REPO_A, history);
    const keys = [chatHistoryKey(SERVER, REPO_A), chatHistoryKey(SERVER, alias)];
    sessionStorage.setItem(
      'gitnexus-chat-aliases:v1',
      JSON.stringify([{ keys: ['broken', 'record'] }, { keys }]),
    );
    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(SERVER, alias));
    expect(result.current.chatMessages).toEqual(history);
    expect(storedFor(REPO_A)).toBeNull();
  });

  it('retries the last refused clear after reload without restoring a partial reply', () => {
    const alias = '/resolved/app';
    save(REPO_A, [
      ...turn('old question', 'old answer', 1),
      ...turn('new question', 'new answer', 3),
    ]);
    const first = renderAppState();
    act(() => first.result.current.restoreChatHistory(SERVER, REPO_A));
    const quota = rejectFullTranscript();
    try {
      act(() => {
        first.result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
        first.result.current.restoreChatHistory(SERVER, alias);
      });
    } finally {
      quota.mockRestore();
    }
    const blocked = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => {
      throw new Error('temporarily unavailable');
    });
    try {
      act(() => first.result.current.clearChat());
      expect(storedFor(REPO_A)).toBeNull();
      expect(storedFor(alias)).not.toBeNull();
    } finally {
      blocked.mockRestore();
    }
    first.unmount();
    const fresh = renderAppState();
    act(() => fresh.result.current.restoreChatHistory(SERVER, alias));
    expect(fresh.result.current.chatMessages).toEqual([]);
    expect(storedFor(alias)).toBeNull();
  });

  it.each(['server', 'branch'])('ignores an alias record crossing a %s boundary', (dimension) => {
    const history = turn('private question', 'answer', 1);
    const server = dimension === 'server' ? OTHER_SERVER : SERVER;
    const branch = dimension === 'branch' ? 'release' : undefined;
    const original = chatHistoryKey(server, REPO_A, branch);
    saveChatHistory(original, history);
    const keys = [original, chatHistoryKey(SERVER, REPO_B)];
    sessionStorage.setItem('gitnexus-chat-aliases:v1', JSON.stringify([{ keys }]));
    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(SERVER, REPO_B));
    expect(result.current.chatMessages).toEqual([]);
    expect(loadChatHistory(original)).toEqual(history);
  });

  it('retries a refused removal without bringing back the cleared conversation', () => {
    const alias = '/resolved/app';
    const history = turn('question', 'answer', 1);
    save(REPO_A, history);
    const { result } = renderAppState();
    act(() => result.current.restoreChatHistory(SERVER, REPO_A));
    const remove = Storage.prototype.removeItem;
    const blocked = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
      this: Storage,
      key,
    ) {
      if (key.includes(REPO_A)) throw new Error('temporarily unavailable');
      remove.call(this, key);
    });
    try {
      act(() => {
        result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
        result.current.restoreChatHistory(SERVER, alias);
      });
      act(() => result.current.clearChat());
      expect(storedFor(alias)).toBeNull();
      expect(storedContents(REPO_A)).toEqual(contentsOf(history));
    } finally {
      blocked.mockRestore();
    }
    act(() => result.current.restoreChatHistory(SERVER, REPO_B));
    act(() => result.current.restoreChatHistory(SERVER, REPO_A));
    expect(result.current.chatMessages).toEqual([]);
    expect(storedFor(REPO_A)).toBeNull();
  });

  it('preserves the original conversation on a round trip while storage is full', async () => {
    const alias = '/resolved/app';
    const history = [
      ...turn('old question', 'old answer', 1),
      ...turn('new question', 'new answer', 3),
    ];
    save(REPO_A, history);
    const hook = renderAppState();
    await startInRepoA(hook);
    const quota = rejectFullTranscript();
    try {
      act(() => {
        hook.result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
        hook.result.current.restoreChatHistory(SERVER, alias);
      });
      expect(storedContents(REPO_A)).toEqual(contentsOf(history));
      act(() => hook.result.current.restoreChatHistory(SERVER, REPO_A));
      expect(hook.result.current.chatMessages).toEqual(history);
      expect(storedContents(REPO_A)).toEqual(contentsOf(history));
      const { sending } = await sendUntilReplyShows(hook, 'follow up');
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      await finishReply(sending);
      expect(storedContents(REPO_A)).toEqual(contentsOf(history));
    } finally {
      quota.mockRestore();
    }
  });

  it.each(['save', 'clear'])(
    'keeps the complete copy after a quota retry until the next %s',
    async (action) => {
      const alias = '/resolved/app';
      const latest = turn('new question', 'new answer', 3);
      const history = [...turn('old question', 'old answer', 1), ...latest];
      save(REPO_A, history);
      const hook = renderAppState();
      await startInRepoA(hook);

      // The full transcript does not fit alongside the original, but one turn does.
      const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
      try {
        act(() => {
          hook.result.current.setCurrentRepo(REPO_A, { name: 'app', path: alias, indexedAt: '' });
          hook.result.current.restoreChatHistory(SERVER, alias);
        });
      } finally {
        write.mockRestore();
      }
      expect(hook.result.current.chatMessages).toEqual(history);
      expect(storedContents(alias)).toEqual(contentsOf(latest));
      expect(storedContents(REPO_A)).toEqual(contentsOf(history));

      if (action === 'save') {
        await finishReply((await sendUntilReplyShows(hook, 'follow up')).sending);
        expect(storedContents(alias)).toEqual([
          ...contentsOf(history),
          'follow up',
          'answer for a (late part for a, see [[src/late.ts:1-2]])',
        ]);
      } else {
        act(() => hook.result.current.clearChat());
        expect(storedFor(alias)).toBeNull();
      }
      expect(storedFor(REPO_A)).toBeNull();
    },
  );
});

describe('two indexes of one repo path (#3199)', () => {
  useStreamingAgent();

  it('keeps each branch’s transcript apart and never replays one to the other', async () => {
    let branch = 'main';
    stubServer(() => ({ path: REPO_A, repoPath: REPO_A, branch }));
    const hook = renderAppState();
    act(() => hook.result.current.setServerBaseUrl(SERVER));
    act(() => hook.result.current.setGraph(graphWithLateFile));

    await act(async () => {
      await hook.result.current.switchRepo(REPO_A);
    });
    await finishReply((await sendUntilReplyShows(hook, 'question on main')).sending);
    expect(storedContents(REPO_A, 'main')).toContain('question on main');

    branch = 'release';
    await act(async () => {
      await hook.result.current.switchRepo(REPO_A);
    });
    expect(hook.result.current.chatMessages).toEqual([]);

    await finishReply((await sendUntilReplyShows(hook, 'question on release')).sending);
    const replayed = (stream.histories.at(-1) ?? []) as { content: string }[];
    expect(replayed.map((m) => m.content)).toEqual(['question on release']);
    expect(storedContents(REPO_A, 'release')).not.toContain('question on main');

    branch = 'main';
    await act(async () => {
      await hook.result.current.switchRepo(REPO_A);
    });
    expect(contentsOf(hook.result.current.chatMessages)).toContain('question on main');
    expect(contentsOf(hook.result.current.chatMessages)).not.toContain('question on release');
  });
});
