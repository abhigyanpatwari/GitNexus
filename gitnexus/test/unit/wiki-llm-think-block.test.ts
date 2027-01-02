import { afterEach, describe, expect, it, vi } from 'vitest';

import { callLLM, type LLMConfig } from '../../src/core/wiki/llm-client.js';

const config: LLMConfig = {
  apiKey: 'sk-test',
  baseUrl: 'http://localhost:8000/v1',
  model: 'deepseek-r1',
  maxTokens: 16_384,
  temperature: 0,
};

function jsonResponse(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: {} }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function sseResponse(chunks: string[]): Response {
  const lines = chunks.map(
    (content) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`,
  );
  return new Response([...lines, 'data: [DONE]\n\n'].join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('callLLM — inline reasoning from OpenAI-compatible models', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('drops a leading <think> block from a non-streaming answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse('<think>\nplan\n</think>\n\n# Title')),
    );

    await expect(callLLM('prompt', config)).resolves.toMatchObject({ content: '# Title' });
  });

  it('drops a leading <think> block split across stream chunks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(sseResponse(['<thi', 'nk>plan</th', 'ink>\n# Title'])),
    );

    await expect(callLLM('prompt', config, undefined, { onChunk: () => {} })).resolves.toEqual({
      content: '# Title',
    });
  });

  it('keeps <think> tags that are part of the answer', async () => {
    const page = '# Parser\n\nThe parser reads `<think>x</think>` blocks.';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(page)));

    await expect(callLLM('prompt', config)).resolves.toMatchObject({ content: page });
  });

  it('reports an empty response when there is only reasoning', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse('<think>plan</think>\n')));

    await expect(callLLM('prompt', config)).rejects.toThrow('LLM returned empty response');
  });

  it('keeps a leading <think> block in Anthropic streams', async () => {
    const anthropicConfig: LLMConfig = {
      ...config,
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-5',
    };
    const body = [
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '<think>literal</think>\n# Title' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      ),
    );

    await expect(
      callLLM('prompt', anthropicConfig, undefined, { onChunk: () => {} }),
    ).resolves.toEqual({ content: '<think>literal</think>\n# Title' });
  });
});
