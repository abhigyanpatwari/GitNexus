import { describe, it, expect, vi, afterEach } from 'vitest';
import { promptTokenBudget } from '../../src/core/wiki/prompt-budget.js';

// Import the function we'll add in the next step
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_COMPLETION_TOKENS,
  LLM_CONTEXT_WINDOW_ENV,
  LLM_ALLOW_INSECURE_CONNECTION_ENV,
  LLM_MAX_COMPLETION_TOKENS_ENV,
  MINIMAX_MODEL_IDS,
  MINIMAX_OPENAI_BASE_URLS,
  callLLM,
  isAzureProvider,
  isReasoningModel,
  buildRequestUrl,
  parseLLMAllowedInsecureHttpHosts,
  resolveLLMConfig,
  validateLLMBaseUrl,
  type LLMConfig,
} from '../../src/core/wiki/llm-client.js';

describe('isAzureProvider', () => {
  it('returns true for .openai.azure.com URLs', () => {
    expect(isAzureProvider('https://myresource.openai.azure.com/openai/v1')).toBe(true);
  });

  it('returns true for .services.ai.azure.com URLs', () => {
    expect(isAzureProvider('https://myresource.services.ai.azure.com/openai/v1')).toBe(true);
  });

  it('returns false for openai.com', () => {
    expect(isAzureProvider('https://api.openai.com/v1')).toBe(false);
  });

  it('returns false for openrouter', () => {
    expect(isAzureProvider('https://openrouter.ai/api/v1')).toBe(false);
  });

  it('returns false for spoofed URLs containing azure hostname as subdomain', () => {
    expect(isAzureProvider('https://myresource.openai.azure.com.evil.com/v1')).toBe(false);
  });
});

describe('isReasoningModel', () => {
  it('detects o1 model', () => {
    expect(isReasoningModel('o1')).toBe(true);
    expect(isReasoningModel('o1-mini')).toBe(true);
  });

  it('detects o3 model', () => {
    expect(isReasoningModel('o3')).toBe(true);
    expect(isReasoningModel('o3-mini')).toBe(true);
  });

  it('detects o4-mini', () => {
    expect(isReasoningModel('o4-mini')).toBe(true);
  });

  it('returns false for bare o4 (not a known reasoning model)', () => {
    expect(isReasoningModel('o4')).toBe(false);
  });

  it('returns false for gpt-4o', () => {
    expect(isReasoningModel('gpt-4o')).toBe(false);
  });

  it('returns false for minimax', () => {
    expect(isReasoningModel('MiniMax-M3')).toBe(false);
  });

  it('respects explicit override', () => {
    expect(isReasoningModel('my-azure-deployment', true)).toBe(true);
    expect(isReasoningModel('o1', false)).toBe(false);
  });
});

