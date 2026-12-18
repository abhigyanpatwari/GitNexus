/**
 * `McpToolCallContext.onIndexRead` reports the index generation a single-repo
 * tool actually read (#3127). `ensureInitialized` binds the selected handle to
 * the native reader and can move its `lastCommit` to the generation that reader
 * opened, or mark the generation unknown, so the report has to come after it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { lbugMocks, loadMetaMock } = vi.hoisted(() => ({
  lbugMocks: {
    initLbug: vi.fn().mockResolvedValue(undefined),
    executeQuery: vi.fn().mockResolvedValue([]),
    executeParameterized: vi.fn().mockResolvedValue([]),
    closeLbug: vi.fn().mockResolvedValue(undefined),
    isLbugReady: vi.fn().mockReturnValue(true),
    getLbugDbIdentity: vi.fn().mockReturnValue(null),
  },
  loadMetaMock: vi.fn(),
}));

vi.mock('../../src/core/lbug/pool-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/lbug/pool-adapter.js')>();
  return { ...actual, ...lbugMocks };
});

vi.mock('../../src/mcp/core/lbug-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mcp/core/lbug-adapter.js')>();
  return { ...actual, ...lbugMocks };
});

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    listRegisteredRepos: vi.fn().mockResolvedValue([]),
    loadMeta: (...args: unknown[]) => loadMetaMock(...args),
  };
});

vi.mock('../../src/core/search/bm25-index.js', () => ({
  searchFTSFromLbug: vi.fn().mockResolvedValue({ results: [], ftsAvailable: true }),
}));

vi.mock('../../src/mcp/core/embedder.js', () => ({
  embedQuery: vi.fn().mockResolvedValue([]),
  getEmbeddingDims: vi.fn().mockReturnValue(384),
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

type Handle = Awaited<ReturnType<LocalBackend['selectToolRepository']>>;

// A path with no database file: `statDbIdentity` finds nothing, so the reader
// is never "deferred" and the metadata alone decides the bound generation.
const LBUG_PATH = '/nonexistent/calltool-index-read/.gitnexus/lbug';

function selected(): Handle {
  return {
    id: 'repo',
    name: 'repo',
    repoPath: '/checkout/repo',
    storagePath: '/nonexistent/calltool-index-read/.gitnexus',
    lbugPath: LBUG_PATH,
    indexedAt: 'selected-at',
    lastCommit: 'selected',
  };
}

describe('callTool onIndexRead', () => {
  let backend: LocalBackend;
  let reads: Array<{ repoPath: string; lastCommit: string }>;
  const onIndexRead = (repo: { repoPath: string; lastCommit: string }) => {
    // Copy, as the CLI does: the handle keeps changing after the callback.
    reads.push({ repoPath: repo.repoPath, lastCommit: repo.lastCommit });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    lbugMocks.getLbugDbIdentity.mockReturnValue(null);
    backend = new LocalBackend();
    vi.spyOn(backend, 'selectToolRepository').mockImplementation(async () => selected());
    reads = [];
  });

  it('reports the generation the reader opened, not the one selected from the registry', async () => {
    // Another process published a newer index after the registry entry was read.
    loadMetaMock.mockResolvedValue({ indexedAt: 'opened-at', lastCommit: 'opened' });

    await backend.callTool('trace', { from: 'a', to: 'b' }, { onIndexRead });

    expect(loadMetaMock).toHaveBeenCalled();
    expect(reads).toEqual([{ repoPath: '/checkout/repo', lastCommit: 'opened' }]);
  });

  it('reports nothing when the opened generation is unknown', async () => {
    // An in-place incremental write leaves the reader's generation unknown.
    loadMetaMock.mockResolvedValue({
      indexedAt: 'opened-at',
      lastCommit: 'opened',
      incrementalInProgress: true,
    });

    await backend.callTool('trace', { from: 'a', to: 'b' }, { onIndexRead });

    expect(reads).toEqual([]);
  });

  it('reports nothing when the tool returned before binding a reader', async () => {
    loadMetaMock.mockResolvedValue({ indexedAt: 'opened-at', lastCommit: 'opened' });

    const result = await backend.callTool('check', { cycles: false }, { onIndexRead });

    expect(result).toMatchObject({ error: expect.any(String) });
    expect(lbugMocks.initLbug).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
  });

  describe('with the reader bound to one database file', () => {
    const BOUND = { ino: 1, mtimeMs: 1, size: 1 };
    const REPLACEMENT = { ino: 2, mtimeMs: 2, size: 2 };
    let local: { ensureInitialized(repo: Handle): Promise<void> };
    let queries: number;

    beforeEach(() => {
      local = backend as unknown as { ensureInitialized(repo: Handle): Promise<void> };
      vi.spyOn(local, 'ensureInitialized').mockImplementation(async (repo) => {
        repo.poolIdentity = BOUND as Handle['poolIdentity'];
        repo.lastCommit = 'opened';
      });
      // The file on disk is the one the reader opened until the tool queries it.
      lbugMocks.getLbugDbIdentity.mockReturnValue(BOUND);
      lbugMocks.executeQuery.mockResolvedValue([]);
      lbugMocks.executeParameterized.mockResolvedValue([]);
      queries = 0;
    });

    /** Swap the database file the first time the tool reads the graph. */
    function replaceReaderOnFirstQuery() {
      const swap = async () => {
        queries += 1;
        lbugMocks.getLbugDbIdentity.mockReturnValue(REPLACEMENT);
        return [];
      };
      lbugMocks.executeQuery.mockImplementation(swap);
      lbugMocks.executeParameterized.mockImplementation(swap);
    }

    it('reports the generation when the reader stayed on its file', async () => {
      await backend.callTool('trace', { from: 'a', to: 'b' }, { onIndexRead });

      expect(reads).toEqual([{ repoPath: '/checkout/repo', lastCommit: 'opened' }]);
    });

    it('reports nothing when the reader was replaced while the tool ran', async () => {
      replaceReaderOnFirstQuery();

      await backend.callTool('trace', { from: 'a', to: 'b' }, { onIndexRead });

      expect(local.ensureInitialized).toHaveBeenCalled();
      // The replacement happened inside the tool, after the reader was bound.
      expect(queries).toBeGreaterThan(0);
      expect(reads).toEqual([]);
    });
  });
});
