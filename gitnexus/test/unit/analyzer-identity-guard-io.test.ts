import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTempDir, type TestDBHandle } from '../helpers/test-db.js';

const captured = vi.hoisted(() => ({ script: '' }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => {
      const argv = args[1];
      if (Array.isArray(argv) && argv.includes('--input-type=commonjs')) {
        captured.script = argv[argv.indexOf('-e') + 1];
        // Let identity resolution fall back to the real direct validator.
        return { status: 1, stdout: '', stderr: '' };
      }
      return actual.spawnSync(...args);
    },
  };
});

import {
  _clearAnalyzerIdentityProcessCacheForTests,
  resolveAnalyzerRunnerIdentity,
} from '../../src/core/analyzer-identity.js';

type Request = { absolutePath: string; mode: 'link' | 'readable-file' | 'directory-inventory' };
type Result = {
  type: string;
  state: unknown;
  entriesDigest?: string;
  symlinkTarget?: string;
} | null;

// Exercise the actual subprocess script captured through the public resolver. Its clock stands
// still, as if every read were fast: the reads of the parent can have warmed the same paths.
async function runProbe(requests: Request[], mutateDirectory?: string) {
  const { spawnSync } =
    await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const instrumentation = `
    const probeFs = require('node:fs');
    Object.defineProperty(require('node:perf_hooks').performance, 'now', { value: () => 0 });
    const counts = { sync: 0, async: 0 };
    const mutationDirectory = ${JSON.stringify(mutateDirectory ?? null)};
    let mutated = false;
    const afterRead = (file) => {
      if (!mutated && file === mutationDirectory) {
        mutated = true;
        probeFs.writeFileSync(require('node:path').join(file, 'added'), 'changed');
      }
    };
    for (const name of ['lstat', 'stat', 'readlink', 'readdir']) {
      const originalSync = probeFs[name + 'Sync'];
      probeFs[name + 'Sync'] = (...args) => {
        counts.sync++;
        return originalSync(...args);
      };
      const originalAsync = probeFs.promises[name];
      probeFs.promises[name] = async (...args) => {
        counts.async++;
        const result = await originalAsync(...args);
        if (name === 'readdir') afterRead(args[0]);
        return result;
      };
    }
    process.on('exit', () => process.stderr.write(JSON.stringify(counts)));
  `;
  const child = spawnSync(
    process.execPath,
    ['--input-type=commonjs', '-e', instrumentation + captured.script],
    {
      input: JSON.stringify(requests),
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  return {
    results: JSON.parse(child.stdout) as Result[],
    counts: JSON.parse(child.stderr) as { sync: number; async: number },
  };
}

describe('identity guard subprocess I/O', () => {
  let fixture: TestDBHandle;
  let file: string;
  let directory: string;

  beforeAll(async () => {
    fixture = await createTempDir();
    directory = path.join(fixture.dbPath, 'src');
    await mkdir(directory);
    await writeFile(
      path.join(fixture.dbPath, 'package.json'),
      '{"name":"guard-io","version":"1.0.0"}',
    );
    for (let index = 0; index < 140; index++) {
      await writeFile(path.join(directory, `file-${index}.ts`), `export const value = ${index};`);
    }
    file = path.join(directory, 'file-0.ts');
    vi.stubEnv('GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS', '0');
    // Only slow sampled reads start the subprocess whose script these tests run.
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 100));
    _clearAnalyzerIdentityProcessCacheForTests();
    resolveAnalyzerRunnerIdentity(pathToFileURL(file).href, {
      cacheDirectory: path.join(fixture.dbPath, 'cache'),
    });
    clock.mockRestore();
    expect(captured.script).not.toBe('');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    _clearAnalyzerIdentityProcessCacheForTests();
    await fixture?.cleanup();
  });

  it('reads concurrently and returns ordered snapshots and failures across batch boundaries', async () => {
    const cases: Request[] = [
      { absolutePath: file, mode: 'link' },
      { absolutePath: directory, mode: 'directory-inventory' },
      { absolutePath: file, mode: 'readable-file' },
      { absolutePath: path.join(fixture.dbPath, 'missing'), mode: 'link' },
      { absolutePath: directory, mode: 'readable-file' },
      { absolutePath: file, mode: 'directory-inventory' },
    ];
    const requests = Array.from({ length: 529 }, (_, index) => cases[index % cases.length]);
    const { results, counts } = await runProbe(requests);
    expect(counts.sync).toBe(0);
    expect(counts.async).toBeGreaterThan(requests.length);
    const types = ['file', 'directory-inventory', 'readable-file', undefined, undefined, undefined];
    expect(results.map((result) => result?.type)).toEqual(
      requests.map((_, index) => types[index % cases.length]),
    );
    expect(results[1]?.entriesDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('rejects an inventory changed during a probe', async () => {
    const changing = path.join(fixture.dbPath, 'changing');
    await mkdir(changing);
    const requests: Request[] = Array.from({ length: 529 }, () => ({
      absolutePath: file,
      mode: 'link',
    }));
    requests[1] = { absolutePath: changing, mode: 'directory-inventory' };
    const result = await runProbe(requests, changing);
    expect(result.results[1]).toBeNull();
    expect(result.results[0]?.type).toBe('file');
    expect(result.results[528]?.type).toBe('file');
  });

  it.skipIf(process.platform === 'win32')(
    'preserves symlink targets and dangling-link failures',
    async () => {
      const link = path.join(fixture.dbPath, 'linked.ts');
      const dangling = path.join(fixture.dbPath, 'dangling.ts');
      await symlink(file, link);
      await symlink(path.join(fixture.dbPath, 'absent.ts'), dangling);
      const cases: Request[] = [
        { absolutePath: link, mode: 'link' },
        { absolutePath: link, mode: 'readable-file' },
        { absolutePath: dangling, mode: 'readable-file' },
      ];
      const requests = Array.from({ length: 140 }, (_, index) => cases[index % cases.length]);
      const { results } = await runProbe(requests);
      expect(results[0]?.symlinkTarget).toBe(file);
      expect(results[1]?.state).toMatchObject({ symlinkTarget: file });
      expect(results[2]).toBeNull();
    },
  );
});
