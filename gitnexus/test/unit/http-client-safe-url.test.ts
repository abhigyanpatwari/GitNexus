import { describe, expect, it } from 'vitest';

import {
  admitEmbeddingBatch,
  safeUrl,
  waitForAbortable,
} from '../../src/core/embeddings/http-client.js';

describe('safeUrl', () => {
  it('strips userinfo credentials, keeping host + port + path', () => {
    const masked = safeUrl('http://user:s3cret@host:11434/v1');
    expect(masked).not.toContain('user');
    expect(masked).not.toContain('s3cret');
    expect(masked).toContain('host:11434');
    expect(masked).toContain('/v1');
  });

  it('strips a query string that may carry a token', () => {
    const masked = safeUrl('http://host/v1?api_key=secret123');
    expect(masked).not.toContain('secret123');
    expect(masked).not.toContain('?');
    expect(masked).toContain('host');
    expect(masked).toContain('/v1');
  });

  it('returns a sentinel for an unparseable URL instead of echoing it', () => {
    expect(safeUrl('://nope')).toBe('<invalid-url>');
  });

  it('passes a plain URL through (protocol + host + path)', () => {
    expect(safeUrl('http://10.219.32.29:11434/v1')).toBe('http://10.219.32.29:11434/v1');
  });
});

describe('admitEmbeddingBatch', () => {
  it('resolves when the check passes', async () => {
    await expect(admitEmbeddingBatch(async () => {})).resolves.toBeUndefined();
  });

  it('wraps thrown errors as an AbortError DOMException with its message', async () => {
    const err = await admitEmbeddingBatch(async () => {
      throw new Error('ownership lost');
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
    expect((err as DOMException).message).toBe('ownership lost');
  });
});

describe('waitForAbortable', () => {
  it('returns the pending promise when no signal is provided', async () => {
    await expect(waitForAbortable(Promise.resolve())).resolves.toBeUndefined();
  });

  it('resolves when pending resolves before abort', async () => {
    const controller = new AbortController();
    await expect(waitForAbortable(Promise.resolve(), controller.signal)).resolves.toBeUndefined();
  });

  it('rejects when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const pending = new Promise<void>(() => {});
    await expect(waitForAbortable(pending, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('rejects when signal aborts while waiting', async () => {
    const controller = new AbortController();
    const pending = new Promise<void>(() => {});
    const result = waitForAbortable(pending, controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('propagates pending rejection and cleans up listener', async () => {
    const controller = new AbortController();
    const pending = Promise.reject(new Error('boom'));
    await expect(waitForAbortable(pending, controller.signal)).rejects.toThrow('boom');
  });
});
