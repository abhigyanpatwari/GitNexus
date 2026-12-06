import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { ForkImpl } from '../../src/core/embeddings/embedding-sidecar-client.js';
import type { ChildProcess } from 'node:child_process';
import type {
  SidecarRequest,
  SidecarResponse,
} from '../../src/core/embeddings/embedding-sidecar-protocol.js';
import { resolveEmbeddingConfig } from '../../src/core/embeddings/config.js';
import { _captureLogger } from '../../src/core/logger.js';
import { EMBEDDING_PROBE_TIMEOUT_MS } from '../../src/core/embeddings/embedding-probe-timeout.js';

const embeddingsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/core/embeddings',
);

class FakeChild extends EventEmitter {
  killed = false;
  connected = true;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  send = vi.fn((msg: SidecarRequest) => {
    queueMicrotask(() => {
      const response = this.respond(msg);
      if (response) this.emit('message', response);
    });
    return true;
  });
  kill = vi.fn((signal?: NodeJS.Signals) => {
    this.killed = true;
    this.emit('close', signal === 'SIGKILL' ? null : 0, signal ?? null);
    return true;
  });
  unref = vi.fn();

  respond(msg: SidecarRequest): SidecarResponse | undefined {
    if (msg.type === 'init') {
      return { id: msg.id, type: 'ready', device: 'cpu' };
    }
    if (msg.type === 'embed') {
      return {
        id: msg.id,
        type: 'vectors',
        vectors: msg.texts.map(() => [0.25, 0.5, 0.75]),
      };
    }
    return undefined;
  }
}

