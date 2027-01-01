import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const initMock = vi.fn();
const callToolMock = vi.fn();
const disconnectMock = vi.fn();
const queryCompactMock = vi.fn();
const selectToolRepositoryMock = vi.fn();
const writeSyncMock = vi.fn();

vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    init = initMock;
    callTool = callToolMock;
    disconnect = disconnectMock;
    queryCompact = queryCompactMock;
    selectToolRepository = selectToolRepositoryMock;
  },
}));

// output() writes a byte buffer from an offset until every byte lands (#3947).
// Record the text each call carries and report it fully written, so the
// assertions below can match on strings.
vi.mock('node:fs', () => ({
  writeSync: (fd: number, bytes: Buffer, offset = 0) => {
    writeSyncMock(fd, bytes.subarray(offset).toString('utf8'));
    return bytes.length - offset;
  },
}));

describe('direct CLI tool commands', () => {
  it.each(['0', '1.5', '10tokens'])('rejects invalid impact budgets: %s', async (maxTokens) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      const { impactCommand } = await import('../../src/cli/tool.js');
      await impactCommand('auth', { maxTokens });
      expect(callToolMock).not.toHaveBeenCalled();
      expect(JSON.parse(writeSyncMock.mock.calls[0][1]).error).toContain('positive integer');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
    }
  });

  it('returns a JSON budget error and fails when impact metadata cannot fit', async () => {
    callToolMock.mockResolvedValue({
      impactedCount: 1,
      byDepth: { 1: [{ id: 'caller' }] },
      affected_processes: [{ name: 'x'.repeat(10_000) }],
    });
    const { impactCommand } = await import('../../src/cli/tool.js');
    await impactCommand('auth', { maxTokens: '100' });
    const text = writeSyncMock.mock.calls[0][1];
    expect(JSON.parse(text).error).toContain('Increase maxTokens');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(400);
    expect(process.exitCode).toBe(1);
  });

  it('budgets compact output even on a terminal', async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    try {
      callToolMock.mockResolvedValue({
        byDepth: {
          1: Array.from({ length: 20 }, (_, i) => ({
            id: `caller${i}`,
            name: `caller${i}`,
            filePath: `src/${i}.ts`,
          })),
        },
      });
      const { impactCommand } = await import('../../src/cli/tool.js');
      await impactCommand('auth', { maxTokens: '150' });
      const text = writeSyncMock.mock.calls[0][1];
      expect(Buffer.byteLength(text.trim())).toBeLessThanOrEqual(600);
      expect(JSON.parse(text).pagination.trimmedForBudget.maxTokens).toBe(150);
      expect(process.exitCode).toBeUndefined();
    } finally {
      if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
      else delete process.stdout.isTTY;
    }
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('GITNEXUS_LANG', 'en');
    vi.resetModules();
    initMock.mockReset();
    callToolMock.mockReset();
    queryCompactMock.mockReset();
    selectToolRepositoryMock.mockReset();
    disconnectMock.mockReset();
    writeSyncMock.mockReset();
    process.exitCode = undefined;
    initMock.mockResolvedValue(true);
    disconnectMock.mockResolvedValue(undefined);
  });

  // These commands set `process.exitCode` on the real process. Clearing it after
  // each test keeps a deliberate failure here from failing the whole run.
  afterEach(() => {
    process.exitCode = undefined;
  });

  it.each([
    ['queryCommand', ['auth']],
    ['contextCommand', ['auth']],
    ['impactCommand', ['auth']],
    ['cypherCommand', ['MATCH (n) RETURN n']],
    ['traceCommand', ['a', 'b']],
    ['detectChangesCommand', []],
    ['checkCommand', []],
  ] as const)('%s resolves --repo . before calling the backend', async (command, args) => {
    vi.doMock('../../src/cli/repo-option.js', () => ({
      resolveRepoOption: async (repo?: string) => (repo === '.' ? '/work/shop' : repo),
    }));
    try {
      callToolMock.mockResolvedValue({ cycles: [], cycleCount: 0 });
      const tool = (await import('../../src/cli/tool.js')) as unknown as Record<
        string,
        (...input: unknown[]) => Promise<void>
      >;
      await tool[command](...args, { repo: '.', cycles: true });
      expect(callToolMock.mock.calls[0][1]).toMatchObject({ repo: '/work/shop' });
      if (command === 'queryCommand') {
        queryCompactMock.mockResolvedValueOnce({ root: '/work/shop', result: {} });
        await tool[command](...args, { repo: '.', compact: true });
        expect(queryCompactMock).toHaveBeenCalledWith(
          expect.objectContaining({ repo: '/work/shop' }),
        );
        selectToolRepositoryMock.mockResolvedValueOnce({ repoPath: '/work/shop' });
        callToolMock.mockResolvedValueOnce({ partial: true });
        await tool[command](...args, { repo: '.', expandFiles: true });
        expect(selectToolRepositoryMock).toHaveBeenCalledWith('/work/shop', undefined, {
          allowCwdDefault: true,
        });
      }
    } finally {
      vi.doUnmock('../../src/cli/repo-option.js');
    }
  });

  it('fails expanded queries with a nonblank error when repository selection throws whitespace', async () => {
    selectToolRepositoryMock.mockRejectedValue(new Error(' '));
    const { queryCommand } = await import('../../src/cli/tool.js');
    await queryCommand('session', { expandFiles: true });
    expect(JSON.parse(writeSyncMock.mock.calls[0][1])).toEqual({ error: 'query failed' });
    expect(process.exitCode).toBe(1);
    expect(disconnectMock).toHaveBeenCalledOnce();
  });

  it('dispatches circular-import checks and fails CI when cycles exist', async () => {
    callToolMock.mockResolvedValue({
      status: 'cycles_found',
      cycleCount: 1,
      cycles: [{ files: ['src/a.ts', 'src/b.ts', 'src/a.ts'] }],
    });
    const { checkCommand } = await import('../../src/cli/tool.js');

    await checkCommand({ cycles: true, repo: 'gitnexus' });

    expect(callToolMock).toHaveBeenCalledWith('check', {
      cycles: true,
      repo: 'gitnexus',
    });
    expect(writeSyncMock).toHaveBeenCalledWith(
      1,
      expect.stringContaining('src/a.ts -> src/b.ts -> src/a.ts'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('still fails CI when the enumeration was capped and there is no cycle count', async () => {
    // Past the cap the backend reports one representative cycle per component
    // and `cycleCount: null` — deliberately not a number, so a partial count
    // cannot be read as a real one. Keying the exit code off the count made
    // `null > 0` false and exited 0 on exactly the repositories with the most
    // cycles; this pins that `status` is what decides.
    callToolMock.mockResolvedValue({
      status: 'cycles_found',
      enumeration: 'component-representatives',
      truncated: true,
      cycleCount: null,
      componentCount: 2,
      cycles: [
        { files: ['src/a.ts', 'src/b.ts', 'src/a.ts'] },
        { files: ['src/y.ts', 'src/z.ts', 'src/y.ts'] },
      ],
    });
    const { checkCommand } = await import('../../src/cli/tool.js');

    await checkCommand({ cycles: true });

    expect(process.exitCode).toBe(1);
    // and the operator is told the list is representative, not exhaustive
    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('representative'));
  });

  it('emits JSON and succeeds for a clean import graph', async () => {
    callToolMock.mockResolvedValue({ status: 'clean', cycleCount: 0, cycles: [] });
    const { checkCommand } = await import('../../src/cli/tool.js');

    await checkCommand({ cycles: true, json: true });

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('"status":"clean"'));
    expect(process.exitCode).toBeUndefined();
  });

  it('fails closed for backend error payloads in JSON mode', async () => {
    callToolMock.mockResolvedValue({ error: 'Import graph exceeds the safety limit.' });
    const { checkCommand } = await import('../../src/cli/tool.js');

    await checkCommand({ cycles: true, json: true });

    expect(writeSyncMock).toHaveBeenCalledWith(
      1,
      expect.stringContaining('Import graph exceeds the safety limit.'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('prints the safety-limit error in PROSE mode instead of throwing on the missing cycle list', async () => {
    // The `enumeration: 'none'` response — a run that died inside the component
    // decomposition — carries `{ error, truncated }` and deliberately no
    // `status` and no `cycles`. The prose branch reads `result.cycles.map(...)`,
    // so without the error guard ahead of it this shape surfaces as a TypeError
    // instead of the limit it is trying to report. JSON mode was covered; this
    // is the path that renders.
    callToolMock.mockResolvedValue({
      error: 'Import cycle enumeration exceeded its 10000000 step safety limit.',
      truncated: true,
    });
    const { checkCommand } = await import('../../src/cli/tool.js');

    await checkCommand({ cycles: true });

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('step safety limit'));
    expect(writeSyncMock).not.toHaveBeenCalledWith(1, expect.stringContaining('TypeError'));
    expect(process.exitCode).toBe(1);
  });

  it('fails closed when the backend throws', async () => {
    callToolMock.mockRejectedValue(new Error('unknown branch'));
    const { checkCommand } = await import('../../src/cli/tool.js');

    await checkCommand({ cycles: true });

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('unknown branch'));
    expect(process.exitCode).toBe(1);
  });

  // callTool throws, rather than returning an error payload, when it cannot
  // select an index: an unknown --repo, or a --branch that was never indexed.
  it.each([
    [
      'query',
      (m: typeof import('../../src/cli/tool.js')) => m.queryCommand('auth', { repo: 'nope' }),
    ],
    [
      'context',
      (m: typeof import('../../src/cli/tool.js')) => m.contextCommand('auth', { repo: 'nope' }),
    ],
    [
      'cypher',
      (m: typeof import('../../src/cli/tool.js')) =>
        m.cypherCommand('MATCH (n) RETURN n', { repo: 'nope' }),
    ],
    [
      'detect-changes',
      (m: typeof import('../../src/cli/tool.js')) => m.detectChangesCommand({ repo: 'nope' }),
    ],
  ])('%s prints a repository it cannot select as an error and fails', async (_name, run) => {
    callToolMock.mockRejectedValue(new Error('Repository "nope" not found. Available: gitnexus'));

    await run(await import('../../src/cli/tool.js'));

    expect(writeSyncMock).toHaveBeenCalledWith(
      1,
      expect.stringContaining('not found. Available: gitnexus'),
    );
    expect(process.exitCode).toBe(1);
  });

  it.each(['', ' \n'])(
    'still fails when the thrown error has a blank message: %j',
    async (message) => {
      callToolMock.mockRejectedValue(new Error(message));
      const { cypherCommand } = await import('../../src/cli/tool.js');

      await cypherCommand('MATCH (n) RETURN n');

      expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('cypher failed'));
      expect(process.exitCode).toBe(1);
    },
  );

  it('fails closed when cypher returns a backend error payload', async () => {
    callToolMock.mockResolvedValue({ error: 'Binder exception: missing relationship property' });
    const { cypherCommand } = await import('../../src/cli/tool.js');

    await cypherCommand('MATCH ()-[r:CodeRelation]->() RETURN r.missing');

    expect(writeSyncMock).toHaveBeenCalledWith(
      1,
      expect.stringContaining('Binder exception: missing relationship property'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('keeps a successful cypher result at exit zero', async () => {
    callToolMock.mockResolvedValue({ markdown: '| count |\n| --- |\n| 1 |', row_count: 1 });
    const { cypherCommand } = await import('../../src/cli/tool.js');

    await cypherCommand('MATCH (n) RETURN count(n) AS count');

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('"row_count":1'));
    expect(process.exitCode).toBeUndefined();
  });

  it.each(['0', '21', '1.5', '1e1', '3x', '-1'])(
    'rejects compact query limit %s',
    async (limit) => {
      const { queryCommand } = await import('../../src/cli/tool.js');
      await queryCommand('buffer', { compact: true, limit });
      expect(initMock).not.toHaveBeenCalled();
      expect(JSON.parse(writeSyncMock.mock.calls[0][1]).error).toContain('--limit');
      expect(process.exitCode).toBe(1);
    },
  );

  it('rejects --content with --compact before opening an index', async () => {
    const { queryCommand } = await import('../../src/cli/tool.js');
    await queryCommand('buffer', { compact: true, content: true });
    expect(initMock).not.toHaveBeenCalled();
    expect(JSON.parse(writeSyncMock.mock.calls[0][1]).error).toContain('--content');
    expect(process.exitCode).toBe(1);
  });

  it('expands only compact queries and keeps partial failures visible at any display limit', async () => {
    const { queryCommand } = await import('../../src/cli/tool.js');
    const repo = process.cwd();
    const payload = {
      process_symbols: [{ name: 'flush', filePath: 'worker.ts', startLine: 7 }],
      definitions: [{ name: 'next', filePath: 'other.ts' }],
      partial: true,
      warning: 'FTS degraded',
    };
    callToolMock.mockResolvedValue(payload);
    queryCompactMock.mockResolvedValue({
      root: repo,
      result: {
        ...payload,
        compactCandidates: { filePaths: ['buffer.json'], symbols: [], exactSymbols: [] },
      },
    });
    await queryCommand('buffer', { repo, branch: 'dev' });
    expect(JSON.parse(writeSyncMock.mock.calls[0][1])).toEqual(payload);
    expect(queryCompactMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await queryCommand('buffer', { repo: 'example', branch: 'dev', compact: true, limit: '1' });
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await queryCommand('buffer', { repo: 'example', branch: 'dev', compact: true, limit: '20' });
    expect(queryCompactMock).toHaveBeenCalledWith({
      search_query: 'buffer',
      repo: 'example',
      branch: 'dev',
    });
    expect(queryCompactMock.mock.calls[1]).toEqual(queryCompactMock.mock.calls[0]);
    expect(callToolMock).toHaveBeenCalledTimes(1);
    expect(writeSyncMock.mock.calls[1][1]).toBe('Partial results\nFTS degraded\nbuffer.json\n');
    expect(writeSyncMock.mock.calls[2][1]).toContain('worker.ts:7 flush');
    expect(process.exitCode).toBe(1);
    expect(disconnectMock).toHaveBeenCalledTimes(3);
  });

  it('preserves selection failures without dispatching a compact query', async () => {
    const { queryCommand } = await import('../../src/cli/tool.js');
    queryCompactMock.mockRejectedValueOnce(new Error('missing branch'));
    await queryCommand('buffer', { compact: true, branch: 'missing' });
    expect(JSON.parse(writeSyncMock.mock.calls[0][1])).toEqual({ error: 'missing branch' });
    expect(callToolMock).not.toHaveBeenCalled();
    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it('keeps structured errors and group results intact in compact mode', async () => {
    const { queryCommand } = await import('../../src/cli/tool.js');
    const group = { repos: ['one', 'two'], definitions: [] };
    callToolMock.mockResolvedValueOnce(group);
    await queryCommand('buffer', { repo: '@team', compact: true });
    expect(JSON.parse(writeSyncMock.mock.calls[0][1])).toEqual(group);
    queryCompactMock.mockResolvedValueOnce({
      root: process.cwd(),
      result: { error: 'failed', recoverySuggestion: 'retry' },
    });
    await queryCommand('buffer', { compact: true });
    expect(JSON.parse(writeSyncMock.mock.calls[1][1])).toEqual({
      error: 'failed',
      recoverySuggestion: 'retry',
    });
    expect(process.exitCode).toBe(1);
  });

  it('fails closed when query returns a backend error payload', async () => {
    callToolMock.mockResolvedValue({ error: 'Repository "missing" not found.' });
    const { queryCommand } = await import('../../src/cli/tool.js');

    await queryCommand('auth flow');

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('not found'));
    expect(process.exitCode).toBe(1);
    expect(disconnectMock).toHaveBeenCalledOnce();
  });

  it('disconnects after a successful query so the embedding sidecar cannot hold the CLI open', async () => {
    callToolMock.mockResolvedValue({ definitions: [], processes: [] });
    const { queryCommand } = await import('../../src/cli/tool.js');

    await queryCommand('auth flow');

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('"definitions":[]'));
    expect(disconnectMock).toHaveBeenCalledOnce();
  });

  it('disconnects when a query throws', async () => {
    callToolMock.mockRejectedValue(new Error('embedding failed'));
    const { queryCommand } = await import('../../src/cli/tool.js');

    await queryCommand('auth flow');

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('embedding failed'));
    expect(process.exitCode).toBe(1);
    expect(disconnectMock).toHaveBeenCalledOnce();
  });

  // `partial` is cross-tool vocabulary, not detect_changes' private flag, and the
  // degraded shape is the dangerous one: it looks like a result. `impact` matters
  // most — AGENTS.md makes it the gate before every edit, so a truncated traversal
  // that exits 0 lets `gitnexus impact … && <edit>` proceed on a short caller set.
  it('fails closed when query degrades to a partial result', async () => {
    callToolMock.mockResolvedValue({ results: [], partial: true });
    const { queryCommand } = await import('../../src/cli/tool.js');

    await queryCommand('auth flow');

    expect(process.exitCode).toBe(1);
  });

  it('fails closed when impact truncates its traversal', async () => {
    callToolMock.mockResolvedValue({ byDepth: {}, risk: 'LOW', partial: true });
    const { impactCommand } = await import('../../src/cli/tool.js');

    await impactCommand('someSymbol', { direction: 'upstream' });

    expect(process.exitCode).toBe(1);
  });

  it('previews each context group independently and preserves process positions', async () => {
    const { contextCommand } = await import('../../src/cli/tool.js');
    const symbol = { name: 'flush', filePath: 'frame.ts', startLine: 2, uid: 'method' };
    const refs = ['a', 'b', 'c', 'd'].map((name) => ({ name, filePath: 'calls.ts', uid: name }));
    const payload = {
      status: 'found',
      symbol,
      incoming: { calls: refs, uses: [refs[0]] },
      outgoing: { accesses: refs },
      typed_properties: refs.map((ref) => ({ ...ref, declaredType: 'Frame' })),
      processes: refs.map(({ name }) => ({
        id: name,
        name: 'same label',
        step_index: 2,
        step_count: 5,
      })),
      is_entry_point: true,
      staleness: { status: 'behind', hint: 'refresh' },
    };
    callToolMock.mockResolvedValue(payload);
    await contextCommand('Frame.flush', {
      compact: true,
      repo: 'example',
      branch: 'dev',
      file: 'frame.ts',
    });
    expect(callToolMock).toHaveBeenCalledWith(
      'context',
      expect.objectContaining({
        allow_qualified_method: true,
        repo: 'example',
        branch: 'dev',
        file_path: 'frame.ts',
      }),
    );
    const preview = JSON.parse(writeSyncMock.mock.calls[0][1]);
    expect(preview.symbol).toEqual(symbol);
    expect(preview.incoming.calls.items).toEqual(refs.slice(0, 3));
    expect(preview.outgoing.accesses.items[0].uid).toBe('a');
    expect(preview.typed_properties.items[0].uid).toBe('a');
    expect(preview.incoming.calls.omitted).toBe(1);
    expect(preview.incoming.uses.omitted).toBe(0);
    expect(preview.outgoing.accesses.omitted).toBe(1);
    expect(preview.typed_properties.items[0].declaredType).toBe('Frame');
    expect(preview.processes.items).toEqual(payload.processes.slice(0, 3));
    expect(preview.is_entry_point).toBe(true);
    expect(preview.staleness).toEqual(payload.staleness);
    await contextCommand('Frame.flush', { compact: true, uid: 'method', limit: '1' });
    expect(JSON.parse(writeSyncMock.mock.calls[1][1]).hint).toContain('--compact and --limit');
    expect(callToolMock.mock.calls[1][1]).not.toHaveProperty('allow_qualified_method');
    expect(JSON.parse(writeSyncMock.mock.calls[1][1]).processes.omitted).toBe(3);
    await contextCommand('Frame.flush', { file: 'frame.ts', uid: '  ' });
    expect(callToolMock.mock.calls[2][1]).toMatchObject({
      allow_qualified_method: true,
      uid: undefined,
    });
    expect(JSON.parse(writeSyncMock.mock.calls[2][1])).toEqual(payload);
  });

  it('bounds HTTP routes independently for handlers with no process', async () => {
    const { contextCommand } = await import('../../src/cli/tool.js');
    const routes = [{ url: '/orders', method: 'POST' }, { url: '/orders/:id' }];
    callToolMock.mockResolvedValue({
      status: 'found',
      symbol: { name: 'handle' },
      incoming: {},
      outgoing: {},
      processes: [],
      routes,
    });
    await contextCommand('handle', { compact: true, limit: '1' });
    expect(JSON.parse(writeSyncMock.mock.calls[0][1])).toMatchObject({
      routes: { items: [routes[0]], omitted: 1 },
      processes: { items: [], omitted: 0 },
    });
  });

  it('handles zero relationships and preserves ambiguity and failure payloads', async () => {
    const { contextCommand } = await import('../../src/cli/tool.js');
    const evidence = {
      epistemic: 'lower-bound',
      boundaries: ['Cross-language references may be missing'],
      unresolved: 'An empty incoming list does not prove this property is unused.',
      anchorLanguages: ['java'],
      staleness: { status: 'current', branch: 'feature/demo', lastCommit: 'abc123' },
    };
    const empty = {
      ...evidence,
      status: 'found',
      symbol: { name: 'A' },
      incoming: {},
      outgoing: {},
      processes: [],
    };
    const ambiguous = { status: 'ambiguous', candidates: [{ uid: 'a' }, { uid: 'b' }] };
    const failure = { error: 'failed', recoverySuggestion: 'retry' };
    callToolMock
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(ambiguous)
      .mockResolvedValueOnce(failure);
    for (const name of ['A', 'B', 'C']) await contextCommand(name, { compact: true });
    expect(JSON.parse(writeSyncMock.mock.calls[0][1])).toMatchObject({
      ...evidence,
      processes: { items: [], omitted: 0 },
    });
    expect(JSON.parse(writeSyncMock.mock.calls[1][1])).toEqual(ambiguous);
    expect(JSON.parse(writeSyncMock.mock.calls[2][1])).toEqual(failure);
    expect(process.exitCode).toBe(1);
  });

  it('fails closed when context returns a backend error payload', async () => {
    callToolMock.mockResolvedValue({ error: 'Symbol not found: nope' });
    const { contextCommand } = await import('../../src/cli/tool.js');

    await contextCommand('nope');

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('Symbol not found'));
    expect(process.exitCode).toBe(1);
  });

  it('dispatches detect_changes with CLI-shaped arguments', async () => {
    callToolMock.mockResolvedValue({
      summary: {
        changed_files: 1,
        changed_count: 2,
        affected_count: 1,
        risk_level: 'low',
      },
      process_coverage: { status: 'complete' },
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({
      scope: 'compare',
      baseRef: 'main',
      repo: 'gitnexus',
    });

    expect(callToolMock).toHaveBeenCalledWith('detect_changes', {
      scope: 'compare',
      base_ref: 'main',
      repo: 'gitnexus',
    });
    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('Risk level: low'));
  });

  it.each([
    [{ scope: 'stage' }, 'Invalid scope'],
    [{ scope: '' }, 'Invalid scope'],
    [{ scope: 'staged', baseRef: 'main' }, 'only valid for "compare" scope'],
    [{ baseRef: 'main' }, 'only valid for "compare" scope'],
    [{ scope: 'compare' }, 'required for "compare" scope'],
  ])('rejects invalid detect-changes inputs before dispatch (%j)', async (options, message) => {
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand(options);

    expect(callToolMock).not.toHaveBeenCalled();
    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining(message));
    expect(process.exitCode).toBe(1);
  });

  it('prints "No changes detected." when changed_count is 0', async () => {
    callToolMock.mockResolvedValue({
      summary: { changed_files: 0, changed_count: 0, affected_count: 0, risk_level: 'low' },
      process_coverage: { status: 'complete' },
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('No changes detected.'));
  });

  it('prints error message and fails the gate when result contains an error', async () => {
    callToolMock.mockResolvedValue({ error: 'index is stale' });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('Error: index is stale'));
    // `output()` gets the structured result plus its formatter, so the
    // object-payload check sees the `error` the rendered prose hides.
    // `gitnexus detect-changes && git commit` must not proceed here.
    expect(process.exitCode).toBe(1);
  });

  it('fails the gate for a partial run, which reports zeros it did not earn', async () => {
    // A swallowed graph query leaves the counts at zero. Exit 0 would let
    // `detect-changes && git commit` treat a run that never completed as clean.
    callToolMock.mockResolvedValue({
      partial: true,
      summary: { changed_files: 1, changed_count: 0, affected_count: 0, risk_level: 'low' },
      process_coverage: { status: 'complete' },
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('PARTIAL RESULT'));
    expect(process.exitCode).toBe(1);
  });

  it.each(['incomplete', 'unknown'] as const)(
    'fails the CLI gate for %s process coverage without changing partial/truncated',
    async (status) => {
      callToolMock.mockResolvedValue({
        summary: { changed_files: 0, changed_count: 0, affected_count: 0, risk_level: 'none' },
        process_coverage: { status },
      });
      const { detectChangesCommand } = await import('../../src/cli/tool.js');

      await detectChangesCommand({});

      const output: string = writeSyncMock.mock.calls[0][1];
      const expectedNote =
        status === 'incomplete' ? 'PROCESS COVERAGE INCOMPLETE' : 'PROCESS COVERAGE UNKNOWN';
      expect(output).toContain(expectedNote);
      expect(output).not.toContain('PARTIAL RESULT');
      expect(process.exitCode).toBe(1);
    },
  );

  it('treats a missing process coverage field as unknown', async () => {
    callToolMock.mockResolvedValue({
      summary: { changed_files: 0, changed_count: 0, affected_count: 0, risk_level: 'none' },
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    expect(writeSyncMock).toHaveBeenCalledWith(
      1,
      expect.stringContaining('PROCESS COVERAGE UNKNOWN'),
    );
    expect(process.exitCode).toBe(1);
  });

  it('keeps a truncated listing at exit zero — only the list was capped', async () => {
    // Deliberately NOT a failure: `changed_count`, `affected_count` and
    // `risk_level` are computed over every changed symbol, so the gate's verdict
    // is sound. Failing on `truncated` would fire on every large-but-healthy
    // diff and teach people to bypass the gate.
    callToolMock.mockResolvedValue({
      truncated: true,
      summary: { changed_files: 40, changed_count: 500, affected_count: 3, risk_level: 'high' },
      process_coverage: { status: 'complete' },
      changed_symbols: [{ type: 'function', name: 'fn0', filePath: 'src/file0.ts' }],
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('LISTING CAPPED'));
    expect(writeSyncMock).toHaveBeenCalledWith(1, expect.stringContaining('Risk level: high'));
    expect(process.exitCode).toBeUndefined();
  });

  it('truncates changed_symbols list beyond 15 and shows overflow count', async () => {
    const symbols = Array.from({ length: 17 }, (_, i) => ({
      type: 'function',
      name: `fn${i}`,
      filePath: `src/file${i}.ts`,
    }));
    callToolMock.mockResolvedValue({
      summary: { changed_files: 17, changed_count: 17, affected_count: 0, risk_level: 'low' },
      changed_symbols: symbols,
      process_coverage: { status: 'complete' },
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    const output: string = writeSyncMock.mock.calls[0][1];
    expect(output).toContain('function fn14 → src/file14.ts');
    expect(output).not.toContain('fn15');
    expect(output).toContain('... and 2 more');
  });

  it('truncates affected_processes list beyond 10', async () => {
    const processes = Array.from({ length: 12 }, (_, i) => ({
      name: `proc${i}`,
      step_count: 3,
      changed_steps: [{ symbol: `sym${i}` }],
    }));
    callToolMock.mockResolvedValue({
      summary: { changed_files: 1, changed_count: 1, affected_count: 12, risk_level: 'low' },
      affected_processes: processes,
      process_coverage: { status: 'complete' },
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    const output: string = writeSyncMock.mock.calls[0][1];
    expect(output).toContain('proc9');
    expect(output).not.toContain('proc10');
  });

  // The reason is the validator's English text, as for analyze's integer flags;
  // the usage line after it stays localized, so the locale dictionaries need
  // no depth-specific entries.
  it.each(
    (['trace', 'impact'] as const).flatMap((command) =>
      [
        { language: 'en', usage: `Usage: gitnexus ${command} ` },
        { language: 'zh-CN', usage: `用法：gitnexus ${command} ` },
      ].flatMap(({ language, usage }) => [
        { command, language, usage, depth: '0', reason: '--depth must be a positive integer' },
        { command, language, usage, depth: '9007199254740992', reason: '--depth is too large' },
      ]),
    ),
  )('reports invalid $command depth $depth in $language', async (c) => {
    vi.stubEnv('GITNEXUS_LANG', c.language);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
    try {
      const { impactCommand, traceCommand } = await import('../../src/cli/tool.js');
      const run =
        c.command === 'trace'
          ? traceCommand('A', 'B', { depth: c.depth })
          : impactCommand('A', { depth: c.depth });
      await expect(run).rejects.toThrow('process.exit');
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      const lines = stderr.mock.calls.map(([chunk]) => String(chunk));
      const reasonAt = lines.indexOf(`${c.reason}\n`);
      expect(reasonAt).toBeGreaterThanOrEqual(0);
      expect(lines.findIndex((line) => line.startsWith(c.usage))).toBeGreaterThan(reasonAt);
    } finally {
      exit.mockRestore();
      stderr.mockRestore();
    }
  });

  it.each([
    ['12.5', '--line must be a positive integer'],
    ['12oops', '--line must be a positive integer'],
    ['1e2', '--line must be a positive integer'],
    ['0x10', '--line must be a positive integer'],
    ['0', '--line must be a positive integer'],
    ['-1', '--line must be a positive integer'],
    ['', '--line must be a positive integer'],
    ['9007199254740992', '--line is too large'],
  ])('rejects malformed impact line %j before opening the graph', async (line, reason) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
    try {
      const { impactCommand } = await import('../../src/cli/tool.js');
      await expect(impactCommand('A', { mode: 'pdg', line })).rejects.toThrow('process.exit');
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(stderr).toHaveBeenCalledWith(`${reason}\n`);
      expect(initMock).not.toHaveBeenCalled();
      expect(callToolMock).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
      stderr.mockRestore();
    }
  });

  it.each([
    ['12', 12],
    [' 0012 ', 12],
  ])('forwards valid impact line %j', async (line, expected) => {
    callToolMock.mockResolvedValue({});
    const { impactCommand } = await import('../../src/cli/tool.js');
    await impactCommand('A', { mode: 'pdg', line });
    expect(callToolMock).toHaveBeenCalledExactlyOnceWith(
      'impact',
      expect.objectContaining({ mode: 'pdg', line: expected }),
    );
  });

  it('localizes detect_changes formatter labels for Simplified Chinese', async () => {
    vi.stubEnv('GITNEXUS_LANG', 'zh-CN');
    callToolMock.mockResolvedValue({
      summary: { changed_files: 2, changed_count: 3, affected_count: 1, risk_level: 'MEDIUM' },
      changed_symbols: [{ type: 'Function', name: 'foo', filePath: 'src/a.ts' }],
      affected_processes: [
        { name: 'Auth Flow', step_count: 5, changed_steps: [{ symbol: 'foo' }] },
      ],
      process_coverage: { status: 'complete' },
    });
    const { detectChangesCommand } = await import('../../src/cli/tool.js');

    await detectChangesCommand({});

    const output: string = writeSyncMock.mock.calls[0][1];
    expect(output).toContain('变更：2 个文件，3 个符号');
    expect(output).toContain('受影响流程：1');
    expect(output).toContain('风险等级：MEDIUM');
    expect(output).toContain('已变更符号：');
    expect(output).toContain('受影响执行流程：');
    expect(output).toContain('Auth Flow (5 步) — 已变更：foo');
  });
});
