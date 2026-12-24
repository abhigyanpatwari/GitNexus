import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerBundleInputs } from '../../scripts/worker-bundle-inputs.js';
import { resolveParseWorkerUrl } from '../../src/core/ingestion/workers/worker-entry.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

describe('parse worker entry selection', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  function fixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'worker-entry-'));
    roots.push(root);
    const url = (relative: string) => pathToFileURL(path.join(root, relative));
    const write = (relative: string) => {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, 'throw new Error("must not evaluate worker during selection");');
      return url(relative);
    };
    return { url, write, entry: url('src/core/ingestion/pipeline-phases/parse-impl.ts').href };
  }
  it('uses the adjacent worker first without evaluating either candidate', () => {
    const f = fixture();
    const adjacent = f.write('src/core/ingestion/workers/parse-worker.js');
    f.write('dist/core/ingestion/workers/parse-worker.js');
    expect(resolveParseWorkerUrl(f.entry)).toEqual(adjacent);
  });
  it('falls back from source to the installed compiled worker', () => {
    const f = fixture();
    const compiled = f.write('dist/core/ingestion/workers/parse-worker.js');
    expect(resolveParseWorkerUrl(f.entry)).toEqual(compiled);
  });
  it('preserves the missing adjacent URL so worker creation retains its existing failure', () => {
    const f = fixture();
    expect(resolveParseWorkerUrl(f.entry)).toEqual(
      f.url('src/core/ingestion/workers/parse-worker.js'),
    );
  });
  it('preserves explicit test worker overrides without probing them', () => {
    const f = fixture();
    const override = f.url('test/custom-worker.js');
    expect(resolveParseWorkerUrl(f.entry, override)).toBe(override);
  });
  it('selects the adjacent worker in a compiled package', () => {
    const f = fixture();
    const compiled = f.write('dist/core/ingestion/workers/parse-worker.js');
    expect(
      resolveParseWorkerUrl(f.url('dist/core/ingestion/pipeline-phases/parse-impl.js').href),
    ).toEqual(compiled);
  });
});

function bundleFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'worker-receipt-'));
  const workers = path.join(root, 'dist/core/ingestion/workers');
  const entry = pathToFileURL(path.join(root, 'dist/core/ingestion/pipeline-phases/parse-impl.js'));
  const adjacent = pathToFileURL(path.join(workers, 'parse-worker.js'));
  const bundle = pathToFileURL(path.join(workers, 'parse-worker.bundled.js'));
  const helper = path.join(workers, 'callable-id.js');
  const metadata = path.join(workers, 'worker-data.json');
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const code = 'export const worker = true;\n';
  const receipt = {
    bundle: hash(code),
    inputs: {
      'core/ingestion/workers/parse-worker.js': hash('entry'),
      'core/ingestion/workers/callable-id.js': hash('first'),
      'core/ingestion/workers/worker-data.json': hash('[]'),
    },
  };
  const output = code + '// gitnexus-worker-receipt ' + JSON.stringify(receipt) + '\n';
  mkdirSync(workers, { recursive: true });
  writeFileSync(adjacent, 'entry');
  writeFileSync(helper, 'first');
  writeFileSync(metadata, '[]');
  writeFileSync(bundle, output);
  return { root, entry, adjacent, bundle, helper, metadata, code, output };
}