describe('buildRequestUrl', () => {
  it('appends /chat/completions to plain base URL', () => {
    expect(buildRequestUrl('https://api.openai.com/v1', undefined)).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('strips trailing slash before appending', () => {
    expect(buildRequestUrl('https://api.openai.com/v1/', undefined)).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('appends api-version query param when provided', () => {
    expect(
      buildRequestUrl('https://myres.openai.azure.com/openai/deployments/dep1', '2024-10-21'),
    ).toBe(
      'https://myres.openai.azure.com/openai/deployments/dep1/chat/completions?api-version=2024-10-21',
    );
  });

  it('does not append api-version when undefined', () => {
    expect(buildRequestUrl('https://myres.openai.azure.com/openai/v1', undefined)).toBe(
      'https://myres.openai.azure.com/openai/v1/chat/completions',
    );
  });
});

describe('resolveLLMConfig provider isolation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('does not use OpenAI environment credentials for the default MiniMax provider', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'openai-key');
    vi.stubEnv('GITNEXUS_API_KEY', 'gitnexus-key');
    vi.stubEnv('MINIMAX_API_KEY', '');

    const config = await resolveLLMConfig();

    expect(config.provider).toBe('minimax');
    expect(config.apiKey).toBe('');
  });

  it('does not reuse saved credentials or API versions after switching providers', async () => {
    vi.spyOn(await import('../../src/storage/repo-manager.js'), 'loadCLIConfig').mockResolvedValue({
      provider: 'minimax',
      apiKey: 'minimax-key',
      baseUrl: MINIMAX_OPENAI_BASE_URLS.global_en,
      model: MINIMAX_MODEL_IDS[0],
      apiVersion: 'minimax-version',
    });

    const config = await resolveLLMConfig({ provider: 'openai' });

    expect(config.apiKey).toBe('');
    expect(config.apiVersion).toBeUndefined();
    expect(config.baseUrl).toBe('https://openrouter.ai/api/v1');
  });
});

describe('resolveLLMConfig max completion tokens', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function mockSavedConfig(config: Record<string, unknown>) {
    vi.spyOn(await import('../../src/storage/repo-manager.js'), 'loadCLIConfig').mockResolvedValue(
      config,
    );
  }

  it('keeps 16384 when the flag, env var, and config are unset', async () => {
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, '');
    await mockSavedConfig({});

    const config = await resolveLLMConfig();

    expect(config.maxTokens).toBe(DEFAULT_MAX_COMPLETION_TOKENS);
  });

  it('uses maxCompletionTokens from ~/.gitnexus/config.json', async () => {
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, '');
    await mockSavedConfig({ maxCompletionTokens: 131072 });

    const config = await resolveLLMConfig();

    expect(config.maxTokens).toBe(131072);
  });

  it('lets GITNEXUS_MAX_COMPLETION_TOKENS override the config file', async () => {
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, '65536');
    await mockSavedConfig({ maxCompletionTokens: 131072 });

    const config = await resolveLLMConfig();

    expect(config.maxTokens).toBe(65536);
  });

  it('lets an explicit override beat the env var and the config file', async () => {
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, 'nope');
    await mockSavedConfig({ maxCompletionTokens: 1.5 });

    const config = await resolveLLMConfig({ maxTokens: 131072 });

    expect(config.maxTokens).toBe(131072);
  });

  it('resolves the context window: override > env > config file > default', async () => {
    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, '');
    await mockSavedConfig({});
    expect((await resolveLLMConfig()).contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);

    await mockSavedConfig({ contextWindow: 32768 });
    expect((await resolveLLMConfig()).contextWindow).toBe(32768);

    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, '65536');
    expect((await resolveLLMConfig()).contextWindow).toBe(65536);

    expect((await resolveLLMConfig({ contextWindow: 131072 })).contextWindow).toBe(131072);
  });

  it('rejects an invalid context window from the env var or config file', async () => {
    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, 'abc');
    await mockSavedConfig({});
    await expect(resolveLLMConfig()).rejects.toThrow(
      `${LLM_CONTEXT_WINDOW_ENV} must be a positive integer`,
    );

    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, '');
    await mockSavedConfig({ contextWindow: 0 });
    await expect(resolveLLMConfig()).rejects.toThrow('contextWindow in ~/.gitnexus/config.json');
  });

  it('rejects a context window too small for the completion limit', async () => {
    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, '');
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, '');
    await mockSavedConfig({});
    await expect(resolveLLMConfig({ contextWindow: 8192 })).rejects.toThrow(
      'Context window (8192 tokens) must be at least',
    );

    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, '8192');
    await expect(resolveLLMConfig()).rejects.toThrow('must be at least');

    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, '');
    await mockSavedConfig({ contextWindow: 8192 });
    await expect(resolveLLMConfig()).rejects.toThrow('must be at least');

    // Lowering the completion limit makes the same small window usable.
    await expect(resolveLLMConfig({ maxTokens: 1024 })).resolves.toMatchObject({
      contextWindow: 8192,
      maxTokens: 1024,
    });
  });

  it('keeps the default window when only the completion limit is raised', async () => {
    vi.stubEnv(LLM_CONTEXT_WINDOW_ENV, '');
    await mockSavedConfig({});
    // A longer completion takes room from the prompt; it adds no capacity.
    for (const maxTokens of [16_384, 32_768, 131_072]) {
      const config = await resolveLLMConfig({ maxTokens });
      expect(config.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    }
    expect(() => promptTokenBudget(DEFAULT_CONTEXT_WINDOW, 131_072)).toThrow(
      'Raise --context-window',
    );
  });

  it('sends the env limit as max_completion_tokens', async () => {
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, '131072');
    await mockSavedConfig({});
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const config = await resolveLLMConfig({
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      provider: 'openai',
    });
    await callLLM('test', config);

    const body = JSON.parse((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.max_completion_tokens).toBe(131072);
  });

  it('rejects a non-integer env value', async () => {
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, 'nope');
    await mockSavedConfig({});

    await expect(resolveLLMConfig()).rejects.toThrow(
      `${LLM_MAX_COMPLETION_TOKENS_ENV} must be a positive integer`,
    );
  });

  it('rejects a non-integer config value', async () => {
    vi.stubEnv(LLM_MAX_COMPLETION_TOKENS_ENV, '');
    await mockSavedConfig({ maxCompletionTokens: 1.5 });

    await expect(resolveLLMConfig()).rejects.toThrow(
      'maxCompletionTokens in ~/.gitnexus/config.json must be a positive integer',
    );
  });
});

