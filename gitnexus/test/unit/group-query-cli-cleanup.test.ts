import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const initMock = vi.fn();
const groupQueryMock = vi.fn();
const disconnectMock = vi.fn();
const disposeMock = vi.fn();

vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    init = initMock;
    disconnect = disconnectMock;
    dispose = disposeMock;
    getGroupService() {
      return { groupQuery: groupQueryMock };
    }
  },
}));

describe('group query CLI cleanup', () => {
  beforeEach(() => {
    initMock.mockReset().mockResolvedValue(true);
    groupQueryMock.mockReset().mockResolvedValue({ results: [], per_repo: [] });
    disconnectMock.mockReset().mockResolvedValue(undefined);
    disposeMock.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('disconnects the backend after a successful query', async () => {
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command().exitOverride();
    registerGroupCommands(program);

    await program.parseAsync(['node', 'gitnexus', 'group', 'query', 'team', 'auth flow']);

    expect(disconnectMock).toHaveBeenCalledOnce();
    expect(disposeMock).not.toHaveBeenCalled();
  });

  it('shows member warnings in text output even when no flows matched', async () => {
    const warning = 'Semantic search failed; results are keyword-only.';
    groupQueryMock.mockResolvedValue({
      partial: true,
      results: [],
      per_repo: [
        { repo: 'app/backend', count: 0, warning },
        { repo: 'app/frontend', count: 0 },
      ],
    });
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command().exitOverride();
    registerGroupCommands(program);

    await program.parseAsync(['node', 'gitnexus', 'group', 'query', 'team', 'auth flow']);

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`[app/backend] ${warning}`));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('[app/frontend]'));
    expect(disconnectMock).toHaveBeenCalledOnce();
  });

  it('emits group warnings in a single JSON document with --json', async () => {
    const result = {
      partial: true,
      results: [],
      per_repo: [{ repo: 'app/backend', count: 0, warning: 'Repository search failed.' }],
    };
    groupQueryMock.mockResolvedValue(result);
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command().exitOverride();
    registerGroupCommands(program);
    vi.mocked(console.log).mockClear();

    await program.parseAsync(['node', 'gitnexus', 'group', 'query', 'team', 'auth flow', '--json']);

    expect(console.log).toHaveBeenCalledOnce();
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toEqual(result);
  });

  it('prints ranked flows alongside warnings from other members', async () => {
    groupQueryMock.mockResolvedValue({
      results: [
        {
          _repo: 'app/frontend',
          summary: {},
          heuristicLabel: ' ',
          name: 'login',
          _rrf_score: 1 / 61,
        },
        { _repo: 'app/frontend', name: {}, _rrf_score: 1 / 62 },
      ],
      per_repo: [
        { repo: 'app/backend', count: 0, warning: 'Repository search failed.' },
        { repo: 'app/frontend', count: 2 },
      ],
    });
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command().exitOverride();
    registerGroupCommands(program);

    await program.parseAsync(['node', 'gitnexus', 'group', 'query', 'team', 'auth flow']);

    expect(console.log).toHaveBeenCalledWith('  Warning [app/backend] Repository search failed.');
    expect(console.log).toHaveBeenCalledWith('  [app/frontend] login (rrf: 0.0164)');
    expect(console.log).toHaveBeenCalledWith('  [app/frontend] unnamed (rrf: 0.0161)');
  });

  it('handles a group query service error and disconnects the backend', async () => {
    const originalExitCode = process.exitCode;
    groupQueryMock.mockResolvedValue({ error: 'Group "team" not found.' });

    try {
      const { registerGroupCommands } = await import('../../src/cli/group.js');
      const program = new Command().exitOverride();
      registerGroupCommands(program);

      await program.parseAsync(['node', 'gitnexus', 'group', 'query', 'team', 'auth flow']);

      expect(process.exitCode).toBe(1);
      expect(disconnectMock).toHaveBeenCalledOnce();
      expect(disposeMock).not.toHaveBeenCalled();
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  it('disconnects the backend when a group query fails', async () => {
    groupQueryMock.mockRejectedValue(new Error('query failed'));
    const { registerGroupCommands } = await import('../../src/cli/group.js');
    const program = new Command().exitOverride();
    registerGroupCommands(program);

    await expect(
      program.parseAsync(['node', 'gitnexus', 'group', 'query', 'team', 'auth flow']),
    ).rejects.toThrow('query failed');

    expect(disconnectMock).toHaveBeenCalledOnce();
    expect(disposeMock).not.toHaveBeenCalled();
  });
});
