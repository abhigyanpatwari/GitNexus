import { describe, expect, it } from 'vitest';

import {
  admitEmbeddingBatch,
  formatAdmissionErrorMessage,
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

describe('formatAdmissionErrorMessage', () => {
  it('returns error.message for Error instances', () => {
    const err = new Error('test error');
    expect(formatAdmissionErrorMessage(err)).toBe('test error');
  });

  it('returns string as-is', () => {
    expect(formatAdmissionErrorMessage('direct string')).toBe('direct string');
  });

  it('falls back to String() for circular objects without throwing', () => {
    const obj: Record<string, unknown> = {};
    obj.self = obj; // circular reference
    const result = formatAdmissionErrorMessage(obj);
    expect(typeof result).toBe('string');
  });

  it('falls back to String() for BigInt values', () => {
    const bigintVal = BigInt(42);
    const result = formatAdmissionErrorMessage(bigintVal);
    expect(typeof result).toBe('string');
    expect(result).toBe('42');
  });

  it('falls back to String() for plain objects', () => {
    const result = formatAdmissionErrorMessage({ a: 1, b: 2 });
    expect(typeof result).toBe('string');
    expect(result).toBe('{"a":1,"b":2}');
  });

  it('handles undefined (JSON.stringify returns undefined)', () => {
    expect(formatAdmissionErrorMessage(undefined)).toBe('undefined');
  });

  it('handles a function (JSON.stringify returns undefined)', () => {
    const fn = function namedFn() {
      return 1;
    };
    expect(formatAdmissionErrorMessage(fn)).toBe(fn.toString());
  });

  it('handles a symbol (JSON.stringify returns undefined)', () => {
    expect(formatAdmissionErrorMessage(Symbol('desc'))).toBe('Symbol(desc)');
  });
});

describe('admitEmbeddingBatch', () => {
  it('resolves when the check passes', async () => {
    await expect(admitEmbeddingBatch(async () => {})).resolves.toBeUndefined();
  });

  it('wraps thrown errors as an AbortError DOMException with formatted message', async () => {
    const err = await admitEmbeddingBatch(async () => {
      throw new Error('ownership lost');
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
    expect((err as DOMException).message).toBe('ownership lost');
  });

  it('formats non-Error thrown values in the wrapped AbortError', async () => {
    const err = await admitEmbeddingBatch(async () => {
      throw { reason: 'denied' };
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
    expect((err as DOMException).message).toBe('{"reason":"denied"}');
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