it('reads settled inputs once and again after one of them changes', () => {
  const { root, entry, adjacent, bundle, helper } = bundleFixture();
  const readCount = () => {
    const count = vi.mocked(readFileSync).mock.calls.length;
    vi.mocked(readFileSync).mockClear();
    return count;
  };
  // Fixed to the time of the writes: only the later clock makes their timestamps conclusive.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Math.trunc(statSync(bundle).mtimeMs));
  try {
    readCount();
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    expect(readCount()).toBe(4);
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    expect(readCount()).toBe(4);

    clock.mockReturnValue(Date.now() + 60_000);
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    expect(readCount()).toBe(4);
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    expect(readCount()).toBe(0);

    // Another size, because the fake clock hides a rewrite in the same timestamp tick.
    writeFileSync(helper, 'changed helper');
    expect(resolveParseWorkerUrl(entry.href)).toEqual(adjacent);
    expect(readCount()).toBeGreaterThan(0);
  } finally {
    clock.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not remember an input that was replaced after its bytes were read', () => {
  const { root, entry, adjacent, bundle, helper } = bundleFixture();
  const replacement = `${helper}.next`;
  writeFileSync(replacement, 'other');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  const read = vi.mocked(readFileSync).getMockImplementation()!;
  const swaps = [() => renameSync(replacement, helper)];
  vi.mocked(readFileSync).mockImplementation(((file, options) => {
    const bytes = read(file, options);
    swaps.splice(0, Number(String(file) === helper)).forEach((swap) => swap());
    return bytes;
  }) as typeof readFileSync);
  try {
    resolveParseWorkerUrl(entry.href);
    expect(swaps).toEqual([]);
    expect(resolveParseWorkerUrl(entry.href)).toEqual(adjacent);
    writeFileSync(helper, 'first');
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
  } finally {
    vi.mocked(readFileSync).mockImplementation(read);
    clock.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('checks a new receipt when an input of the remembered one is gone', () => {
  const { root, entry, bundle, helper, code } = bundleFixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  try {
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const inputs = { 'core/ingestion/workers/parse-worker.js': hash('entry') };
    const receipt = JSON.stringify({ bundle: hash(code), inputs });
    writeFileSync(bundle, `${code}// gitnexus-worker-receipt ${receipt}\n`);
    rmSync(helper);
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
  } finally {
    clock.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses a bundle only while its built inputs and output match byte for byte', () => {
  const { root, entry, adjacent, bundle, helper, metadata, code, output } = bundleFixture();
  try {
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    writeFileSync(metadata, '{}');
    expect(resolveParseWorkerUrl(entry.href)).toEqual(adjacent);
    writeFileSync(metadata, '[]');
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    writeFileSync(helper, 'other');
    expect(resolveParseWorkerUrl(entry.href)).toEqual(adjacent);
    writeFileSync(helper, 'first');
    expect(resolveParseWorkerUrl(entry.href)).toEqual(bundle);
    writeFileSync(bundle, output.replace('true', 'null'));
    expect(resolveParseWorkerUrl(entry.href)).toEqual(adjacent);
    writeFileSync(bundle, code);
    expect(resolveParseWorkerUrl(entry.href)).toEqual(adjacent);
    writeFileSync(bundle, output);
    rmSync(helper);
    expect(resolveParseWorkerUrl(entry.href)).toEqual(adjacent);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('worker bundle input hashes', () => {
  const root = path.resolve('worker-build');
  const dist = path.join(root, 'dist');
  const metadata = { 'dist/z.js': {}, 'dist/a.js': {} };
  const hashes: [string, string][] = [
    ['a.js', 'hash-of-a'],
    ['z.js', 'hash-of-z'],
  ];

  it('writes the same dependency-ordered receipt for either capture order', () => {
    for (const entries of [hashes, [...hashes].reverse()]) {
      const inputs = workerBundleInputs(metadata, new Map(entries), root, dist);
      expect(JSON.stringify(inputs)).toBe('{"z.js":"hash-of-z","a.js":"hash-of-a"}');
    }
  });

  it('requires a digest for every esbuild input and accounts for every captured file', () => {
    const capture = new Map(hashes);
    expect(() => workerBundleInputs({ ...metadata, 'dist/c.js': {} }, capture, root, dist)).toThrow(
      'did not capture the input dist/c.js',
    );
    expect(() => workerBundleInputs({ 'dist/a.js': {} }, capture, root, dist)).toThrow(
      'captured inputs absent from the esbuild metadata',
    );
  });
});
