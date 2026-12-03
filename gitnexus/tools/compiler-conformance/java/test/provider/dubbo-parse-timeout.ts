import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import type { RepoHandle } from '../../../../../src/core/group/types.js';
import { _captureLogger } from '../../../../../dist/core/logger.js';

const parseModule = new URL('../../../../../dist/core/tree-sitter/safe-parse.js', import.meta.url);
const original = await import('../../../../../dist/core/tree-sitter/safe-parse.js');
let failure: Error;
const parseMock = mock.module(parseModule.href, {
  namedExports: {
    ...original,
    parseSourceSafe(...args: Parameters<typeof original.parseSourceSafe>) {
      if (args[1].includes('class Stuck')) throw failure;
      return original.parseSourceSafe(...args);
    },
  },
});
after(() => parseMock.restore());
const { DubboExtractor } =
  await import('../../../../../dist/core/group/extractors/dubbo-extractor.js');

test('Dubbo skips and reports one timed-out file without poisoning the shared group scan', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dubbo-timeout-'));
  const capture = _captureLogger('warn');
  try {
    const provider = path.join(root, 'provider');
    const consumer = path.join(root, 'consumer');
    await Promise.all([fs.mkdir(provider), fs.mkdir(consumer)]);
    await fs.writeFile(path.join(provider, 'AStuck.java'), 'class Stuck {}');
    await fs.writeFile(path.join(provider, 'Broken.java'), 'class Broken {');
    await fs.writeFile(
      path.join(provider, 'Account.java'),
      `package api;
public interface Account { String get(Long id); }`,
    );
    await fs.writeFile(
      path.join(provider, 'Service.java'),
      `package app;
import api.Account;
import org.apache.dubbo.config.annotation.DubboService;
@DubboService public class Service implements Account {
  public String get(Long id) { return "ok"; }
}`,
    );
    await fs.writeFile(
      path.join(consumer, 'Facade.java'),
      `package app;
import api.Account;
import org.apache.dubbo.config.annotation.DubboReference;
public class Facade {
  @DubboReference private Account account;
  public String load(Long id) { return account.get(id); }
}`,
    );
    failure = new original.ParseTimeoutError(5, path.join(provider, 'AStuck.java'));
    const extractor = new DubboExtractor(async () => [provider, consumer]);
    const handle = (repoPath: string): RepoHandle => ({
      id: repoPath,
      path: repoPath,
      repoPath,
      storagePath: path.join(repoPath, '.gitnexus'),
    });
    const execute = async (_query: string, params?: Record<string, unknown>) => [
      { uid: `${params?.filePath}:${params?.name}:${params?.line}` },
    ];
    assert.equal(await extractor.canExtract(handle(provider)), true);
    const [provided, consumed] = await Promise.all([
      extractor.extract(execute, provider, handle(provider)),
      extractor.extract(execute, consumer, handle(consumer)),
    ]);
    assert.deepEqual(
      provided.filter((c) => c.meta.method === 'get').map((c) => c.symbolRef.name),
      ['get', 'get'],
    );
    assert.deepEqual(
      consumed.map((c) => c.symbolRef.name),
      ['load', 'load'],
    );
    assert.deepEqual(await extractor.extract(execute, consumer, handle(consumer)), consumed);
    for (const rows of [[], [{ uid: 'a' }, { uid: 'b' }], [{ uid: 42 }], [{ uid: '' }]]) {
      assert.deepEqual(
        await extractor.extract(async () => rows, consumer, handle(consumer)),
        [],
        'missing or ambiguous graph coordinates must not produce guessed anchors',
      );
    }
    const warnings = capture.records();
    assert.equal(warnings.length, 1, 'the cached catalog should scan and warn only once');
    assert.equal(warnings[0].file, path.join(provider, 'AStuck.java'));
    assert.match(String(warnings[0].msg), /timeout/i);
  } finally {
    capture.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Dubbo bypasses scanning without a graph and propagates other parse errors', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dubbo-parse-error-'));
  try {
    await fs.writeFile(path.join(root, 'AStuck.java'), 'class Stuck {}');
    const extractor = new DubboExtractor(async () => [root]);
    const handle: RepoHandle = { id: 'repo', path: root, repoPath: root, storagePath: root };
    assert.deepEqual(await extractor.extract(null, root, handle), []);
    failure = new Error('unexpected parser failure');
    await assert.rejects(
      extractor.extract(async () => [], root, handle),
      (err) => err === failure,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
