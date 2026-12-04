/**
 * Tests that MCP semantic search surfaces a missing local embedding stack once
 * instead of silently degrading to BM25 (#2372) — the silent-degradation mode
 * #2370 exists to fix. executeQuery is mocked to report a populated embedding
 * table so execution reaches the embedder import, which is mocked to throw the
 * missing-stack message (R20 copy: default install no longer ships the stack).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { _captureLogger, type LoggerCapture } from '../../src/core/logger.js';
import {
  LOCAL_EMBEDDING_SIDECAR_ABORT_LEAD,
  localEmbeddingStackMissingMessage,
} from '../../src/core/embeddings/runtime-support.js';

const executeQueryMock = vi.fn();
const embedQueryMock = vi.fn();
const selectMock = vi.fn();

vi.mock('../../src/core/lbug/pool-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  executeQuery: (...args: unknown[]) => executeQueryMock(...args),
}));
vi.mock('../../src/mcp/core/embedder.js', () => ({
  embedQuery: (...args: unknown[]) => embedQueryMock(...args),
  getEmbeddingDims: () => 384,
}));

vi.mock('../../src/storage/vector-generation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/vector-generation.js')>()),
  selectVectorGeneration: (...args: unknown[]) => selectMock(...args),
}));
// A published generation embeds the query through the callback it is handed.
vi.mock('../../src/core/embeddings/vector-generation-search.js', () => ({
  searchVectorGeneration: async (_snapshot: unknown, embed: () => Promise<unknown>) => {
    await embed();
    return [];
  },
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

interface SemanticSearchable {
  semanticSearch(
    repo: { lbugPath: string },
    query: string,
    limit: number,
    degraded?: { reason?: string },
  ): Promise<unknown[]>;
}
const callSemanticSearch = (b: LocalBackend, degraded?: { reason?: string }): Promise<unknown[]> =>
  (b as unknown as SemanticSearchable).semanticSearch({ lbugPath: '/tmp/x' }, 'q', 5, degraded);

const stackWarns = (cap: LoggerCapture): number =>
  cap
    .records()
    .filter(
      (r) =>
        typeof r.msg === 'string' &&
        r.msg.includes('query:vector') &&
        r.msg.includes('local embedding stack is not installed'),
    ).length;

describe('LocalBackend.semanticSearch — missing-stack warning (#2372)', () => {
  beforeEach(() => {
    executeQueryMock.mockReset().mockResolvedValue([{ cnt: 5 }]);
    embedQueryMock.mockReset();
    selectMock.mockReset().mockReturnValue({ kind: 'legacy' });
  });

  // Local query embedding happens only on a published generation: unproven
  // local legacy vectors are refused before any model call.
  const publishedGeneration = () => selectMock.mockReturnValue({ kind: 'ready' });

  it('warns once with the actionable message and returns [] on a pruned stack', async () => {
    publishedGeneration();
    embedQueryMock.mockRejectedValue(new Error(localEmbeddingStackMissingMessage()));
    const backend = new LocalBackend();
    const cap = _captureLogger();
    const first = { reason: undefined as string | undefined };
    const second = { reason: undefined as string | undefined };
    try {
      expect(await callSemanticSearch(backend, first)).toEqual([]);
      expect(await callSemanticSearch(backend, second)).toEqual([]);
      expect(stackWarns(cap)).toBe(1); // once per LocalBackend instance
      expect(first.reason).toContain('local embedding stack is not installed');
      expect(second.reason).toContain('local embedding stack is not installed');
    } finally {
      cap.restore();
    }
  });

  it('stashes sidecar-abort text for query() warnings', async () => {
    publishedGeneration();
    embedQueryMock.mockRejectedValue(new Error(LOCAL_EMBEDDING_SIDECAR_ABORT_LEAD));
    const backend = new LocalBackend();
    const cap = _captureLogger();
    const degraded = { reason: undefined as string | undefined };
    try {
      expect(await callSemanticSearch(backend, degraded)).toEqual([]);
      expect(degraded.reason).toBe(LOCAL_EMBEDDING_SIDECAR_ABORT_LEAD);
      expect(
        cap.records().some((r) => typeof r.msg === 'string' && r.msg.includes('sidecar aborted')),
      ).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it('stays silent for an unrelated error', async () => {
    publishedGeneration();
    embedQueryMock.mockRejectedValue(new Error('some unrelated failure'));
    const backend = new LocalBackend();
    const cap = _captureLogger();
    try {
      expect(await callSemanticSearch(backend)).toEqual([]);
      expect(stackWarns(cap)).toBe(0);
    } finally {
      cap.restore();
    }
  });

  it('logs once when the index has no embedding rows (#3372)', async () => {
    executeQueryMock.mockResolvedValue([{ cnt: 0 }]);
    const backend = new LocalBackend();
    const cap = _captureLogger();
    const degraded = { reason: undefined as string | undefined };
    try {
      expect(await callSemanticSearch(backend, degraded)).toEqual([]);
      expect(await callSemanticSearch(backend, degraded)).toEqual([]);
      expect(degraded.reason).toBeUndefined();
      expect(embedQueryMock).not.toHaveBeenCalled();
      expect(
        cap
          .records()
          .filter((r) => typeof r.msg === 'string' && r.msg.includes('no embedding vectors'))
          .length,
      ).toBe(1);
    } finally {
      cap.restore();
    }
  });

  it('logs once when the embedding table is missing (#3372)', async () => {
    executeQueryMock.mockRejectedValue(
      new Error('Binder exception: Table CodeEmbedding does not exist.'),
    );
    const backend = new LocalBackend();
    const cap = _captureLogger();
    const degraded = { reason: undefined as string | undefined };
    try {
      expect(await callSemanticSearch(backend, degraded)).toEqual([]);
      expect(await callSemanticSearch(backend, degraded)).toEqual([]);
      expect(degraded.reason).toBeUndefined();
      expect(embedQueryMock).not.toHaveBeenCalled();
      expect(
        cap
          .records()
          .filter((r) => typeof r.msg === 'string' && r.msg.includes('no embedding vectors'))
          .length,
      ).toBe(1);
    } finally {
      cap.restore();
    }
  });
});
