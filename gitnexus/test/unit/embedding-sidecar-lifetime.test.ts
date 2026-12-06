import { spawn, type ChildProcess } from 'node:child_process';
import { expect, it, vi } from 'vitest';

// Keep the real exports: the client also reads the sidecar error leads.
vi.mock('../../src/core/embeddings/runtime-support.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/embeddings/runtime-support.js')>()),
  getLocalEmbeddingRuntimeBlocker: () => null,
}));

it('confirms standalone process closure before returning a failed initialization', async () => {
  const client = await import('../../src/core/embeddings/embedding-sidecar-client.js');
  let proc: ChildProcess | undefined;
  let closed = false;
  let exit: Promise<void> | undefined;
  client._resetEmbeddingSidecarForTests();
  client._setForkForTests(() => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      setInterval(() => {}, 1000);
      process.on('message', (msg) => process.send({
        id: msg.id, type: 'error', message: 'Embedding validation probe timed out'
      }));
    `,
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true },
    );
    proc = child;
    exit = new Promise<void>((resolve) =>
      child.once('close', () => {
        closed = true;
        resolve();
      }),
    );
    return child;
  });
  try {
    await expect(client.ensureEmbeddingSidecar({ forceDevice: 'cpu' })).rejects.toThrow(
      'probe timed out',
    );
    expect(closed).toBe(true);
    expect(client.getSidecarDevice()).toBeNull();
  } finally {
    client._resetEmbeddingSidecarForTests();
    client._setForkForTests(null);
    if (!closed) proc?.kill('SIGKILL');
    await exit;
  }
});

it('exits the standalone model process when its owner disconnects', async () => {
  const entry = new URL('../../dist/core/embeddings/embedding-sidecar.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(entry)}); process.send('ready');`],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    },
  );
  let stderr = '';
  child.stderr?.on('data', (data) => {
    stderr += String(data);
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  const ready = new Promise((resolve) => child.once('message', resolve));
  try {
    expect(await Promise.race([ready, exit])).toBe('ready');
    child.disconnect();
    expect(await exit, stderr).toBe(1);
  } finally {
    if (child.connected) child.disconnect();
    await exit;
  }
});