describe('callLLM — auth header', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses Authorization: Bearer for non-Azure endpoints', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      maxTokens: 100,
      temperature: 0,
    });

    const [, init] = fetchSpy.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(init.headers['Authorization']).toBe('Bearer sk-test');
    expect((init.headers as any)['api-key']).toBeUndefined();
  });

  it('uses api-key header for Azure endpoints', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'azure-key-123',
      baseUrl: 'https://myres.openai.azure.com/openai/deployments/my-dep',
      model: 'my-dep',
      maxTokens: 100,
      temperature: 0,
      provider: 'azure',
      apiVersion: '2024-10-21',
    });

    const [url, init] = fetchSpy.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toContain('?api-version=2024-10-21');
    expect((init.headers as any)['api-key']).toBe('azure-key-123');
    expect(init.headers['Authorization']).toBeUndefined();
  });

  it('auto-detects Azure from URL when no provider field set', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'azure-key-auto',
      baseUrl: 'https://myres.openai.azure.com/openai/v1',
      model: 'my-deployment',
      maxTokens: 100,
      temperature: 0,
      // no provider field — should auto-detect from URL
    });

    const [, init] = fetchSpy.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect((init.headers as any)['api-key']).toBe('azure-key-auto');
    expect(init.headers['Authorization']).toBeUndefined();
  });
});

describe('callLLM — reasoning model params', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['o3-mini', 'gpt-6-luna'])(
    'uses max_completion_tokens without temperature for %s',
    async (model) => {
      const fetchSpy = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }], usage: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchSpy);

      const { callLLM } = await import('../../src/core/wiki/llm-client.js');
      await callLLM('test', {
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model,
        maxTokens: 500,
        temperature: 0,
      });

      const [, init] = fetchSpy.mock.calls[0] as [
        string,
        RequestInit & { headers: Record<string, string> },
      ];
      const body = JSON.parse(init.body as string);
      expect(body.max_completion_tokens).toBe(500);
      expect(body.max_tokens).toBeUndefined();
      expect(body.temperature).toBeUndefined();
    },
  );

  it('uses max_completion_tokens and temperature for non-reasoning models', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      maxTokens: 500,
      temperature: 0.5,
    });

    const [, init] = fetchSpy.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    const body = JSON.parse(init.body as string);
    expect(body.max_completion_tokens).toBe(500);
    expect(body.max_tokens).toBeUndefined();
    expect(body.temperature).toBe(0.5);
  });
});

