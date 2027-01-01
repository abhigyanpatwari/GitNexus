import type { StructuredToolInterface } from '@langchain/core/tools';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetBreakerRegistry__ } from 'gitnexus-shared/test-helpers';
import { createKnowledgeGraph } from '../../src/core/graph/graph';
import { createGraphRAGAgent, streamAgentResponse } from '../../src/core/llm/agent';
import { buildCodebaseContext, type CodebaseContext } from '../../src/core/llm/context-builder';
import { chatHistoryKey, saveChatHistory } from '../../src/core/llm/chat-history-store';
import { getActiveProviderConfig } from '../../src/core/llm/settings-service';
import { createGraphRAGTools } from '../../src/core/llm/tools';
import { AppStateProvider, useAppState } from '../../src/hooks/useAppState';
import { RightPanel } from '../../src/components/RightPanel';
import { i18nReady } from '../../src/i18n';
import { search, setBackendUrl } from '../../src/services/backend-client';

vi.mock('../../src/core/llm/agent', () => ({
  createGraphRAGAgent: vi.fn(() => ({})),
  streamAgentResponse: vi.fn(async function* () {
    yield { type: 'done' };
  }),
}));

vi.mock('../../src/core/llm/context-builder', () => ({
  buildCodebaseContext: vi.fn(async () => ({})),
}));

vi.mock('../../src/core/llm/settings-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm/settings-service')>();
  return { ...actual, getActiveProviderConfig: vi.fn() };
});

const warning = 'FTS indexes missing — keyword search degraded. Run: gitnexus analyze --repair-fts';
const match = {
  nodeId: 'Function:src/auth.ts:authenticate',
  name: 'authenticate',
  label: 'Function',
  filePath: 'src/auth.ts',
  score: 0.8,
  sources: ['semantic'],
  processes: [{ id: 'login', label: 'Login', step: 1, stepCount: 2 }],
};

