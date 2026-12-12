import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const initMock = vi.fn();
const groupImpactMock = vi.fn();
const groupQueryMock = vi.fn();
const disposeMock = vi.fn();
const disconnectMock = vi.fn();

vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    init = initMock;
    dispose = disposeMock;
    disconnect = disconnectMock;
    getGroupService() {
      return { groupImpact: groupImpactMock, groupQuery: groupQueryMock };
    }
  },
}));

async function run(args: string[]): Promise<void> {
  const { registerGroupCommands } = await import('../../src/cli/group.js');
  const program = new Command().exitOverride();
  registerGroupCommands(program);
  await program.parseAsync(['node', 'gitnexus', 'group', ...args]);
}

const impactArgs = ['impact', 'team', '--target', 'foo', '--repo', 'app/api'];

describe('group CLI numeric flags', () => {
  const originalExitCode = process.exitCode;

  beforeEach(() => {
    process.exitCode = undefined;
    initMock.mockReset().mockResolvedValue(true);
    groupImpactMock.mockReset().mockResolvedValue({ summary: {}, risk: 'LOW' });
    groupQueryMock.mockReset().mockResolvedValue({ results: [], per_repo: [] });
    disposeMock.mockReset().mockResolvedValue(undefined);
    disconnectMock.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it.each([
    ['--max-depth', '0'],
    ['--max-depth', 'abc'],
    ['--max-depth', '2x'],
    ['--cross-depth', '-1'],
    ['--timeout-ms', '30s'],
    ['--timeout-ms', '1.5'],
    ['--min-confidence', '1.5'],
    ['--min-confidence', 'high'],
  ])('impact rejects %s %s before opening the backend', async (flag, value) => {
    await run([...impactArgs, flag, value]);

    expect(process.exitCode).toBe(1);
    expect(initMock).not.toHaveBeenCalled();
    expect(groupImpactMock).not.toHaveBeenCalled();
  });

  it('impact forwards valid numeric flags', async () => {
    await run([
      ...impactArgs,
      '--max-depth',
      '4',
      '--cross-depth',
      '1',
      '--min-confidence',
      '0.7',
      '--timeout-ms',
      '30000',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(groupImpactMock).toHaveBeenCalledWith(
      expect.objectContaining({ maxDepth: 4, crossDepth: 1, minConfidence: 0.7, timeoutMs: 30000 }),
    );
  });

  it('impact omits numeric flags that were not given', async () => {
    await run(impactArgs);

    const payload = groupImpactMock.mock.calls[0][0];
    expect(payload).not.toHaveProperty('maxDepth');
    expect(payload).not.toHaveProperty('timeoutMs');
  });

  it.each(['0', 'abc', '3x'])('query rejects --limit %s', async (limit) => {
    await run(['query', 'team', 'auth flow', '--limit', limit]);

    expect(process.exitCode).toBe(1);
    expect(groupQueryMock).not.toHaveBeenCalled();
  });

  it('query keeps the default limit of 5', async () => {
    await run(['query', 'team', 'auth flow']);

    expect(groupQueryMock).toHaveBeenCalledWith(expect.objectContaining({ limit: 5 }));
  });
});