describe('callLLM — MiniMax request params', () => {
  afterEach(() => vi.unstubAllGlobals());

  const createFetchSpy = () =>
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

  it('uses the China endpoint with adaptive thinking by default', async () => {
    const fetchSpy = createFetchSpy();
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'minimax-test-key',
      baseUrl: MINIMAX_OPENAI_BASE_URLS.cn_zh,
      model: MINIMAX_MODEL_IDS[0],
      maxTokens: 500,
      temperature: 0.5,
      provider: 'minimax',
    });

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(url).toBe(`${MINIMAX_OPENAI_BASE_URLS.cn_zh}/chat/completions`);
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.reasoning_split).toBe(true);
    expect(body.temperature).toBeUndefined();
  });

  it.each([
    ['MiniMax-M3.1-Flash', 'adaptive'],
    ['MiniMax-M4', 'adaptive'],
    ['MiniMax-M3', 'disabled'],
  ])('maps disabled reasoning for %s to %s', async (model, thinkingType) => {
    const fetchSpy = createFetchSpy();
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'minimax-test-key',
      baseUrl: MINIMAX_OPENAI_BASE_URLS.global_en,
      model,
      maxTokens: 500,
      temperature: 0.5,
      provider: 'minimax',
      isReasoningModel: false,
    });

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.thinking).toEqual({ type: thinkingType });
    expect(body.temperature).toBe(thinkingType === 'disabled' ? 0.5 : undefined);
    expect(body.reasoning_split).toBe(true);
    expect(body.service_tier).toBeUndefined();
  });

  it('leaves always-on thinking implicit', async () => {
    const fetchSpy = createFetchSpy();
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'minimax-test-key',
      baseUrl: MINIMAX_OPENAI_BASE_URLS.global_en,
      model: 'MiniMax-M2.7',
      maxTokens: 500,
      temperature: 0.5,
      provider: 'minimax',
      isReasoningModel: false,
    });

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.thinking).toBeUndefined();
    expect(body.reasoning_split).toBe(true);
    expect(body.temperature).toBeUndefined();
  });

  it('preserves image and video content parts', async () => {
    const fetchSpy = createFetchSpy();
    vi.stubGlobal('fetch', fetchSpy);
    const prompt = [
      { type: 'text' as const, text: 'Compare these inputs.' },
      {
        type: 'image_url' as const,
        image_url: { url: 'https://example.com/image.png', detail: 'high' as const },
      },
      {
        type: 'video_url' as const,
        video_url: { url: 'https://example.com/video.mp4', fps: 1 },
      },
    ];

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM(prompt, {
      apiKey: 'minimax-test-key',
      baseUrl: MINIMAX_OPENAI_BASE_URLS.global_en,
      model: MINIMAX_MODEL_IDS[0],
      maxTokens: 500,
      temperature: 0.5,
      provider: 'minimax',
    });

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.messages).toEqual([{ role: 'user', content: prompt }]);
  });
});

describe('callLLM — timeout handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not apply a default timeout when requestTimeoutMs is omitted', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      maxTokens: 500,
      temperature: 0,
    });

    expect(timeoutSpy).not.toHaveBeenCalled();
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeUndefined();
  });

  it('applies an explicit timeout when requestTimeoutMs is provided', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const timeoutSignal = new AbortController().signal;
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutSignal);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await callLLM('test', {
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      maxTokens: 500,
      temperature: 0,
      requestTimeoutMs: 120_000,
    });

    expect(timeoutSpy).toHaveBeenCalledWith(120_000);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBe(timeoutSignal);
  });

  it('surfaces a clear timeout error when the request timeout fires', async () => {
    const fetchSpy = vi
      .fn()
      .mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'));
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await expect(
      callLLM('test', {
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        maxTokens: 500,
        temperature: 0,
        requestTimeoutMs: 120_000,
      }),
    ).rejects.toThrow(
      'LLM request timed out after 120s. Increase --timeout or omit it to disable the request timeout.',
    );
  });

  it('surfaces millisecond timeout durations when the timeout is not a whole second', async () => {
    const fetchSpy = vi
      .fn()
      .mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'));
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await expect(
      callLLM('test', {
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        maxTokens: 500,
        temperature: 0,
        requestTimeoutMs: 1_500,
      }),
    ).rejects.toThrow(
      'LLM request timed out after 1500ms. Increase --timeout or omit it to disable the request timeout.',
    );
  });

  it('surfaces the same timeout message for timeout-like non-DOM errors', async () => {
    const fetchSpy = vi
      .fn()
      .mockRejectedValue(new Error('request timed out while waiting for response'));
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await expect(
      callLLM('test', {
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        maxTokens: 500,
        temperature: 0,
        requestTimeoutMs: 120_000,
      }),
    ).rejects.toThrow(
      'LLM request timed out after 120s. Increase --timeout or omit it to disable the request timeout.',
    );
  });

  it('does not mislabel generic aborted connections as request timeouts', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error('connection aborted by server'));
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await expect(
      callLLM('test', {
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        maxTokens: 500,
        temperature: 0,
        requestTimeoutMs: 120_000,
      }),
    ).rejects.toThrow('connection aborted by server');
  });
});