async function initializeTool(name: 'search' | 'cypher'): Promise<StructuredToolInterface> {
  const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
  await act(async () => {
    await result.current.initializeAgent('app', { repo: '/work/app' });
  });
  expect(createGraphRAGAgent).toHaveBeenCalledOnce();
  const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
  const tool = createGraphRAGTools(backend).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Tool ${name} was not registered`);
  return tool;
}

describe('agent search diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetBreakerRegistry__();
    setBackendUrl('http://search-client.test:4747');
    vi.mocked(getActiveProviderConfig).mockReturnValue({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'test-key',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { name: 'search', input: { query: 'auth' }, route: 'Search' },
    {
      name: 'cypher',
      input: { query: 'auth', cypher: 'RETURN {{QUERY_VECTOR}}' },
      route: 'Search',
    },
    { name: 'cypher', input: { cypher: 'RETURN 42' }, route: 'Query' },
  ] as const)('reports $route throttling to chat for $input', async ({ name, input, route }) => {
    const request = vi.fn(async () =>
      Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': '45' },
        },
      ),
    );
    vi.stubGlobal('fetch', request);
    const tool = await initializeTool(name);
    await act(async () => {
      expect(await tool.invoke(input)).toBe(`${route} rate limit reached. Try again in 45s.`);
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(
    [
      { name: 'search', input: { query: 'auth' } },
      { name: 'cypher', input: { query: 'auth', cypher: 'RETURN {{QUERY_VECTOR}}' } },
      { name: 'cypher', input: { cypher: 'RETURN 42' } },
    ].flatMap((tool) => [200, 500].map((status) => ({ ...tool, status }))),
  )(
    'reports a connection change for $input across heartbeat recovery (HTTP $status)',
    async ({ name, input, status }) => {
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<Response>();
      const requests: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (url.endsWith('/api/health')) return Response.json({ status: 'ok' });
        const { query, cypher } = JSON.parse(String(init.body));
        requests.push(query ?? cypher);
        if (cypher === 'RETURN 1') return Response.json({ result: [] });
        started.resolve();
        return pending.promise;
      });
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      await act(async () => result.current.initializeAgent('app', { repo: '/work/app' }));
      const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
      const tool: StructuredToolInterface | undefined = createGraphRAGTools(backend).find(
        (candidate) => candidate.name === name,
      );
      if (!tool) throw new Error('Missing tool');
      const output = tool.invoke(input);
      await started.promise;
      act(() => result.current.setQueryServerConnected(false));
      await act(async () => result.current.setQueryServerConnected(true));
      expect(result.current.queryReadiness).toBe('ready');
      pending.resolve(
        status === 500
          ? Response.json({ error: 'stale server error' }, { status })
          : Response.json({ result: [{ answer: 42 }], results: [match] }),
      );
      expect(await output).toBe('Connection changed. The previous result was discarded.');
      expect(requests).toEqual([input.query ?? input.cypher, 'RETURN 1']);
    },
  );

  it.each([
    ['read', 'offline'],
    ['grep', 'offline'],
    ['read', 'reconnected'],
    ['grep', 'reconnected'],
    ['read', 'late error'],
    ['grep', 'late error'],
  ] as const)('discards a pending %s reply after heartbeat loss (%s)', async (name, scenario) => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const filePath = 'src/auth.ts';
    const reply = (text: string) =>
      Response.json(
        name === 'read' ? { content: text } : { results: [{ filePath, line: 1, text }] },
      );
    const files = vi
      .fn(async () => reply('fresh'))
      .mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/health')) return Response.json({ status: 'ok' });
      if (url.endsWith('/api/query')) return Response.json({ result: [] });
      return files();
    });

    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => result.current.initializeAgent('app', { repo: '/work/app' }));
    const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
    const tool: StructuredToolInterface | undefined = createGraphRAGTools(backend).find(
      (candidate) => candidate.name === name,
    );
    if (!tool) throw new Error('Missing tool');
    const invoke = () => tool.invoke(name === 'read' ? { filePath } : { pattern: 'auth' });
    const output = invoke();
    await started.promise;
    act(() => result.current.setQueryServerConnected(false));
    const reconnect = () => act(async () => result.current.setQueryServerConnected(true));
    if (scenario !== 'offline') await reconnect();

    pending.resolve(
      scenario === 'late error'
        ? Response.json({ error: 'stale' }, { status: 400 })
        : reply('stale'),
    );
    const diagnostic = name === 'read' ? 'Error reading file' : 'Grep error';
    expect(await output).toBe(
      `${diagnostic}: Connection changed. The previous result was discarded.`,
    );
    if (scenario === 'offline') await reconnect();
    expect(files).toHaveBeenCalledOnce();
    expect(await invoke()).toContain('fresh');
    expect(files).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'search', input: { query: 'auth' } },
    { name: 'cypher', input: { query: 'auth', cypher: 'RETURN {{QUERY_VECTOR}}' } },
    { name: 'cypher', input: { cypher: 'RETURN 42' } },
    { name: 'grep', input: { pattern: 'auth' } },
    { name: 'read', input: { filePath: 'src/auth.ts' } },
    { name: 'overview', input: {} },
    { name: 'explore', input: { target: 'auth' } },
    { name: 'impact', input: { target: 'auth', direction: 'upstream' } },
  ])('blocks $name invoked after heartbeat loss for $input', async ({ name, input }) => {
    const request = vi.fn(async () => Response.json({ error: 'offline' }, { status: 400 }));
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => result.current.initializeAgent('app', { repo: '/work/app' }));
    const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
    const tool: StructuredToolInterface | undefined = createGraphRAGTools(backend).find(
      (candidate) => candidate.name === name,
    );
    if (!tool) throw new Error('Missing tool');
    act(() => result.current.setQueryServerConnected(false));
    expect(result.current.isAgentReady).toBe(true);
    expect(await tool.invoke(input)).toBe('Server disconnected. Retry after reconnecting.');
    expect(request).not.toHaveBeenCalled();
  });

  const throttled = (seconds: number) =>
    Response.json(
      { error: 'Too many requests' },
      { status: 429, headers: { 'Retry-After': String(seconds) } },
    );

  it.each(['0', 'Wed, 01 Jan 2020 00:00:00 GMT'])(
    'allows immediate manual search after Retry-After %s',
    async (header) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { 'Retry-After': header } }),
        )
        .mockResolvedValueOnce(Response.json({ results: [match] }));
      vi.stubGlobal('fetch', request);
      const tool = await initializeTool('search');
      const invoke = () => tool.invoke({ query: 'auth' });
      expect(await invoke()).toBe('Search rate limit reached. Try again now.');
      expect(await invoke()).toContain('authenticate');
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['Query', 'Search'] as const)(
    'shares the %s cooldown across equivalent backend URLs but not path prefixes',
    async (route) => {
      vi.useFakeTimers();
      try {
        const request = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(throttled(45))
          .mockImplementation(async () => Response.json({ result: [], results: [] }));
        vi.stubGlobal('fetch', request);
        const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
        const select = (base: string) => {
          setBackendUrl(base);
          act(() => result.current.setServerBaseUrl(base));
        };
        const send = (text: string) =>
          route === 'Query' ? result.current.runQuery(text) : result.current.semanticSearch(text);
        select('http://EXAMPLE.test:80/team/');
        await act(async () => {
          await expect(send('first')).rejects.toMatchObject({ status: 429 });
        });
        select('http://example.test/team');
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(send('second')).rejects.toMatchObject({ status: 429, retryAfterMs: 44_000 });
        expect(request).toHaveBeenCalledOnce();
        select('http://example.test/Team');
        await expect(send('other')).resolves.toEqual([]);
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ['Search', 'auth'],
    ['Query', 'RETURN 42'],
    ['readiness', 'RETURN 1'],
  ] as const)(
    'shares the original deadline while a %s 429 body is pending',
    async (route, input) => {
      vi.useFakeTimers();
      try {
        const cancelled = Promise.withResolvers<void>();
        const cancel = vi.fn(() => cancelled.promise);
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            controller = stream;
          },
          cancel,
        });
        const limited = new Response(body, { status: 429, headers: { 'Retry-After': '45' } });
        const requests: string[] = [];
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
          if (url.endsWith('/api/health')) return Response.json({ status: 'ok' });
          const { query, cypher } = JSON.parse(String(init.body));
          requests.push(query ?? cypher);
          return requests.length === 1 ? limited : Response.json({ results: [match], result: [] });
        });
        const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
        await act(async () => result.current.initializeAgent('app', { repo: '/work/app' }));
        const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
        const search = route === 'Search';
        const send = {
          Search: () => backend.search(input),
          Query: () => backend.executeQuery(input),
          readiness: () => result.current.isDatabaseReady(),
        };
        const advance = (ms: number) =>
          act(async () => {
            await vi.advanceTimersByTimeAsync(ms);
          });
        let pending: Promise<unknown>;
        await act(async () => {
          pending = send[route]().catch((error) => error);
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(requests).toEqual([input]);
        const second = search
          ? result.current.semanticSearchWithContext('other')
          : result.current.runQuery('RETURN 7');
        expect.soft(await second.catch((error) => error)).toMatchObject({
          status: 429,
          retryAfterMs: 40_000,
        });
        await advance(5_000);
        if (route === 'readiness') {
          // A server can send headers then stall forever, even during cancellation.
          expect(cancel).toHaveBeenCalledOnce();
          expect(await Promise.race([pending!, Promise.resolve('blocked')])).toBe(false);
          cancelled.resolve();
        } else {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: 'limited' })));
          controller.close();
        }
        await act(async () => {
          if (route === 'readiness') expect(await pending).toBe(false);
          else
            expect.soft(await pending).toMatchObject({ message: 'limited', retryAfterMs: 35_000 });
        });
        await advance(34_999);
        expect.soft(requests).toEqual([input]);
        if (route === 'readiness') {
          await advance(250);
          expect.soft(requests).toEqual([input]);
        }
        await advance(1);
        if (search) {
          await expect(result.current.semanticSearch('retry')).resolves.toEqual([match]);
        } else {
          expect.soft(result.current.queryReadiness).toBe('ready');
        }
        expect(requests).toEqual([input, search ? 'retry' : 'RETURN 1']);
        await advance(60_000);
        expect(requests).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('retains the readiness deadline when a backend URL is respelled', async () => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockResolvedValueOnce(throttled(45))
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockResolvedValueOnce(Response.json({ result: [] }));
      vi.stubGlobal('fetch', request);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      const select = (base: string) => {
        setBackendUrl(base);
        act(() => result.current.setServerBaseUrl(base));
      };
      select('https://EXAMPLE.test:443/');
      await act(async () => {
        expect(await result.current.isDatabaseReady()).toBe(false);
      });
      select('https://example.test');
      await act(async () => {
        await result.current.isDatabaseReady();
        await vi.advanceTimersByTimeAsync(45_249);
      });
      expect(request).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(request).toHaveBeenCalledTimes(4);
      expect(result.current.queryReadiness).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['agent', 'semanticSearch', 'semanticSearchWithContext'] as const)(
    'shares throttling from %s with all public search paths',
    async (source) => {
      vi.useFakeTimers();
      try {
        const request = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(throttled(45))
          .mockImplementation(async () => Response.json({ results: [match] }));
        vi.stubGlobal('fetch', request);
        const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
        await act(async () => result.current.initializeAgent('app', { repo: '/work/app' }));
        const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
        const paths = {
          agent: () => backend.search('auth'),
          semanticSearch: () => result.current.semanticSearch('auth'),
          semanticSearchWithContext: () => result.current.semanticSearchWithContext('auth'),
        };
        await expect(paths[source]()).rejects.toMatchObject({ status: 429, retryAfterMs: 45_000 });
        await vi.advanceTimersByTimeAsync(44_999);
        for (const search of Object.values(paths)) {
          await expect(search()).rejects.toMatchObject({ status: 429, retryAfterMs: 1 });
        }
        expect(request).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        await expect(paths.semanticSearchWithContext()).resolves.toEqual([match]);
        expect(request).toHaveBeenCalledTimes(2);
        expect(JSON.parse(request.mock.calls[1][1]?.body as string)).toMatchObject({
          repo: '/work/app',
          mode: 'semantic',
          limit: 5,
          enrich: true,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['same chat', 'settings first', 'stop', 'clear', 'switch', 'disconnect', 'failure'])(
    'handles a lazy send superseded by settings initialization (%s)',
    async (event) => {
      const lazy = Promise.withResolvers<Partial<CodebaseContext>>();
      const settings = Promise.withResolvers<Partial<CodebaseContext>>();
      vi.mocked(buildCodebaseContext, { partial: true })
        .mockReturnValueOnce(lazy.promise)
        .mockReturnValueOnce(settings.promise);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      const transcript = {
        role: 'assistant',
        content: 'answer',
        reasoningContent: 'reason',
      } as const;
      act(() => {
        result.current.setCurrentRepo('/work/app');
        if (event === 'same chat' || event === 'settings first') {
          const server = 'http://search-client.test:4747';
          saveChatHistory(chatHistoryKey(server, '/work/app'), [
            { role: 'user', content: 'previous', id: '1', timestamp: 1 },
            { ...transcript, id: '2', timestamp: 2, historyMessages: [transcript] },
          ]);
          result.current.restoreChatHistory(server, '/work/app');
        }
      });
      let send: Promise<void>;
      let update: Promise<void>;
      await act(async () => {
        send = result.current.sendChatMessage('find auth');
        await vi.dynamicImportSettled();
        vi.mocked(getActiveProviderConfig).mockReturnValueOnce({
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          apiKey: 'test-key',
        });
        update = result.current.initializeAgent();
        await vi.dynamicImportSettled();
        expect(buildCodebaseContext).toHaveBeenCalledTimes(2);
        if (event !== 'settings first') lazy.resolve({});
      });
      expect(streamAgentResponse).not.toHaveBeenCalled();
      act(() => {
        if (event === 'stop') result.current.stopChatResponse();
        if (event === 'clear') result.current.clearChat();
        if (event === 'switch') result.current.setCurrentRepo('/work/other');
        if (event === 'disconnect') result.current.setQueryServerConnected(false);
      });
      await act(async () => {
        if (event === 'failure') settings.reject(new Error('settings failed'));
        else settings.resolve({});
        await update;
        await send;
        if (event === 'settings first') lazy.resolve({});
      });
      expect(buildCodebaseContext).toHaveBeenCalledTimes(2);
      expect(result.current.isChatLoading).toBe(false);
      if (event === 'failure') expect(result.current.agentError).toBe('settings failed');
      if (event !== 'same chat' && event !== 'settings first') {
        expect(streamAgentResponse).not.toHaveBeenCalled();
        expect(result.current.chatMessages).toEqual([]);
        return;
      }
      expect(streamAgentResponse).toHaveBeenCalledOnce();
      expect(vi.mocked(streamAgentResponse).mock.calls[0][0]).toBe(
        vi.mocked(createGraphRAGAgent).mock.results[0].value,
      );
      const [, history, options] = vi.mocked(streamAgentResponse).mock.calls[0];
      expect(options?.captureHistory).toBe(true);
      expect(history).toEqual([
        { role: 'user', content: 'previous' },
        transcript,
        { role: 'user', content: 'find auth' },
      ]);
      expect(result.current.chatMessages.filter((m) => m.role === 'user')).toMatchObject([
        { content: 'previous' },
        { content: 'find auth' },
      ]);
    },
  );

  it('lets Stop cancel an Enter send waiting on provider setup, then accepts a new send', async () => {
    await i18nReady;
    let app!: ReturnType<typeof useAppState>;
    function Chat() {
      app = useAppState();
      return <RightPanel />;
    }
    render(
      <AppStateProvider>
        <Chat />
      </AppStateProvider>,
    );
    await act(async () => {
      app.setRightPanelOpen(true);
      await app.initializeAgent('app', { repo: '/work/app' });
    });
    const settings = Promise.withResolvers<Partial<CodebaseContext>>();
    vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(settings.promise);
    await act(async () => {
      void app.initializeAgent();
      await vi.dynamicImportSettled();
    });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'cancel this' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByTitle('Stop response'));
    expect(app.isChatLoading).toBe(false);
    await act(async () => settings.resolve({}));
    expect(streamAgentResponse).not.toHaveBeenCalled();
    expect(app.chatMessages).toEqual([]);
    fireEvent.change(input, { target: { value: 'send this' } });
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(streamAgentResponse).toHaveBeenCalledOnce();
    expect(vi.mocked(streamAgentResponse).mock.calls[0][1]).toEqual([
      { role: 'user', content: 'send this' },
    ]);
  });

  it.each(['first', 'second', 'none'])(
    'keeps real counts and marks throttled context as unknown (%s)',
    async (limited) => {
      const actual = await vi.importActual<typeof import('../../src/core/llm/context-builder')>(
        '../../src/core/llm/context-builder',
      );
      vi.mocked(buildCodebaseContext).mockImplementationOnce(actual.buildCodebaseContext);
      const request = vi.fn<typeof fetch>(async (_url, init) => {
        const { cypher } = JSON.parse(init?.body as string);
        if (!cypher.includes('COUNT(n)')) return Response.json({ result: [] });
        if (
          (limited === 'first' && cypher.includes(':File')) ||
          (limited === 'second' && cypher.includes(':Function'))
        )
          return throttled(45);
        return Response.json({ result: [{ count: cypher.includes(':File') ? 7 : 0 }] });
      });
      vi.stubGlobal('fetch', request);
      await initializeTool('search');
      const context = vi.mocked(createGraphRAGAgent).mock.calls[0]?.[2];
      if (!context) throw new Error('Missing agent context');
      const prompt = actual.buildDynamicSystemPrompt('Base', context);
      if (limited === 'none') {
        expect(prompt).toContain('Files: 7 | Functions: 0');
        expect(prompt).not.toMatch(/rate.limit/i);
        return;
      }
      expect(prompt).toMatch(/rate.limit/i);
      expect(prompt).not.toMatch(/Files: 0|Functions: 0|missing index|no embeddings/i);
      if (limited === 'second') expect(prompt).toContain('Files: 7');
      expect(request).toHaveBeenCalledTimes(limited === 'first' ? 3 : 4);
    },
  );

  it('discards context spanning a heartbeat loss and builds fresh counts on the next send', async () => {
    const actual = await vi.importActual<typeof import('../../src/core/llm/context-builder')>(
      '../../src/core/llm/context-builder',
    );
    vi.mocked(buildCodebaseContext)
      .mockImplementationOnce(actual.buildCodebaseContext)
      .mockImplementationOnce(actual.buildCodebaseContext);
    const count = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.body && JSON.parse(String(init.body)).cypher.includes(':Function) RETURN COUNT')) {
        started.resolve();
        return count.promise.then((response) => response.clone());
      }
      return Response.json({ result: [] });
    });
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => {
      result.current.setGraphMode('chatOnly');
      const pending = result.current.initializeAgent('app', { repo: '/work/app', chatOnly: true });
      await started.promise;
      result.current.setQueryServerConnected(false);
      result.current.setQueryServerConnected(true);
      count.resolve(Response.json({ result: [{ count: 12 }] }));
      await pending;
    });
    expect(createGraphRAGAgent).not.toHaveBeenCalled();
    expect(result.current.isAgentInitializing).toBe(false);
    await act(async () => result.current.sendChatMessage('fresh question'));
    expect(createGraphRAGAgent).toHaveBeenCalledOnce();
    const [, , context, chatOnly] = vi.mocked(createGraphRAGAgent).mock.calls[0];
    expect(chatOnly).toBe(true);
    if (!context) throw new Error('Missing agent context');
    expect(actual.buildDynamicSystemPrompt('Base', context)).toContain('Functions: 12');
    expect(streamAgentResponse).toHaveBeenCalledOnce();
  });

  it('uses the provider saved during an outage on the next explicit send', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ result: [] }));
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => result.current.initializeAgent('app', { repo: '/work/app' }));
    expect(result.current.isAgentReady).toBe(true);

    act(() => result.current.setQueryServerConnected(false));
    vi.mocked(getActiveProviderConfig).mockReturnValue({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      apiKey: 'test-key',
    });
    await act(async () => result.current.initializeAgent());
    await act(async () => result.current.setQueryServerConnected(true));
    expect(streamAgentResponse).not.toHaveBeenCalled();
    await act(async () => result.current.sendChatMessage('new question'));

    expect(createGraphRAGAgent).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createGraphRAGAgent).mock.calls[1][0].provider).toBe('deepseek');
    expect(streamAgentResponse).toHaveBeenCalledOnce();
    expect(streamAgentResponse).toHaveBeenCalledWith(
      vi.mocked(createGraphRAGAgent).mock.results[1].value,
      [{ role: 'user', content: 'new question' }],
      expect.objectContaining({ captureHistory: true }),
    );
  });

  it('keeps the replacement graph’s counts while rejecting earlier queries for the same repo', async () => {
    const actual = await vi.importActual<typeof import('../../src/core/llm/context-builder')>(
      '../../src/core/llm/context-builder',
    );
    vi.mocked(buildCodebaseContext).mockImplementationOnce(actual.buildCodebaseContext);
    const old = Promise.withResolvers<Response>();
    const count = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const cypher = init?.body && JSON.parse(String(init.body)).cypher;
      if (cypher === 'RETURN 42') return old.promise;
      if (cypher?.includes(':File) RETURN COUNT')) {
        started.resolve();
        return count.promise;
      }
      return Response.json({ result: [] });
    });
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => {
      result.current.setCurrentRepo('/work/app');
      result.current.setServerBaseUrl('http://search-client.test:4747');
      result.current.setGraph(createKnowledgeGraph());
      result.current.setViewMode('exploring');
    });
    const previous = result.current.runQuery('RETURN 42');
    let pending: Promise<void>;
    await act(async () => {
      result.current.setGraph(createKnowledgeGraph());
      pending = result.current.initializeAgent('app', { repo: '/work/app' });
      await started.promise;
    });
    old.resolve(Response.json({ result: [{ answer: 42 }] }));
    await expect(previous).rejects.toThrow('Connection changed');
    await act(async () => {
      count.resolve(Response.json({ result: [{ count: 7 }] }));
      await pending;
    });
    expect(createGraphRAGAgent).toHaveBeenCalledOnce();
    expect(vi.mocked(createGraphRAGAgent).mock.calls[0][2]?.stats.fileCount).toBe(7);
  });

  it('waits for a provider change already in progress before sending', async () => {
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => result.current.initializeAgent('app', { repo: '/work/app' }));
    const settings = Promise.withResolvers<Partial<CodebaseContext>>();
    vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(settings.promise);
    vi.mocked(getActiveProviderConfig).mockReturnValueOnce({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      apiKey: 'test-key',
    });
    let send: Promise<void>;
    let update: Promise<void>;
    await act(async () => {
      update = result.current.initializeAgent();
      send = result.current.sendChatMessage('find auth');
      await vi.dynamicImportSettled();
    });
    expect(streamAgentResponse).not.toHaveBeenCalled();
    await act(async () => {
      settings.resolve({});
      await update;
      await send;
    });
    expect(buildCodebaseContext).toHaveBeenCalledTimes(2);
    expect(streamAgentResponse).toHaveBeenCalledOnce();
    expect(streamAgentResponse).toHaveBeenCalledWith(
      vi.mocked(createGraphRAGAgent).mock.results[1].value,
      [{ role: 'user', content: 'find auth' }],
      expect.objectContaining({ captureHistory: true }),
    );
  });

  it('keeps a Cypher throttle when Run has a same-connection health check pending', async () => {
    vi.useFakeTimers();
    try {
      const agent = Promise.withResolvers<Response>();
      const health = Promise.withResolvers<Response>();
      const request = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(agent.promise)
        .mockReturnValueOnce(health.promise)
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockResolvedValueOnce(Response.json({ result: [] }));
      vi.stubGlobal('fetch', request);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      await act(async () => {
        await result.current.initializeAgent('app', { repo: '/work/app' });
      });
      const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
      const tool = createGraphRAGTools(backend).find((candidate) => candidate.name === 'cypher');
      if (!tool) throw new Error('Cypher tool was not registered');
      await act(async () => {
        const reply = tool.invoke({ cypher: 'RETURN 42' });
        await vi.advanceTimersByTimeAsync(0);
        const ready = result.current.isDatabaseReady();
        expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          '/api/query',
          '/api/health',
        ]);
        agent.resolve(throttled(45));
        expect(await reply).toBe('Query rate limit reached. Try again in 45s.');
        health.resolve(Response.json({ status: 'ok' }));
        expect(await ready).toBe(false);
        await vi.advanceTimersByTimeAsync(44_999);
        expect(await tool.invoke({ cypher: 'RETURN 77' })).toBe(
          'Query rate limit reached. Try again in 1s.',
        );
      });
      expect(request).toHaveBeenCalledTimes(2);
      expect(result.current.queryReadiness).toBe('checking');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(request).toHaveBeenCalledTimes(4);
      expect(JSON.parse(request.mock.calls[3][1]?.body as string).cypher).toBe('RETURN 1');
      expect(result.current.queryReadiness).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares a search deadline with vector Cypher, independently of query readiness', async () => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(throttled(45))
        .mockResolvedValueOnce(Response.json({ result: [{ answer: 42 }] }))
        .mockResolvedValueOnce(Response.json({ results: [match] }));
      vi.stubGlobal('fetch', request);
      const tool = await initializeTool('search');
      const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
      const cypher = createGraphRAGTools(backend).find((candidate) => candidate.name === 'cypher');
      if (!cypher) throw new Error('Cypher tool was not registered');
      expect(await tool.invoke({ query: 'auth' })).toBe(
        'Search rate limit reached. Try again in 45s.',
      );
      expect(await tool.invoke({ query: 'login' })).toBe(
        'Search rate limit reached. Try again in 45s.',
      );
      expect(request).toHaveBeenCalledOnce();
      expect(await cypher.invoke({ cypher: 'RETURN 42' })).toContain('42');
      await vi.advanceTimersByTimeAsync(44_999);
      expect(await cypher.invoke({ query: 'auth', cypher: 'RETURN {{QUERY_VECTOR}}' })).toBe(
        'Search rate limit reached. Try again in 1s.',
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      expect(await tool.invoke({ query: 'login' })).toContain('authenticate');
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [5, 45],
    [45, 5],
  ])('preserves the longer of concurrent query deadlines (%is then %is)', async (first, second) => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(throttled(first))
        .mockResolvedValueOnce(throttled(second))
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockResolvedValueOnce(Response.json({ result: [] }));
      vi.stubGlobal('fetch', request);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      await act(async () => {
        await Promise.all([
          expect(result.current.runQuery('RETURN 2')).rejects.toMatchObject({ status: 429 }),
          expect(result.current.runQuery('RETURN 3')).rejects.toMatchObject({ status: 429 }),
        ]);
        await vi.advanceTimersByTimeAsync(44_999);
      });
      expect(request).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(request).toHaveBeenCalledTimes(4);
      expect(JSON.parse(request.mock.calls[3][1]?.body as string).cypher).toBe('RETURN 1');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['same', 'different'])(
    'applies a late search throttle only on the %s backend after a repository switch',
    async (server) => {
      vi.useFakeTimers();
      try {
        const pending = Promise.withResolvers<Response>();
        const request = vi
          .fn<typeof fetch>()
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValueOnce(Response.json({ result: [{ answer: 42 }] }))
          .mockResolvedValueOnce(Response.json({ results: [match] }));
        vi.stubGlobal('fetch', request);
        const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
        await act(async () => {
          await result.current.initializeAgent('a', { repo: '/work/a' });
        });
        const previous = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
        const first = previous.search('old');
        expect(request).toHaveBeenCalledOnce();
        if (server === 'different') {
          const next = 'http://127.0.0.1:24792';
          setBackendUrl(next);
          act(() => result.current.setServerBaseUrl(next));
        }
        await act(async () => {
          await result.current.initializeAgent('b', { repo: '/work/b' });
        });
        const current = vi.mocked(createGraphRAGAgent).mock.calls[1][1];
        const tool = createGraphRAGTools(current).find((candidate) => candidate.name === 'search');
        if (!tool) throw new Error('Search tool was not registered');
        pending.resolve(throttled(45));
        await expect(first).rejects.toMatchObject({ status: 429 });
        await expect(current.executeQuery('RETURN 42')).resolves.toEqual([{ answer: 42 }]);
        if (server === 'same') {
          expect(await tool.invoke({ query: 'new' })).toBe(
            'Search rate limit reached. Try again in 45s.',
          );
          await vi.advanceTimersByTimeAsync(44_999);
          expect(await tool.invoke({ query: 'new' })).toBe(
            'Search rate limit reached. Try again in 1s.',
          );
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(request).toHaveBeenCalledTimes(2);
        expect(await tool.invoke({ query: 'new' })).toContain('authenticate');
        expect(request).toHaveBeenCalledTimes(3);
        expect(JSON.parse(request.mock.calls[2][1]?.body as string)).toMatchObject({
          repo: '/work/b',
          query: 'new',
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('keeps a new server search started before cleanup at the same path and rejects the old one', async () => {
    const old = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    const request = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(fresh.promise);
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => {
      result.current.setServerBaseUrl('http://search-client.test:4747');
      await result.current.initializeAgent('app', { repo: '/work/app' });
    });
    const previous = result.current.semanticSearch('old');
    let reply!: Promise<unknown>;
    const next = 'http://127.0.0.1:24792';
    act(() => {
      setBackendUrl(next);
      result.current.setServerBaseUrl(next);
      reply = result.current.semanticSearch('auth');
    });
    expect(request.mock.calls[1][0]).toBe(next + '/api/search');
    fresh.resolve(Response.json({ results: [match] }));
    await expect(reply).resolves.toEqual([match]);
    old.resolve(Response.json({ results: [match] }));
    await expect(previous).rejects.toThrow('Connection changed');
  });

  it('keeps a new repo search started before the previous effect cleans up', async () => {
    const pending = Promise.withResolvers<Response>();
    const request = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise);
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => {
      await result.current.initializeAgent('a', { repo: '/work/a' });
    });
    let reply: Promise<unknown> | undefined;
    await act(async () => {
      await result.current.initializeAgent('b', { repo: '/work/b' });
      reply = vi.mocked(createGraphRAGAgent).mock.calls[1][1].search('auth');
      expect(request).toHaveBeenCalledOnce();
    });
    expect(JSON.parse(request.mock.calls[0][1]?.body as string)).toMatchObject({
      repo: '/work/b',
      query: 'auth',
    });
    pending.resolve(Response.json({ results: [match] }));
    await expect(reply).resolves.toMatchObject({ results: [match] });
  });

  it.each(['/work/b', '/work/a'])(
    'keeps the newest agent for %s when the previous context finishes last',
    async (repo) => {
      const pending = Promise.withResolvers<Partial<CodebaseContext>>();
      vi.mocked(buildCodebaseContext, { partial: true }).mockReturnValueOnce(pending.promise);
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ results: [match] }));
      vi.stubGlobal('fetch', request);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      await act(async () => {
        const first = result.current.initializeAgent('a', { repo: '/work/a' });
        await vi.dynamicImportSettled();
        expect(buildCodebaseContext).toHaveBeenCalledOnce();
        await result.current.initializeAgent('new', { repo });
        pending.resolve({});
        await first;
      });
      expect(result.current.isAgentReady).toBe(true);
      expect(createGraphRAGAgent).toHaveBeenCalledOnce();
      const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
      await expect(backend.search('auth')).resolves.toMatchObject({ results: [match] });
      expect(JSON.parse(request.mock.calls[0][1]?.body as string).repo).toBe(repo);
    },
  );

  it('ignores a superseded context failure while the new agent is initializing', async () => {
    const first = Promise.withResolvers<never>();
    const second = Promise.withResolvers<Partial<CodebaseContext>>();
    vi.mocked(buildCodebaseContext, { partial: true })
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    let current: Promise<void> | undefined;
    await act(async () => {
      const old = result.current.initializeAgent('a', { repo: '/work/a' });
      await vi.dynamicImportSettled();
      current = result.current.initializeAgent('b', { repo: '/work/b' });
      await vi.dynamicImportSettled();
      expect(buildCodebaseContext).toHaveBeenCalledTimes(2);
      first.reject(new Error('obsolete context'));
      await old;
    });
    expect(result.current.agentError).toBeNull();
    expect(result.current.isAgentInitializing).toBe(true);
    await act(async () => {
      second.resolve({});
      await current;
    });
    expect(result.current.isAgentInitializing).toBe(false);
    expect(result.current.isAgentReady).toBe(true);
  });

  it('keeps a previous agent from returning matches or spending tokens on a new server', async () => {
    const pending = Promise.withResolvers<Response>();
    const request = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise);
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => {
      await result.current.initializeAgent('app', { repo: '/work/app' });
    });
    const previous = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
    const search = previous.search('auth');
    act(() => {
      const next = 'http://127.0.0.1:24792';
      setBackendUrl(next);
      result.current.setServerBaseUrl(next);
    });
    pending.resolve(Response.json({ results: [match] }));
    await expect(search).rejects.toThrow(/changed/);
    await expect(previous.search('auth')).rejects.toThrow(/changed/);
    await expect(previous.executeQuery('RETURN 42')).rejects.toThrow(/changed/);
    expect(request).toHaveBeenCalledOnce();
  });

  it('reports the server delay to chat without adding the automatic probe margin', async () => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockResolvedValueOnce(throttled(45));
      vi.stubGlobal('fetch', request);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      await act(async () => {
        await result.current.initializeAgent('app', { repo: '/work/app' });
        expect(await result.current.isDatabaseReady()).toBe(false);
      });
      const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
      await expect(backend.executeQuery('RETURN 42')).rejects.toMatchObject({
        retryAfterMs: 45_000,
      });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates a late readiness throttle from the new server and remembers it on return', async () => {
    vi.useFakeTimers();
    try {
      const pending = Promise.withResolvers<Response>();
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockResolvedValueOnce(Response.json({ result: [] }))
        .mockResolvedValueOnce(Response.json({ status: 'ok' }))
        .mockResolvedValueOnce(Response.json({ result: [] }));
      vi.stubGlobal('fetch', request);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      const connect = (url: string) => {
        setBackendUrl(url);
        act(() => result.current.setServerBaseUrl(url));
      };
      const first = 'http://search-client.test:4747';
      connect(first);
      let ready: Promise<boolean>;
      await act(async () => {
        ready = result.current.isDatabaseReady();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(request).toHaveBeenCalledTimes(2);
      connect('http://127.0.0.1:24792');
      await act(async () => {
        expect(await result.current.isDatabaseReady()).toBe(true);
        pending.resolve(throttled(45));
        expect(await ready).toBe(false);
      });
      expect(result.current.queryReadiness).toBe('ready');
      await vi.advanceTimersByTimeAsync(5_000);
      connect(first);
      await act(async () => {
        expect(await result.current.isDatabaseReady()).toBe(false);
        await vi.advanceTimersByTimeAsync(40_249);
      });
      expect(request).toHaveBeenCalledTimes(4);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(request).toHaveBeenCalledTimes(6);
      expect(request.mock.calls[5][0]).toBe(first + '/api/query');
      expect(result.current.queryReadiness).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores in-flight agent throttles from a previous server with the same repo name', async () => {
    const pending = Promise.withResolvers<Response>();
    const request = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(Response.json({ result: [{ answer: 42 }] }));
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
    await act(async () => {
      await result.current.initializeAgent('app', { repo: '/work/app' });
    });
    const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
    const first = backend.executeQuery('RETURN 7');
    act(() => {
      const next = 'http://127.0.0.1:24792';
      setBackendUrl(next);
      result.current.setServerBaseUrl(next);
    });
    await act(async () => {
      pending.resolve(throttled(45));
      await expect(first).rejects.toMatchObject({ status: 429 });
      await expect(result.current.runQuery('RETURN 42')).resolves.toEqual([{ answer: 42 }]);
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('shares a throttled Cypher tool deadline with Run and all subsequent agent queries', async () => {
    vi.useFakeTimers();
    try {
      const queries: string[] = [];
      const request = vi.fn<typeof fetch>(async (url, init) => {
        if (String(url).endsWith('/api/health')) return Response.json({ status: 'ok' });
        const { cypher } = JSON.parse(init?.body as string);
        queries.push(cypher);
        if (queries.length === 2) {
          return Response.json(
            { error: 'Too many requests' },
            { status: 429, headers: { 'Retry-After': '45' } },
          );
        }
        return Response.json({ result: [{ answer: 1 }] });
      });
      vi.stubGlobal('fetch', request);
      const { result } = renderHook(() => useAppState(), { wrapper: AppStateProvider });
      await act(async () => {
        await result.current.initializeAgent('app', { repo: '/work/app' });
        await result.current.isDatabaseReady();
      });
      expect(result.current.queryReadiness).toBe('ready');
      const backend = vi.mocked(createGraphRAGAgent).mock.calls[0][1];
      const tool = createGraphRAGTools(backend).find((candidate) => candidate.name === 'cypher');
      if (!tool) throw new Error('Cypher tool was not registered');
      await act(async () => {
        expect(await tool.invoke({ cypher: 'RETURN 42' })).toBe(
          'Query rate limit reached. Try again in 45s.',
        );
      });
      expect(result.current.queryReadiness).toBe('checking');
      await act(async () => {
        expect(await result.current.isDatabaseReady()).toBe(false);
        await vi.advanceTimersByTimeAsync(44_999);
        expect(await tool.invoke({ cypher: 'RETURN 77' })).toBe(
          'Query rate limit reached. Try again in 1s.',
        );
      });
      expect(queries).toEqual(['RETURN 1', 'RETURN 42']);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(queries).toEqual(['RETURN 1', 'RETURN 42', 'RETURN 1']);
      expect(result.current.queryReadiness).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'grouped matches', results: [match], groupByProcess: true, expected: 'PROCESS: Login' },
    { name: 'flat matches', results: [match], groupByProcess: false, expected: 'authenticate' },
    { name: 'no matches', results: [], groupByProcess: true, expected: 'No code found' },
  ])('retains the server warning for $name', async ({ results, groupByProcess, expected }) => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ results, warning }));
    vi.stubGlobal('fetch', fetchMock);
    const tool = await initializeTool('search');
    const output = await tool.invoke({ query: 'authentication', limit: 3, groupByProcess });

    expect(output.startsWith(`Search warning: ${warning}\nResults may be incomplete.\n\n`)).toBe(
      true,
    );
    expect(output.match(/Search warning:/g)).toHaveLength(1);
    expect(output).toContain(expected);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://search-client.test:4747/api/search');
    expect(JSON.parse(init?.body as string)).toEqual({
      query: 'authentication',
      limit: 3,
      enrich: true,
      repo: '/work/app',
    });
  });

  it.each([
    {
      name: 'matches without a warning',
      response: { results: [match] },
      expected: 'Found 1 matches',
    },
    { name: 'no matches without a warning', response: { results: [] }, expected: 'No code found' },
    {
      name: 'a whitespace-only warning',
      response: { results: [match], warning: '   ' },
      expected: 'Found 1 matches',
    },
    {
      name: 'a non-string warning',
      response: { results: [match], warning: 42 },
      expected: 'Found 1 matches',
    },
  ])('does not display a warning for $name', async ({ response, expected }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(response)),
    );
    const tool = await initializeTool('search');
    const output = await tool.invoke({ query: 'authentication' });
    expect(output).toContain(expected);
    expect(output).not.toContain('Search warning:');
    expect(output).not.toContain('Results may be incomplete');
  });

  it.each([
    { name: 'matches', results: [match], expected: 'authenticate' },
    { name: 'no matches', results: [], expected: 'Semantic search returned no results' },
  ])('forwards a warning for semantic Cypher $name if provided', async ({ results, expected }) => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ results, warning }));
    vi.stubGlobal('fetch', fetchMock);
    const tool = await initializeTool('cypher');
    const output = await tool.invoke({
      query: 'authentication',
      cypher: 'MATCH (n) RETURN {{QUERY_VECTOR}}',
    });
    expect(output.startsWith(`Search warning: ${warning}\nResults may be incomplete.\n\n`)).toBe(
      true,
    );
    expect(output.match(/Search warning:/g)).toHaveLength(1);
    expect(output).toContain(expected);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://search-client.test:4747/api/search');
    expect(JSON.parse(init?.body as string)).toEqual({
      query: 'authentication',
      limit: 10,
      mode: 'semantic',
      repo: '/work/app',
    });
  });

  const retry = "gitnexus embeddings sync '/work/app' --branch 'feature' --generation abc123";
  const failed = {
    vectorStatus: 'failed',
    vectorError: `Deferred embedding attempt failed. Run: ${retry}`,
    warning: 'Semantic search unavailable because the last embedding attempt failed.',
  };
  const vectorQuery = { query: 'authentication', cypher: 'RETURN {{QUERY_VECTOR}}' };

  it.each([
    {
      status: 'pending',
      response: { vectorStatus: 'pending' },
      expected: 'embeddings are pending',
    },
    { status: 'failed', response: failed, expected: retry },
    {
      status: 'skipped',
      response: { vectorStatus: 'skipped', vectorSkip: { reason: 'node-limit' } },
      expected: 'node-limit',
    },
  ])(
    'explains $status vectors instead of reporting an empty Cypher match',
    async ({ response, expected }) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ results: [], ...response })),
      );
      const tool = await initializeTool('cypher');
      const output = await tool.invoke(vectorQuery);
      expect(output).toContain(expected);
      expect(output).not.toMatch(/keyword-only|returned no results/i);
    },
  );

  it('reports an empty completed semantic query without speculating about embeddings', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ results: [] })),
    );
    const tool = await initializeTool('cypher');
    expect(await tool.invoke(vectorQuery)).toBe('Semantic search returned no results.');
  });

  it.each(['search', 'cypher'] as const)(
    'keeps matches and exact retry instructions for %s',
    async (name) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ results: [match], ...failed })),
      );
      const tool = await initializeTool(name);
      const output = await tool.invoke(
        name === 'search' ? { query: vectorQuery.query } : vectorQuery,
      );
      expect(output).toContain('authenticate');
      expect(output).toContain(failed.warning);
      expect(output).toContain(`${failed.vectorError}\n`);
      expect(output).toContain('embeddings failed');
      expect(output.includes('keyword-only')).toBe(name === 'search');
    },
  );

  it('keeps the array result contract for non-agent search callers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ results: [match], warning })),
    );
    await expect(search('authentication')).resolves.toEqual([match]);
  });
});