describe('embedding sidecar client', () => {
  const originalUrl = process.env.GITNEXUS_EMBEDDING_URL;
  const originalModel = process.env.GITNEXUS_EMBEDDING_MODEL;
  const originalHfTimeout = process.env.HF_DOWNLOAD_TIMEOUT_MS;
  const originalHfAttempts = process.env.HF_MAX_ATTEMPTS;
  const originalSidecarTimeout = process.env.GITNEXUS_EMBEDDING_SIDECAR_TIMEOUT_MS;
  const hostPlatform = process.platform;
  const hostArch = process.arch;

  let forkMock: Mock<ForkImpl>;
  let children: FakeChild[];

  beforeEach(async () => {
    delete process.env.GITNEXUS_EMBEDDING_URL;
    // Local-success cases must not inherit a darwin/x64 host blocker.
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
    children = [];
    forkMock = vi.fn<ForkImpl>((_script, _args, _opts) => {
      const child = new FakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    });
    const client = await import('../../src/core/embeddings/embedding-sidecar-client.js');
    client._resetEmbeddingSidecarForTests();
    client._setForkForTests(forkMock);
  });

  afterEach(async () => {
    const client = await import('../../src/core/embeddings/embedding-sidecar-client.js');
    client._resetEmbeddingSidecarForTests();
    client._setForkForTests(null);
    if (originalUrl === undefined) delete process.env.GITNEXUS_EMBEDDING_URL;
    else process.env.GITNEXUS_EMBEDDING_URL = originalUrl;
    if (originalModel === undefined) delete process.env.GITNEXUS_EMBEDDING_MODEL;
    else process.env.GITNEXUS_EMBEDDING_MODEL = originalModel;
    if (originalHfTimeout === undefined) delete process.env.HF_DOWNLOAD_TIMEOUT_MS;
    else process.env.HF_DOWNLOAD_TIMEOUT_MS = originalHfTimeout;
    if (originalHfAttempts === undefined) delete process.env.HF_MAX_ATTEMPTS;
    else process.env.HF_MAX_ATTEMPTS = originalHfAttempts;
    if (originalSidecarTimeout === undefined)
      delete process.env.GITNEXUS_EMBEDDING_SIDECAR_TIMEOUT_MS;
    else process.env.GITNEXUS_EMBEDDING_SIDECAR_TIMEOUT_MS = originalSidecarTimeout;
    Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
    Object.defineProperty(process, 'arch', { value: hostArch, configurable: true });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('strips GITNEXUS_EMBEDDING_URL and does not inherit stdout', async () => {
    process.env.GITNEXUS_EMBEDDING_URL = 'http://custom.example/v1';
    const { ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await ensureEmbeddingSidecar();

    expect(forkMock).toHaveBeenCalledTimes(1);
    const opts = forkMock.mock.calls[0][2] as {
      env: NodeJS.ProcessEnv;
      stdio: unknown;
    };
    expect(opts.env.GITNEXUS_EMBEDDING_URL).toBeUndefined();
    expect(opts.stdio).toEqual(['ignore', 'ignore', 'pipe', 'ipc']);
  });

  it('reports no sidecar device until init is ready', async () => {
    const { getSidecarDevice, ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    expect(getSidecarDevice()).toBeNull();
    await ensureEmbeddingSidecar();
    expect(getSidecarDevice()).toBe('cpu');
  });

  it('rejects a forceDevice that conflicts with the initialized sidecar', async () => {
    const { ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await expect(ensureEmbeddingSidecar()).resolves.toEqual({ device: 'cpu' });
    await expect(ensureEmbeddingSidecar({ forceDevice: 'cuda' })).rejects.toThrow(
      /already initialized on cpu; cannot switch to cuda/,
    );
    await expect(ensureEmbeddingSidecar({ forceDevice: 'cpu' })).resolves.toEqual({
      device: 'cpu',
    });
  });

  it('forks once for two batches', async () => {
    const { sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const first = await sidecarEmbedBatch(['a']);
    const second = await sidecarEmbedBatch(['b']);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it.each(
    (['dml', 'cuda'] as const).flatMap((requested) =>
      (['forceDevice', 'embeddingConfig'] as const).map((via) => ({ requested, via })),
    ),
  )(
    'accepts CPU fallback for the original $requested request via $via without permitting a device switch',
    async ({ requested, via }) => {
      const { ensureEmbeddingSidecar } =
        await import('../../src/core/embeddings/embedding-sidecar-client.js');
      await expect(
        ensureEmbeddingSidecar(
          via === 'forceDevice'
            ? { forceDevice: requested }
            : { embeddingConfig: { device: requested } },
        ),
      ).resolves.toEqual({ device: 'cpu' });
      await expect(ensureEmbeddingSidecar({ forceDevice: requested })).resolves.toEqual({
        device: 'cpu',
      });
      const other = requested === 'dml' ? 'cuda' : 'dml';
      await expect(ensureEmbeddingSidecar({ forceDevice: other })).rejects.toThrow('cannot switch');
      expect(forkMock).toHaveBeenCalledOnce();
    },
  );

  it('surfaces a sidecar validation warning without completing its pending init request', async () => {
    const cap = _captureLogger();
    try {
      forkMock.mockImplementation(() => {
        const child = new FakeChild();
        children.push(child);
        child.respond = (msg) => {
          if (msg.type === 'init') {
            child.emit('message', {
              id: msg.id,
              type: 'warning',
              message: 'DirectML validation failed; falling back to CPU.',
            });
            return { id: msg.id, type: 'ready', device: 'cpu' };
          }
          return FakeChild.prototype.respond.call(child, msg);
        };
        return child as unknown as ChildProcess;
      });
      const { ensureEmbeddingSidecar, sidecarEmbedBatch } =
        await import('../../src/core/embeddings/embedding-sidecar-client.js');
      await expect(ensureEmbeddingSidecar({ forceDevice: 'dml' })).resolves.toEqual({
        device: 'cpu',
      });
      await expect(sidecarEmbedBatch(['real code'])).resolves.toHaveLength(1);
      expect(cap.records()).toContainEqual(
        expect.objectContaining({
          level: 40,
          sidecar: true,
          msg: 'DirectML validation failed; falling back to CPU.',
        }),
      );
    } finally {
      cap.restore();
    }
  });

  it('does not accept an unexpected CPU device for a WASM-only request', async () => {
    const { ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await expect(ensureEmbeddingSidecar({ forceDevice: 'wasm' })).rejects.toThrow('cannot switch');
  });

  it('reserves lazily, pins the admitted config, and reuses a compatible warm model', async () => {
    const { reserveEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const config = resolveEmbeddingConfig({ threads: 1 });
    const originalThreads = process.env.GITNEXUS_EMBEDDING_THREADS;
    const originalNodeOptions = process.env.NODE_OPTIONS;
    const first = await reserveEmbeddingSidecar(config, 512);
    expect(forkMock).not.toHaveBeenCalled();
    await expect(reserveEmbeddingSidecar(config, 512)).rejects.toThrow('busy');
    try {
      process.env.GITNEXUS_EMBEDDING_THREADS = '99';
      process.env.NODE_OPTIONS = '--max-old-space-size=4096';
      await first.initialize();
      const opts = forkMock.mock.calls[0][2];
      expect(opts.execArgv).toEqual(
        expect.arrayContaining(['--max-old-space-size=512', '--max-semi-space-size=16']),
      );
      expect(opts.env?.GITNEXUS_EMBEDDING_THREADS).toBeUndefined();
      expect(process.env.GITNEXUS_EMBEDDING_THREADS).toBe('99');
      expect(children[0].send.mock.calls[0][0]).toMatchObject({
        type: 'init',
        embeddingConfig: config,
      });
      first.release();
      const second = await reserveEmbeddingSidecar(config, 512);
      await second.initialize();
      await expect(second.embedBatch(['warm'])).resolves.toHaveLength(1);
      second.release();
      expect(forkMock).toHaveBeenCalledTimes(1);
      await expect(first.embedBatch(['released'])).rejects.toThrow('reservation was released');
    } finally {
      first.release();
      if (originalThreads === undefined) delete process.env.GITNEXUS_EMBEDDING_THREADS;
      else process.env.GITNEXUS_EMBEDDING_THREADS = originalThreads;
      if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = originalNodeOptions;
    }
  });

  it('pins model and chunk settings across environment changes before lazy initialization', async () => {
    const { reserveEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const config = resolveEmbeddingConfig({ threads: 1 });
    const lease = await reserveEmbeddingSidecar(config, 512);
    const changed = {
      MODEL_ID: 'different/model',
      CHUNK_SIZE: '128',
      CHUNK_OVERLAP: '32',
      CHUNK_STRATEGY: 'fixed',
    };
    try {
      for (const [name, value] of Object.entries(changed))
        vi.stubEnv(`GITNEXUS_EMBEDDING_${name}`, value);
      await lease.initialize();
      for (const name of Object.keys(changed))
        expect(forkMock.mock.calls[0][2].env?.[`GITNEXUS_EMBEDDING_${name}`]).toBeUndefined();
      expect(children[0].send.mock.calls[0][0]).toMatchObject({ embeddingConfig: config });
    } finally {
      lease.release();
      vi.unstubAllEnvs();
    }
  });

  it('waits for an idle old process to exit before assigning a different budget', async () => {
    const { reserveEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const config = resolveEmbeddingConfig({ threads: 1 });
    const first = await reserveEmbeddingSidecar(config, 512);
    await first.initialize();
    first.release();
    children[0].kill.mockImplementation(() => true);
    const next = reserveEmbeddingSidecar(config, 256);
    await vi.waitFor(() => expect(children[0].kill).toHaveBeenCalled());
    expect(forkMock).toHaveBeenCalledTimes(1);
    children[0].emit('close', null, 'SIGKILL');
    const second = await next;
    await second.initialize();
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(forkMock.mock.calls[1][2].execArgv).toContain('--max-old-space-size=256');
    second.release();
  });

  it('keeps an aborted physical request reserved until the child actually responds', async () => {
    const { reserveEmbeddingSidecar, drainEmbeddingSidecarForAnalysis } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const config = resolveEmbeddingConfig({ threads: 1 });
    const lease = await reserveEmbeddingSidecar(config, 512);
    await lease.initialize();
    children[0].send = vi.fn(() => true);
    const abort = new AbortController();
    const pendingBatch = lease.embedBatch(['still running'], { signal: abort.signal });
    await vi.waitFor(() => expect(children[0].send).toHaveBeenCalled());
    const request = children[0].send.mock.calls[0][0];
    abort.abort();
    await expect(pendingBatch).rejects.toThrow();
    lease.release();
    await expect(reserveEmbeddingSidecar(config, 256)).rejects.toThrow('busy');
    await expect(drainEmbeddingSidecarForAnalysis()).rejects.toThrow('busy');
    expect(children[0].kill).not.toHaveBeenCalled();
    children[0].emit('message', { type: 'vectors', id: request.id, vectors: [[0.25, 0.5, 0.75]] });
    await drainEmbeddingSidecarForAnalysis();
    expect(children[0].kill).toHaveBeenCalledTimes(1);
  });

  it('does not certify a timed-out reap or allocate another job over the retained process', async () => {
    vi.useFakeTimers();
    const { reserveEmbeddingSidecar, ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const config = resolveEmbeddingConfig({ threads: 1 });
    const first = await reserveEmbeddingSidecar(config, 512);
    await first.initialize();
    first.release();
    children[0].kill.mockImplementation(() => true);
    const rejected = expect(reserveEmbeddingSidecar(config, 256)).rejects.toThrow(
      'native resource reservation',
    );
    await vi.advanceTimersByTimeAsync(5_001);
    await rejected;
    await expect(ensureEmbeddingSidecar()).rejects.toThrow('native resource reservation');
    await expect(reserveEmbeddingSidecar(config, 256)).rejects.toThrow(
      'native resource reservation',
    );
    expect(forkMock).toHaveBeenCalledTimes(1);
    children[0].emit('close', null, 'SIGKILL');
    const second = await reserveEmbeddingSidecar(config, 256);
    second.release();
  });

  it('rejects config changes while a job owns the runtime and preserves its allocation on respawn', async () => {
    const { reserveEmbeddingSidecar, ensureEmbeddingSidecar, drainEmbeddingSidecarForAnalysis } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const config = resolveEmbeddingConfig({ threads: 1, device: 'cpu' });
    const lease = await reserveEmbeddingSidecar(config, 512);
    await expect(ensureEmbeddingSidecar({ forceDevice: 'cuda' })).rejects.toThrow('conflicts');
    expect(forkMock).not.toHaveBeenCalled();
    await lease.initialize();
    await expect(ensureEmbeddingSidecar({ embeddingConfig: { threads: 2 } })).rejects.toThrow(
      'conflicts',
    );
    await expect(drainEmbeddingSidecarForAnalysis()).rejects.toThrow('busy');
    children[0].emit('close', 1, null);
    await expect(lease.embedBatch(['retry'])).resolves.toHaveLength(1);
    expect(forkMock.mock.calls[1][2].execArgv).toContain('--max-old-space-size=512');
    expect(children[1].send.mock.calls[0][0]).toMatchObject({
      type: 'init',
      embeddingConfig: config,
    });
    lease.release();
    await drainEmbeddingSidecarForAnalysis();
  });

  it('does not fork on darwin/x64', async () => {
    const orig = { platform: process.platform, arch: process.arch };
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
    try {
      const { ensureEmbeddingSidecar } =
        await import('../../src/core/embeddings/embedding-sidecar-client.js');
      await expect(ensureEmbeddingSidecar()).rejects.toThrow(/macOS Intel/);
      expect(forkMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', { value: orig.platform, configurable: true });
      Object.defineProperty(process, 'arch', { value: orig.arch, configurable: true });
    }
  });

  it('does not fork on an empty batch', async () => {
    const { sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await expect(sidecarEmbedBatch([])).resolves.toEqual([]);
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('does not fork in HTTP mode', async () => {
    process.env.GITNEXUS_EMBEDDING_URL = 'http://test:8080/v1';
    process.env.GITNEXUS_EMBEDDING_MODEL = 'test-model';
    const mockVec = Array.from({ length: 384 }, (_, i) => i / 384);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        const n = (JSON.parse(init.body) as { input: string[] }).input.length;
        return {
          ok: true,
          json: async () => ({ data: Array.from({ length: n }, () => ({ embedding: mockVec })) }),
        };
      }),
    );
    const { embedBatch, isEmbedderReady } = await import('../../src/core/embeddings/embedder.js');
    expect(isEmbedderReady()).toBe(true);
    const batch = await embedBatch(['hello']);
    expect(batch).toHaveLength(1);
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('marks local embeddings unavailable on native abort and does not respawn', async () => {
    const { sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await sidecarEmbedBatch(['first']);
    expect(forkMock).toHaveBeenCalledTimes(1);

    children[0].emit('close', null, 'SIGSEGV');

    await expect(sidecarEmbedBatch(['second'])).rejects.toThrow(
      /unavailable after the sidecar aborted/,
    );
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('does not respawn after init-time SIGSEGV', async () => {
    forkMock.mockImplementation(() => {
      const child = new FakeChild();
      children.push(child);
      child.send = vi.fn(() => {
        queueMicrotask(() => child.emit('close', null, 'SIGSEGV'));
        return true;
      });
      return child as unknown as ChildProcess;
    });
    const { ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await expect(ensureEmbeddingSidecar()).rejects.toThrow(/Embedding sidecar died/);
    expect(forkMock).toHaveBeenCalledTimes(1);
    await expect(ensureEmbeddingSidecar()).rejects.toThrow(/unavailable after the sidecar aborted/);
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('SIGKILLs a stalled embed request and rejects with a timeout', async () => {
    process.env.GITNEXUS_EMBEDDING_SIDECAR_TIMEOUT_MS = '50';
    vi.useFakeTimers();
    const { sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await sidecarEmbedBatch(['warmup']);
    children[0].send = vi.fn(() => true);
    const pending = sidecarEmbedBatch(['stalled']);
    const assertion = expect(pending).rejects.toThrow(/timed out after 50ms \(embed\)/);
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('rejects embedBatch when aborted while waiting on an outstanding embed request', async () => {
    const { embedBatch } = await import('../../src/core/embeddings/embedder.js');
    await embedBatch(['warmup']);
    children[0].send = vi.fn(() => true);
    const controller = new AbortController();
    const pending = embedBatch(['stalled'], { signal: controller.signal });
    await vi.waitFor(() => expect(children[0].send).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toThrow();
  });

  it('cleans up a pending waiter when IPC send throws', async () => {
    process.env.GITNEXUS_EMBEDDING_SIDECAR_TIMEOUT_MS = '50';
    const { sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await sidecarEmbedBatch(['warmup']);
    vi.useFakeTimers();
    children[0].send = vi.fn(() => {
      throw new Error('Channel closed');
    });
    await expect(sidecarEmbedBatch(['x'])).rejects.toThrow(/Channel closed/);
    expect(children[0].kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(children[0].kill).not.toHaveBeenCalled();
  });

  it('lets a joining caller abort without cancelling shared sidecar init', async () => {
    let releaseInit: (() => void) | undefined;
    forkMock.mockImplementation(() => {
      const child = new FakeChild();
      children.push(child);
      child.send = vi.fn((msg: SidecarRequest) => {
        if (msg.type === 'init') {
          releaseInit = () => child.emit('message', { id: msg.id, type: 'ready', device: 'cpu' });
          return true;
        }
        queueMicrotask(() => {
          const response = child.respond(msg);
          if (response) child.emit('message', response);
        });
        return true;
      });
      return child as unknown as ChildProcess;
    });
    const { ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const first = ensureEmbeddingSidecar();
    await vi.waitFor(() => expect(releaseInit).toBeDefined());
    const joining = new AbortController();
    const second = ensureEmbeddingSidecar({ signal: joining.signal });
    joining.abort();
    await expect(second).rejects.toThrow();
    releaseInit!();
    await expect(first).resolves.toEqual({ device: 'cpu' });
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('does not cancel shared sidecar init when the first waiter aborts', async () => {
    let releaseInit: (() => void) | undefined;
    forkMock.mockImplementation(() => {
      const child = new FakeChild();
      children.push(child);
      child.send = vi.fn((msg: SidecarRequest) => {
        if (msg.type === 'init') {
          releaseInit = () => child.emit('message', { id: msg.id, type: 'ready', device: 'cpu' });
          return true;
        }
        queueMicrotask(() => {
          const response = child.respond(msg);
          if (response) child.emit('message', response);
        });
        return true;
      });
      return child as unknown as ChildProcess;
    });
    const { ensureEmbeddingSidecar } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    const firstAbort = new AbortController();
    const first = ensureEmbeddingSidecar({ signal: firstAbort.signal });
    await vi.waitFor(() => expect(releaseInit).toBeDefined());
    const second = ensureEmbeddingSidecar();
    firstAbort.abort();
    await expect(first).rejects.toThrow();
    releaseInit!();
    await expect(second).resolves.toEqual({ device: 'cpu' });
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an aborted embed wait without killing the sidecar', async () => {
    const { sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await sidecarEmbedBatch(['warmup']);
    children[0].send = vi.fn(() => true);
    const controller = new AbortController();
    const pending = sidecarEmbedBatch(['stalled'], { signal: controller.signal });
    await vi.waitFor(() => expect(children[0].send).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(children[0].kill).not.toHaveBeenCalled();
  });

  it('respawns a dead sidecar with the last init embeddingConfig and forceDevice', async () => {
    const { ensureEmbeddingSidecar, sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await ensureEmbeddingSidecar({
      embeddingConfig: { dimensions: 768 },
      forceDevice: 'cpu',
    });
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(children[0].send.mock.calls[0][0]).toMatchObject({
      type: 'init',
      embeddingConfig: { dimensions: 768 },
      forceDevice: 'cpu',
    });
    children[0].emit('close', 1, null);
    await sidecarEmbedBatch(['again']);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(children[1].send.mock.calls[0][0]).toMatchObject({
      type: 'init',
      embeddingConfig: { dimensions: 768 },
      forceDevice: 'cpu',
    });
  });

  it('does not use worker_threads or import the embeddings barrel', () => {
    const clientSrc = readFileSync(path.join(embeddingsDir, 'embedding-sidecar-client.ts'), 'utf8');
    const façadeSrc = readFileSync(path.join(embeddingsDir, 'embedder.ts'), 'utf8');
    const importLines = clientSrc
      .split('\n')
      .filter(
        (line) =>
          /^\s*import\b/.test(line) || /^\s*\} from /.test(line) || /import\s*\(/.test(line),
      )
      .join('\n');
    expect(clientSrc).not.toMatch(/worker_threads/);
    expect(clientSrc).not.toMatch(/new Worker\b/);
    expect(importLines).not.toContain('embedding-pipeline');
    expect(importLines).not.toContain('embedding-identity');
    expect(importLines).not.toContain('./index.js');
    expect(façadeSrc).not.toMatch(/from\s+['"]@huggingface\/transformers['"]/);
    expect(façadeSrc).not.toMatch(/import\s*\(\s*['"]@huggingface\/transformers['"]/);
    expect(façadeSrc).not.toMatch(/from\s+['"]onnxruntime-node['"]/);
    expect(façadeSrc).not.toMatch(/import\s*\(\s*['"]onnxruntime-node['"]/);
    expect(façadeSrc).not.toMatch(/from\s+['"].*onnxruntime-common-resolver['"]/);
    expect(façadeSrc).not.toMatch(/import\s*\(\s*['"].*onnxruntime-common-resolver['"]/);
    expect(façadeSrc).not.toMatch(/from\s+['"].*embedding-local-init['"]/);
    expect(façadeSrc).not.toMatch(/import\s*\(\s*['"].*embedding-local-init['"]/);
  });

  it('sizes the init deadline from the HF download budget, not a 15s process lifetime', async () => {
    const { SIDECAR_INIT_IPC_SLACK_MS, sidecarInitTimeoutMs } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    delete process.env.HF_DOWNLOAD_TIMEOUT_MS;
    delete process.env.HF_MAX_ATTEMPTS;
    // 3 attempts × 5 min plus 2s + 4s exponential backoff, plus IPC slack.
    expect(sidecarInitTimeoutMs()).toBe(
      (5 * 60 * 1_000 * 3 + 2_000 + 4_000) * 3 +
        2 * EMBEDDING_PROBE_TIMEOUT_MS +
        SIDECAR_INIT_IPC_SLACK_MS,
    );
    expect(sidecarInitTimeoutMs()).toBeGreaterThan(15_000);

    process.env.HF_DOWNLOAD_TIMEOUT_MS = '120000';
    process.env.HF_MAX_ATTEMPTS = '2';
    expect(sidecarInitTimeoutMs()).toBe(
      (240_000 + 2_000) * 3 + 2 * EMBEDDING_PROBE_TIMEOUT_MS + SIDECAR_INIT_IPC_SLACK_MS,
    );
    expect(sidecarInitTimeoutMs('cpu')).toBe(240_000 + 2_000 + SIDECAR_INIT_IPC_SLACK_MS);
    expect(sidecarInitTimeoutMs('wasm')).toBe(sidecarInitTimeoutMs('cpu'));

    process.env.HF_DOWNLOAD_TIMEOUT_MS = String(60 * 60 * 1_000);
    process.env.HF_MAX_ATTEMPTS = '1';
    expect(sidecarInitTimeoutMs()).toBe(
      30 * 60 * 1_000 * 3 + 2 * EMBEDDING_PROBE_TIMEOUT_MS + SIDECAR_INIT_IPC_SLACK_MS,
    );

    process.env.HF_DOWNLOAD_TIMEOUT_MS = '120000';
    process.env.HF_MAX_ATTEMPTS = '9.5';
    expect(sidecarInitTimeoutMs()).toBe(
      (120_000 * 9 + 2_000 * (2 ** 8 - 1)) * 3 +
        2 * EMBEDDING_PROBE_TIMEOUT_MS +
        SIDECAR_INIT_IPC_SLACK_MS,
    );
  });

  it.each(['dml', 'cuda'] as const)(
    'lets the complete %s fallback sequence finish after one download budget',
    async (forceDevice) => {
      vi.useFakeTimers();
      process.env.HF_DOWNLOAD_TIMEOUT_MS = '100';
      process.env.HF_MAX_ATTEMPTS = '1';
      const client = await import('../../src/core/embeddings/embedding-sidecar-client.js');
      forkMock.mockImplementationOnce(() => {
        const child = new FakeChild();
        children.push(child);
        child.respond = (msg) => {
          if (msg.type === 'init') {
            // GPU load, CPU-reference load and two sequential probes. This
            // exceeds the original parent's single-load deadline.
            setTimeout(
              () => child.emit('message', { id: msg.id, type: 'ready', device: 'cpu' }),
              200 + 2 * EMBEDDING_PROBE_TIMEOUT_MS,
            );
          }
          return undefined;
        };
        return child as unknown as ChildProcess;
      });
      const pending = client.ensureEmbeddingSidecar({ forceDevice });
      await vi.advanceTimersByTimeAsync(100 + client.SIDECAR_INIT_IPC_SLACK_MS + 1);
      expect(children[0].kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200 + 2 * EMBEDDING_PROBE_TIMEOUT_MS);
      await expect(pending).resolves.toEqual({ device: 'cpu' });
    },
  );

  it('bounds an initialization sequence that never becomes ready', async () => {
    vi.useFakeTimers();
    process.env.HF_DOWNLOAD_TIMEOUT_MS = '100';
    process.env.HF_MAX_ATTEMPTS = '1';
    const client = await import('../../src/core/embeddings/embedding-sidecar-client.js');
    forkMock.mockImplementationOnce(() => {
      const child = new FakeChild();
      children.push(child);
      child.respond = () => undefined;
      return child as unknown as ChildProcess;
    });
    const pending = client.ensureEmbeddingSidecar({ forceDevice: 'dml' });
    const assertion = expect(pending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(client.sidecarInitTimeoutMs('dml') + 1);
    await assertion;
    expect(children[0].kill).toHaveBeenCalled();
    expect(client.getSidecarDevice()).toBeNull();
  });

  it.each([true, false])(
    'requires confirmed sidecar exit after failed validation (closes: %s)',
    async (closes) => {
      vi.useFakeTimers();
      const client = await import('../../src/core/embeddings/embedding-sidecar-client.js');
      forkMock.mockImplementationOnce(() => {
        const child = new FakeChild();
        children.push(child);
        child.respond = (msg) => ({
          id: msg.id,
          type: 'error',
          message: 'Embedding validation probe timed out',
        });
        child.kill.mockImplementation(() => true);
        return child as unknown as ChildProcess;
      });
      const pending = client.ensureEmbeddingSidecar({ forceDevice: 'dml' });
      const assertion = expect(pending).rejects.toThrow(
        closes ? 'probe timed out' : 'has not released',
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
      expect(client.getSidecarDevice()).toBeNull();
      if (closes) {
        const otherWaiter = expect(
          client.ensureEmbeddingSidecar({ forceDevice: 'cpu' }),
        ).rejects.toThrow('probe timed out');
        expect(forkMock).toHaveBeenCalledOnce();
        children[0].emit('close', null, 'SIGKILL');
        await assertion;
        await otherWaiter;
        await expect(client.ensureEmbeddingSidecar({ forceDevice: 'cpu' })).resolves.toEqual({
          device: 'cpu',
        });
        expect(forkMock).toHaveBeenCalledTimes(2);
      } else {
        await vi.advanceTimersByTimeAsync(5_001);
        await assertion;
        await expect(client.ensureEmbeddingSidecar({ forceDevice: 'cpu' })).rejects.toThrow();
        expect(forkMock).toHaveBeenCalledOnce();
        children[0].emit('close', null, 'SIGKILL');
      }
    },
  );

  it('clears the reap wait timeout once the child closes', async () => {
    vi.useFakeTimers();
    const { ensureEmbeddingSidecar, reapEmbeddingSidecarAndWait } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await ensureEmbeddingSidecar();
    await reapEmbeddingSidecarAndWait(5_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a reaped child reset its replacement', async () => {
    const { ensureEmbeddingSidecar, reapEmbeddingSidecar, sidecarEmbedBatch } =
      await import('../../src/core/embeddings/embedding-sidecar-client.js');
    await ensureEmbeddingSidecar();
    const first = children[0];
    reapEmbeddingSidecar();
    await ensureEmbeddingSidecar();
    expect(forkMock).toHaveBeenCalledTimes(2);
    first.emit('error', new Error('late error from reaped child'));
    first.emit('close', 1, null);
    await expect(sidecarEmbedBatch(['still-alive'])).resolves.toHaveLength(1);
    expect(forkMock).toHaveBeenCalledTimes(2);
  });
});