describe('callLLM — Azure content_filter error', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('throws a clear error when Azure returns content_filter 400', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 'content_filter', message: 'Prompt triggered policy' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await expect(
      callLLM('test', {
        apiKey: 'azure-key',
        baseUrl: 'https://myres.openai.azure.com/openai/v1',
        model: 'gpt-4o',
        maxTokens: 100,
        temperature: 0,
        provider: 'azure',
      }),
    ).rejects.toThrow('content filter');
  });

  it('does not throw Azure content filter error for non-Azure providers', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response('{"error": {"code": "content_filter", "message": "Filtered"}}', {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await expect(
      callLLM('test', {
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        maxTokens: 100,
        temperature: 0,
      }),
    ).rejects.toThrow('LLM API error (400)');
  });
});

describe('callLLM: provider error inside a 200 response', () => {
  afterEach(() => vi.unstubAllGlobals());

  const config: LLMConfig = {
    apiKey: 'sk-test',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'some/model',
    maxTokens: 100,
    temperature: 0,
    provider: 'openrouter',
  };
  const error = { code: 502, message: 'Provider disconnected' };

  function stubStream(...chunks: unknown[]): void {
    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  }

  it.each([
    [
      'on the chunk',
      { error, choices: [{ delta: { content: '' }, finish_reason: 'error' }] },
      '502: Provider disconnected',
    ],
    ['on a chunk without choices', { error }, '502: Provider disconnected'],
    [
      'on the choice',
      { choices: [{ delta: {}, finish_reason: 'error', error }] },
      '502: Provider disconnected',
    ],
    [
      'on the choice alongside an empty top-level error',
      { error: '', choices: [{ delta: {}, error }] },
      '502: Provider disconnected',
    ],
    ['as a string', { error: 'upstream closed' }, 'error: upstream closed'],
    [
      'as a finish reason only',
      { choices: [{ delta: {}, finish_reason: 'error' }] },
      'error: no message',
    ],
  ])('rejects a partial streamed answer with the error %s', async (_where, chunk, reason) => {
    stubStream({ choices: [{ delta: { content: '# Auth\n\nThe auth mod' } }] }, chunk);

    await expect(callLLM('prompt', config, undefined, { onChunk: () => {} })).rejects.toThrow(
      `LLM API error mid-stream: ${reason}`,
    );
  });

  it.each(['\n', '\r\n', '\r'])('rejects a multiline SSE error with %j separators', async (eol) => {
    const wire = [
      'data: {"choices":[{"delta":{"content":"partial page"}}]}',
      '',
      'data: {"error":',
      ': keep-alive',
      'data: {"code":502,"message":"Provider disconnected"}}',
      '',
      '',
    ].join(eol);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));

    await expect(callLLM('prompt', config, undefined, { onChunk: vi.fn() })).rejects.toThrow(
      'LLM API error mid-stream: 502: Provider disconnected',
    );
  });

  it('keeps complete records after a malformed line and assembles the next multiline event', async () => {
    const wire = [
      'data: malformed',
      'data: {"choices":[{"delta":{"content":"complete"}}]}',
      '',
      'data: {"choices":',
      'data: [{"delta":{"content":" page"}}]}',
      '',
      '',
    ].join('\n');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(wire)));

    await expect(callLLM('prompt', config, undefined, { onChunk: vi.fn() })).resolves.toMatchObject(
      {
        content: 'complete page',
      },
    );
  });

  it('keeps a completed Anthropic page when the provider rejects stream cancellation', async () => {
    const wire = [
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"complete page"}}',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n\n');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(wire));
      },
      cancel() {
        throw new Error('provider already closed');
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));

    const anthropic: LLMConfig = { ...config, provider: 'anthropic' };
    await expect(callLLM('prompt', anthropic, undefined, { onChunk: vi.fn() })).resolves.toEqual({
      content: 'complete page',
    });
    expect(body.locked).toBe(false);
  });

  it('accepts chunks with a null error field', async () => {
    stubStream(
      { error: null, choices: [{ delta: { content: 'done' }, finish_reason: null, error: null }] },
      { error: null, choices: [{ delta: {}, finish_reason: 'stop', error: null }] },
    );

    await expect(
      callLLM('prompt', config, undefined, { onChunk: () => {} }),
    ).resolves.toMatchObject({ content: 'done' });
  });

  it.each([
    ['body', { error }],
    [
      'choice alongside an empty top-level error',
      { error: '', choices: [{ message: { content: 'partial page' }, error }] },
    ],
    [
      'choice, next to partial content',
      { choices: [{ message: { content: 'The auth mod' }, finish_reason: 'error', error }] },
    ],
  ])('rejects a non-streaming answer with the error on the %s', async (_where, body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));

    await expect(callLLM('prompt', config)).rejects.toThrow(
      'LLM API error: 502: Provider disconnected',
    );
  });
});

