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
const executeParameterizedMock = vi.fn();
const embedQueryMock = vi.fn();
const selectMock = vi.fn();
const searchVectorGenerationMock = vi.fn();

vi.mock('../../src/core/lbug/pool-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  executeQuery: (...args: unknown[]) => executeQueryMock(...args),
  executeParameterized: (...args: unknown[]) => executeParameterizedMock(...args),
  initLbug: vi.fn().mockResolvedValue(true),
  isLbugReady: vi.fn().mockReturnValue(true),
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
  searchVectorGeneration: (...args: unknown[]) => searchVectorGenerationMock(...args),
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

interface SemanticSearchable {
  semanticSearch(
    repo: { lbugPath: string },
    query: string,
    limit: number,
    degraded?: { reason?: string; semanticFailed?: boolean },
  ): Promise<unknown[]>;
}
const callSemanticSearch = (
  b: LocalBackend,
  degraded?: { reason?: string; semanticFailed?: boolean },
): Promise<unknown[]> =>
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
    executeParameterizedMock.mockReset().mockResolvedValue([]);
    embedQueryMock.mockReset();
    selectMock.mockReset().mockReturnValue({ kind: 'legacy' });
    searchVectorGenerationMock
      .mockReset()
      .mockImplementation(async (_snapshot: unknown, embed: () => Promise<unknown>) => {
        await embed();
        return [];
      });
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

  it('logs once and sets degraded.reason on unexpected semantic search errors (#4807)', async () => {
    publishedGeneration();
    embedQueryMock.mockRejectedValue(
      new Error(
        'Buffer manager exception: Unable to allocate memory! The buffer pool is full and no memory could be freed!',
      ),
    );
    const backend = new LocalBackend();
    const cap = _captureLogger();
    const first = {
      reason: undefined as string | undefined,
      semanticFailed: undefined as boolean | undefined,
    };
    const second = {
      reason: undefined as string | undefined,
      semanticFailed: undefined as boolean | undefined,
    };
    try {
      expect(await callSemanticSearch(backend, first)).toEqual([]);
      expect(await callSemanticSearch(backend, second)).toEqual([]);
      expect(stackWarns(cap)).toBe(0);
      const vectorLogs = cap
        .records()
        .filter(
          (r) =>
            typeof r.msg === 'string' &&
            r.msg.includes('query:vector') &&
            r.msg.includes('semantic search failed'),
        );
      expect(vectorLogs).toHaveLength(1);
      expect(vectorLogs[0].category).toBe('buffer-pool-exhausted');
      expect(first.reason).toBe('Semantic search failed.');
      expect(first.semanticFailed).toBe(true);
      expect(second.reason).toBe('Semantic search failed.');
      expect(second.semanticFailed).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it('logs only a safe error category so private HF_ENDPOINT URLs and query strings stay out of logs', async () => {
    publishedGeneration();
    const privateUrl = 'https://mirror.internal.example/hf?token=secret-token-123';
    embedQueryMock.mockRejectedValue(
      new Error(
        `Embedding model download timed out after 120000ms.\nThe configured endpoint (${privateUrl}) may be unreachable.`,
      ),
    );
    const backend = new LocalBackend();
    const cap = _captureLogger();
    const degraded = {
      reason: undefined as string | undefined,
      semanticFailed: undefined as boolean | undefined,
    };
    try {
      expect(await callSemanticSearch(backend, degraded)).toEqual([]);
      const vectorLogs = cap
        .records()
        .filter(
          (r) =>
            typeof r.msg === 'string' &&
            r.msg.includes('query:vector') &&
            r.msg.includes('semantic search failed'),
        );
      expect(vectorLogs).toHaveLength(1);
      expect(vectorLogs[0].category).toBe('timeout');
      const serialized = JSON.stringify(vectorLogs[0]);
      expect(serialized).not.toContain('mirror.internal.example');
      expect(serialized).not.toContain('secret-token-123');
      expect(serialized).not.toContain('https://');
      expect(degraded.semanticFailed).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it('returns keyword results and warning on two consecutive vector failures with one log entry, and stays quiet on zero-match vector search (#4807)', async () => {
    publishedGeneration();
    const backend = new LocalBackend();
    const repo = {
      id: 'repo-1',
      name: 'demo',
      repoPath: '/tmp/demo',
      storagePath: '/tmp/demo/.gitnexus',
      lbugPath: '/tmp/demo/.gitnexus/lbug',
      indexedAt: '2026-12-25T00:00:00.000Z',
      lastCommit: 'abc123',
      stats: { nodes: 1, edges: 0 },
    };
    const internal = backend as unknown as {
      readToolMetadata: (r: unknown) => Promise<unknown>;
      bm25Search: (
        r: unknown,
        q: string,
        limit: number,
        disabledReason?: unknown,
      ) => Promise<{ results: unknown[]; ftsUsed: boolean }>;
      query: (
        r: unknown,
        params: { query: string; limit?: number },
      ) => Promise<{ definitions: Array<{ name: string }>; warning?: string }>;
    };
    vi.spyOn(internal, 'readToolMetadata').mockResolvedValue(null);
    vi.spyOn(internal, 'bm25Search').mockResolvedValue({
      ftsUsed: true,
      results: [
        {
          nodeId: 'Function:src/auth.ts:validateToken',
          name: 'validateToken',
          type: 'Function',
          filePath: 'src/auth.ts',
          score: 1.5,
        },
      ],
    });

    searchVectorGenerationMock.mockRejectedValue(
      new Error('Buffer manager exception: Unable to allocate memory!', {
        cause: new Error('SECRET_RESPONSE_BODY_PREFIX'),
      }),
    );

    const cap = _captureLogger();
    try {
      const first = await internal.query(repo, { query: 'validateToken' });
      const second = await internal.query(repo, { query: 'validateToken' });

      expect(first.definitions.map((d) => d.name)).toContain('validateToken');
      expect(second.definitions.map((d) => d.name)).toContain('validateToken');
      expect(first.warning).toContain('Semantic search failed; results are keyword-only');
      expect(second.warning).toContain('Semantic search failed; results are keyword-only');

      const vectorFailureLogs = cap
        .records()
        .filter(
          (r) =>
            typeof r.msg === 'string' &&
            r.msg.includes('query:vector') &&
            r.msg.includes('semantic search failed'),
        );
      expect(vectorFailureLogs).toHaveLength(1);
      expect(JSON.stringify(vectorFailureLogs[0])).not.toContain('SECRET_RESPONSE_BODY_PREFIX');
    } finally {
      cap.restore();
    }

    // A successful vector search with zero matches must stay quiet (no warning, no log).
    const quietBackend = new LocalBackend();
    const quietInternal = quietBackend as unknown as typeof internal;
    vi.spyOn(quietInternal, 'readToolMetadata').mockResolvedValue(null);
    vi.spyOn(quietInternal, 'bm25Search').mockResolvedValue({
      ftsUsed: true,
      results: [
        {
          nodeId: 'Function:src/auth.ts:validateToken',
          name: 'validateToken',
          type: 'Function',
          filePath: 'src/auth.ts',
          score: 1.5,
        },
      ],
    });
    searchVectorGenerationMock.mockResolvedValue([]);

    const quietCap = _captureLogger();
    try {
      const result = await quietInternal.query(repo, { query: 'validateToken' });
      expect(result.definitions.map((d) => d.name)).toContain('validateToken');
      expect(result.warning).toBeUndefined();
      expect(
        quietCap
          .records()
          .filter((r) => typeof r.msg === 'string' && r.msg.includes('query:vector')),
      ).toHaveLength(0);
    } finally {
      quietCap.restore();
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

  it('warns on a ready generation missing the required EmbeddingArtifact table instead of treating it as keyword-only', async () => {
    publishedGeneration();
    const backend = new LocalBackend();
    const repo = {
      id: 'repo-ready-broken',
      name: 'demo',
      repoPath: '/tmp/demo',
      storagePath: '/tmp/demo/.gitnexus',
      lbugPath: '/tmp/demo/.gitnexus/lbug',
      indexedAt: '2026-12-25T00:00:00.000Z',
      lastCommit: 'abc123',
      stats: { nodes: 1, edges: 0 },
    };
    const internal = backend as unknown as {
      readToolMetadata: (r: unknown) => Promise<unknown>;
      bm25Search: (
        r: unknown,
        q: string,
        limit: number,
        disabledReason?: unknown,
      ) => Promise<{ results: unknown[]; ftsUsed: boolean }>;
      query: (
        r: unknown,
        params: { query: string; limit?: number },
      ) => Promise<{ definitions: Array<{ name: string }>; warning?: string }>;
    };
    vi.spyOn(internal, 'readToolMetadata').mockResolvedValue(null);
    vi.spyOn(internal, 'bm25Search').mockResolvedValue({
      ftsUsed: true,
      results: [
        {
          nodeId: 'Function:src/auth.ts:validateToken',
          name: 'validateToken',
          type: 'Function',
          filePath: 'src/auth.ts',
          score: 1.5,
        },
      ],
    });
    searchVectorGenerationMock.mockRejectedValue(
      new Error('Binder exception: Table EmbeddingArtifact does not exist.'),
    );

    const cap = _captureLogger();
    try {
      const first = await internal.query(repo, { query: 'validateToken' });
      const second = await internal.query(repo, { query: 'validateToken' });

      expect(first.definitions.map((d) => d.name)).toContain('validateToken');
      expect(second.definitions.map((d) => d.name)).toContain('validateToken');
      expect(first.warning).toContain('Semantic search failed; results are keyword-only');
      expect(second.warning).toContain('Semantic search failed; results are keyword-only');
      expect(
        cap
          .records()
          .filter((r) => typeof r.msg === 'string' && r.msg.includes('no embedding vectors')),
      ).toHaveLength(0);
      const vectorFailureLogs = cap
        .records()
        .filter(
          (r) =>
            typeof r.msg === 'string' &&
            r.msg.includes('query:vector') &&
            r.msg.includes('semantic search failed'),
        );
      expect(vectorFailureLogs).toHaveLength(1);
      expect(vectorFailureLogs[0].category).toBe('missing-table');
    } finally {
      cap.restore();
    }
  });

  it('does not claim keyword search is available when vector search fails on a --skip-fts index', async () => {
    publishedGeneration();
    const backend = new LocalBackend();
    const repo = {
      id: 'repo-skip-fts',
      name: 'demo',
      repoPath: '/tmp/demo',
      storagePath: '/tmp/demo/.gitnexus',
      lbugPath: '/tmp/demo/.gitnexus/lbug',
      indexedAt: '2026-12-25T00:00:00.000Z',
      lastCommit: 'abc123',
      stats: { nodes: 1, edges: 0 },
    };
    const internal = backend as unknown as {
      readToolMetadata: (r: unknown) => Promise<unknown>;
      query: (
        r: unknown,
        params: { query: string; limit?: number },
      ) => Promise<{ definitions: Array<{ name: string }>; warning?: string }>;
    };
    vi.spyOn(internal, 'readToolMetadata').mockResolvedValue({
      capabilities: {
        fts: { provider: 'ladybugdb', status: 'unavailable', skipReason: 'disabled-by-flag' },
      },
    });
    searchVectorGenerationMock.mockRejectedValue(
      new Error('Buffer manager exception: Unable to allocate memory!'),
    );

    const cap = _captureLogger();
    try {
      const result = await internal.query(repo, { query: 'validateToken' });
      expect(result.warning).toContain('FTS disabled for this index');
      expect(result.warning).toContain('Semantic search failed; graph search remains available.');
      expect(result.warning).not.toContain('keyword-only');
      expect(result.warning).not.toContain('Graph and keyword search remain available');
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
