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

  function prepareQuery(
    skipFts = false,
    metadata: { stats: { embeddings: number } } | null = null,
  ) {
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
    vi.spyOn(internal, 'readToolMetadata').mockResolvedValue(
      skipFts
        ? {
            capabilities: {
              fts: { provider: 'ladybugdb', status: 'unavailable', skipReason: 'disabled-by-flag' },
            },
          }
        : metadata,
    );
    if (!skipFts)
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

    return () => internal.query(repo, { query: 'validateToken' });
  }

  it.each([
    ['buffer-pool-exhausted', 'Buffer manager exception: Unable to allocate memory!'],
    ['missing-table', 'Binder exception: Table EmbeddingArtifact does not exist.'],
    ['invalid-query-embedding', 'Query embedding does not match the published vector dimensions'],
    ['publication-unverified', 'Published vector identity is unverified'],
    [
      'vector-extension-unavailable',
      'VECTOR extension unavailable and published vectors exceed the exact scan limit',
    ],
  ])(
    'preserves keyword hits and warns on every %s failure, logging only once (#4807)',
    async (category, message) => {
      const query = prepareQuery();
      searchVectorGenerationMock.mockRejectedValue(
        new Error(message, { cause: new Error('SECRET_RESPONSE_BODY_PREFIX') }),
      );
      const cap = _captureLogger();
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await query();
          expect(result.definitions.map((d) => d.name)).toContain('validateToken');
          expect(result.warning).toContain('Semantic search failed; results are keyword-only');
          expect(result).toMatchObject({ partial: true });
        }
        const logs = cap
          .records()
          .filter((r) => typeof r.msg === 'string' && r.msg.includes('query:vector'));
        expect(logs).toHaveLength(1);
        expect(logs[0].category).toBe(category);
        expect(logs[0].msg).toContain('semantic search failed');
        expect(JSON.stringify(logs)).not.toContain('SECRET_RESPONSE_BODY_PREFIX');

        searchVectorGenerationMock.mockResolvedValue([]);
        const recovered = await query();
        expect(recovered.warning).toBeUndefined();
        expect(recovered).not.toHaveProperty('partial');
      } finally {
        cap.restore();
      }
    },
  );

  it('keeps a successful zero-match vector search quiet (#4807)', async () => {
    const query = prepareQuery();
    searchVectorGenerationMock.mockResolvedValue([]);
    const cap = _captureLogger();
    try {
      const result = await query();
      expect(result.definitions.map((d) => d.name)).toContain('validateToken');
      expect(result.warning).toBeUndefined();
      expect(
        cap.records().filter((r) => typeof r.msg === 'string' && r.msg.includes('query:vector')),
      ).toHaveLength(0);
    } finally {
      cap.restore();
    }
  });

  it.each([true, false])(
    'reports a metadata timeout on every query and keeps surviving hits (other semantic hit: %s)',
    async (otherHit) => {
      const query = prepareQuery();
      const failed = { nodeId: 'Function:src/auth.ts:timeout', distance: 0.1 };
      const healthy = { nodeId: 'Function:src/token.ts:decode', distance: 0.2 };
      searchVectorGenerationMock.mockResolvedValue(otherHit ? [failed, healthy] : [failed]);
      executeParameterizedMock.mockImplementation(async (_db, _sql, params) => {
        if (params?.nodeId === failed.nodeId) throw new Error('timeout at private-path');
        if (params?.nodeId === healthy.nodeId)
          return [{ name: 'decode', filePath: 'src/token.ts' }];
        return [];
      });

      const cap = _captureLogger();
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await query();
          const names = result.definitions.map((d) => d.name);
          expect(names).toContain('validateToken');
          if (otherHit) expect(names).toContain('decode');
          expect(result).toMatchObject({ partial: true });
          expect(result.warning).toMatch(/semantic search.*metadata/i);
          expect(result.warning).not.toMatch(/keyword-only|private-path/);
        }
        const logs = cap.records().filter((r) => r.category === 'timeout');
        expect(logs).toHaveLength(1);
        expect(cap.text()).not.toContain('private-path');
        executeParameterizedMock.mockResolvedValue([]);
        expect((await query()).warning).toBeUndefined();
      } finally {
        cap.restore();
      }
    },
  );

  it.each(['missing', 'empty'])('warns when recorded legacy vectors are %s', async (state) => {
    const query = prepareQuery(false, { stats: { embeddings: 12 } });
    selectMock.mockReturnValue({ kind: 'legacy' });
    if (state === 'missing') {
      executeQueryMock.mockRejectedValue(
        new Error('Binder exception: Table CodeEmbedding does not exist.'),
      );
    } else {
      executeQueryMock.mockResolvedValue([{ cnt: 0 }]);
    }
    const log = _captureLogger();
    try {
      const result = await query();
      expect(result).toMatchObject({ partial: true });
      expect(result.warning).toContain('Semantic search failed; results are keyword-only');
      expect(result.definitions.map((d) => d.name)).toContain('validateToken');
      expect(log.records()).toContainEqual(
        expect.objectContaining({ category: 'publication-unverified' }),
      );
      expect(embedQueryMock).not.toHaveBeenCalled();
    } finally {
      log.restore();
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

  it('does not claim keyword search is available when vector search fails on a --skip-fts index', async () => {
    const query = prepareQuery(true);
    searchVectorGenerationMock.mockRejectedValue(
      new Error('Buffer manager exception: Unable to allocate memory!'),
    );

    const cap = _captureLogger();
    try {
      const result = await query();
      expect(result.warning).toContain('FTS disabled for this index');
      expect(result).toMatchObject({ partial: true });
      expect(result.warning).toContain('Semantic search failed; graph search remains available.');
      expect(result.warning).not.toContain('keyword-only');
      expect(result.warning).not.toContain('Graph and keyword search remain available');
    } finally {
      cap.restore();
    }
  });

  it.each(['File does not exist', 'Executable does not exist', 'Symbol not found'])(
    'reports a failed legacy probe for a non-schema error: %s',
    async (message) => {
      executeQueryMock.mockRejectedValue(new Error(message));
      const degraded = { semanticFailed: false };
      const cap = _captureLogger();
      try {
        expect(await callSemanticSearch(new LocalBackend(), degraded)).toEqual([]);
        expect(degraded.semanticFailed).toBe(true);
        expect(cap.records()).toContainEqual(
          expect.objectContaining({ category: 'unexpected-error' }),
        );
      } finally {
        cap.restore();
      }
    },
  );

  it.each([
    'No such rel STEP_IN_PROCESS',
    'No such relation STEP_IN_PROCESS',
    'Relation STEP_IN_PROCESS does not exist',
    'Relationship MEMBER_OF not found',
  ])('keeps missing optional enrichment relations quiet: %s', async (message) => {
    const query = prepareQuery();
    searchVectorGenerationMock.mockResolvedValue([]);
    executeParameterizedMock.mockRejectedValue(new Error(message));
    const result = await query();
    expect(executeParameterizedMock).toHaveBeenCalled();
    expect(result.warning).toBeUndefined();
    expect(result).not.toHaveProperty('partial');
  });

  it.each([
    'Table RequiredData does not exist during MATCH (e:CodeEmbedding)',
    'Table CodeEmbeddingBackup does not exist',
    'Property foo on Table CodeEmbedding does not exist',
  ])('reports a failed legacy probe for unrelated schema errors: %s', async (message) => {
    executeQueryMock.mockRejectedValue(new Error(message));
    const degraded = { semanticFailed: false };
    expect(await callSemanticSearch(new LocalBackend(), degraded)).toEqual([]);
    expect(degraded.semanticFailed).toBe(true);
  });

  it.each([
    'Binder exception: Table CodeEmbedding does not exist.',
    'Table CodeEmbedding does not exist',
  ])(
    'logs once for missing optional schema without reporting a failed search (#3372): %s',
    async (message) => {
      executeQueryMock.mockRejectedValue(new Error(message));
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
    },
  );
});