describe('readSSEStream — content_filter handling', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('throws a clear error when finish_reason is content_filter', async () => {
    const streamContent = [
      'data: {"choices":[{"delta":{"content":"partial "},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(streamContent));
        controller.close();
      },
    });

    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const { callLLM } = await import('../../src/core/wiki/llm-client.js');

    await expect(
      callLLM(
        'test',
        {
          apiKey: 'azure-key',
          baseUrl: 'https://myres.openai.azure.com/openai/v1',
          model: 'gpt-4o',
          maxTokens: 100,
          temperature: 0,
          provider: 'azure',
        },
        undefined,
        { onChunk: () => {} },
      ),
    ).rejects.toThrow('content filter');
  });
});

describe('validateLLMBaseUrl', () => {
  afterEach(() => {
    delete process.env[LLM_ALLOW_INSECURE_CONNECTION_ENV];
  });

  it('allows https:// for any public host', () => {
    expect(() => validateLLMBaseUrl('https://api.openai.com/v1')).not.toThrow();
    expect(() => validateLLMBaseUrl('https://openrouter.ai/api/v1')).not.toThrow();
    expect(() => validateLLMBaseUrl('https://myres.openai.azure.com/openai/v1')).not.toThrow();
  });

  it('allows http:// for localhost', () => {
    expect(() => validateLLMBaseUrl('http://localhost:11434/v1')).not.toThrow();
    expect(() => validateLLMBaseUrl('http://127.0.0.1:11434/v1')).not.toThrow();
    // IPv6 loopback — Node's URL parser preserves brackets in hostname: "[::1]"
    expect(() => validateLLMBaseUrl('http://[::1]:11434/v1')).not.toThrow();
  });

  it('allows http:// for LOCALHOST (uppercase) — lowercased before comparison', () => {
    expect(() => validateLLMBaseUrl('http://LOCALHOST:11434/v1')).not.toThrow();
  });

  it('rejects http:// for non-loopback hosts', () => {
    expect(() => validateLLMBaseUrl('http://evil.example.com/v1')).toThrow('Insecure http://');
    expect(() => validateLLMBaseUrl('http://192.168.1.1/v1')).toThrow('Insecure http://');
    // Private IP ranges
    expect(() => validateLLMBaseUrl('http://10.0.0.1/v1')).toThrow('Insecure http://');
    // AWS/GCP IMDS — should be blocked
    expect(() => validateLLMBaseUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      'Insecure http://',
    );
  });

  it('allows explicit http:// hosts only when exactly allowlisted', () => {
    expect(() =>
      validateLLMBaseUrl('http://llama-box.local:8080/v1', ['llama-box.local']),
    ).not.toThrow();
    expect(() =>
      validateLLMBaseUrl('http://LLAMA-BOX.local:8080/v1', [' llama-box.LOCAL ']),
    ).not.toThrow();
    expect(() => validateLLMBaseUrl('http://llama-box.local.evil/v1', ['llama-box.local'])).toThrow(
      'Insecure http://',
    );
    expect(() => validateLLMBaseUrl('http://192.168.1.23:8080/v1', ['192.168.1.23'])).not.toThrow();
  });

  it('parses and validates comma-separated insecure HTTP host allowlists', () => {
    expect(
      parseLLMAllowedInsecureHttpHosts(' llama-box.local,192.168.1.23,llama-box.local '),
    ).toEqual(['llama-box.local', '192.168.1.23']);
    expect(parseLLMAllowedInsecureHttpHosts('[fe80::1]')).toEqual(['fe80::1']);
    expect(() => parseLLMAllowedInsecureHttpHosts('http://llama-box.local')).toThrow(
      'exact hostnames or IP addresses',
    );
    expect(() => parseLLMAllowedInsecureHttpHosts('llama-box.local/path')).toThrow(
      'exact hostnames or IP addresses',
    );
    expect(() => parseLLMAllowedInsecureHttpHosts('llama-box.local:8080')).toThrow(
      'exact hostnames or IP addresses',
    );
    expect(() => parseLLMAllowedInsecureHttpHosts('[fe80::1]:8080')).toThrow(
      'exact hostnames or IP addresses',
    );
  });

  it('resolveLLMConfig reads insecure HTTP hosts from env when no override is passed', async () => {
    process.env[LLM_ALLOW_INSECURE_CONNECTION_ENV] = 'llama-box.local,192.168.1.23';

    const config = await resolveLLMConfig();

    expect(config.allowedInsecureHttpHosts).toEqual(['llama-box.local', '192.168.1.23']);
  });

  it('rejects http:// hostname-spoofing attempts', () => {
    // Full-hostname comparison prevents prefix/suffix attacks
    expect(() => validateLLMBaseUrl('http://localhost.evil.com/v1')).toThrow('Insecure http://');
    expect(() => validateLLMBaseUrl('http://127.0.0.1.evil.com/v1')).toThrow('Insecure http://');
    // Trailing dot — hostname 'localhost.' ≠ 'localhost'
    expect(() => validateLLMBaseUrl('http://localhost./v1')).toThrow('Insecure http://');
  });

  it('rejects http:// non-loopback IPv6 addresses', () => {
    // Link-local IPv6
    expect(() => validateLLMBaseUrl('http://[fe80::1]/v1')).toThrow('Insecure http://');
    // IPv4-mapped IPv6 loopback — bracket-stripped to '::ffff:127.0.0.1' ≠ '::1'
    expect(() => validateLLMBaseUrl('http://[::ffff:127.0.0.1]/v1')).toThrow('Insecure http://');
  });

  it('rejects non-http schemes', () => {
    expect(() => validateLLMBaseUrl('file:///etc/passwd')).toThrow('must use http:// or https://');
    expect(() => validateLLMBaseUrl('javascript:alert(1)')).toThrow('must use http:// or https://');
    expect(() => validateLLMBaseUrl('data:text/plain,evil')).toThrow(
      'must use http:// or https://',
    );
    expect(() => validateLLMBaseUrl('ftp://example.com')).toThrow('must use http:// or https://');
  });

  it('rejects malformed URLs', () => {
    expect(() => validateLLMBaseUrl('not-a-url')).toThrow('Invalid LLM base URL');
    expect(() => validateLLMBaseUrl('')).toThrow('Invalid LLM base URL');
  });

  it('does not include the raw URL in error messages (credential hygiene)', () => {
    // Simulates a URL with an embedded API key
    const urlWithCreds = 'http://192.168.1.1/v1?apikey=sk-secret';
    let msg = '';
    try {
      validateLLMBaseUrl(urlWithCreds);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toContain('sk-secret');
    expect(msg).not.toContain(urlWithCreds);
  });

  it('callLLM rejects an invalid base URL before fetching', async () => {
    const { callLLM } = await import('../../src/core/wiki/llm-client.js');
    await expect(
      callLLM('prompt', {
        apiKey: 'key',
        baseUrl: 'file:///etc/passwd',
        model: 'gpt-4o',
        maxTokens: 100,
        temperature: 0,
      }),
    ).rejects.toThrow('must use http:// or https://');
  });
});

describe('callLLM context-length errors', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tells the user how to set the context window on a context-length 400', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              message:
                "The input (370035 tokens) is longer than the model's context length (131072 tokens).",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    await expect(
      callLLM('test', {
        apiKey: 'k',
        baseUrl: 'https://api.example.com/v1',
        model: 'm',
        maxTokens: 100,
        temperature: 0,
      }),
    ).rejects.toThrow(/--context-window <tokens>/);
  });
});
