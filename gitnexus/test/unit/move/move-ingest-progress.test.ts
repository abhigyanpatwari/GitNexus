/**
 * A slow Move package build, seen by the operator: the moveIngest phase drives
 * the real move-flow client against a fake process that takes its time to
 * answer `call_graph` (or never answers), with fake timers in place of minutes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  execFileSync: vi.fn(),
}));

import { spawn } from 'node:child_process';
import { MoveFlowMcpClient } from '../../../src/core/move/mcp-client.js';
import { runMoveIngestPhase } from '../../helpers/move-ingest-harness.js';

const mockSpawn = vi.mocked(spawn);
const REPO_ROOT = path.resolve('/repo');
const PKG_ROOT = path.join(REPO_ROOT, 'pkg');

/**
 * A fake move-flow that answers the handshake and `tools/list` at once, `facts`
 * at once, and `call_graph` only after `buildMs` (never when it is undefined).
 * Resolves once `call_graph` arrives: the phase reads files before it asks, in
 * real time, so fake time only moves after that.
 */
function spawnSlowMoveFlow(buildMs: number | undefined): Promise<void> {
  let buildStarted!: () => void;
  const started = new Promise<void>((resolve) => (buildStarted = resolve));
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
    pid: 99999,
  });
  const reply = (id: number, result: unknown) =>
    proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  proc.stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') reply(msg.id, {});
      else if (msg.method === 'tools/list') {
        const query = { properties: { query: { enum: ['call_graph', 'facts'] } } };
        reply(msg.id, { tools: [{ name: 'move_package_query', inputSchema: query }] });
      } else if (msg.method === 'tools/call') {
        const built = { content: [{ type: 'text', text: '{}' }], isError: false };
        if (msg.params.arguments.query === 'facts') {
          reply(msg.id, built);
        } else {
          if (buildMs !== undefined) setTimeout(() => reply(msg.id, built), buildMs);
          buildStarted();
        }
      }
    }
  });
  mockSpawn.mockReturnValue(proc as unknown as ReturnType<typeof spawn>);
  return started;
}

async function ingestWithProgress(client: MoveFlowMcpClient, messages: string[]) {
  return runMoveIngestPhase(client, REPO_ROOT, ['pkg/Move.toml', 'pkg/sources/t.move'], (p) =>
    messages.push(p.message),
  );
}

describe('moveIngest progress on a slow package build', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockSpawn.mockReset();
    delete process.env.GITNEXUS_MOVE_FLOW_TIMEOUT_MS;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.GITNEXUS_MOVE_FLOW_TIMEOUT_MS;
  });

  it('says the package is still compiling every 30 s until the build answers', async () => {
    const buildStarted = spawnSlowMoveFlow(65_000);
    const client = new MoveFlowMcpClient('move-flow');
    const messages: string[] = [];

    const ingest = ingestWithProgress(client, messages);
    await buildStarted;
    await vi.advanceTimersByTimeAsync(65_000);
    await ingest;

    expect(messages.filter((m) => m.startsWith('still compiling'))).toEqual([
      'still compiling pkg (30s elapsed)',
      'still compiling pkg (60s elapsed)',
    ]);
    await client.shutdown();
  });

  it('ends a build that never answers with the timeout variable and its value', async () => {
    const buildStarted = spawnSlowMoveFlow(undefined);
    const client = new MoveFlowMcpClient('move-flow');
    const messages: string[] = [];

    const failure = expect(ingestWithProgress(client, messages)).rejects.toThrow(
      `move-flow 'move_package_query' timed out after 300000ms on ${PKG_ROOT}. ` +
        'GITNEXUS_MOVE_FLOW_TIMEOUT_MS is 300000 (the default); raise it for large packages, ' +
        'such as a first build that fetches git dependencies.',
    );
    await buildStarted;
    await vi.advanceTimersByTimeAsync(300_000);
    await failure;
    const atRejection = messages.length;
    await vi.advanceTimersByTimeAsync(90_000);

    // The tenth heartbeat and the timeout are both due at 300 s, so only the ones before the deadline are certain.
    const elapsed = (m: string) => Number(/\((\d+)s elapsed\)$/.exec(m)?.[1]);
    expect(messages.filter((m) => m.startsWith('still compiling') && elapsed(m) < 300)).toEqual(
      Array.from({ length: 9 }, (_, i) => `still compiling pkg (${(i + 1) * 30}s elapsed)`),
    );
    expect(messages).toHaveLength(atRejection);
    await client.shutdown();
  });
});
