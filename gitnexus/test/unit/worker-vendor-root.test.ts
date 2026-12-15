import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { expect, it } from 'vitest';
import { defaultVendorRoot } from '../../src/core/lbug/vendored-extension-path.js';

const core = fileURLToPath(new URL('../../src/core/', import.meta.url));
const extension = path.join(core, 'lbug/vendored-extension-path.ts');

it('resolves the package vendor directory during source execution', () => {
  expect(defaultVendorRoot()).toBe(path.resolve(core, '../../vendor'));
});

it.each([true, false])('keeps native lookups package-local when vendor exists=%s', (present) => {
  const consumer = realpathSync(mkdtempSync(path.join(tmpdir(), 'worker vendor % ')));
  try {
    const pkg = path.join(consumer, 'node_modules/gitnexus');
    const vendor = path.join(pkg, 'vendor');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(path.join(consumer, 'vendor'));
    if (present) mkdirSync(vendor);
    writeFileSync(path.join(pkg, 'package.json'), '{"type":"module"}');

    const outdir = path.join(pkg, 'dist/core');
    buildSync({
      entryPoints: [extension, path.join(core, 'vendor-root.ts')],
      outbase: core,
      outdir,
      platform: 'node',
      format: 'esm',
    });
    // The bundled worker can have an unrelated vendor directory two levels up.
    mkdirSync(path.join(outdir, 'vendor'));
    const bundled = path.join(outdir, 'ingestion/workers/parse-worker.bundled.js');
    buildSync({
      entryPoints: [extension],
      outfile: bundled,
      bundle: true,
      platform: 'node',
      format: 'esm',
    });

    for (const entry of [path.join(outdir, 'lbug/vendored-extension-path.js'), bundled]) {
      const url = JSON.stringify(pathToFileURL(entry).href);
      const code = `import { defaultVendorRoot } from ${url}; console.log(defaultVendorRoot());`;
      const actual = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
        encoding: 'utf8',
      });
      expect(actual.trim()).toBe(vendor);
    }
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
});
